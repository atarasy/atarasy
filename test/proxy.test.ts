import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { referenceTokenHeader } from "../src/reference-engine.js";

let handle: typeof import("../src/server.js").handle;
const fixtureToken = randomBytes(32).toString("hex");
const originalToken = process.env.VALENCE_REFERENCE_TOKEN;
const originalReference = process.env.ATARASY_SYNTHETIC_REFERENCE;
const originalEngine = process.env.VALENCE_ENGINE_URL;
const originalPresenters = process.env.VALENCE_PRESENTERS;

beforeAll(async () => {
  process.env.VALENCE_REFERENCE_TOKEN = fixtureToken;
  process.env.ATARASY_SYNTHETIC_REFERENCE = "1";
  process.env.VALENCE_ENGINE_URL = "http://127.0.0.1:8787/valence";
  process.env.VALENCE_PRESENTERS = "merchant";
  ({ handle } = await import("../src/server.js"));
});

afterAll(() => {
  if (originalToken === undefined) delete process.env.VALENCE_REFERENCE_TOKEN;
  else process.env.VALENCE_REFERENCE_TOKEN = originalToken;
  if (originalReference === undefined) delete process.env.ATARASY_SYNTHETIC_REFERENCE;
  else process.env.ATARASY_SYNTHETIC_REFERENCE = originalReference;
  if (originalEngine === undefined) delete process.env.VALENCE_ENGINE_URL;
  else process.env.VALENCE_ENGINE_URL = originalEngine;
  if (originalPresenters === undefined) delete process.env.VALENCE_PRESENTERS;
  else process.env.VALENCE_PRESENTERS = originalPresenters;
});

test("renders the hub with a document policy and serves the app script", async () => {
  const page = await handle(new Request("http://localhost:8790/"));
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(await page.text()).toContain('src="/app.js"');
  const script = await handle(new Request("http://localhost:8790/app.js"));
  expect(script.headers.get("x-content-type-options")).toBe("nosniff");
  const source = await script.text();
  expect(source.length).toBeGreaterThan(0);
  expect(source.includes(fixtureToken)).toBe(false);
  const config = await handle(new Request("http://localhost:8790/config"));
  expect(await config.json()).toEqual({ presenters: ["merchant"] });
});

test("rejects public, forwarded and cross-origin requests before contacting the engine", async () => {
  const local = "http://localhost:8790/api/offers";
  const requests = [
    new Request("https://hub.example.test/api/offers"),
    new Request(local, { headers: { host: "hub.example.test" } }),
    new Request(local, { headers: { origin: "http://localhost:8791" } }),
    new Request(local, { headers: { "sec-fetch-site": "cross-site" } }),
    new Request(local, { headers: { forwarded: "for=192.0.2.1" } }),
    new Request(local, { headers: { "x-forwarded-host": "hub.example.test" } }),
  ];
  const mockFetch = spyOn(globalThis, "fetch");
  try {
    for (const request of requests) {
      const rejected = await handle(request);
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toEqual({ error: "local_reference_only" });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  } finally {
    mockFetch.mockRestore();
  }
});

test("carries an ordinary offer query as a private JSON response", async () => {
  const upstream = Object.assign(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    expect(String(url)).toBe("http://127.0.0.1:8787/valence/offers?household=key%3Amember&presenter=sample+merchant");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get(referenceTokenHeader) === fixtureToken).toBe(true);
    return Response.json({ offers: [] }, { headers: { [referenceTokenHeader]: fixtureToken } });
  }, { preconnect: globalThis.fetch.preconnect });
  const mockFetch = spyOn(globalThis, "fetch").mockImplementation(upstream);
  try {
    const result = await handle(new Request("http://localhost:8790/api/offers?presenter=sample%20merchant&household=key%3Amember", {
      headers: { host: "localhost:8790", origin: "http://localhost:8790", "sec-fetch-site": "same-origin", [referenceTokenHeader]: "browser-fixture" },
    }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("content-type")).toContain("application/json");
    expect(result.headers.has(referenceTokenHeader)).toBe(false);
    expect(result.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'; frame-ancestors 'none'");
    expect(await result.json()).toEqual({ offers: [] });
  } finally {
    mockFetch.mockRestore();
  }
});

test("requires one household and one presenter for the offer list and rejects queries on other calls", async () => {
  const fetchMock = spyOn(globalThis, "fetch");
  try {
    for (const path of [
      "/offers",
      "/offers?presenter=merchant",
      "/offers?household=&presenter=merchant",
      "/offers?household=member&presenter=merchant&presenter=another",
      "/offers?household=member&filter=fixture",
      "/offers/order-1/approval?filter=fixture",
    ]) {
      const response = await handle(new Request(`http://localhost:8790/api${path}`));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_query" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});

test("preserves the encoded colon in a household or mandate path", async () => {
  const paths = ["/households/key%3Afixture/leave", "/_node/mandates/key%3Afixture.sample"];
  const urls: string[] = [];
  const upstream = Object.assign(async (url: Parameters<typeof fetch>[0]) => {
    urls.push(String(url));
    return Response.json({});
  }, { preconnect: globalThis.fetch.preconnect });
  const mockFetch = spyOn(globalThis, "fetch").mockImplementation(upstream);
  try {
    for (const path of paths) {
      const response = await handle(new Request(`http://localhost:8790/api${path}`));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
    }
    const offer = await handle(new Request("http://localhost:8790/api/offers/key%3Afixture/approval"));
    expect(offer.status).toBe(404);
    expect(urls).toEqual(paths.map(path => `http://127.0.0.1:8787/valence${path}`));
  } finally {
    mockFetch.mockRestore();
  }
});

test("preserves uncertainty when the upstream fails during a write", async () => {
  const upstream = Object.assign(async () => {
    throw new Error("connection closed");
  }, { preconnect: globalThis.fetch.preconnect });
  const mockFetch = spyOn(globalThis, "fetch").mockImplementation(upstream);
  try {
    const result = await handle(new Request("http://localhost:8790/api/offers/order-1/decisions", {
      method: "POST",
      body: "{}",
    }));
    expect(result.status).toBe(502);
    expect(await result.json()).toMatchObject({ error: "engine_response_unknown" });
  } finally {
    mockFetch.mockRestore();
  }
});

test("does not forward non-JSON bytes or non-object responses under the hub origin", async () => {
  const fixtures: [body: BodyInit, mime: string][] = [
    ["<p>Fixture document</p>", "text/html"],
    ["<p>Fixture document</p>", "application/json"],
    ["null", "application/json"],
    ["[]", "application/json"],
    [JSON.stringify({ fixture: fixtureToken }), "application/json"],
    [new Uint8Array([123, 34, 97, 34, 58, 34, 195, 34, 125]), "application/json"],
  ];
  const responses = fixtures.map(([body, mime]) => new Response(body, { headers: { "content-type": mime } }));
  const upstream = Object.assign(async () => responses.shift()!, { preconnect: globalThis.fetch.preconnect });
  const mockFetch = spyOn(globalThis, "fetch").mockImplementation(upstream);
  try {
    for (const _ of fixtures) {
      const result = await handle(new Request("http://localhost:8790/api/offers/order-1/decisions", { method: "POST", body: "{}" }));
      expect(result.status).toBe(502);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await result.json()).toEqual({ error: "engine_response_unknown" });
    }
  } finally {
    mockFetch.mockRestore();
  }
});

test("cancels an unfinished upload if its caller leaves", async () => {
  let cancelled = false;
  const client = new AbortController();
  const stream = new ReadableStream<Uint8Array>({
    cancel() { cancelled = true; },
  });
  const response = handle(new Request("http://localhost:8790/api/offers/order-1/decisions", {
    method: "POST",
    body: stream,
    signal: client.signal,
  }));
  client.abort();

  expect((await response).status).toBe(400);
  expect(cancelled).toBe(true);
});

test("rejects an oversized upload before contacting Valence", async () => {
  const fetchMock = spyOn(globalThis, "fetch");
  try {
    const response = await handle(new Request("http://localhost:8790/api/offers/order-1/decisions", {
      method: "POST",
      body: new Uint8Array(1_048_577),
    }));
    expect(response.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});

test("limits the proxy path and query before contacting Valence", async () => {
  const fetchMock = spyOn(globalThis, "fetch");
  try {
    const longest = "a".repeat(8_192);
    const path = await handle(new Request(`http://localhost:8790/api/offers/${longest}/approval`));
    expect(path.status).toBe(414);
    expect(await path.json()).toEqual({ error: "path_too_large" });
    const query = await handle(new Request(`http://localhost:8790/api/offers?presenter=${longest}`));
    expect(query.status).toBe(414);
    expect(await query.json()).toEqual({ error: "query_too_large" });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});

test("reassembles streamed JSON without exposing unused buffer bytes", async () => {
  const payload = JSON.stringify({ offers: ["Proposé", "商品"] });
  const input = new TextEncoder().encode(payload);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(input.subarray(offset, offset + 1));
      offset++;
      if (offset === input.length) controller.close();
    },
  });
  const upstream = Object.assign(async () => new Response(body, {
    headers: { "content-type": "application/json" },
  }), { preconnect: globalThis.fetch.preconnect });
  const mockFetch = spyOn(globalThis, "fetch").mockImplementation(upstream);
  try {
    const response = await handle(new Request("http://localhost:8790/api/offers?household=member&presenter=merchant"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(payload);
  } finally {
    mockFetch.mockRestore();
  }
});

test("keeps proxy slots through delivery and releases them after completion, cancellation or disconnect", async () => {
  const gate = Promise.withResolvers<void>();
  const upstream = Object.assign(async () => {
    await gate.promise;
    return Response.json({ offers: [] });
  }, { preconnect: globalThis.fetch.preconnect });
  const mockFetch = spyOn(globalThis, "fetch").mockImplementation(upstream);
  const read = (signal?: AbortSignal) => handle(new Request("http://localhost:8790/api/offers?household=member&presenter=merchant", { signal }));
  const client = new AbortController();
  const pending = [read(client.signal), ...Array.from({ length: 31 }, () => read())];
  try {
    const busy = await read();
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ error: "hub_busy" });
    expect(mockFetch).toHaveBeenCalledTimes(32);
    gate.resolve();
    const [disconnected, cancelled, ...completed] = await Promise.all(pending);
    expect((await read()).status).toBe(503);
    expect(mockFetch).toHaveBeenCalledTimes(32);

    client.abort();
    await expect(disconnected!.text()).rejects.toThrow();
    await cancelled!.body!.cancel();
    await Promise.all(completed.map(response => response.text()));
    const admitted = await read();
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toEqual({ offers: [] });
  } finally {
    gate.resolve();
    const responses = await Promise.allSettled(pending);
    await Promise.allSettled(responses.flatMap(result =>
      result.status === "fulfilled" && !result.value.bodyUsed && result.value.body ? [result.value.body.cancel()] : []));
    mockFetch.mockRestore();
  }
});
