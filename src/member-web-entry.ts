import { createHash } from "node:crypto";
import { isIP } from "node:net";

type Handler = { fetch(request: Request): Response | Promise<Response> };
type Assets = { html: string; script: string };

export function memberWebEntry(upstream: Handler, origin: string, assets: Assets, supportedRuntime: () => boolean): Handler {
  const inlineStyles = assets.html.match(/<style>([\s\S]*?)<\/style>/g);
  if (new URL(origin).origin !== origin || !origin.startsWith("https://") || inlineStyles?.length !== 1) {
    throw new Error("Invalid hosted member Web assets or origin");
  }
  const style = inlineStyles[0]!.slice("<style>".length, -"</style>".length).replace(/\r\n?/g, "\n");
  const hash = createHash("sha256").update(style).digest("base64");
  const framePolicy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const documentPolicy = `${framePolicy}; script-src ${origin}/member-web/app.js; style-src 'sha256-${hash}'; connect-src 'self'`;
  const headers = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
  };
  const empty = (status: number, extra = {}) => new Response(null, {
    status, headers: { ...headers, "content-security-policy": framePolicy, ...extra },
  });
  return {
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/member-web" && !url.pathname.startsWith("/member-web/")) return upstream.fetch(request);
      if (url.origin !== origin) return empty(403);
      if (!supportedRuntime() || !isIP(request.headers.get("x-vercel-forwarded-for") ?? "")) return empty(503);
      const page = url.pathname === "/member-web/";
      if (!page && url.pathname !== "/member-web/app.js") return empty(404);
      if (request.method !== "GET" && request.method !== "HEAD") return empty(405, { allow: "GET, HEAD" });
      const body = page ? assets.html : assets.script;
      return new Response(request.method === "HEAD" ? null : body, {
        status: 200,
        headers: {
          ...headers,
          "content-type": page ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
          "content-security-policy": page ? documentPolicy : framePolicy,
        },
      });
    },
  };
}
