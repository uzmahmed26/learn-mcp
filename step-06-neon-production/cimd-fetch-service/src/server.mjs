import { createServer } from "node:http";
import {
  createCimdFetchService,
  MemoryConcurrencyLimiter,
  MAX_REQUEST_BYTES,
  MemoryRateLimiter,
  MemoryReplayStore,
} from "./service.mjs";
import { UpstashRedisStore } from "./upstash-store.mjs";

const secret = process.env.CIMD_HMAC_SECRET;
if (!secret) throw new Error("Set CIMD_HMAC_SECRET before starting the local prototype");

function positiveIntegerEnv(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

const storeMode = process.env.CIMD_STORE_MODE;
if (storeMode !== "memory" && storeMode !== "upstash") {
  throw new Error("Set CIMD_STORE_MODE to memory or upstash");
}
if (
  storeMode === "memory" &&
  process.env.NODE_ENV !== "development" &&
  process.env.NODE_ENV !== "test"
) {
  throw new Error("In-memory stores require NODE_ENV=development or NODE_ENV=test");
}

const timeoutMs = positiveIntegerEnv("CIMD_FETCH_TIMEOUT_MS", 5_000);
const timestampWindowMs = positiveIntegerEnv("CIMD_TIMESTAMP_WINDOW_MS", 30_000);
const maxConcurrency = positiveIntegerEnv("CIMD_MAX_CONCURRENCY", 8);
const globalMaxConcurrency = positiveIntegerEnv("CIMD_GLOBAL_MAX_CONCURRENCY", 16);
const concurrencyLeaseMs = positiveIntegerEnv("CIMD_CONCURRENCY_LEASE_MS", 15_000);
const rateLimit = positiveIntegerEnv("CIMD_RATE_LIMIT", 60);
const rateWindowMs = positiveIntegerEnv("CIMD_RATE_WINDOW_MS", 60_000);

let storage;
if (storeMode === "upstash") {
  const upstash = new UpstashRedisStore({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
    keyPrefix: process.env.CIMD_REDIS_KEY_PREFIX ?? "cimd",
    timeoutMs: positiveIntegerEnv("CIMD_REDIS_TIMEOUT_MS", 1_500),
  });
  storage = {
    replayStore: upstash,
    rateLimiter: upstash,
    concurrencyLimiter: upstash,
  };
} else {
  storage = {
    replayStore: new MemoryReplayStore(),
    rateLimiter: new MemoryRateLimiter(),
    concurrencyLimiter: new MemoryConcurrencyLimiter(),
  };
}

const service = createCimdFetchService({
  secret,
  ...storage,
  timestampWindowMs,
  timeoutMs,
  maxConcurrency,
  globalMaxConcurrency,
  concurrencyLeaseMs,
  rateLimit,
  rateWindowMs,
});
const port = Number(process.env.PORT ?? 8789);
const host = process.env.HOST ?? (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    let tooLarge = false;
    request.on("data", (chunk) => {
      if (tooLarge) return;
      length += chunk.length;
      if (length > MAX_REQUEST_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) reject(new RangeError("request body too large"));
      else resolve(Buffer.concat(chunks, length));
    });
    request.on("error", reject);
  });
}

const server = createServer(async (incoming, outgoing) => {
  try {
    const body = ["GET", "HEAD"].includes(incoming.method) ? undefined : await readBody(incoming);
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === "string") headers.set(name, value);
    }
    const request = new Request(`http://127.0.0.1${incoming.url}`, {
      method: incoming.method,
      headers,
      ...(body === undefined ? {} : { body }),
    });
    const response = await service(request);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    const status = error instanceof RangeError ? 413 : 400;
    outgoing.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    outgoing.end(JSON.stringify({ error: status === 413 ? "request_too_large" : "invalid_request" }));
  }
});

server.requestTimeout = 10_000;
server.headersTimeout = 5_000;
server.timeout = 10_000;
server.maxConnections = 32;

server.listen(port, host, () => {
  console.log(`CIMD fetch service listening on ${host}:${port} (${storeMode} stores)`);
});
