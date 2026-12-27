import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { MemberWebClient } from "../src/client/member-api.js";

const household = "key:" + "A".repeat(43);
const token = "amr1_" + "A".repeat(43);
const id = "a7128594-324e-4c77-9e4a-76baecc3124a";
const expiresAt = Date.now() + 60_000;
const flow = {
  id,
  expiresAt,
  publicKey: {
    challenge: "A".repeat(43), rpId: "members.example", timeout: 1000,
    userVerification: "required", allowCredentials: [],
  },
};

class FixtureCredential {
  static parseCreationOptionsFromJSON() {}
  static parseRequestOptionsFromJSON() {}
  toJSON() { return { id: "fixture" }; }
}

const scopes = new Map<string, PropertyDescriptor | undefined>();
let prompts = 0;
function binding(name: string, value: unknown) {
  scopes.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

beforeEach(() => {
  const instance = { isSecureContext: true, get top() { return instance; } };
  prompts = 0;
  binding("window", instance);
  binding("location", { hostname: "members.example" });
  binding("navigator", { credentials: { get: async () => { prompts++; return new FixtureCredential(); } } });
  binding("PublicKeyCredential", FixtureCredential);
});

afterEach(() => {
  for (const [name, old] of scopes) {
    if (old) Object.defineProperty(globalThis, name, old);
    else Reflect.deleteProperty(globalThis, name);
  }
  scopes.clear();
});

function wire(other: (path: string) => Response | Promise<Response>) {
  const paths: string[] = [];
  const handler: typeof globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    const path = String(url);
    paths.push(path);
    expect(options?.mode).toBe("same-origin");
    expect(options?.credentials).toBe("omit");
    expect(options?.redirect).toBe("error");
    expect(options?.cache).toBe("no-store");
    const expectedAuthorization = path === "/auth/session" || path === "/auth/logout" || path.startsWith("/offers?") || path.startsWith("/member/operations/history/")
      ? `Bearer ${token}` : null;
    expect(new Headers(options?.headers).get("authorization") === expectedAuthorization).toBe(true);
    if (path === "/auth/login/verify") return Response.json({ id, token, expiresAt });
    if (path === "/auth/session") return Response.json({ id, household, presenters: ["merchant"], expiresAt });
    return other(path);
  }, { preconnect: globalThis.fetch.preconnect });
  return { paths, fetchMock: spyOn(globalThis, "fetch").mockImplementation(handler) };
}

test("a hosted sign-in refuses a different relying party before prompting", async () => {
  const { paths, fetchMock } = wire(() => Response.json({ ...flow, publicKey: { ...flow.publicKey, rpId: "other.example" } }));
  try {
    await expect(new MemberWebClient().signIn()).rejects.toThrow("malformed");
    expect(prompts).toBe(0);
    expect(paths).toEqual(["/auth/login/options"]);
  } finally {
    fetchMock.mockRestore();
  }
});

test("the Inbox refuses an offer outside the signed-in household", async () => {
  const { paths, fetchMock } = wire(path => path === "/auth/login/options" ? Response.json(flow) : Response.json({
    offers: [{ id, household: "key:" + "Q".repeat(43), state: "presented", presenter: "merchant", candidates: [] }],
  }));
  try {
    const client = new MemberWebClient();
    await client.signIn();
    await expect(client.offers()).rejects.toThrow("malformed");
    expect(paths).toEqual(["/auth/login/options", "/auth/login/verify", "/auth/session", `/offers?household=key%3A${"A".repeat(43)}&presenter=merchant`]);
  } finally {
    fetchMock.mockRestore();
  }
});

test("a pending Inbox response cannot restore data after sign-out", async () => {
  const answer = Promise.withResolvers<Response>();
  const { paths, fetchMock } = wire(path => {
    if (path === "/auth/login/options") return Response.json(flow);
    if (path === "/auth/logout") return new Response(null, { status: 204 });
    return answer.promise;
  });
  try {
    const client = new MemberWebClient();
    await client.signIn();
    const read = client.offers();
    await client.signOut();
    answer.resolve(Response.json({ offers: [] }));
    await expect(read).rejects.toThrow();
    await expect(client.offers()).rejects.toThrow("session");
    expect(paths.at(-1)).toBe("/auth/logout");
  } finally {
    fetchMock.mockRestore();
  }
});

test("offer history reads scoped outcomes without another assertion when browser storage is denied", async () => {
  Object.defineProperty(window, "localStorage", {
    get() { throw new DOMException("Fixture storage denied", "SecurityError"); },
  });
  const earlier = { operationID: "22222222-2222-4222-8222-222222222222", kind: "digital_withdrawal", state: "committed", createdAt: 1_800_000_000_000, current: false } as const;
  let reply: object = {
    profile: "atarasy.member-operation-history.1", offer: id, presenter: "merchant",
    entries: [earlier], next: null,
  };
  const { paths, fetchMock } = wire(path => Response.json(path === "/auth/login/options" ? flow : reply));
  try {
    const client = new MemberWebClient();
    await client.signIn();
    const offer = { id, presenter: "merchant" };
    expect(await client.operationHistory(offer)).toEqual({ entries: [earlier], next: null });
    expect(paths.at(-1)).toBe(`/member/operations/history/${id}`);
    reply = { ...reply, presenter: "different" };
    await expect(client.operationHistory(offer)).rejects.toThrow("malformed");
    const last = paths.length;
    await expect(client.operationHistory({ id, presenter: "different" })).rejects.toThrow("refused");
    expect(paths).toHaveLength(last);
    expect(prompts).toBe(1);
  } finally {
    fetchMock.mockRestore();
  }
});
