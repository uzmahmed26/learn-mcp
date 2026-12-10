import { validateClientIdUrl } from "@better-auth/cimd";

const SERVICE_PATH = "/v1/cimd/fetch";
const KEY_ID = "local-worker";
const REQUEST_HEADER_ALLOWLIST = ["accept", "if-modified-since", "if-none-match"] as const;
const RESPONSE_HEADER_ALLOWLIST = new Set([
  "cache-control",
  "content-language",
  "content-type",
  "etag",
  "expires",
  "last-modified",
  "vary",
]);
const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_ENVELOPE_BYTES = 112 * 1024;
const DEFAULT_TIMEOUT_MS = 8_000;

export type CimdFetchEnv = {
  CIMD_FETCH_SERVICE_URL?: string;
  CIMD_FETCH_HMAC_SECRET?: string;
};

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type ClientOptions = {
  fetcher?: Fetcher;
  now?: () => number;
  createNonce?: () => string;
  timeoutMs?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serviceConfigurationFrom(env: CimdFetchEnv): { url: string; secret: string } {
  if (!env.CIMD_FETCH_SERVICE_URL) {
    throw new Error("CIMD_FETCH_SERVICE_URL is required for Client ID Metadata Documents.");
  }
  const secret = env.CIMD_FETCH_HMAC_SECRET;
  if (!secret || new TextEncoder().encode(secret).byteLength < 32) {
    throw new Error("CIMD_FETCH_HMAC_SECRET must contain at least 32 bytes.");
  }

  let url: URL;
  try {
    url = new URL(env.CIMD_FETCH_SERVICE_URL);
  } catch {
    throw new Error("CIMD_FETCH_SERVICE_URL must be a valid HTTPS service URL.");
  }
  if (
    url.protocol !== "https:"
    || url.username
    || url.password
    || url.search
    || url.hash
    || url.port
    || url.pathname !== SERVICE_PATH
  ) {
    throw new Error(`CIMD_FETCH_SERVICE_URL must be an HTTPS URL ending in ${SERVICE_PATH}.`);
  }
  return { url: url.href, secret };
}

function assertMetadataUrl(url: URL): void {
  if (
    url.protocol !== "https:"
    || url.username
    || url.password
    || url.hash
    || url.port
  ) {
    throw new Error("Client metadata URLs must use HTTPS on the default port without credentials or fragments.");
  }
  const validationError = validateClientIdUrl(url.href);
  if (validationError) {
    throw new Error(validationError);
  }
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.redirected
    || (response.type as string) === "opaqueredirect"
    || (response.status >= 300 && response.status < 400 && response.status !== 304)
  );
}

function targetHeadersFrom(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of REQUEST_HEADER_ALLOWLIST) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signBody(
  secret: string,
  body: Uint8Array,
  timestamp: string,
  nonce: string,
): Promise<string> {
  const bodyHash = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", body)));
  const canonical = `v1\nPOST\n${SERVICE_PATH}\n${KEY_ID}\n${timestamp}\n${nonce}\n${bodyHash}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  return bytesToHex(new Uint8Array(signature));
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maxBytes) {
      await response.body?.cancel();
      throw new Error("CIMD fetch service response exceeded its size limit.");
    }
  }
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new Error("CIMD fetch service response exceeded its size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function decodeBase64(value: string): Uint8Array {
  if (
    value.length > Math.ceil(MAX_RESPONSE_BYTES / 3) * 4
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error("CIMD fetch service returned an invalid response body.");
  }

  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new Error("CIMD fetch service returned an invalid response body.");
  }
  if (binary.length > MAX_RESPONSE_BYTES || btoa(binary) !== value) {
    throw new Error("CIMD fetch service returned an invalid response body.");
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function responseFromEnvelope(value: unknown, method: string): Response {
  if (!isRecord(value)) throw new Error("CIMD fetch service returned an invalid response envelope.");
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "body,headers,status") {
    throw new Error("CIMD fetch service returned an invalid response envelope.");
  }

  const status = value.status;
  if (
    typeof status !== "number"
    || !Number.isInteger(status)
    || status < 200
    || status > 599
    || (status >= 300 && status < 400 && status !== 304)
  ) {
    throw new Error("CIMD fetch service returned an invalid upstream status.");
  }
  if (!isRecord(value.headers)) {
    throw new Error("CIMD fetch service returned invalid response headers.");
  }

  const headers = new Headers();
  for (const [name, headerValue] of Object.entries(value.headers)) {
    const normalizedName = name.toLowerCase();
    if (
      !RESPONSE_HEADER_ALLOWLIST.has(normalizedName)
      || typeof headerValue !== "string"
      || headerValue.length > 8 * 1024
      || /[\r\n]/.test(headerValue)
    ) {
      throw new Error("CIMD fetch service returned invalid response headers.");
    }
    headers.set(normalizedName, headerValue);
  }

  let body: Uint8Array | null;
  if (value.body === null) {
    if (method !== "HEAD" && status !== 304) {
      throw new Error("CIMD fetch service returned an invalid response body.");
    }
    body = null;
  } else if (typeof value.body === "string") {
    body = decodeBase64(value.body);
  } else {
    throw new Error("CIMD fetch service returned an invalid response body.");
  }

  if (
    (method === "HEAD" || status === 304) && body !== null
    || (status === 204 || status === 205) && body !== null && body.byteLength > 0
  ) {
    throw new Error("CIMD fetch service returned a body for a bodyless response.");
  }

  if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
    body = null;
  }
  return new Response(body, { status, headers });
}

export function createCimdFetchClient(env: CimdFetchEnv, options: ClientOptions = {}): Fetcher {
  const fetcher = options.fetcher ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const createNonce = options.createNonce ?? (() => crypto.randomUUID());
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("CIMD fetch timeout must be a positive safe integer.");
  }

  return async (input, init) => {
    const { url: serviceUrl, secret } = serviceConfigurationFrom(env);
    const request = new Request(input, init);
    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new Error("CIMD metadata requests must use GET or HEAD.");
    }
    const metadataUrl = new URL(request.url);
    assertMetadataUrl(metadataUrl);
    if (request.signal.aborted) {
      throw request.signal.reason ?? new DOMException("The request was aborted.", "AbortError");
    }

    const payload = JSON.stringify({
      url: metadataUrl.href,
      method: request.method,
      headers: targetHeadersFrom(request),
    });
    const body = new TextEncoder().encode(payload);
    if (body.byteLength > MAX_REQUEST_BYTES) {
      throw new Error("CIMD fetch request exceeded its size limit.");
    }

    const timestamp = String(now());
    const nonce = createNonce();
    if (!/^\d{13}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
      throw new Error("CIMD fetch authentication values are invalid.");
    }
    const signature = await signBody(secret, body, timestamp, nonce);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([request.signal, timeoutSignal]);

    let response: Response;
    let envelopeBytes: Uint8Array;
    try {
      response = await fetcher(serviceUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cimd-key-id": KEY_ID,
          "x-cimd-timestamp": timestamp,
          "x-cimd-nonce": nonce,
          "x-cimd-signature": signature,
        },
        body: payload,
        redirect: "error",
        signal,
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error(`CIMD fetch service returned HTTP ${response.status}.`);
      }
      if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        await response.body?.cancel();
        throw new Error("CIMD fetch service returned an unsupported content type.");
      }
      envelopeBytes = await readCapped(response, MAX_ENVELOPE_BYTES);
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason ?? error;
      if (timeoutSignal.aborted) throw timeoutSignal.reason;
      throw error;
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(envelopeBytes),
      );
    } catch {
      throw new Error("CIMD fetch service returned invalid JSON.");
    }
    return responseFromEnvelope(envelope, request.method);
  };
}

// Direct Worker CIMD fetcher used when no external CIMD_FETCH_SERVICE_URL is
// configured. Refuses all redirects (301/302/303/307/308) while letting 304
// Not Modified through for ETag/If-None-Match revalidation.
export function createDirectCimdFetchClient(
  options: Pick<ClientOptions, "fetcher" | "timeoutMs"> = {},
): Fetcher {
  const fetcher = options.fetcher ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("CIMD fetch timeout must be a positive safe integer.");
  }

  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new Error("CIMD metadata requests must use GET or HEAD.");
    }
    const metadataUrl = new URL(request.url);
    assertMetadataUrl(metadataUrl);
    if (request.signal.aborted) {
      throw request.signal.reason ?? new DOMException("The request was aborted.", "AbortError");
    }

    const headers = new Headers();
    for (const [name, value] of Object.entries(targetHeadersFrom(request))) {
      headers.set(name, value);
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([request.signal, timeoutSignal]);

    let response: Response;
    try {
      response = await fetcher(metadataUrl.href, {
        method: request.method,
        headers,
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason ?? error;
      if (timeoutSignal.aborted) throw timeoutSignal.reason;
      throw error;
    }

    if (isRedirectResponse(response)) {
      await response.body?.cancel();
      throw new Error(`CIMD metadata fetch refused redirect (HTTP ${response.status}).`);
    }

    const responseHeaders = new Headers();
    for (const name of RESPONSE_HEADER_ALLOWLIST) {
      const value = response.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }

    if (request.method === "HEAD" || response.status === 204 || response.status === 205 || response.status === 304) {
      await response.body?.cancel();
      return new Response(null, { status: response.status, headers: responseHeaders });
    }

    const body = await readCapped(response, MAX_RESPONSE_BYTES);
    return new Response(body, { status: response.status, headers: responseHeaders });
  };
}

export function selectCimdFetcher(env: CimdFetchEnv, options: ClientOptions = {}): Fetcher {
  if (env.CIMD_FETCH_SERVICE_URL?.trim()) {
    return createCimdFetchClient(env, options);
  }
  return createDirectCimdFetchClient(options);
}
