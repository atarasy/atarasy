import { expect, test } from "bun:test";
import { memberWebEntry } from "../src/member-web-entry.js";

const origin = "https://members.example";
const assets = { html: "<style>body { color: black; }</style>", script: "export {};" };
const ingress = { "x-vercel-forwarded-for": "192.0.2.1" };

test("serves only the two hosted assets with private caching and document protections", async () => {
  const handler = memberWebEntry({ fetch() { throw new Error("unexpected API call"); } }, origin, assets, () => true);
  const html = await handler.fetch(new Request(origin + "/member-web/", { headers: ingress }));
  expect(html.status).toBe(200);
  expect(await html.text()).toBe(assets.html);
  expect(html.headers.get("cache-control")).toBe("no-store");
  expect(html.headers.get("x-content-type-options")).toBe("nosniff");
  expect(html.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(html.headers.get("content-security-policy")).toContain("style-src 'sha256-");
  expect(html.headers.get("content-security-policy")).toContain(`script-src ${origin}/member-web/app.js`);
  const js = await handler.fetch(new Request(origin + "/member-web/app.js", { headers: ingress, method: "HEAD" }));
  expect(js.status).toBe(200);
  expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(await js.text()).toBe("");
  const unknown = await handler.fetch(new Request(origin + "/member-web/source.js", { headers: ingress }));
  expect(unknown.status).toBe(404);
  const method = await handler.fetch(new Request(origin + "/member-web/", { headers: ingress, method: "POST" }));
  expect(method.status).toBe(405);
  expect(method.headers.get("allow")).toBe("GET, HEAD");
  expect((await handler.fetch(new Request("https://alias.example/member-web/", { headers: ingress }))).status).toBe(403);
  expect((await handler.fetch(new Request(origin + "/member-web/"))).status).toBe(503);
});

test("hands the original authenticated requests and responses to the configured Valence handler", async () => {
  const request = new Request(origin + "/member/operations/fixture/outcome", {
    headers: { ...ingress, authorization: "Bearer synthetic-fixture" },
  });
  const response = Response.json({ fixture: true }, { status: 404, headers: { "cache-control": "no-store" } });
  const handler = memberWebEntry({ fetch(received) {
    expect(received).toBe(request);
    return response;
  } }, origin, assets, () => false);
  expect(await handler.fetch(request)).toBe(response);
  expect((await handler.fetch(new Request(origin + "/member-web/", { headers: ingress }))).status).toBe(503);
});
