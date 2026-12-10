import assert from "node:assert/strict";
import test from "node:test";
import {
  ACQUIRE_LEASE_SCRIPT,
  RATE_LIMIT_SCRIPT,
  RELEASE_LEASE_SCRIPT,
  UpstashRedisError,
  UpstashRedisStore,
} from "../src/upstash-store.mjs";

function createMockRedis() {
  const commands = [];
  const values = new Map();
  const windows = new Map();
  const leases = new Map();
  let now = 1_000;

  const fetchImpl = async (url, init) => {
    commands.push({ url, init });
    const command = JSON.parse(init.body);
    let result;

    if (command[0] === "SET") {
      const [, key, value, nx, px, ttlText] = command;
      assert.equal(nx, "NX");
      assert.equal(px, "PX");
      const entry = values.get(key);
      if (entry && entry.expiresAt > now) {
        result = null;
      } else {
        values.set(key, { value, expiresAt: now + Number(ttlText) });
        result = "OK";
      }
    } else if (command[0] === "EVAL" && command[1] === RATE_LIMIT_SCRIPT) {
      const key = command[3];
      const limit = Number(command[4]);
      const windowMs = Number(command[5]);
      let window = windows.get(key);
      if (!window || window.expiresAt <= now) {
        window = { count: 0, expiresAt: now + windowMs };
        windows.set(key, window);
      }
      if (window.count >= limit) {
        result = 0;
      } else {
        window.count += 1;
        result = 1;
      }
    } else if (command[0] === "EVAL" && command[1] === ACQUIRE_LEASE_SCRIPT) {
      const key = command[3];
      const limit = Number(command[4]);
      const leaseMs = Number(command[5]);
      const token = command[6];
      let active = leases.get(key);
      if (!active) {
        active = new Map();
        leases.set(key, active);
      }
      for (const [leaseToken, expiry] of active) {
        if (expiry <= now) active.delete(leaseToken);
      }
      if (active.has(token) || active.size >= limit) {
        result = 0;
      } else {
        active.set(token, now + leaseMs);
        result = 1;
      }
    } else if (command[0] === "EVAL" && command[1] === RELEASE_LEASE_SCRIPT) {
      const key = command[3];
      const token = command[4];
      const active = leases.get(key);
      result = active?.delete(token) ? 1 : 0;
      if (active?.size === 0) leases.delete(key);
    } else {
      throw new Error("Unexpected Redis command");
    }

    return new Response(JSON.stringify({ result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  return {
    commands,
    fetchImpl,
    setNow(value) { now = value; },
  };
}

function createStore(mock, overrides = {}) {
  return new UpstashRedisStore({
    url: "https://redis.example.test",
    token: "mock-upstash-token",
    keyPrefix: "step04-test",
    fetchImpl: mock.fetchImpl,
    ...overrides,
  });
}

test("rejects insecure or incomplete Upstash configuration", () => {
  assert.throws(() => new UpstashRedisStore({
    url: "http://redis.example.test",
    token: "token",
  }), /UPSTASH_REDIS_REST_URL/);
  assert.throws(() => new UpstashRedisStore({
    url: "https://redis.example.test",
  }), /TOKEN is required/);
});

test("atomically claims a nonce with an expiry derived from the accepted timestamp", async () => {
  const mock = createMockRedis();
  const store = createStore(mock);

  assert.equal(await store.consume("worker:nonce_1234567890123456", 5_000, 1_000), true);
  assert.equal(await store.consume("worker:nonce_1234567890123456", 5_000, 1_000), false);
  assert.deepEqual(JSON.parse(mock.commands[0].init.body), [
    "SET",
    "step04-test:nonce:worker%3Anonce_1234567890123456",
    "1",
    "NX",
    "PX",
    "4000",
  ]);
  assert.equal(mock.commands[0].init.headers.authorization, "Bearer mock-upstash-token");
});

test("allows a nonce key to be claimed again after its Redis expiry", async () => {
  const mock = createMockRedis();
  const store = createStore(mock);

  assert.equal(await store.consume("worker:nonce_1234567890123456", 2_000, 1_000), true);
  mock.setNow(3_000);
  assert.equal(await store.consume("worker:nonce_1234567890123456", 5_000, 3_000), true);
});

test("concurrent nonce claims have only one winner", async () => {
  const mock = createMockRedis();
  const store = createStore(mock);
  const claims = await Promise.all(
    Array.from({ length: 12 }, () =>
      store.consume("worker:nonce_1234567890123456", 5_000, 1_000),
    ),
  );
  assert.equal(claims.filter(Boolean).length, 1);
});

test("rate limit script atomically caps concurrent requests and expires its window", async () => {
  const mock = createMockRedis();
  const store = createStore(mock);
  const attempts = await Promise.all(
    Array.from({ length: 10 }, () => store.take("worker", 3, 1_000)),
  );

  assert.equal(attempts.filter(Boolean).length, 3);
  assert.match(JSON.parse(mock.commands[0].init.body)[1], /CIMD_RATE_LIMIT_V1/);
  mock.setNow(2_000);
  assert.equal(await store.take("worker", 3, 1_000), true);
});

test("distributed leases cap concurrency, expire, and only release their own token", async () => {
  const mock = createMockRedis();
  const store = createStore(mock);
  const tokens = ["lease-a", "lease-b", "lease-c", "lease-d"];
  const acquired = await Promise.all(tokens.map((token) => store.acquire(token, 2, 1_000)));

  assert.equal(acquired.filter(Boolean).length, 2);
  assert.equal(await store.release("lease-c"), false);
  assert.equal(await store.release(tokens[0]), true);
  assert.equal(await store.acquire("lease-c", 2, 1_000), true);
  mock.setNow(2_000);
  assert.equal(await store.acquire("lease-d", 2, 1_000), true);
  assert.match(JSON.parse(mock.commands.find(({ init }) =>
    JSON.parse(init.body)[0] === "EVAL" &&
    JSON.parse(init.body)[1] === RELEASE_LEASE_SCRIPT,
  ).init.body)[1], /CIMD_RELEASE_LEASE_V1/);
});

test("reports Redis HTTP and protocol failures without exposing the token", async () => {
  const serviceUnavailable = new UpstashRedisStore({
    url: "https://redis.example.test",
    token: "never-return-this-token",
    fetchImpl: async () => new Response("unavailable", { status: 503 }),
  });
  await assert.rejects(serviceUnavailable.consume("nonce", 2_000, 1_000), (error) => {
    assert.ok(error instanceof UpstashRedisError);
    assert.doesNotMatch(error.message, /never-return-this-token/);
    return true;
  });

  const commandError = new UpstashRedisStore({
    url: "https://redis.example.test",
    token: "token",
    fetchImpl: async () => new Response(JSON.stringify({ error: "WRONGPASS secret detail" }), {
      status: 200,
    }),
  });
  await assert.rejects(commandError.take("worker", 1, 1_000), (error) => {
    assert.ok(error instanceof UpstashRedisError);
    assert.doesNotMatch(error.message, /WRONGPASS|secret detail/);
    return true;
  });

  const malformedResponse = new UpstashRedisStore({
    url: "https://redis.example.test",
    token: "token",
    fetchImpl: async () => new Response("not-json", { status: 200 }),
  });
  await assert.rejects(malformedResponse.take("worker", 1, 1_000), UpstashRedisError);

  const networkFailure = new UpstashRedisStore({
    url: "https://redis.example.test",
    token: "token",
    fetchImpl: async () => { throw new Error("transport detail"); },
  });
  await assert.rejects(networkFailure.take("worker", 1, 1_000), (error) => {
    assert.ok(error instanceof UpstashRedisError);
    assert.doesNotMatch(error.message, /transport detail/);
    return true;
  });
});

test("bounds Redis REST response bodies", async () => {
  const store = new UpstashRedisStore({
    url: "https://redis.example.test",
    token: "token",
    fetchImpl: async () => new Response(new Uint8Array(16 * 1024 + 1), { status: 200 }),
  });
  await assert.rejects(store.take("worker", 1, 1_000), /exceeded its size limit/);
});
