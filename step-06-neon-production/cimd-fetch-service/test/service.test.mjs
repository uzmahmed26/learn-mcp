import assert from "node:assert/strict";
import test from "node:test";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import {
  createCimdFetchService,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  MemoryReplayStore,
  MemoryRateLimiter,
  SERVICE_PATH,
  signRequest,
} from "../src/service.mjs";

const secret = "local-test-secret-that-is-at-least-32-bytes";
const fixedNow = 1_800_000_000_000;
let nonceCounter = 0;

function nonce() {
  nonceCounter += 1;
  return `test_nonce_${String(nonceCounter).padStart(16, "0")}`;
}

function bodyFor(overrides = {}) {
  return Buffer.from(JSON.stringify({
    url: "https://metadata.example.test/.well-known/oauth-protected-resource",
    method: "GET",
    headers: { "If-None-Match": '"cached-etag"' },
    ...overrides,
  }));
}

function requestFor(body, {
  timestamp = fixedNow,
  requestNonce = nonce(),
  keyId = "local-worker",
  signatureHeaders,
  method = "POST",
  path = SERVICE_PATH,
} = {}) {
  const headers = new Headers(
    signatureHeaders ?? signRequest(secret, body, { timestamp, nonce: requestNonce, keyId }),
  );
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body }),
  });
}

function createTestService(options = {}) {
  return createCimdFetchService({
    secret,
    now: () => fixedNow,
    fetcher: async () => new Response('{"ok":true}', {
      status: 200,
      headers: { "content-type": "application/json", etag: '"fresh-etag"' },
    }),
    ...options,
  });
}

async function json(response) {
  return response.json();
}

test("accepts a valid signature and forwards only conditional headers", async () => {
  let received;
  const service = createTestService({
    fetcher: async (request) => {
      received = request;
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  const body = bodyFor({
    headers: {
      "If-None-Match": '"cached-etag"',
      "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
    },
  });

  const result = await json(await service(requestFor(body)));
  assert.equal(result.status, 200);
  assert.equal(received.headers.get("if-none-match"), '"cached-etag"');
  assert.equal(received.headers.get("if-modified-since"), "Wed, 21 Oct 2015 07:28:00 GMT");
  assert.equal(received.headers.has("cookie"), false);
  assert.equal(received.headers.has("authorization"), false);
});

test("allows HEAD and returns no body", async () => {
  let receivedMethod;
  const service = createTestService({
    fetcher: async (request) => {
      receivedMethod = request.method;
      return new Response(null, { status: 200, headers: { etag: '"fresh-etag"' } });
    },
  });
  const result = await json(await service(requestFor(bodyFor({ method: "HEAD" }))));
  assert.equal(receivedMethod, "HEAD");
  assert.equal(result.body, null);
});

test("rejects an invalid HMAC without making an upstream request", async () => {
  let called = false;
  const service = createTestService({ fetcher: async () => { called = true; return new Response(); } });
  const body = bodyFor();
  const headers = signRequest(secret, body, { timestamp: fixedNow, nonce: nonce() });
  headers["x-cimd-signature"] = "0".repeat(64);

  const response = await service(requestFor(body, { signatureHeaders: headers }));
  assert.equal(response.status, 401);
  assert.equal(called, false);
});

test("rejects body tampering against the original HMAC", async () => {
  let called = false;
  const service = createTestService({ fetcher: async () => { called = true; return new Response(); } });
  const originalBody = bodyFor();
  const requestNonce = "body_tamper_nonce_000001";
  const signatureHeaders = signRequest(secret, originalBody, {
    timestamp: fixedNow,
    nonce: requestNonce,
  });
  const tamperedBody = Buffer.from(originalBody.toString().replace("metadata.example.test", "attacker.example.test"));

  const response = await service(requestFor(tamperedBody, {
    requestNonce,
    signatureHeaders,
  }));
  assert.equal(response.status, 401);
  assert.equal(called, false);
});

test("rejects expired signed requests", async () => {
  const service = createTestService();
  const response = await service(requestFor(bodyFor(), { timestamp: fixedNow - 30_001 }));
  assert.equal(response.status, 401);
  assert.deepEqual(await json(response), { error: "expired_request" });
});

test("rejects the same signed request at the exact expiry boundary", async () => {
  const replayStore = new MemoryReplayStore();
  let currentTime = fixedNow;
  const service = createTestService({
    replayStore,
    now: () => currentTime,
  });
  const body = bodyFor();
  const requestNonce = "expiry_boundary_nonce_0001";
  const requestOptions = { timestamp: fixedNow, requestNonce };

  assert.equal((await service(requestFor(body, requestOptions))).status, 200);
  currentTime = fixedNow + 30_000;

  const response = await service(requestFor(body, requestOptions));
  assert.equal(response.status, 401);
  assert.deepEqual(await json(response), { error: "expired_request" });
});

test("rejects nonce replay across service instances sharing the same store", async () => {
  const replayStore = new MemoryReplayStore();
  const first = createTestService({ replayStore });
  const second = createTestService({ replayStore });
  const body = bodyFor();
  const signed = requestFor(body, { requestNonce: "shared_nonce_00000001" });

  assert.equal((await first(signed.clone())).status, 200);
  assert.equal((await second(signed)).status, 409);
});

test("the official CIMD Node transport rejects a private IP literal before connecting", async () => {
  await assert.rejects(
    fetchClientMetadataResource("https://127.0.0.1/.well-known/client-metadata.json"),
  );
});

test("rejects upstream redirects but permits and preserves 304", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const redirectService = createTestService({
      fetcher: async () => new Response(null, {
        status,
        headers: { location: "https://elsewhere.example/" },
      }),
    });
    const redirected = await redirectService(requestFor(bodyFor()));
    assert.equal(redirected.status, 502);
    assert.deepEqual(await json(redirected), { error: "upstream_redirect_rejected" });
  }

  const notModifiedService = createTestService({
    fetcher: async () => new Response(null, {
      status: 304,
      headers: { etag: '"cached-etag"', "cache-control": "max-age=60" },
    }),
  });
  const notModified = await json(await notModifiedService(requestFor(bodyFor())));
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.etag, '"cached-etag"');
  assert.equal(notModified.body, null);
});

test("rejects oversized upstream responses", async () => {
  const service = createTestService({
    fetcher: async () => new Response(new Uint8Array(MAX_RESPONSE_BYTES + 1)),
  });
  const response = await service(requestFor(bodyFor()));
  assert.equal(response.status, 502);
  assert.deepEqual(await json(response), { error: "upstream_response_too_large" });
});

test("rejects unsupported methods and non-HTTPS targets", async () => {
  let called = false;
  const service = createTestService({ fetcher: async () => { called = true; return new Response(); } });
  assert.equal((await service(requestFor(bodyFor(), { method: "GET" }))).status, 405);

  const invalidMethod = await service(requestFor(bodyFor({ method: "POST" })));
  assert.equal(invalidMethod.status, 400);
  const insecureTarget = await service(requestFor(bodyFor({ url: "http://metadata.example.test/" })));
  assert.equal(insecureTarget.status, 400);
  assert.equal(called, false);
});

test("rejects cookies and arbitrary target headers", async () => {
  const service = createTestService();
  const response = await service(requestFor(bodyFor({
    headers: { Cookie: "session=secret" },
  })));
  assert.equal(response.status, 400);
});

test("enforces request-body size limits", async () => {
  const service = createTestService();
  const oversized = Buffer.alloc(MAX_REQUEST_BYTES + 1, 0x20);
  const response = await service(requestFor(oversized));
  assert.equal(response.status, 413);
});

test("enforces fetch timeout", async () => {
  const service = createTestService({
    timeoutMs: 10,
    fetcher: (request) => new Promise((resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
    }),
  });
  const response = await service(requestFor(bodyFor()));
  assert.equal(response.status, 504);
});

test("enforces per-worker rate limits", async () => {
  const service = createTestService({ rateLimit: 1 });
  assert.equal((await service(requestFor(bodyFor()))).status, 200);
  const limited = await service(requestFor(bodyFor()));
  assert.equal(limited.status, 429);
});

test("enforces concurrent request limits", async () => {
  let markStarted;
  let releaseFirst;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseFirst = resolve; });
  const service = createTestService({
    maxConcurrency: 1,
    fetcher: async () => {
      markStarted();
      await blocked;
      return new Response("ok");
    },
  });
  const firstRequest = service(requestFor(bodyFor()));
  await started;
  const secondResponse = await service(requestFor(bodyFor()));
  assert.equal(secondResponse.status, 429);
  releaseFirst();
  assert.equal((await firstRequest).status, 200);
});

test("fails closed when shared storage operations are unavailable", async () => {
  let fetchCalls = 0;
  const fetcher = async () => {
    fetchCalls += 1;
    return new Response("ok");
  };
  const failures = [
    { replayStore: { consume: async () => { throw new Error("Redis unavailable"); } } },
    { rateLimiter: { take: async () => { throw new Error("Redis unavailable"); } } },
    {
      concurrencyLimiter: {
        acquire: async () => { throw new Error("Redis unavailable"); },
        release: async () => true,
      },
    },
  ];

  for (const storageFailure of failures) {
    const response = await createTestService({ fetcher, ...storageFailure })(requestFor(bodyFor()));
    assert.equal(response.status, 503);
  }
  assert.equal(fetchCalls, 0);
});

test("returns a storage error if a distributed concurrency lease cannot be released", async () => {
  const service = createTestService({
    concurrencyLimiter: {
      acquire: async () => true,
      release: async () => { throw new Error("Redis unavailable"); },
    },
  });
  const response = await service(requestFor(bodyFor()));
  assert.equal(response.status, 503);
  assert.deepEqual(await json(response), { error: "concurrency_store_unavailable" });
});

