import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";

export const SERVICE_PATH = "/v1/cimd/fetch";
export const MAX_REQUEST_BYTES = 8 * 1024;
export const MAX_RESPONSE_BYTES = 64 * 1024;
export const MAX_ENVELOPE_BYTES = 112 * 1024;

const RESPONSE_HEADER_ALLOWLIST = [
  "cache-control",
  "content-language",
  "content-type",
  "etag",
  "expires",
  "last-modified",
  "vary",
];
const REQUEST_HEADER_ALLOWLIST = new Set([
  "accept",
  "if-modified-since",
  "if-none-match",
]);

export class MemoryReplayStore {
  #nonces = new Map();

  async consume(key, expiresAt, now) {
    for (const [storedKey, storedExpiry] of this.#nonces) {
      if (storedExpiry <= now) this.#nonces.delete(storedKey);
    }
    if (this.#nonces.has(key)) return false;
    this.#nonces.set(key, expiresAt);
    return true;
  }
}

export class MemoryRateLimiter {
  #windows = new Map();

  async take(key, limit, windowMs, now) {
    let window = this.#windows.get(key);
    if (!window || now - window.startedAt >= windowMs) {
      window = { startedAt: now, count: 0 };
      this.#windows.set(key, window);
    }
    if (window.count >= limit) return false;
    window.count += 1;
    return true;
  }
}

export class MemoryConcurrencyLimiter {
  #leases = new Map();

  async acquire(token, limit, leaseMs, now = Date.now()) {
    for (const [storedToken, expiresAt] of this.#leases) {
      if (expiresAt <= now) this.#leases.delete(storedToken);
    }
    if (this.#leases.has(token) || this.#leases.size >= limit) return false;
    this.#leases.set(token, now + leaseMs);
    return true;
  }

  async release(token) {
    return this.#leases.delete(token);
  }
}

export function signRequest(secret, body, { timestamp, nonce, keyId = "local-worker" }) {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const canonical = `v1\nPOST\n${SERVICE_PATH}\n${keyId}\n${timestamp}\n${nonce}\n${bodyHash}`;
  const signature = createHmac("sha256", secret).update(canonical).digest("hex");
  return {
    "content-type": "application/json",
    "x-cimd-key-id": keyId,
    "x-cimd-timestamp": String(timestamp),
    "x-cimd-nonce": nonce,
    "x-cimd-signature": signature,
  };
}

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function boundedJsonResponse(value) {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_ENVELOPE_BYTES) {
    return errorResponse(502, "upstream_response_too_large");
  }
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function errorResponse(status, code) {
  return jsonResponse(status, { error: code });
}

async function readLimitedBody(request) {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > MAX_REQUEST_BYTES) {
    throw new RangeError("request body too large");
  }
  if (!request.body) return Buffer.alloc(0);

  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw new RangeError("request body too large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

function validSignature(secret, body, headers, timestamp, nonce, keyId) {
  const receivedHex = headers.get("x-cimd-signature") ?? "";
  if (!/^[\da-f]{64}$/i.test(receivedHex)) return false;
  const expectedHeaders = signRequest(secret, body, { timestamp, nonce, keyId });
  const expected = Buffer.from(expectedHeaders["x-cimd-signature"], "hex");
  const received = Buffer.from(receivedHex, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function parseTarget(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    (url.port && url.port !== "443")
  ) {
    return null;
  }
  return url;
}

function parseTargetHeaders(value) {
  if (value === undefined) return new Headers();
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const headers = new Headers();
  for (const [name, headerValue] of Object.entries(value)) {
    const normalizedName = name.toLowerCase();
    if (!REQUEST_HEADER_ALLOWLIST.has(normalizedName)) return null;
    if (
      typeof headerValue !== "string" ||
      headerValue.length > 4096 ||
      /[\r\n]/.test(headerValue)
    ) {
      return null;
    }
    headers.set(normalizedName, headerValue);
  }
  return headers;
}

function parsePayload(body) {
  let value;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).some((key) => !["url", "method", "headers"].includes(key))) return null;
  if (value.method !== "GET" && value.method !== "HEAD") return null;
  const url = parseTarget(value.url);
  const headers = parseTargetHeaders(value.headers);
  if (!url || !headers) return null;
  return { url, method: value.method, headers };
}

async function readResponseBody(response, maxBytes) {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    await response.body?.cancel();
    throw new RangeError("upstream response too large");
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new RangeError("upstream response too large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

function selectedResponseHeaders(headers) {
  const output = {};
  for (const name of RESPONSE_HEADER_ALLOWLIST) {
    const value = headers.get(name);
    if (value !== null) output[name] = value;
  }
  return output;
}

export function createCimdFetchService({
  secret,
  keyId = "local-worker",
  fetcher = fetchClientMetadataResource,
  replayStore = new MemoryReplayStore(),
  rateLimiter = new MemoryRateLimiter(),
  concurrencyLimiter = new MemoryConcurrencyLimiter(),
  now = Date.now,
  timestampWindowMs = 30_000,
  timeoutMs = 5_000,
  maxConcurrency = 8,
  globalMaxConcurrency = 16,
  concurrencyLeaseMs = 15_000,
  rateLimit = 60,
  rateWindowMs = 60_000,
} = {}) {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) {
    throw new TypeError("CIMD_HMAC_SECRET must contain at least 32 bytes");
  }
  if (typeof keyId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) {
    throw new TypeError("keyId must be 1-64 URL-safe identifier characters");
  }
  for (const [name, value] of Object.entries({
    timestampWindowMs,
    timeoutMs,
    maxConcurrency,
    globalMaxConcurrency,
    concurrencyLeaseMs,
    rateLimit,
    rateWindowMs,
  })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`${name} must be a positive safe integer`);
    }
  }
  if (concurrencyLeaseMs <= timeoutMs) {
    throw new TypeError("concurrencyLeaseMs must exceed timeoutMs");
  }
  if (!replayStore || typeof replayStore.consume !== "function") {
    throw new TypeError("replayStore must provide an atomic consume(key, expiresAt, now) method");
  }
  if (!rateLimiter || typeof rateLimiter.take !== "function") {
    throw new TypeError("rateLimiter must provide a take(key, limit, windowMs, now) method");
  }
  if (
    !concurrencyLimiter ||
    typeof concurrencyLimiter.acquire !== "function" ||
    typeof concurrencyLimiter.release !== "function"
  ) {
    throw new TypeError("concurrencyLimiter must provide acquire and release methods");
  }

  let activeRequests = 0;

  return async function handle(request) {
    const requestUrl = new URL(request.url);
    if (requestUrl.pathname !== SERVICE_PATH) return errorResponse(404, "not_found");
    if (request.method !== "POST") return errorResponse(405, "method_not_allowed");
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return errorResponse(415, "unsupported_media_type");
    }

    let body;
    try {
      body = await readLimitedBody(request);
    } catch (error) {
      if (error instanceof RangeError) return errorResponse(413, "request_too_large");
      return errorResponse(400, "invalid_request_body");
    }

    const headerKeyId = request.headers.get("x-cimd-key-id");
    const timestampText = request.headers.get("x-cimd-timestamp") ?? "";
    const nonce = request.headers.get("x-cimd-nonce") ?? "";
    const timestamp = /^\d{13}$/.test(timestampText) ? Number(timestampText) : NaN;
    if (
      headerKeyId !== keyId ||
      !Number.isSafeInteger(timestamp) ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) ||
      !validSignature(secret, body, request.headers, timestampText, nonce, keyId)
    ) {
      return errorResponse(401, "invalid_authentication");
    }

    const currentTime = now();
    if (
      currentTime >= timestamp + timestampWindowMs ||
      timestamp > currentTime + timestampWindowMs
    ) {
      return errorResponse(401, "expired_request");
    }

    try {
      const withinRate = await rateLimiter.take(keyId, rateLimit, rateWindowMs, currentTime);
      if (!withinRate) return errorResponse(429, "rate_limit_exceeded");
    } catch {
      return errorResponse(503, "rate_limiter_unavailable");
    }

    try {
      const accepted = await replayStore.consume(
        `${keyId}:${nonce}`,
        timestamp + timestampWindowMs,
        currentTime,
      );
      if (!accepted) return errorResponse(409, "replayed_request");
    } catch {
      return errorResponse(503, "replay_store_unavailable");
    }

    const payload = parsePayload(body);
    if (!payload) return errorResponse(400, "invalid_fetch_request");
    if (activeRequests >= maxConcurrency) return errorResponse(429, "concurrency_limit_exceeded");

    activeRequests += 1;
    const leaseToken = randomUUID();
    let leaseAcquired = false;
    let serviceResponse;
    let leaseReleaseFailed = false;
    try {
      try {
        leaseAcquired = await concurrencyLimiter.acquire(
          leaseToken,
          globalMaxConcurrency,
          concurrencyLeaseMs,
        );
      } catch {
        serviceResponse = errorResponse(503, "concurrency_store_unavailable");
      }
      if (!serviceResponse && !leaseAcquired) {
        serviceResponse = errorResponse(429, "concurrency_limit_exceeded");
      } else if (leaseAcquired) {
        try {
          const timeoutSignal = AbortSignal.timeout(timeoutMs);
          const signal = request.signal.aborted
            ? request.signal
            : AbortSignal.any([request.signal, timeoutSignal]);
          const upstreamRequest = new Request(payload.url, {
            method: payload.method,
            headers: payload.headers,
            signal,
          });
          const upstream = await fetcher(upstreamRequest);
          if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
            serviceResponse = errorResponse(502, "upstream_redirect_rejected");
          } else {
            const bytes = await readResponseBody(upstream, MAX_RESPONSE_BYTES);
            const result = {
              status: upstream.status,
              headers: selectedResponseHeaders(upstream.headers),
              body: payload.method === "HEAD" || upstream.status === 304 ? null : bytes.toString("base64"),
            };
            serviceResponse = boundedJsonResponse(result);
          }
        } catch (error) {
          if (error instanceof RangeError) {
            serviceResponse = errorResponse(502, "upstream_response_too_large");
          } else if (error?.name === "TimeoutError" || error?.name === "AbortError") {
            serviceResponse = errorResponse(504, "upstream_timeout");
          } else {
            serviceResponse = errorResponse(502, "upstream_fetch_failed");
          }
        }
      }
    } finally {
      if (leaseAcquired) {
        try {
          const released = await concurrencyLimiter.release(leaseToken);
          if (!released) leaseReleaseFailed = true;
        } catch {
          leaseReleaseFailed = true;
        }
      }
      activeRequests -= 1;
    }
    if (leaseReleaseFailed) return errorResponse(503, "concurrency_store_unavailable");
    return serviceResponse;
  };
}
