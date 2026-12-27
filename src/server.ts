/**
 * The reference hub. What a member opens.
 *
 * Three things and nothing else: it serves the screen, it builds the screen's
 * script, and it carries the screen's calls to the engine under `/api`. The
 * screen is a browser page because the member's key is a passkey, and a
 * passkey lives in the browser's authenticator; the hub holds no key of the
 * member's and signs nothing on their behalf (clause 35).
 *
 * The calls are proxied rather than made across origins because the engine
 * sets no CORS headers, and should not: which origins may call an engine is
 * a deployment's decision and not the specification's.
 *
 * **The proxy carries the calls the screen makes and refuses everything
 * else.** A hub that forwarded whatever it was handed would put the engine's
 * whole surface behind a page anyone can open: the catalogue routes, another
 * household's export (clauses 43, 49), a settlement, a withdrawal of somebody
 * else's decided set. The reference engine authenticates nobody by design, so
 * the narrowing has to be here. Found by an adversarial pass on the day this
 * was written, before it was pointed at anything but a scratch engine.
 */
import { join } from "node:path";
import { referenceTokenHeader, requireReferenceToken } from "./reference-engine.js";

if (import.meta.main && !Bun.semver.satisfies(Bun.version, ">=1.4.5")) {
  throw new Error("Atarasy requires Bun 1.4.5 or newer.");
}

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
if (process.env.ATARASY_SYNTHETIC_REFERENCE !== "1") {
  throw new Error("This hub serves synthetic fixtures only. Set ATARASY_SYNTHETIC_REFERENCE=1 for a local run.");
}

function configuredEngine(): URL {
  try {
    return new URL(process.env.VALENCE_ENGINE_URL ?? "");
  } catch {
    throw new Error("Set VALENCE_ENGINE_URL to the engine's base URL.");
  }
}

const engine = configuredEngine();
if (
  !["localhost", "127.0.0.1"].includes(engine.hostname) || (engine.protocol !== "http:" && engine.protocol !== "https:") ||
  engine.username || engine.password || engine.search || engine.hash
) {
  throw new Error("VALENCE_ENGINE_URL must be a loopback HTTP or HTTPS URL without credentials, query or fragment.");
}
const referenceToken = requireReferenceToken(process.env.VALENCE_REFERENCE_TOKEN);
const enginePrefix = engine.pathname.replace(/\/+$/, "");
if (!/^(?:\/[A-Za-z0-9_.~-]+)*$/.test(enginePrefix)) {
  throw new Error("VALENCE_ENGINE_URL must use simple path segments in its base URL.");
}

/**
 * Clause 8. An engine lists offers per presenter and never a household's
 * union, so a hub asks each presenter it knows and unions the answers on the
 * person's side. In a deployment the presenters come from the registry (§17);
 * the reference is told them, because its registry entries point nowhere.
 */
const presenters = (process.env.VALENCE_PRESENTERS ?? "")
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean);
if (presenters.length === 0) {
  console.error("VALENCE_PRESENTERS must name at least one presenter to ask for offers, comma separated.");
  process.exit(1);
}

const here = import.meta.dir;
const built = await Bun.build({
  entrypoints: [join(here, "client", "app.ts")],
  target: "browser",
  minify: false,
});
if (!built.success) {
  for (const log of built.logs) console.error(log);
  process.exit(1);
}
const script = await built.outputs[0]!.text();
const page = await Bun.file(join(here, "client", "index.html")).text();

const responseHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};
const jsonHeaders = {
  ...responseHeaders,
  "content-type": "application/json; charset=utf-8",
  "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: jsonHeaders });
const utf8 = new TextDecoder("utf-8", { fatal: true });

function jsonObject(bytes: Uint8Array<ArrayBuffer>, disallowedText?: string): Record<string, unknown> | undefined {
  try {
    const source = utf8.decode(bytes);
    if (disallowedText && source.includes(disallowedText)) return;
    const value: unknown = JSON.parse(source);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // A malformed body has no object to forward.
  }
}

const maxRequestBytes = 1_048_576;
const maxResponseBytes = 8_388_608;
const maxTargetComponentLength = 8_192;
const maxInFlight = 32;
const responseChunkBytes = 65_536;
const deliveryTimeoutMs = 15_000;
let inFlight = 0;

function deliverJson(bytes: Uint8Array<ArrayBuffer>, status: number, signal: AbortSignal, release: () => void): Response {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeoutMs)]);
  const length = bytes.byteLength;
  let pending: Uint8Array<ArrayBuffer> | undefined = bytes;
  let offset = 0;
  let controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;

  function finish() {
    pending = undefined;
    deadline.removeEventListener("abort", abort);
    release();
  }

  function abort() {
    controller.error(deadline.reason);
    finish();
  }

  // A slow socket keeps its slot. Copy each chunk so a queued write cannot retain the whole validated body.
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(streamController) {
      controller = streamController;
      if (deadline.aborted) abort();
      else deadline.addEventListener("abort", abort, { once: true });
    },
    pull(streamController) {
      if (!pending) return;
      const end = Math.min(offset + responseChunkBytes, length);
      streamController.enqueue(pending.slice(offset, end));
      offset = end;
      if (offset === length) {
        streamController.close();
        finish();
      }
    },
    cancel: finish,
  }, { highWaterMark: 0 });
  return new Response(body, { status, headers: jsonHeaders });
}

class BodyLimitExceeded extends Error {}

async function boundedBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  signal.throwIfAborted();
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  // Keep memory proportional to the bytes received even if the stream yields tiny chunks.
  let bytes = new Uint8Array(0);
  let size = 0;
  let complete = false;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const nextSize = size + value.byteLength;
      if (nextSize > limit) throw new BodyLimitExceeded();
      if (nextSize > bytes.byteLength) {
        const grown = new Uint8Array(Math.min(limit, Math.max(nextSize, bytes.byteLength * 2)));
        grown.set(bytes.subarray(0, size));
        bytes = grown;
      }
      bytes.set(value, size);
      size = nextSize;
    }
    complete = true;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete && !signal.aborted) cancel();
    reader.releaseLock();
  }
  return bytes.subarray(0, size);
}

/**
 * §13.2, §16, question 55. The one name a member's key is registered under,
 * which is the name that key has.
 *
 * The engine keeps the first key registered for a name and refuses a later,
 * different one (clause 22), so a guessable name is a name somebody else can
 * take first. The mandate reference was `mandate-<household>` for part of
 * 2026-09-11, which let a stranger hold the key that confirms a named
 * household's offers.
 *
 * **The household's own name has to be derived too, and that took a second
 * adversarial round to see.** A mandate record is signed by the key registered
 * under the household's name (§16.1), not under the mandate's, so a hub that
 * derived only the mandate reference left its members unable to record any
 * protection at all: no ceiling, no co-signer, no cooling window and therefore
 * no way to take a decided set back. And whoever registered the household's
 * plain name first owned those protections instead. So what the person types
 * is a label this browser keeps, and the identifier a shop is given is the
 * credential's.
 */
// §13.2. The last character of a 43-character base64url digest carries four
// bits of digest and two that must be zero, so a name that decodes and does
// not encode back to itself is one no key has.
const MEMBER_NAME = /^key:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/**
 * The calls the screen makes. Anything else is not this hub's to carry.
 *
 * **Every line here is a route any browser that can open the page can reach on
 * the engine**, which authenticates nobody by design, so this list is the whole
 * of the boundary. Two are worth naming for what they give away. `GET /offers`
 * answers for whatever household is asked for, and the household is unguessable
 * only because this hub derives it from a credential. `DELETE .../decisions`
 * takes a decided set back, and the engine asks for no signature to do it
 * (§16.5): un-deciding removes a commitment rather than making one, which is
 * why the specification treats it as the person's alone, and nothing checks
 * that it is the person.
 *
 * **`POST .../settle` joined the list on 2026-09-12.** §6.5 makes the
 * household's signature over the settlement statement the application for a
 * physical box's consumed lines, and the signature has to reach the engine
 * somehow, so the screen posts it here. The cost is that whoever knows an
 * offer id can ask this engine to settle it: for a physical box with goods
 * used that is refused without a signature this hub cannot forge, and **for a
 * digital offer it is not**, since a digital settlement takes an empty body
 * and commits the ledger for what the person already signed at the decision.
 * What that costs is the timing rather than the amount, because the charge is
 * the decided set either way.
 *
 * **It is not the widest thing on this list, and a version of this comment
 * said it was.** The widest are the reads, and they were never named. `GET
 * .../statement` and `GET .../approval` hand any holder of an offer id the
 * household's identifier, every product, the giver's name and the carriage;
 * `GET /_node/mandates/{id}` hands the household's ceilings, cooling window
 * and co-signers to any holder of a mandate reference, which the screen tells
 * the member to give to every shop. `POST .../settle` on an offer that has
 * already settled **still answers an unsigned body with the whole settlement**,
 * which is the route's own idempotency for a presenter and is the same read
 * through a route that is carried; what the engine refuses since 2026-09-12 is
 * a signed body, which is a different problem. An earlier version of this
 * comment said the read had been corrected, which it had not. Reading a
 * statement is likewise a giver's channel into whether a recipient kept a
 * gift (clause 16, §7.2). **The narrowing
 * that removes all of it is one narrowing**, an engine that authenticates a
 * caller, which the reference does not do (`08` §3 of the concept documents
 * records this as the open half of clause 53). Naming only the write was the
 * comfortable half of the accounting.
 */
function carries(method: string, path: string): boolean {
  const parts = path.slice(1).split("/");
  // Valence decodes household and mandate references, but uses offer IDs verbatim.
  const referenceIndex = parts[0] === "households" ? 1 : parts[0] === "_node" ? 2 : -1;
  if (parts.some((part, index) => index === referenceIndex
    ? !/^(?:[A-Za-z0-9_.~:-]|%3a)+$/i.test(part)
    : !/^[A-Za-z0-9_.~-]+$/.test(part))) return false;
  if (method === "POST" && parts.length === 1 && parts[0] === "_identities") return true;
  if (method === "GET" && parts.length === 1 && parts[0] === "offers") return true;
  if (method === "GET" && parts.length === 3 && parts[0] === "offers" && parts[2] === "approval") return true;
  if (method === "POST" && parts.length === 3 && parts[0] === "offers" && parts[2] === "decisions") return true;
  // §16.5. Taking a decided set back inside its cooling window.
  if (method === "DELETE" && parts.length === 3 && parts[0] === "offers" && parts[2] === "decisions") return true;
  // §6.5. The settlement statement a household signs before a physical box
  // with goods used is charged, and the settle that carries the signature.
  // Both are the person's own act on their own device, which is what makes
  // the consumed lines an application rather than a third party's record.
  if (method === "GET" && parts.length === 3 && parts[0] === "offers" && parts[2] === "statement") return true;
  if (method === "POST" && parts.length === 3 && parts[0] === "offers" && parts[2] === "settle") return true;
  // §6.5. What a settlement came to, for the household that signed it.
  //
  // **It adds no exposure, which is why it is here and why that had to be
  // checked rather than assumed.** `POST .../settle` with an empty body is
  // already carried and already returns the whole settlement record for an
  // offer that has settled, `confirmation` included, to whoever holds the id.
  // This is the same bytes through a verb that does not also attempt a write.
  //
  // **What it buys the member is the one thing the statement screen could not
  // do.** A household signs, the engine settles, the answer is lost. Signing
  // again answers `already_settled`, the row is `settled` so it is on no list,
  // and until 2026-09-12 there was no screen anywhere that could say what had
  // been charged: the member was charged and every sentence available to them
  // said otherwise or said nothing. Measured by a refutation pass that night.
  if (method === "GET" && parts.length === 3 && parts[0] === "offers" && parts[2] === "settlement") return true;
  // §6.6, question 70. The household's receipt of what a merchant has appended to a
  // signed settlement: the original, each correction and the net. It adds no exposure
  // beyond `.../settlement` above, for the same reason: it is a read of what the
  // settlement already carries, through a route that writes nothing.
  if (method === "GET" && parts.length === 3 && parts[0] === "offers" && parts[2] === "corrections") return true;
  // §16. The protections a person sets for themselves, and reads back.
  if (method === "POST" && parts.length === 2 && parts[0] === "_node" && parts[1] === "mandates") return true;
  if (method === "GET" && parts.length === 3 && parts[0] === "_node" && parts[1] === "mandates") return true;
  // §14.3. A member's own "Leave this host": what would block it, and the
  // deletion itself. The engine verifies the deletion signature. The read
  // only belongs on the synthetic reference path until the engine authorises it.
  if (method === "GET" && parts.length === 3 && parts[0] === "households" && parts[2] === "leave") return true;
  if (method === "POST" && parts.length === 3 && parts[0] === "households" && parts[2] === "leave") return true;
  // Clause 43. Offered before deleting, so a member can keep a copy of what
  // this host held. Only the signed `POST`: the export carries the household's
  // notes (clause 27), permissions and recovery log, which no other read here
  // does, and the unsigned `GET` would hand them to anyone who knew the
  // household's identifier. Merchants know it.
  if (method === "POST" && parts.length === 3 && parts[0] === "households" && parts[2] === "export") return true;
  return false;
}

export async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  // A loopback listener can still receive browser requests made from another origin.
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const host = request.headers.get("host")?.toLowerCase();
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  const validHost = host === undefined || host === url.host || (!url.port && host === `${url.host}:${defaultPort}`);
  if (
    !loopbackHosts.has(url.hostname) || !validHost ||
    (origin !== null && origin !== url.origin) || (site !== null && site !== "same-origin" && site !== "none") ||
    ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "via"].some(name => request.headers.has(name))
  ) {
    return json({ error: "local_reference_only" }, 403);
  }
  if (request.method === "GET" || request.method === "HEAD") {
    const read = request.method === "GET";
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(read ? page : null, { headers: {
        ...responseHeaders,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      } });
    }
    if (url.pathname === "/app.js") {
      return new Response(read ? script : null, { headers: { ...responseHeaders, "content-type": "text/javascript; charset=utf-8" } });
    }
    if (url.pathname === "/favicon.ico") return new Response(null, { status: 204, headers: responseHeaders });
    if (url.pathname === "/config") return json(read ? { presenters } : undefined);
  }

  if (!url.pathname.startsWith("/api/")) return json({ error: "not_found", message: "no such page" }, 404);
  const path = url.pathname.slice(4);
  if (path.length > maxTargetComponentLength) return json({ error: "path_too_large" }, 414);
  if (!carries(request.method, path)) {
    return json({ error: "not_carried", message: "this hub carries the screen's own calls and no others" }, 404);
  }
  if (url.search.length > maxTargetComponentLength) return json({ error: "query_too_large" }, 414);
  let search = "";
  if (path === "/offers") {
    const query = url.searchParams;
    const household = query.get("household");
    const presenter = query.get("presenter");
    if (query.size !== 2 || !household || !presenter) return json({ error: "invalid_query" }, 400);
    search = new URLSearchParams({ household, presenter }).toString();
  } else if (url.search) {
    return json({ error: "invalid_query" }, 400);
  }
  if (inFlight >= maxInFlight) return json({ error: "hub_busy" }, 503);

  inFlight++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    inFlight--;
  };
  let sending = false;
  try {
    return await carry(request, path, search, (bytes, status) => {
      const response = deliverJson(bytes, status, request.signal, release);
      sending = true;
      return response;
    });
  } finally {
    if (!sending) release();
  }
}

async function carry(
  request: Request,
  path: string,
  search: string,
  deliver: (bytes: Uint8Array<ArrayBuffer>, status: number) => Response,
): Promise<Response> {
  const timeout = AbortSignal.timeout(15_000);
  const signal = AbortSignal.any([request.signal, timeout]);
  let body: Uint8Array<ArrayBuffer> | string | undefined;
  if (request.method !== "GET") {
    try {
      body = await boundedBody(request.body, maxRequestBytes, signal);
    } catch (error) {
      if (error instanceof BodyLimitExceeded) return json({ error: "body_too_large" }, 413);
      if (timeout.aborted) return json({ error: "request_timeout" }, 408);
      return json({ error: "malformed", message: "could not read the request body" }, 400);
    }
  }

  if (path === "/_identities") {
    const raw = body instanceof Uint8Array ? jsonObject(body) : undefined;
    if (!raw) {
      return json({ error: "malformed", message: "an identity is a JSON object" }, 400);
    }
    if (typeof raw.key !== "string" || !MEMBER_NAME.test(raw.key)) {
      return json({ error: "not_this_name", message: "this hub registers a key under a name it issued" }, 400);
    }
    if (typeof raw.public_key !== "string") {
      return json({ error: "malformed", message: "public_key must be a PEM" }, 400);
    }
    // Attestation belongs to an identity root. An open registration cannot set it.
    body = JSON.stringify({ key: raw.key, public_key: raw.public_key, attested: false });
  }

  const target = new URL(engine);
  target.pathname = enginePrefix + path;
  target.search = search;
  const headers = new Headers({ "user-agent": "atarasy/0.0.0", accept: "application/json" });
  headers.set(referenceTokenHeader, referenceToken);
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  if (typeof body === "string") headers.set("content-type", "application/json");

  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body,
      redirect: "error",
      signal,
    });
    if (upstream.status === 204 || upstream.status === 205) {
      return new Response(null, { status: upstream.status, headers: responseHeaders });
    }
    const mime = upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mime !== "application/json") {
      void upstream.body?.cancel().catch(() => {});
      return json({ error: "engine_response_unknown" }, 502);
    }
    const bytes = await boundedBody(upstream.body, maxResponseBytes, signal);
    if (!jsonObject(bytes, referenceToken)) return json({ error: "engine_response_unknown" }, 502);
    return deliver(bytes, upstream.status);
  } catch {
    // The engine might already have applied a write before the connection failed.
    return json({ error: request.method === "GET" ? "engine_unreachable" : "engine_response_unknown", message: "the engine did not answer" }, 502);
  }
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8790);
  const hostname = process.env.ATARASY_LISTEN_HOST ?? "127.0.0.1";
  if (hostname !== "127.0.0.1" && hostname !== "::1") {
    throw new Error("ATARASY_LISTEN_HOST must be 127.0.0.1 or ::1.");
  }
  Bun.serve({ hostname, port, fetch: handle, maxRequestBodySize: maxRequestBytes, idleTimeout: 20 });
  console.log(`atarasy listening on port ${port}, asking the configured engine for offers`);
}
