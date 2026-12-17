import { describe, expect, it } from "vitest";
import {
  createCimdFetchClient,
  createDirectCimdFetchClient,
  selectCimdFetcher,
  type CimdFetchEnv,
} from "./cimd-fetch";

const secret = "test-worker-secret-with-at-least-32-bytes";
const serviceUrl = "https://cimd-service.example/v1/cimd/fetch";
const env: CimdFetchEnv = {
  CIMD_FETCH_SERVICE_URL: serviceUrl,
  CIMD_FETCH_HMAC_SECRET: secret,
};
const fixedNow = 1_800_000_000_000;
const fixedNonce = "test_nonce_000000000001";

function serviceResponse(envelope: unknown, status = 200): Response {
  return new Response(JSON.stringify(envelope), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function envelope({
  status = 200,
  headers = {},
  body = btoa('{"client_id":"https://metadata.example.test/client.json"}'),
}: {
  status?: number;
  headers?: Record<string, string>;
  body?: string | null;
} = {}) {
  return { status, headers, body };
}

function deterministicOptions(fetcher: typeof fetch) {
  return {
    fetcher,
    now: () => fixedNow,
    createNonce: () => fixedNonce,
  };
}

describe("external CIMD fetch client", () => {
  it("uses the service's v1 HMAC canonical format and never sends target credentials", async () => {
    let serviceInput: RequestInfo | URL | undefined;
    let serviceInit: RequestInit | undefined;
    const fetcher: typeof fetch = async (input, init) => {
      serviceInput = input;
      serviceInit = init;
      return serviceResponse(envelope({
        headers: { "content-type": "application/json", etag: '"fresh"' },
      }));
    };
    const client = createCimdFetchClient(env, deterministicOptions(fetcher));

    await client("https://metadata.example.test/client.json");

    expect(String(serviceInput)).toBe(serviceUrl);
    expect(serviceInit?.method).toBe("POST");
    expect(serviceInit?.redirect).toBe("error");
    expect(serviceInit?.body).toBe(
      '{"url":"https://metadata.example.test/client.json","method":"GET","headers":{}}',
    );
    const headers = new Headers(serviceInit?.headers);
    expect(headers.get("x-cimd-key-id")).toBe("local-worker");
    expect(headers.get("x-cimd-timestamp")).toBe(String(fixedNow));
    expect(headers.get("x-cimd-nonce")).toBe(fixedNonce);
    expect(headers.get("x-cimd-signature")).toBe(
      "df496cc185f4427853d85587ef547401925eeaf21f159bf02d44abc5243ecd06",
    );
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("cookie")).toBe(false);
  });

  it("forwards only allowlisted conditional headers", async () => {
    let targetHeaders: Record<string, string> | undefined;
    const client = createCimdFetchClient(env, deterministicOptions(async (_input, init) => {
      targetHeaders = JSON.parse(String(init?.body)).headers;
      return serviceResponse(envelope());
    }));
    const request = new Request("https://metadata.example.test/client.json", {
      headers: {
        "If-None-Match": '"cached"',
        "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
        Authorization: "do-not-forward",
        Cookie: "session=do-not-forward",
        "X-Unlisted": "do-not-forward",
      },
    });

    await client(request);

    expect(targetHeaders).toEqual({
      "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT",
      "if-none-match": '"cached"',
    });
  });

  it("reconstructs 304 and preserves only allowed response headers", async () => {
    const client = createCimdFetchClient(env, deterministicOptions(async () =>
      serviceResponse(envelope({
        status: 304,
        headers: { etag: '"cached"', "cache-control": "max-age=60" },
        body: null,
      })),
    ));

    const response = await client("https://metadata.example.test/client.json");

    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"cached"');
    expect(response.headers.get("cache-control")).toBe("max-age=60");
  });

  it.each([
    ["extra envelope field", { ...envelope(), error: "unexpected" }],
    ["redirect status", envelope({ status: 302, headers: { location: "https://elsewhere.test" } })],
    ["unapproved header", envelope({ headers: { "set-cookie": "session=secret" } })],
    ["invalid body encoding", envelope({ body: "not base64!" })],
  ])("rejects an invalid service envelope (%s)", async (_label, payload) => {
    const client = createCimdFetchClient(env, deterministicOptions(async () =>
      serviceResponse(payload),
    ));
    await expect(client("https://metadata.example.test/client.json")).rejects.toThrow();
  });

  it("fails closed when the service configuration is missing or invalid", async () => {
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls += 1;
      return serviceResponse(envelope());
    };
    const options = deterministicOptions(fetcher);

    await expect(createCimdFetchClient({}, options)("https://metadata.example.test/client.json"))
      .rejects.toThrow(/CIMD_FETCH_SERVICE_URL/);
    await expect(createCimdFetchClient(
      { CIMD_FETCH_SERVICE_URL: serviceUrl },
      options,
    )("https://metadata.example.test/client.json")).rejects.toThrow(/CIMD_FETCH_HMAC_SECRET/);
    await expect(createCimdFetchClient({
      ...env,
      CIMD_FETCH_SERVICE_URL: "http://cimd-service.example/v1/cimd/fetch",
    }, options)("https://metadata.example.test/client.json")).rejects.toThrow(/HTTPS URL/);
    expect(calls).toBe(0);
  });

  it("rejects service errors without attempting a direct metadata fetch", async () => {
    let serviceInput: RequestInfo | URL | undefined;
    const client = createCimdFetchClient(env, deterministicOptions(async (input) => {
      serviceInput = input;
      return serviceResponse({ error: "upstream_fetch_failed" }, 502);
    }));

    await expect(client("https://metadata.example.test/client.json")).rejects.toThrow(/HTTP 502/);
    expect(String(serviceInput)).toBe(serviceUrl);
  });

  it("propagates the caller abort signal to the service request", async () => {
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const client = createCimdFetchClient(env, deterministicOptions((_input, init) =>
      new Promise((_resolve, reject) => {
        markStarted();
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
    ));

    const pending = client("https://metadata.example.test/client.json", { signal: controller.signal });
    await started;
    controller.abort(new Error("caller cancelled"));
    await expect(pending).rejects.toThrow("caller cancelled");
  });

  it("times out the external service request", async () => {
    const client = createCimdFetchClient(env, {
      ...deterministicOptions((_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })),
      timeoutMs: 5,
    });

    await expect(client("https://metadata.example.test/client.json")).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });
});

describe("direct Worker CIMD fetch client", () => {
  it.each([301, 302, 303, 307, 308])(
    "refuses HTTP %i redirects without following them",
    async (status) => {
      let seenRedirect: string | undefined;
      const client = createDirectCimdFetchClient({
        fetcher: async (_input, init) => {
          seenRedirect = init?.redirect;
          return new Response(null, {
            status,
            headers: { location: "https://evil.example/client.json" },
          });
        },
      });

      await expect(client("https://metadata.example.test/client.json"))
        .rejects.toThrow(`refused redirect (HTTP ${status})`);
      expect(seenRedirect).toBe("manual");
    },
  );

  it("refuses responses flagged as redirected", async () => {
    const redirectedResponse = Object.create(Response.prototype, {
      status: { value: 200 },
      type: { value: "default" },
      redirected: { value: true },
      headers: { value: new Headers({ "content-type": "application/json" }) },
      body: { value: null },
    }) as Response;

    const client = createDirectCimdFetchClient({
      fetcher: async () => redirectedResponse,
    });

    await expect(client("https://metadata.example.test/client.json"))
      .rejects.toThrow(/refused redirect/);
  });

  it("lets 304 Not Modified through and forwards conditional headers", async () => {
    let forwardedHeaders: Headers | undefined;
    const client = createDirectCimdFetchClient({
      fetcher: async (_input, init) => {
        forwardedHeaders = new Headers(init?.headers);
        return new Response(null, {
          status: 304,
          headers: {
            etag: '"v2"',
            "cache-control": "max-age=120",
            "set-cookie": "should-not-pass=1",
          },
        });
      },
    });

    const response = await client("https://metadata.example.test/client.json", {
      headers: {
        Accept: "application/json",
        "If-None-Match": '"v1"',
        "If-Modified-Since": "Wed, 21 Oct 2015 07:28:00 GMT",
        Authorization: "Bearer secret",
        Cookie: "session=secret",
      },
    });

    expect(forwardedHeaders?.get("if-none-match")).toBe('"v1"');
    expect(forwardedHeaders?.get("if-modified-since")).toBe("Wed, 21 Oct 2015 07:28:00 GMT");
    expect(forwardedHeaders?.has("authorization")).toBe(false);
    expect(forwardedHeaders?.has("cookie")).toBe(false);
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"v2"');
    expect(response.headers.get("cache-control")).toBe("max-age=120");
    expect(response.headers.has("set-cookie")).toBe(false);
  });

  it.each([
    "http://metadata.example.test/client.json",
    "https://user:pass@metadata.example.test/client.json",
    "https://metadata.example.test:8443/client.json",
    "https://metadata.example.test/client.json#frag",
    "https://127.0.0.1/client.json",
    "https://localhost/client.json",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/client.json",
  ])("rejects unsafe metadata URL %s", async (badUrl) => {
    let calls = 0;
    const client = createDirectCimdFetchClient({
      fetcher: async () => {
        calls += 1;
        return new Response("{}");
      },
    });
    await expect(client(badUrl)).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it("selectCimdFetcher uses direct fetch when CIMD_FETCH_SERVICE_URL is unset", async () => {
    let calledUrl = "";
    const fetcher = selectCimdFetcher({}, {
      fetcher: async (input) => {
        calledUrl = String(input);
        return new Response('{"client_id":"https://metadata.example.test/client.json"}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const res = await fetcher("https://metadata.example.test/client.json");
    expect(res.status).toBe(200);
    expect(calledUrl).toBe("https://metadata.example.test/client.json");
  });

  it("selectCimdFetcher uses the external service when CIMD_FETCH_SERVICE_URL is configured", async () => {
    let calledUrl = "";
    const fetcher = selectCimdFetcher(env, {
      fetcher: async (input) => {
        calledUrl = String(input);
        return serviceResponse(envelope());
      },
      now: () => fixedNow,
      createNonce: () => fixedNonce,
    });
    const res = await fetcher("https://metadata.example.test/client.json");
    expect(res.status).toBe(200);
    expect(calledUrl).toBe(serviceUrl);
  });
});
