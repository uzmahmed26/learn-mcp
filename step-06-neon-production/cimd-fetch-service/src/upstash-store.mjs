const MAX_REDIS_RESPONSE_BYTES = 16 * 1024;

export const RATE_LIMIT_SCRIPT = `#!lua flags=allow-key-locking
-- CIMD_RATE_LIMIT_V1
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count >= limit then
  return 0
end
count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], windowMs)
end
return 1`;

export const ACQUIRE_LEASE_SCRIPT = `#!lua flags=allow-key-locking
-- CIMD_ACQUIRE_LEASE_V1
local parts = redis.call('TIME')
local nowMs = tonumber(parts[1]) * 1000 + math.floor(tonumber(parts[2]) / 1000)
local limit = tonumber(ARGV[1])
local leaseMs = tonumber(ARGV[2])
local token = ARGV[3]
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowMs)
if redis.call('ZSCORE', KEYS[1], token) then
  return 0
end
if redis.call('ZCARD', KEYS[1]) >= limit then
  return 0
end
redis.call('ZADD', KEYS[1], nowMs + leaseMs, token)
redis.call('PEXPIRE', KEYS[1], leaseMs)
return 1`;

export const RELEASE_LEASE_SCRIPT = `#!lua flags=allow-key-locking
-- CIMD_RELEASE_LEASE_V1
local removed = redis.call('ZREM', KEYS[1], ARGV[1])
if redis.call('ZCARD', KEYS[1]) == 0 then
  redis.call('DEL', KEYS[1])
end
return removed`;

export class UpstashRedisError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "UpstashRedisError";
  }
}

async function readBoundedText(response) {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > MAX_REDIS_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new UpstashRedisError("Upstash Redis response exceeded its size limit");
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REDIS_RESPONSE_BYTES) {
        await reader.cancel();
        throw new UpstashRedisError("Upstash Redis response exceeded its size limit");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
}

export class UpstashRedisStore {
  #endpoint;
  #token;
  #prefix;
  #timeoutMs;
  #fetch;

  constructor({
    url,
    token,
    keyPrefix = "cimd",
    timeoutMs = 1_500,
    fetchImpl = globalThis.fetch,
  } = {}) {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new TypeError("UPSTASH_REDIS_REST_URL must be a valid HTTPS URL");
    }
    if (
      parsedUrl.protocol !== "https:" ||
      parsedUrl.username ||
      parsedUrl.password ||
      parsedUrl.search ||
      parsedUrl.hash ||
      (parsedUrl.pathname !== "/" && parsedUrl.pathname !== "")
    ) {
      throw new TypeError("UPSTASH_REDIS_REST_URL must be an HTTPS origin without credentials or a path");
    }
    if (typeof token !== "string" || token.length === 0) {
      throw new TypeError("UPSTASH_REDIS_REST_TOKEN is required");
    }
    if (typeof keyPrefix !== "string" || !/^[A-Za-z0-9:_-]{1,64}$/.test(keyPrefix)) {
      throw new TypeError("Redis keyPrefix must be 1-64 safe key characters");
    }
    positiveInteger(timeoutMs, "Redis timeoutMs");
    if (typeof fetchImpl !== "function") {
      throw new TypeError("fetchImpl must be a function");
    }

    this.#endpoint = parsedUrl.origin;
    this.#token = token;
    this.#prefix = keyPrefix;
    this.#timeoutMs = timeoutMs;
    this.#fetch = fetchImpl;
  }

  async #command(command) {
    let response;
    let text;
    try {
      response = await this.#fetch(this.#endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(command),
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      text = await readBoundedText(response);
    } catch (error) {
      if (error instanceof UpstashRedisError) throw error;
      throw new UpstashRedisError("Upstash Redis request failed", { cause: error });
    }

    if (!response.ok) {
      throw new UpstashRedisError(`Upstash Redis returned HTTP ${response.status}`);
    }

    let payload;
    try {
      payload = JSON.parse(text);
    } catch (error) {
      throw new UpstashRedisError("Upstash Redis returned invalid JSON", { cause: error });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new UpstashRedisError("Upstash Redis returned an invalid response");
    }
    if (typeof payload.error === "string") {
      throw new UpstashRedisError("Upstash Redis command failed");
    }
    if (!Object.prototype.hasOwnProperty.call(payload, "result")) {
      throw new UpstashRedisError("Upstash Redis response omitted its result");
    }
    return payload.result;
  }

  #key(type, value) {
    return `${this.#prefix}:${type}:${encodeURIComponent(value)}`;
  }

  async consume(key, expiresAt, now) {
    const ttlMs = Math.ceil(expiresAt - now);
    if (ttlMs <= 0) return false;
    const result = await this.#command([
      "SET",
      this.#key("nonce", key),
      "1",
      "NX",
      "PX",
      String(ttlMs),
    ]);
    if (result === "OK") return true;
    if (result === null) return false;
    throw new UpstashRedisError("Upstash Redis returned an unexpected nonce result");
  }

  async take(key, limit, windowMs) {
    positiveInteger(limit, "rate limit");
    positiveInteger(windowMs, "rate window");
    const result = await this.#command([
      "EVAL",
      RATE_LIMIT_SCRIPT,
      "1",
      this.#key("rate", key),
      String(limit),
      String(windowMs),
    ]);
    if (result === 1) return true;
    if (result === 0) return false;
    throw new UpstashRedisError("Upstash Redis returned an unexpected rate-limit result");
  }

  async acquire(token, limit, leaseMs) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(token)) {
      throw new TypeError("Concurrency lease token must be 1-128 safe characters");
    }
    positiveInteger(limit, "global concurrency limit");
    positiveInteger(leaseMs, "concurrency leaseMs");
    const result = await this.#command([
      "EVAL",
      ACQUIRE_LEASE_SCRIPT,
      "1",
      this.#key("concurrency", "global"),
      String(limit),
      String(leaseMs),
      token,
    ]);
    if (result === 1) return true;
    if (result === 0) return false;
    throw new UpstashRedisError("Upstash Redis returned an unexpected lease result");
  }

  async release(token) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(token)) {
      throw new TypeError("Concurrency lease token must be 1-128 safe characters");
    }
    const result = await this.#command([
      "EVAL",
      RELEASE_LEASE_SCRIPT,
      "1",
      this.#key("concurrency", "global"),
      token,
    ]);
    if (result === 1) return true;
    if (result === 0) return false;
    throw new UpstashRedisError("Upstash Redis returned an unexpected release result");
  }
}
