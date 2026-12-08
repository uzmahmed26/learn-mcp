import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { r as createEsmListenRouter } from "../node_modules/@modelcontextprotocol/server/dist/listenRouter-Bartj63y.mjs";

const require = createRequire(import.meta.url);
const { createListenRouter: createCjsListenRouter } = require(
  "../node_modules/@modelcontextprotocol/server/dist/listenRouter-Dcw_aIh6.cjs",
);
const implementations = [
  ["ESM", createEsmListenRouter],
  ["CJS", createCjsListenRouter],
];

function createBus() {
  const listeners = new Set();
  return {
    bus: {
      publish(event) {
        for (const listener of [...listeners]) listener(event);
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

function createSubscription(router, signal = new AbortController().signal) {
  const request = {
    jsonrpc: "2.0",
    id: "listen-test-id",
    method: "subscriptions/listen",
    params: {
      notifications: { resourcesListChanged: true },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "router-test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
  const response = router.serve(
    request,
    signal,
    { resources: { listChanged: true } },
    { name: "router-test", version: "1.0.0" },
  );
  assert.equal(response.status, 200);
  assert.ok(response.body);
  return response.body.getReader();
}

async function readChunk(reader, timeoutMs = 1_000) {
  let timeout;
  try {
    const result = await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Timed out reading SSE stream.")), timeoutMs);
      }),
    ]);
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

function parseEvent(chunk) {
  const text = new TextDecoder().decode(chunk);
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return data ? JSON.parse(data.slice(6)) : undefined;
}

for (const [name, createListenRouter] of implementations) {
  test(`${name} router delivers filtered notifications after acknowledgement`, async () => {
    const { bus } = createBus();
    const router = createListenRouter({
      bus,
      notificationPumpMs: 5,
      keepAliveMs: 0,
    });
    const reader = createSubscription(router);

    try {
      const acknowledgement = await readChunk(reader);
      assert.equal(parseEvent(acknowledgement.value).method, "notifications/subscriptions/acknowledged");

      bus.publish({ kind: "tools_list_changed" });
      bus.publish({ kind: "resources_list_changed" });

      const notification = await readChunk(reader);
      const event = parseEvent(notification.value);
      assert.equal(event.method, "notifications/resources/list_changed");
      assert.ok(Object.values(event.params._meta).includes("listen-test-id"));
    } finally {
      await reader.cancel();
    }
  });

  test(`${name} router removes subscriptions on stream cancellation`, async () => {
    const state = createBus();
    const router = createListenRouter({
      bus: state.bus,
      notificationPumpMs: 5,
      keepAliveMs: 0,
    });
    const reader = createSubscription(router);

    await readChunk(reader);
    assert.equal(state.listenerCount, 1);
    await reader.cancel();
    assert.equal(state.listenerCount, 0);
    assert.equal((await reader.read()).done, true);
  });

  test(`${name} router closes and cleans up on request abort`, async () => {
    const state = createBus();
    const abort = new AbortController();
    const router = createListenRouter({
      bus: state.bus,
      notificationPumpMs: 5,
      keepAliveMs: 0,
    });
    const reader = createSubscription(router, abort.signal);

    await readChunk(reader);
    assert.equal(state.listenerCount, 1);
    abort.abort();
    assert.equal((await readChunk(reader)).done, true);
    assert.equal(state.listenerCount, 0);
  });

  test(`${name} router preserves SSE keepalive comments`, async () => {
    const state = createBus();
    const router = createListenRouter({
      bus: state.bus,
      notificationPumpMs: 5,
      keepAliveMs: 10,
    });
    const reader = createSubscription(router);

    try {
      const acknowledgement = await readChunk(reader);
      assert.equal(parseEvent(acknowledgement.value).method, "notifications/subscriptions/acknowledged");
      const keepAlive = await readChunk(reader);
      assert.equal(new TextDecoder().decode(keepAlive.value), ": keepalive\n\n");
    } finally {
      await reader.cancel();
    }
  });

  test(`${name} router errors the stream when the notification queue overflows`, async () => {
    const state = createBus();
    const reported = [];
    const router = createListenRouter({
      bus: state.bus,
      maxPendingNotifications: 2,
      notificationPumpMs: 5,
      keepAliveMs: 0,
      onerror: (error) => reported.push(error),
    });
    const reader = createSubscription(router);

    try {
      const acknowledgement = await readChunk(reader);
      assert.equal(parseEvent(acknowledgement.value).method, "notifications/subscriptions/acknowledged");

      state.bus.publish({ kind: "resources_list_changed" });
      state.bus.publish({ kind: "resources_list_changed" });
      state.bus.publish({ kind: "resources_list_changed" });

      await assert.rejects(readChunk(reader), /notification queue overflow/);
      assert.equal(reported.length, 1);
      assert.match(reported[0].message, /limit 2/);
      assert.equal(state.listenerCount, 0);
    } finally {
      await reader.cancel().catch(() => {});
    }
  });
}
