# CIMD Fetch Service Prototype

This isolated prototype provides one endpoint, `POST /v1/cimd/fetch`, for a trusted Worker to request a CIMD-owned HTTPS resource. It uses Better Auth's official `fetchClientMetadataResource` from `@better-auth/cimd/node` for DNS resolution, public-address validation, IP pinning, TLS hostname verification, and the outbound HTTP request. The service does not implement DNS or TLS itself.

## Local use

Run from this directory after setting a private HMAC secret of at least 32 bytes. The local process uses in-memory stores and binds only to loopback:

```powershell
$env:CIMD_HMAC_SECRET = "<locally-generated-random-secret>"
$env:CIMD_STORE_MODE = "memory"
$env:NODE_ENV = "development"
npm test
npm start
```

The local server uses HTTP on `127.0.0.1`; it is not reachable by a remote Worker as configured. In-memory stores require `NODE_ENV=development` or `NODE_ENV=test`; production or unspecified environments cannot select them.

## Shared Upstash storage configuration

The Node adapter uses Upstash Redis REST over HTTPS and Node's built-in `fetch`; no Redis package or credential is hardcoded. To run with shared stores, set:

```powershell
$env:CIMD_HMAC_SECRET = "<secret-from-a-secret-manager>"
$env:CIMD_STORE_MODE = "upstash"
$env:UPSTASH_REDIS_REST_URL = "https://<database-endpoint>"
$env:UPSTASH_REDIS_REST_TOKEN = "<database-token>"
$env:CIMD_REDIS_KEY_PREFIX = "step04-cimd"
$env:CIMD_REDIS_TIMEOUT_MS = "1500"
$env:CIMD_TIMESTAMP_WINDOW_MS = "30000"
$env:CIMD_RATE_LIMIT = "60"
$env:CIMD_RATE_WINDOW_MS = "60000"
$env:CIMD_GLOBAL_MAX_CONCURRENCY = "16"
$env:CIMD_CONCURRENCY_LEASE_MS = "15000"
$env:CIMD_MAX_CONCURRENCY = "8"
$env:CIMD_FETCH_TIMEOUT_MS = "5000"
npm start
```

In production, explicitly set `NODE_ENV=production` and `CIMD_STORE_MODE=upstash`, inject URL/token/HMAC secret from a secret manager, and terminate public traffic at HTTPS ingress. Missing or invalid Upstash configuration prevents startup; there is no production fallback to memory. Use a standard read/write Redis token restricted to the service's key namespace; a read-only token cannot perform these commands.

The Upstash adapter implements:

- **Replay protection:** atomic `SET key 1 NX PX ttl`, where the TTL ends no earlier than the signed request's expiry. A duplicate claim returns replay rejection.
- **Rate limiting:** a Redis Lua fixed-window counter. The increment and expiry are atomic, and denied requests do not grow the counter.
- **Distributed concurrency:** an atomic Lua script maintains unique request tokens in an expiring sorted-set lease. Redis server time prunes expired leases; release removes only the caller's token. The key also expires after the lease interval so abandoned state is bounded.

The existing in-memory replay store, rate limiter, and concurrency limiter remain available for local work and unit tests. The service applies its per-process concurrency limit in addition to the configured shared limit. Redis network, HTTP, JSON, command, or timeout errors fail closed with a service error; no CIMD request is made when a required storage operation fails. A failed lease release also fails the service response, and the lease expires automatically.

The Worker request is a JSON object with exactly these fields:

```json
{
  "url": "https://metadata.example/.well-known/oauth-protected-resource",
  "method": "GET",
  "headers": {
    "If-None-Match": "\"cached-etag\"",
    "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT"
  }
}
```

The service accepts only HTTPS URLs on port 443, GET/HEAD methods, and `Accept`, `If-None-Match`, and `If-Modified-Since` target headers. Cookies, authorization headers, and all other target headers are rejected. The Worker signs the exact body bytes with HMAC-SHA-256 and sends `x-cimd-key-id`, `x-cimd-timestamp` (Unix milliseconds), `x-cimd-nonce`, and `x-cimd-signature`. The signature covers the protocol version, endpoint/method, key ID, timestamp, nonce, and body digest.

Successful service responses use a small JSON envelope containing the upstream status, allowlisted cache/content headers, and a base64-encoded body. A 304 remains a 304 inside that envelope; redirects other than 304 are rejected. The envelope lets a future Worker `fetchClientMetadataResource` adapter reconstruct the upstream `Response` without forwarding service credentials to the metadata host.

## Bounds and limitations

The prototype caps signed request bodies at 8 KiB, upstream response bodies at 64 KiB, the response envelope at 112 KiB, each fetch at five seconds, concurrent fetches at eight per process, and requests at 60 per signed Worker key per minute. The shared concurrency limit defaults to 16 and each lease to 15 seconds. Timestamp, rate, timeout, and concurrency settings are configurable through the server environment. The official CIMD Node transport independently rejects any DNS result that is not public and pins its connection to the validated answer.

Timestamps reject requests outside a 30-second window and reject exactly at expiry. The shared Redis nonce claim prevents replay across service instances; the in-memory implementation only protects one process. Keep Redis keys namespaced by environment and set a unique prefix per deployment.

This remains a local prototype, not a production deployment. It has no Worker/authentication integration, HMAC key rotation mechanism, TLS ingress configuration, real Upstash integration test, or observability integration. No Worker/authentication code is changed or wired to this prototype.
