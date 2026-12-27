import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { join } from "node:path";
import { t } from "../src/client/copy.js";
import { newMemberKey } from "../src/shared/encoding.js";

/**
 * The screens themselves, rendered.
 *
 * **Three independent refutation rounds found the same hole and this file is
 * the answer to it.** Round two reverted five screen fixes at once and the
 * suite stayed green; the judgements moved into `src/shared/`, and round three
 * repeated the measurement with eight reverts and the suite stayed green
 * again. The modules were provable and **nothing proved the screens called
 * them**, which is the half that reaches a member.
 *
 * The script is built exactly as `src/server.ts` builds it and run in a fresh
 * scope per case, against a `fetch` that answers the calls the screen makes.
 * Nothing here signs: `navigator.credentials` is not driven, so the confirm
 * and sign buttons are checked for what they offer and never pressed.
 */
let script = "";
/**
 * **Registering a DOM replaces the global `fetch`, and so does every case
 * here.** `test/hub.test.ts` talks to a real engine over a real socket in the
 * same process, so both are put back: fourteen of its cases went red the first
 * time this file ran beside it.
 */
const realFetch = globalThis.fetch;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "..", "src", "client", "app.ts")],
    target: "browser",
    minify: false,
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  script = await built.outputs[0]!.text();
});

afterEach(() => {
  localStorage.clear();
  (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
});

afterAll(async () => {
  (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
  await GlobalRegistrator.unregister();
});

// §13.2, question 55. A household is the name of a key, and the key rides in
// the passkey's user handle, so the fixture makes one rather than choosing a
// name the engine would refuse.
const KEY = await newMemberKey();
const MEMBER = {
  label: "A member",
  household: KEY.household,
  mandate: KEY.mandate,
  credential_id: "AAAAAAAAAAAAAAAA",
};

type Route = (path: string, method: string, body: unknown) => { status: number; body: unknown };
const disconnectedBody = Symbol("disconnected response body");

/** Render the screen against a set of answers, and hand back what it drew. */
async function render(routes: Route, member: Record<string, unknown> | null = MEMBER) {
  document.body.innerHTML = '<main id="app"></main>';
  if (member) localStorage.setItem("atarasy.member", JSON.stringify(member));
  (globalThis as unknown as { fetch: unknown }).fetch = async (input: string, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const parsed = init?.body ? JSON.parse(init.body) : undefined;
    const { status, body } = routes(url, method, parsed);
    // `/config` is read with `.json()` and everything under `/api` with
    // `.text()`, so the stub answers both the way a Response does.
    return {
      status,
      json: async () => body,
      text: async () => {
        if (body === disconnectedBody) throw new Error("response connection closed");
        return typeof body === "string" ? body : JSON.stringify(body);
      },
    } as unknown as Response;
  };
  // The bundle is the script `src/server.ts` serves, run the way a browser
  // runs it. It carries no import and no export, and nothing is interpolated
  // into it: it is the repository's own build output, verbatim.
  new Function(script)();
  return settled();
}

/**
 * What an authenticator hands back, so the one path that signs can be drawn.
 *
 * **The receipt had never been rendered by anything**, which all three
 * refutation rounds said in their own words: no browser walk pressed Confirm,
 * and no test reached past it. The engine verifies the assertion and this stub
 * does not produce a real one, so what is proven here is what the member is
 * shown after a settle, and not that the settle verifies.
 */
function stubAuthenticator(handle: ArrayBuffer | null = KEY.handle.buffer, onPrompt?: () => void) {
  const bytes = (n: number) => new Uint8Array(n).fill(1).buffer;
  // happy-dom's `navigator.credentials` is read-only, so it is redefined
  // rather than assigned.
  Object.defineProperty(globalThis.navigator, "credentials", {
    configurable: true,
    value: {
      get: async () => {
        onPrompt?.();
        return {
          rawId: bytes(16),
          // §13.2, question 55. The handle is what the screen signs with now.
          response: { authenticatorData: bytes(37), clientDataJSON: bytes(64), signature: bytes(64), userHandle: handle },
        };
      },
    },
  });
}

/** Let the screen's own promises finish before reading what it drew. */
/**
 * D-7 widened the chain a click can start (browsing screen -> review screen
 * -> its own async render), so the three 5ms ticks this used before started
 * missing the tail end of it under load and made a different assertion
 * flake each run. **A "wait until the DOM stops changing" poll was tried
 * here and reverted**: it samples on a timer of its own, so a handler that
 * has not rendered anything yet reads as stable too, and the poll returns
 * before the real render happens. There is no cheap way to tell "finished"
 * from "hasn't started" from outside the handler, so this is a longer fixed
 * wait instead, sized for the slowest chain now in this file (two renders
 * and a WebAuthn-shaped signature) rather than the fastest one.
 */
async function settled() {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10));
  return document.getElementById("app")!;
}

const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
const buttons = (el: Element) => [...el.querySelectorAll("button")].map((b) => text(b));

const candidate = (over: Record<string, unknown> = {}) => ({
  id: "c-1",
  product: "tea-a",
  quantity: 1,
  unit_price: 1200,
  merchant: "shop-x",
  maker: "made-by-tea",
  ships: "carrier-a",
  given_by: null,
  valence: "offered",
  is_exploration: false,
  alternatives: ["a smaller tin"],
  argument_against: "you have two already",
  disclosure: { merchant: "shop-x", product: null },
  ...over,
});

const STANDING = {
  merchant: "shop-x",
  product: null,
  version: "d-1",
  items: [
    { label: "payment", value: "on confirmation" },
    { label: "returns", value: "as published" },
  ],
};

/**
 * The list endpoint's own candidate shape (`GET /offers`, `shared/inbox.ts`'s
 * `InboxOffer`): the engine's `candidateView` already carries `product` and
 * `merchant`, not only `id` and `valence`, so a row fixture that omitted them
 * was never what the engine actually sends.
 */
const rowCand = (over: Record<string, unknown> = {}) => ({
  id: "c-1",
  valence: "offered",
  product: "row-tea-a",
  merchant: "row-shop-x",
  ...over,
});

const offerRow = (over: Record<string, unknown> = {}) => ({
  id: "o-1",
  household: MEMBER.household,
  presenter: "presenter-a",
  state: "presented",
  binding: "digital",
  presented_at: 1_000,
  decided_at: null,
  expires_at: 9_999_999_999_999,
  giver: null,
  candidates: [rowCand({ id: "c-1", valence: "offered" })],
  ...over,
});

const CONFIG = { presenters: ["presenter-a"] };

describe("the list, as a member sees it", () => {
  test("a box waiting on a signature, a box in the home and a digital offer land in their own sections", async () => {
    const app = await render((url) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) {
        return {
          status: 200,
          body: {
            offers: [
              offerRow({ id: "o-digital", presented_at: 3_000 }),
              offerRow({ id: "o-box", binding: "physical", presented_at: 2_000, candidates: [rowCand({ id: "c-1", valence: "offered" })] }),
              offerRow({
                id: "o-statement",
                binding: "physical",
                state: "decided",
                presented_at: 1_000,
                candidates: [rowCand({ id: "c-1", valence: "consumed" })],
              }),
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });
    // `04b` §1b.2, vault `80` §6.2 I: two sections, "At home" and
    // "Proposals", never a section per state. A box waiting on a signature
    // and a box still to decide both live in "At home"; a digital offer
    // lives in "Proposals". The persistent nav also contributes three
    // buttons of its own (Inbox, Limits, Account), so headings rather than
    // buttons are what this test reads.
    const heads = [...app.querySelectorAll("h2")].map((h) => text(h));
    expect(heads).toEqual(["At home", "Proposals"]);
    // The status line is the terse, iOS-equivalent one (`shared/inbox.ts`'s
    // `rowStatus`); the longer "what you use is bought" explanation moved to
    // the box's own screen (approval()), which this list-level test does not
    // open. `o-statement`'s only line is `consumed`, so `holdsNextBox` is
    // true and its row names the presenter's next box.
    expect(text(app)).toContain("Confirm the statement to receive the next box");
    expect(text(app)).toContain("Next swap");
    expect(text(app)).toContain("Closes");
    expect(text(app)).toContain("Nothing is bought if you do nothing");
  });

  test("a presenter that does not answer is a card, and not an empty inbox", async () => {
    const app = await render((url) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) return { status: 502, body: { error: "engine_unreachable" } };
      return { status: 404, body: {} };
    });
    expect(text(app)).toContain("presenter-a");
    expect(text(app)).toContain("This list may be incomplete");
    expect(text(app)).not.toContain("No boxes at home.");
    expect(text(app)).not.toContain("No proposals here.");
    // **The card carries a sentence and not a code.** The failure card was the
    // one place a raw engine code still reached a member after the refusal map
    // was written, and asserting the surrounding copy alone did not see it.
    expect(text(app)).toContain("Nothing answered");
    expect(text(app)).not.toContain("engine_unreachable");
  });

  test("an offer outside the current household makes that source incomplete", async () => {
    const app = await render((url) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) {
        const offer = offerRow({
          household: "different-fixture-household",
          candidates: [rowCand({ name: "Different household’s tea" })],
        });
        return { status: 200, body: { offers: [offer] } };
      }
      return { status: 404, body: {} };
    });
    expect(text(app)).toContain("This list may be incomplete");
    expect(text(app)).not.toContain("Different household’s tea");
  });

  test("a box the collection resolved offers no take-back, and a set the household signed does", async () => {
    // §16.5. The button belongs to a set the household signed. Judging by
    // binding denied it to a box the household had answered itself.
    const app = await render((url) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) {
        return {
          status: 200,
          body: {
            offers: [
              offerRow({ id: "o-route", binding: "physical", state: "decided", presented_at: 2_000, candidates: [rowCand({ id: "c-1", valence: "returned" })] }),
              offerRow({ id: "o-signed", binding: "physical", state: "decided", presented_at: 1_000, candidates: [rowCand({ id: "c-1", valence: "kept" })] }),
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });
    const cards = [...app.querySelectorAll("div.card")];
    const routeCard = cards.find((c) => text(c).includes("The route has resolved this box"))!;
    const signedCard = cards.find((c) => text(c).includes("take it back"))!;
    expect(routeCard).toBeDefined();
    expect(buttons(routeCard)).toEqual([]);
    expect(signedCard).toBeDefined();
    expect(buttons(signedCard)).toContain("Undo this decision");
    // Question 47. A signed box past its expiry cannot be taken back, so it is not offered.
    const pastApp = await render((url) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) {
        return { status: 200, body: { offers: [offerRow({ id: "o-past", binding: "physical", state: "decided", expires_at: 1_000, candidates: [rowCand({ id: "c-1", valence: "kept" })] })] } };
      }
      return { status: 404, body: {} };
    });
    const pastCard = [...pastApp.querySelectorAll("div.card")].find((c) => text(c).includes("past its expiry"))!;
    expect(pastCard).toBeDefined();
    expect(buttons(pastCard)).not.toContain("Undo this decision");
    // Nothing settles on a timer, and this card promised one.
    expect(text(app)).not.toContain("settles when its window closes");
  });

  test("taking a digital decision back sends a signature over its recorded generation", async () => {
    stubAuthenticator();
    let withdrawn = false;
    let sent: unknown;
    const app = await render((url, method, body) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) {
        return { status: 200, body: { offers: withdrawn ? [] : [offerRow({ state: "decided", decided_at: 1_800_000_000_001, candidates: [rowCand({ id: "c-1", valence: "kept" })] })] } };
      }
      if (url === "/api/offers/o-1/decisions" && method === "DELETE") {
        withdrawn = true;
        sent = body;
        return { status: 200, body: {} };
      }
      return { status: 404, body: {} };
    });
    const button = [...app.querySelectorAll("button")].find((b) => text(b) === "Undo this decision") as HTMLButtonElement;
    button.click();
    for (let i = 0; i < 20 && sent === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toMatchObject({ signature: expect.any(String) });
    expect(Object.keys(sent as Record<string, unknown>)).toEqual(["signature"]);
  });
});

describe("the approval, as a member sees it", () => {
  const DEFAULT_DISCLOSURES = [STANDING, { ...STANDING, product: "tea-a", items: [{ label: "returns", value: "eight days for this one" }] }];
  const withApproval = (candidates: Record<string, unknown>[], disclosures: Record<string, unknown>[] = DEFAULT_DISCLOSURES) => (url: string) => {
    if (url === "/config") return { status: 200, body: CONFIG };
    if (url.startsWith("/api/offers?")) return { status: 200, body: { offers: [offerRow()] } };
    if (url.includes("/approval")) {
      return {
        status: 200,
        body: {
          offer: "o-1",
          presenter: "presenter-a",
          expires_at: 9_999_999_999_999,
          reminded: false,
          price_band: null,
          mandate: { kind: "individual", scope: "this offer", lapses_at: null },
          candidates,
          disclosures,
          carriage: 500,
          excluded: [],
        },
      };
    }
    return { status: 404, body: {} };
  };

  async function open(candidates: Record<string, unknown>[], disclosures: Record<string, unknown>[] = DEFAULT_DISCLOSURES) {
    const app = await render(withApproval(candidates, disclosures));
    const openButton = [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!;
    openButton.click();
    return settled();
  }

  test("a lost line says which kind of loss it was, from what the collection named it", async () => {
    // Questions 46 and 48. Not in the box may be disputed on the statement; a
    // deadline loss is on no statement; an engine without the field gets both.
    const missing = await open([candidate({ valence: "lost", collected_as: "missing" })]);
    expect(text(missing)).toContain("Not in the box: the collection did not find it.");
    expect(text(missing)).not.toContain("Already lost");
    const deadline = await open([candidate({ valence: "lost", collected_as: null })]);
    expect(text(deadline)).toContain("Not collected by the deadline. Never charged to you.");
    expect(text(deadline)).not.toContain("Not in the box");
    const older = await open([candidate({ valence: "lost" })]);
    expect(text(older)).toContain("did not find it in the box, or it was not collected by the deadline.");
  });

  test("it names the maker apart from the merchant, and a gift by its giver", async () => {
    // Clause 12, clause 10. The card printed the merchant as the maker, and a
    // price beside a gift with nobody named.
    const app = await open([candidate(), candidate({ id: "c-2", product: "miso-a", given_by: "made-by-miso", disclosure: { merchant: "shop-x", product: null } })]);
    // "Sold by %@" / "Made by %@" are the iOS app's own vocabulary (vault `80`
    // §6.3), drawn as two sentences rather than joined with a comma.
    expect(text(app)).toContain("Sold by shop-x");
    expect(text(app)).toContain("Made by made-by-tea");
    // "Gift from %@", the same wording iOS uses (D-5), and no price where a
    // price would be: "Free" rather than a printed amount.
    expect(text(app)).toContain("Gift from made-by-miso");
    expect(text(app)).toContain("Free");
  });

  test("only a line still the household's is asked about, and the rest say why not", async () => {
    // §10 step 3c. A screen that asked about every line posted a set the
    // engine refuses, so a half-collected box could never be confirmed.
    const app = await open([candidate({ valence: "consumed" }), candidate({ id: "c-2", product: "miso-a" })]);
    expect(buttons(app).filter((b) => b === "Keep")).toHaveLength(1);
    // "Decline", not "Return": the plan's vocabulary table (vault `80` §6.3)
    // and the iOS app's own button label.
    expect(buttons(app).filter((b) => b === "Decline")).toHaveLength(1);
    expect(text(app)).toContain("It comes back on the statement you sign");
    // No money has moved, and the same card says so.
    expect(text(app)).not.toContain("already been settled");
  });

  test("a box's expiry is a fact on the screen and a digital offer's is a deadline", async () => {
    // `04b` §2.2b. A digital offer closes and nothing is ordered; a box is
    // goods in a home, and what resolves it is the collection, so the deadline
    // is not the person's event. One sentence used to cover both.
    const physical = await render((url) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) return { status: 200, body: { offers: [offerRow({ binding: "physical" })] } };
      return withApproval([candidate()])(url);
    });
    [...physical.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    const box = text(await settled());
    expect(box).toContain("This box is with you");
    // Question 44. One date, in the swap's words, carrying the expiry §10a.5
    // needs and not reading as the person's deadline. **It does not say the
    // offer closes then**: measured with a grace of one day, the box is still
    // `presented` past the expiry and its approval still answers.
    expect(box).toContain("It was offered until");
    expect(box).toContain("the route comes for it around then");
    expect(box).not.toContain("which is when this offer closes");
    expect(box).not.toContain("Closes");

    const digital = await open([candidate()]);
    // "Closes %@." is the iOS app's own wording for a digital proposal's
    // deadline (vault `80` §6.2 P), replacing this hub's own "Open until".
    expect(text(digital)).toContain("Closes");
    expect(text(digital)).not.toContain("This box is with you");
  });

  test("a product block is drawn beside the standing text and never in its place", async () => {
    // §10a.5. A product block carries only what differs, so drawing it alone
    // took the payment and delivery terms off the screen entirely.
    const app = await open([candidate({ disclosure: { merchant: "shop-x", product: "tea-a" } })]);
    const body = text(app);
    expect(body).toContain("eight days for this one");
    expect(body).toContain("on confirmation");
    expect(body).toContain("shop-x, for this product:");
    expect(body).toContain("shop-x, in general:");
    // Question 72. Neither block here signed a contact, so nothing is drawn
    // that a household could mistake for one.
    expect(app.querySelector("a")).toBeNull();
  });

  test("a merchant's signed contact is drawn beside its own block, as a plain link, and nowhere it did not sign one", async () => {
    // Question 72. Two blocks govern this line (§10a.5) and only the product
    // block carries a contact, so exactly one link is drawn, next to that
    // block's own terms.
    const withContact = { ...STANDING, product: "tea-a", items: [{ label: "returns", value: "eight days for this one" }], contact: { kind: "email" as const, value: "help@shop-x.example" } };
    const app = await open([candidate({ disclosure: { merchant: "shop-x", product: "tea-a" } })], [STANDING, withContact]);
    const link = app.querySelector('a[href="mailto:help@shop-x.example"]');
    expect(link).not.toBeNull();
    // The value is drawn verbatim, exactly as the merchant signed it: no
    // shortening, no folding behind a tap.
    expect(text(link!)).toBe("help@shop-x.example");
    expect(app.querySelectorAll("a")).toHaveLength(1);
  });

  test("a url contact that is not https is shown as text and never becomes a link", async () => {
    // The engine refuses any other scheme at registration; a host that did
    // not would otherwise hand this page a script link.
    for (const value of ["javascript:alert(1)", "http://shop.example/contact", "file:///etc/passwd"]) {
      const bad = { ...STANDING, contact: { kind: "url" as const, value } };
      const screen = await open([candidate()], [bad]);
      expect([...screen.querySelectorAll("a")].some((a) => a.getAttribute("href") === value)).toBe(false);
      expect(screen.textContent).toContain(value);
    }
  });

  test("a tel and a url contact become a tel: and the url itself, text unchanged either way", async () => {
    const tel = { ...STANDING, contact: { kind: "tel" as const, value: "+81 3 1234 5678" } };
    const withTel = await open([candidate()], [tel]);
    const telLink = withTel.querySelector("a")!;
    expect(telLink.getAttribute("href")).toBe("tel:+81 3 1234 5678");
    expect(text(telLink)).toBe("+81 3 1234 5678");

    const url = { ...STANDING, contact: { kind: "url" as const, value: "https://shop-x.example/returns" } };
    const withUrl = await open([candidate()], [url]);
    const urlLink = withUrl.querySelector("a")!;
    expect(urlLink.getAttribute("href")).toBe("https://shop-x.example/returns");
    expect(text(urlLink)).toBe("https://shop-x.example/returns");
  });

  test("an offer that comes back unreadable is said so, not drawn as a dead button", async () => {
    // A `200` whose body could not be read used to reach the renderer and
    // throw inside an onclick with no handler.
    const app = await render((url) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) return { status: 200, body: { offers: [offerRow()] } };
      if (url.includes("/approval")) return { status: 200, body: "<html>not json</html>" };
      return { status: 404, body: {} };
    });
    const openButton = [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!;
    openButton.click();
    expect(text(await settled())).toContain("could not read");
  });

  test("D-7: the shop's terms are collapsed while browsing, and open on the review step the Sign button sits on", async () => {
    const app = await open([candidate()]);
    // Browsing: a `<details>` names the merchant and is closed by default,
    // so the terms are not part of the text a member reads without a tap.
    // `<details>` without an `open` attribute renders collapsed to a
    // sighted member (only the summary is visible); `textContent` does not
    // reflect that either way, which is why this checks the attribute and
    // not what `text()` returns.
    const details = app.querySelector("details")!;
    expect(details).not.toBeNull();
    expect(details.hasAttribute("open")).toBe(false);
    expect(text(details.querySelector("summary")!)).toBe("Terms from shop-x");

    [...document.querySelectorAll("button")].find((b) => text(b) === "Keep")!.click();
    [...document.querySelectorAll("button")].find((b) => text(b) === "Review")!.click();
    const review = await settled();
    // Review: no `<details>` at all, and the same terms are plain text.
    expect(review.querySelector("details")).toBeNull();
    expect(text(review)).toContain("on confirmation");
    expect(text(review)).toContain("Sign with passkey");
  });
});

describe("what a member is shown when a decision never answers (item 2, IOS-10, COPY-04)", () => {
  /**
   * Opens the approval, keeps the one line, and signs. `onApproval`, when
   * given, answers only the reads Check result makes afterwards: the first
   * load always finds the line still `offered`, since a line already
   * resolved is not offered a Keep button to press in the first place.
   */
  async function decide(onDecisions: (body: unknown) => { status: number; body: unknown }, onApproval?: () => { status: number; body: unknown }, options: {
    reviewBody?: (body: Record<string, unknown>, read: number) => Record<string, unknown>;
    onPrompt?: () => void;
  } = {}) {
    stubAuthenticator(KEY.handle.buffer, options.onPrompt);
    let decided = false;
    let approvalReads = 0;
    const firstLoad = {
      status: 200,
      body: {
        offer: "o-1", presenter: "presenter-a", expires_at: 9_999_999_999_999, reminded: false,
        price_band: null, mandate: { kind: "individual", scope: "this offer", lapses_at: null },
        candidates: [candidate()], disclosures: [STANDING], carriage: 500, excluded: [],
      },
    };
    const app = await render((url, method, body) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) return { status: 200, body: { offers: [offerRow()] } };
      if (url.includes("/decisions") && method === "POST") { decided = true; return onDecisions(body); }
      if (url.includes("/approval")) {
        if (decided && onApproval) return onApproval();
        approvalReads++;
        return { status: 200, body: options.reviewBody?.(firstLoad.body, approvalReads) ?? firstLoad.body };
      }
      return { status: 404, body: {} };
    });
    [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    await settled();
    [...document.querySelectorAll("button")].find((b) => text(b) === "Keep")!.click();
    // D-6, D-7: picking is on the browsing screen, signing is on the review
    // step "Review" opens.
    [...document.querySelectorAll("button")].find((b) => text(b) === "Review")!.click();
    await settled();
    [...document.querySelectorAll("button")].find((b) => text(b) === "Sign with passkey")!.click();
    return text(await settled());
  }

  test("a changed carriage stops signing before the passkey prompt", async () => {
    let prompts = 0;
    let writes = 0;
    const shown = await decide(() => { writes++; return { status: 200, body: { state: "decided" } }; }, undefined, {
      reviewBody: (body, read) => read === 1 ? body : { ...body, carriage: 600 },
      onPrompt: () => { prompts++; },
    });
    expect(shown).toContain("The terms changed while this review was open.");
    expect(prompts).toBe(0);
    expect(writes).toBe(0);
  });

  test("a change during the passkey prompt prevents submission even when the first recheck passed", async () => {
    let prompts = 0;
    let writes = 0;
    const shown = await decide(() => { writes++; return { status: 200, body: { state: "decided" } }; }, undefined, {
      reviewBody: (body, read) => {
        if (read === 1) return body;
        if (prompts) return { ...body, candidates: [candidate({ unit_price: 1250 })] };
        return Object.fromEntries(Object.entries(body).reverse());
      },
      onPrompt: () => { prompts++; },
    });
    expect(shown).toContain("The terms changed while this review was open.");
    expect(prompts).toBe(1);
    expect(writes).toBe(0);
  });

  test("a lost answer offers Check result and nothing else, never a fresh signature", async () => {
    const shown = await decide(() => ({ status: 0, body: {} }));
    expect(shown).toContain("Result not known yet");
    expect(shown).toContain("Nothing answered");
    expect(buttons(document.getElementById("app")!)).toEqual(["Check result", "Back"]);
  });

  test("successful headers followed by a disconnected body leave the decision unconfirmed", async () => {
    const shown = await decide(() => ({ status: 200, body: disconnectedBody }));
    expect(shown).toContain("Result not known yet");
    expect(buttons(document.getElementById("app")!)).toEqual(["Check result", "Back"]);
  });

  test("a gateway error stays in read-back after returning to the offer, without posting a second decision", async () => {
    let decisionPosts = 0;
    const shown = await decide(
      () => { decisionPosts++; return { status: 502, body: { error: "engine_unreachable" } }; },
      () => ({
        status: 200,
        body: {
          offer: "o-1", presenter: "presenter-a", expires_at: 9_999_999_999_999, reminded: false,
          price_band: null, mandate: { kind: "individual", scope: "this offer", lapses_at: null },
          // The line the member kept now reads `kept`, so a fresh read finds
          // the decision the lost POST may still have made.
          candidates: [candidate({ valence: "kept" })], disclosures: [STANDING], carriage: 500, excluded: [],
        },
      })
    );
    expect(shown).toContain("Result not known yet");
    [...document.querySelectorAll("button")].find((b) => text(b) === "Back")!.click();
    await settled();
    [...document.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    expect(text(await settled())).toContain("Result not known yet");
    expect(buttons(document.getElementById("app")!)).toEqual(["Check result", "Back"]);
    [...document.querySelectorAll("button")].find((b) => text(b) === "Check result")!.click();
    const after = text(await settled());
    expect(after).toContain("Decision recorded");
    expect(after).toContain("1 kept, 0 declined");
    // The one `POST .../decisions` was the original attempt; Check result
    // reads, it does not sign again.
    expect(decisionPosts).toBe(1);
  });

  test("Check result reads a set still not decided, and stays on the unknown screen", async () => {
    const shown = await decide(
      () => ({ status: 0, body: {} }),
      () => ({
        status: 200,
        body: {
          offer: "o-1", presenter: "presenter-a", expires_at: 9_999_999_999_999, reminded: false,
          price_band: null, mandate: { kind: "individual", scope: "this offer", lapses_at: null },
          // Still `offered`: the POST never reached the engine.
          candidates: [candidate({ valence: "offered" })], disclosures: [STANDING], carriage: 500, excluded: [],
        },
      })
    );
    expect(shown).toContain("Result not known yet");
    [...document.querySelectorAll("button")].find((b) => text(b) === "Check result")!.click();
    const after = text(await settled());
    expect(after).toContain("Result not known yet");
    expect(after).not.toContain("Decision recorded");
  });
});

describe("the statement, as a member sees it", () => {
  const LINES = [
    { candidate: "c-1", product: "tea-a", merchant: "shop-x", maker: "made-by-tea", ships: "carrier-a", given_by: null, valence: "consumed", quantity: 1, unit_price: 1200, amount: 1200, disclosure: { merchant: "shop-x", product: null } },
    { candidate: "c-2", product: "miso-a", merchant: "shop-x", maker: "made-by-miso", ships: "carrier-a", given_by: "made-by-miso", valence: "consumed", quantity: 1, unit_price: 700, amount: 0, disclosure: { merchant: "shop-x", product: null } },
  ];
  const routes = (disclosures: Record<string, unknown>[] = [STANDING]) => (url: string) => {
    if (url === "/config") return { status: 200, body: CONFIG };
    if (url.startsWith("/api/offers?")) {
      return { status: 200, body: { offers: [offerRow({ binding: "physical", state: "decided", candidates: [rowCand({ id: "c-1", valence: "consumed" })] })] } };
    }
    if (url.includes("/statement")) {
      return {
        status: 200,
        body: { offer: "o-1", household: MEMBER.household, expires_at: 9_999_999_999_999, lines: LINES, disclosures, carriage: 500 },
      };
    }
    return { status: 404, body: {} };
  };

  async function openStatement(disclosures?: Record<string, unknown>[]) {
    const app = await render(routes(disclosures));
    [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    return settled();
  }

  test("it carries the expiry, prices no gift, and says the carriage is outside the total", async () => {
    const app = await openStatement();
    const body = text(app);
    expect(body).toContain("This box was offered until");
    expect(body).toContain("Gift from made-by-miso");
    // §6.2. The gift adds nothing, which is what the engine charges.
    expect(body).toContain("To be charged for the goods: ¥1,200");
    expect(body).toContain("The carriage above is not in this figure");
  });

  test("disputing a line takes it out of the total", async () => {
    const app = await openStatement();
    [...app.querySelectorAll("button")].find((b) => text(b) === "This isn't right")!.click();
    expect(text(document.getElementById("app")!)).toContain("To be charged for the goods: ¥0");
  });

  test("a merchant's signed contact is drawn beside its block on the statement too, once per line it governs", async () => {
    // Question 72. Both lines are governed by the one standing block, so the
    // link is drawn twice, exactly where the block itself is drawn twice.
    const withContact = { ...STANDING, contact: { kind: "email" as const, value: "help@shop-x.example" } };
    const app = await openStatement([withContact]);
    const links = [...app.querySelectorAll('a[href="mailto:help@shop-x.example"]')];
    expect(links).toHaveLength(2);
    for (const link of links) expect(text(link)).toBe("help@shop-x.example");
  });

  test("D-7: the shop's terms are collapsed while disputing, and open on the review step the Sign button sits on", async () => {
    const app = await openStatement();
    const details = app.querySelectorAll("details");
    expect(details.length).toBeGreaterThan(0);
    for (const d of details) expect(d.hasAttribute("open")).toBe(false);

    [...document.querySelectorAll("button")].find((b) => text(b) === "Review and sign")!.click();
    const review = await settled();
    expect(review.querySelector("details")).toBeNull();
    expect(text(review)).toContain("on confirmation");
    expect(text(review)).toContain("Sign with passkey");
  });
});

describe("a missing line, as a member sees it (question 46)", () => {
  const CONSUMED = { candidate: "c-1", product: "tea-a", merchant: "shop-x", maker: "made-by-tea", ships: "carrier-a", given_by: null, valence: "consumed", quantity: 1, unit_price: 1200, amount: 1200, note: null, disclosure: { merchant: "shop-x", product: null } };
  const MISSING = { candidate: "c-2", product: "miso-a", merchant: "shop-x", maker: "made-by-miso", ships: "carrier-a", given_by: null, valence: "lost", quantity: 1, unit_price: 700, amount: 0, note: "not in the tray at collection", disclosure: { merchant: "shop-x", product: null } };

  async function open(lines: unknown[], candidates: { id: string; valence: string }[]) {
    stubAuthenticator();
    const posted: { url: string; body: any }[] = [];
    const app = await render((url, method, body) => {
      if (method === "POST") posted.push({ url, body });
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) {
        return { status: 200, body: { offers: [offerRow({ binding: "physical", state: "decided", candidates })] } };
      }
      if (url.includes("/statement")) {
        return { status: 200, body: { offer: "o-1", household: MEMBER.household, expires_at: 9_999_999_999_999, lines, disclosures: [STANDING], carriage: 0 } };
      }
      if (url.includes("/settle")) return { status: 200, body: { charged: 1200, disputed_amount: 0 } };
      return { status: 404, body: {} };
    });
    return { app, posted };
  }

  test("it is drawn as not charged, with the collection's note, and leaves the total alone", async () => {
    const { app } = await open([CONSUMED, MISSING], [rowCand({ id: "c-1", valence: "consumed" }), rowCand({ id: "c-2", valence: "lost" })]);
    [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    const body = text(await settled());
    // "Not charged" is the iOS app's own label for this amount slot (vault
    // `80` §6.3), capitalised as a short standalone label rather than a
    // clause inside a longer sentence.
    expect(body).toContain("Not charged");
    expect(body).toContain("says this was not in the box");
    expect(body).toContain("never charged for it");
    expect(body).toContain("The collection's note: not in the tray at collection");
    expect(body).not.toContain("¥700");
    expect(body).toContain("To be charged for the goods: ¥1,200");
  });

  test("disputing it moves no money, and the signature posts it as disputed", async () => {
    const { app, posted } = await open([CONSUMED, MISSING], [rowCand({ id: "c-1", valence: "consumed" }), rowCand({ id: "c-2", valence: "lost" })]);
    [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    await settled();
    [...document.querySelectorAll("button")].find((b) => text(b) === "It was in the box")!.click();
    const body = text(document.getElementById("app")!);
    expect(body).toContain("To be charged for the goods: ¥1,200");
    expect(body).toContain("Disputed as missing: 1");
    expect(body).not.toContain("Disputed and not charged here");
    // D-6, D-7: disputing is on the browsing screen; "Review and sign" opens
    // the step the signature and the open terms are on.
    [...document.querySelectorAll("button")].find((b) => text(b) === "Review and sign")!.click();
    await settled();
    [...document.querySelectorAll("button")].find((b) => text(b) === "Sign with passkey")!.click();
    await settled();
    const sent = posted.find((p) => p.url.includes("/settle"))!;
    expect(sent.body.disputed).toEqual(["c-2"]);
  });

  test("a box whose only collection line is missing is listed, holds no next box, and can be signed", async () => {
    const { app, posted } = await open([MISSING], [rowCand({ id: "c-2", valence: "lost" }), rowCand({ id: "c-3", valence: "returned" })]);
    const list = text(app);
    expect(list).toContain("Open");
    // No consumed line and no missing-beside-kept line, so `holdsNextBox` is
    // false and the row's status is the plain "ready to confirm" one, not
    // the one naming the presenter's next box (`shared/inbox.ts`'s
    // `rowStatus`).
    expect(list).toContain("Statement ready to confirm");
    expect(list).not.toContain("Confirm the statement to receive the next box");
    [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    const body = text(await settled());
    expect(body).toContain("To be charged for the goods: ¥0");
    expect(body).not.toContain("no further box comes");
    [...document.querySelectorAll("button")].find((b) => text(b) === "Review and sign")!.click();
    await settled();
    [...document.querySelectorAll("button")].find((b) => text(b) === "Sign with passkey")!.click();
    await settled();
    expect(posted.find((p) => p.url.includes("/settle"))!.body.disputed).toEqual([]);
  });

  test("a box lost at the deadline opens to a statement with nothing to sign", async () => {
    const { app } = await open([], [rowCand({ id: "c-2", valence: "lost" })]);
    [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    const done = await settled();
    expect(text(done)).toContain("Nothing on this box needs your signature");
    expect(buttons(done)).not.toContain("Sign with passkey");
  });
});

describe("what the screen posts, which nothing read until now", () => {
  /**
   * **The deepest thing four refutation rounds found.** Renaming the key the
   * settle body carries, or dropping `kept_as` from a decision, left the whole
   * suite green against a real engine: every test read what the engine
   * answered and none read what the screen asked. A screen that posts the
   * wrong shape is refused by the engine at run time and by nothing here.
   */
  const LINE = { candidate: "c-1", product: "tea-a", merchant: "shop-x", maker: "made-by-tea", ships: "carrier-a", given_by: null, valence: "consumed", quantity: 1, unit_price: 1200, amount: 1200, disclosure: { merchant: "shop-x", product: null } };

  async function capture(open: "approval" | "statement", handle: ArrayBuffer | null = KEY.handle.buffer) {
    stubAuthenticator(handle);
    const posted: { url: string; body: any }[] = [];
    const app = await render((url, method, body) => {
      if (method === "POST") posted.push({ url, body });
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) {
        return { status: 200, body: { offers: [offerRow(open === "statement"
          ? { binding: "physical", state: "decided", candidates: [rowCand({ id: "c-1", valence: "consumed" })] }
          : {})] } };
      }
      if (url.includes("/approval")) {
        return { status: 200, body: {
          offer: "o-1", presenter: "presenter-a", expires_at: 9_999_999_999_999, reminded: false,
          price_band: null, mandate: { kind: "individual", scope: "this offer", lapses_at: null },
          candidates: [candidate()], disclosures: [STANDING], carriage: 500, excluded: [],
        } };
      }
      if (url.includes("/statement")) {
        return { status: 200, body: { offer: "o-1", household: MEMBER.household, expires_at: 9_999_999_999_999, lines: [LINE], disclosures: [STANDING], carriage: 500 } };
      }
      if (url.includes("/decisions")) return { status: 200, body: { state: "decided" } };
      if (url.includes("/settle")) return { status: 200, body: { charged: 1200, disputed_amount: 0 } };
      return { status: 404, body: {} };
    });
    [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    await settled();
    // D-6, D-7: picking/disputing is on the browsing screen; "Review" or
    // "Review and sign" opens the step the signature and the open terms are
    // on, and the browsing screen's own gating never lets this be pressed
    // before that.
    if (open === "approval") {
      [...document.querySelectorAll("button")].find((b) => text(b) === "Keep")!.click();
      [...document.querySelectorAll("button")].find((b) => text(b) === "Review")!.click();
    } else {
      [...document.querySelectorAll("button")].find((b) => text(b) === "Review and sign")!.click();
    }
    await settled();
    [...document.querySelectorAll("button")].find((b) => text(b) === "Sign with passkey")!.click();
    await settled();
    return posted;
  }

  test("a decided set is posted as the engine reads it, kept_as included", async () => {
    const posted = await capture("approval");
    const sent = posted.find((p) => p.url.includes("/decisions"))!;
    expect(sent).toBeDefined();
    expect(sent.body.decisions).toEqual([{ candidate: "c-1", valence: "kept", kept_as: "self" }]);
    // §10.5, §13.2, question 55. The confirmation is the household's own
    // signature over the canonical bytes, the first of the two shapes: the
    // key is the one inside the passkey's handle, not the passkey's own.
    expect(typeof sent.body.signature).toBe("string");
    expect(Object.keys(sent.body).sort()).toEqual(["decisions", "signature"]);
  });

  test("a passkey that carries another household, or no household, signs nothing", async () => {
    // §13.2, question 55. The handle is the household, so a passkey from
    // somewhere else is not this member's and a handle of the wrong length was
    // not made by this hub. Neither is allowed to become a signature over a
    // set this member is looking at: the engine would refuse it, and the
    // screen would have said the person had confirmed.
    const other = await newMemberKey();
    // A handle whose two halves do not belong together names a household
    // nothing can sign for; WebCrypto imports it without complaint, so this
    // file checks that the screen does not.
    const mixed = new Uint8Array(new ArrayBuffer(64));
    mixed.set(KEY.handle.slice(0, 32), 0);
    mixed.set(other.handle.slice(32), 32);
    for (const handle of [other.handle.buffer, mixed.buffer, new Uint8Array(32).buffer, null]) {
      const posted = await capture("approval", handle as ArrayBuffer | null);
      expect(posted.find((p) => p.url.includes("/decisions"))).toBeUndefined();
    }
  });

  test("a settlement is posted as the engine reads it, with the disputed lines named", async () => {
    const posted = await capture("statement");
    const sent = posted.find((p) => p.url.includes("/settle"))!;
    expect(sent).toBeDefined();
    expect(Object.keys(sent.body).sort()).toEqual(["disputed", "signature"]);
    expect(sent.body.disputed).toEqual([]);
    // §13.2, question 55. One signature by the household's own key.
    expect(typeof sent.body.signature).toBe("string");
  });
});

describe("what a member is shown after signing a statement", () => {
  const LINE = { candidate: "c-1", product: "tea-a", merchant: "shop-x", maker: "made-by-tea", ships: "carrier-a", given_by: null, valence: "consumed", quantity: 1, unit_price: 1200, amount: 1200, disclosure: { merchant: "shop-x", product: null } };

  /** The list, then the statement, then Confirm, against whatever settle answers. */
  async function sign(onSettle: (body: unknown) => { status: number; body: unknown }, onSettlement?: () => { status: number; body: unknown }, observedCarriage?: (read: number) => number) {
    stubAuthenticator();
    let statementReads = 0;
    const app = await render((url, method, body) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) {
        return { status: 200, body: { offers: [offerRow({ binding: "physical", state: "decided", candidates: [rowCand({ id: "c-1", valence: "consumed" })] })] } };
      }
      if (url.includes("/statement")) {
        statementReads++;
        return { status: 200, body: { offer: "o-1", household: MEMBER.household, expires_at: 9_999_999_999_999, lines: [LINE], disclosures: [STANDING], carriage: observedCarriage?.(statementReads) ?? 500 } };
      }
      if (url.includes("/settlement")) return onSettlement ? onSettlement() : { status: 404, body: {} };
      if (url.includes("/settle") && method === "POST") return onSettle(body);
      return { status: 404, body: {} };
    });
    [...app.querySelectorAll("button")].find((b) => text(b) === "Open")!.click();
    await settled();
    // D-6, D-7: "Review and sign" opens the step the signature and the open
    // terms are on.
    [...document.querySelectorAll("button")].find((b) => text(b) === "Review and sign")!.click();
    await settled();
    [...document.querySelectorAll("button")].find((b) => text(b) === "Sign with passkey")!.click();
    return text(await settled());
  }

  test("a settlement that went through says what was charged", async () => {
    const shown = await sign(() => ({ status: 200, body: { charged: 1200, disputed_amount: 0 } }));
    expect(shown).toContain("Signed.");
    expect(shown).toContain("¥1,200 charged");
  });

  test("new statement terms must be reviewed before any settlement is posted", async () => {
    let writes = 0;
    const shown = await sign(() => { writes++; return { status: 200, body: { charged: 1200 } }; }, undefined,
      (read) => read === 1 ? 500 : 600);
    expect(shown).toContain("The terms changed while this review was open.");
    expect(writes).toBe(0);
  });

  test("a body that could not be read never becomes a figure", async () => {
    // The member can check the recorded result before trusting a charge or signing again.
    const shown = await sign(() => ({ status: 200, body: "<html>gateway</html>" }));
    expect(shown).toContain("Result not known yet");
    expect(shown).not.toContain("Signed.");
    expect(shown).not.toContain("¥0");
  });

  test("a box that had already settled is not told this signature settled it", async () => {
    // The engine throws `already_settled` to say that what was just signed did
    // not settle this box. That is true of a lost answer and equally true of a
    // second tab that disputed a line and lost the race, and the screen told
    // both that the signature was theirs and had settled it.
    const shown = await sign(
      () => ({ status: 409, body: { error: "already_settled" } }),
      () => ({ status: 200, body: { charged: 1200, disputed_amount: 0, settled_at: 1_700_000_000_000 } })
    );
    expect(shown).toContain("What you just signed is not what settled it");
    expect(shown).toContain("¥1,200 was charged by the settlement that stands");
  });

  test("nothing answering is answered by reading the settlement, not by silence", async () => {
    // The case the receipt exists for. The member was told to open the list
    // again; a settled box is on no list, and nothing read the settlement.
    // §13.2, question 55. The screen signs with the household's own key now,
    // so the settlement that stands is read back with the signature the screen
    // actually sent rather than with a constant this file could predict.
    let sent: string | undefined;
    const shown = await sign(
      (body) => { sent = (body as { signature?: string }).signature; return { status: 0, body: {} }; },
      () => ({ status: 200, body: { charged: 1200, disputed_amount: 0, confirmation: sent } })
    );
    // **And it is not told that its signature failed**, which is what the
    // other path is told. The settlement names the signature that made it,
    // and it is the one just sent.
    expect(shown).toContain("This box has settled");
    expect(shown).toContain("carries the signature you just gave");
    expect(shown).not.toContain("is not what settled it");
    expect(shown).toContain("¥1,200");
  });

  test("nothing answering, and a settlement made by another signature, is not called this member's", async () => {
    // Review of atarasy #5: the screen said "almost certainly yours" without
    // reading which signature the settlement carries. A second tab or device
    // signs the same statement.
    const other = await sign(
      () => ({ status: 0, body: {} }),
      () => ({ status: 200, body: { charged: 1200, disputed_amount: 0, confirmation: "c29tZW9uZSBlbHNl" } })
    );
    expect(other).toContain("was not made by the signature you just gave");
    expect(other).not.toContain("carries the signature you just gave");
    // `null` is a settlement no signature made, which is knowable, not unreadable.
    const unsigned = await sign(
      () => ({ status: 0, body: {} }),
      () => ({ status: 200, body: { charged: 1200, disputed_amount: 0, confirmation: null } })
    );
    expect(unsigned).toContain("was not made by the signature you just gave");
    const unread = await sign(
      () => ({ status: 0, body: {} }),
      () => ({ status: 200, body: { charged: 1200, disputed_amount: 0 } })
    );
    expect(unread).toContain("could not read which signature made it");
    expect(unread).not.toContain("carries the signature you just gave");
  });

  test("nothing answering and no settlement standing is said plainly", async () => {
    const shown = await sign(() => ({ status: 0, body: {} }), () => ({ status: 404, body: {} }));
    // The screen stays on the statement and says so. What it must not do is
    // draw a receipt, which would claim a settlement that may not exist.
    expect(shown).toContain("Nothing answered");
    expect(shown).not.toContain("Signed.");
    expect(shown).not.toContain("This box has settled");
  });
});

describe("leaving this host (§14.3), as a member sees it", () => {
  /**
   * Opens the Account tab, then presses "Delete account". The entry point
   * moved off the Inbox and onto Account with the persistent navigation
   * (vault `80` §6.1), which is why this helper goes through the "Account"
   * nav button first rather than clicking the household's own button on
   * whatever screen used to draw it.
   */
  async function openLeave(routes: Route) {
    const app = await render((url, method, body) => {
      if (url === "/config") return { status: 200, body: CONFIG };
      if (url.startsWith("/api/offers?")) return { status: 200, body: { offers: [] } };
      return routes(url, method, body);
    });
    [...app.querySelectorAll("button")].find((b) => text(b) === "Account")!.click();
    const accountScreen = await settled();
    [...accountScreen.querySelectorAll("button")].find((b) => text(b) === "Delete account")!.click();
    return settled();
  }

  test("a blocker is drawn in plain English, an unrecognised kind is shown by its own name, and no deletion is offered", async () => {
    const app = await openLeave((url) => {
      if (url.endsWith("/leave") || url.includes("/leave")) {
        return {
          status: 200,
          body: {
            household: MEMBER.household,
            blockers: [
              { kind: "offer_in_progress", id: "o-9" },
              { kind: "co_signer", id: "mandate-other" },
              // A kind this screen has never been told about. Named rather
              // than dropped, since it is what tells the member something is
              // still holding them here.
              { kind: "a_future_kind_this_build_does_not_know", id: "x-1" },
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });
    const shown = text(app);
    expect(shown).toContain("A box or order is still open. Finish or decline it first.");
    expect(shown).toContain("You are named in another household's limits. Step down first.");
    expect(shown).toContain("a_future_kind_this_build_does_not_know");
    expect(shown).toContain("x-1");
    expect(buttons(app)).not.toContain("Delete account");
  });

  test("a clean household signs and deletes, and the page returns to its signed-out state", async () => {
    stubAuthenticator();
    const posted: { url: string; body: unknown }[] = [];
    const app = await openLeave((url, method, body) => {
      if (method === "POST") posted.push({ url, body });
      if (url.includes("/leave") && method === "GET") {
        return { status: 200, body: { household: MEMBER.household, blockers: [] } };
      }
      if (url.includes("/leave") && method === "POST") {
        return { status: 200, body: { deleted: { offers: 2, mandates: 1, identities: 1 } } };
      }
      return { status: 404, body: {} };
    });
    // D-6, requirement 4: one review screen, one act. The "I understand this
    // deletes my account" checkbox that used to gate this button is gone; the
    // review text above already says what is kept and what is not, and the
    // WebAuthn assertion below is the one explicit gesture.
    expect(app.querySelector('input[type="checkbox"]')).toBeNull();
    const del = [...app.querySelectorAll("button")].find((b) => text(b) === "Delete account") as HTMLButtonElement;
    expect(del.disabled).toBe(false);
    del.click();
    const after = await settled();
    const sent = posted.find((p) => p.url.includes("/leave"));
    expect(sent).toBeDefined();
    expect(typeof (sent!.body as { signature?: string }).signature).toBe("string");
    const shown = text(after);
    expect(shown).toContain("Account deleted");
    expect(shown).toContain("Records removed: 4");
    // §16.1's setup screen, the page's signed-out state.
    expect(buttons(after)).toContain("Create passkey");
    expect(localStorage.getItem("atarasy.member")).toBeNull();
  });

  test("a 409 at the post shows the blockers again and keeps the session", async () => {
    stubAuthenticator();
    let getLeaveCalls = 0;
    const app = await openLeave((url, method) => {
      if (url.includes("/leave") && method === "GET") {
        getLeaveCalls++;
        return {
          status: 200,
          body: {
            household: MEMBER.household,
            blockers: getLeaveCalls === 1 ? [] : [{ kind: "reservation_held", id: "o-late" }],
          },
        };
      }
      if (url.includes("/leave") && method === "POST") {
        // The shape the real engine answers with: a message, and no
        // structured `blockers` field, so the screen has to read them again.
        return { status: 409, body: { error: "leave_blocked", message: "o-late is unresolved" } };
      }
      return { status: 404, body: {} };
    });
    const del = [...app.querySelectorAll("button")].find((b) => text(b) === "Delete account") as HTMLButtonElement;
    del.click();
    const after = await settled();
    expect(getLeaveCalls).toBe(2);
    const shown = text(after);
    expect(shown).toContain("Something changed since this screen opened");
    expect(shown).toContain("Money is still held for an order.");
    expect(buttons(after)).not.toContain("Delete account");
    // The session is kept: the member is still signed in, not returned to setup.
    expect(localStorage.getItem("atarasy.member")).not.toBeNull();
    expect(buttons(after)).not.toContain("Create passkey");
  });
});

/**
 * PR 43 left a run of clause-citing explanations English-only, on the
 * reasoning that they had no iOS counterpart to copy from, and one of them
 * named the mandate on the review step to a member who had never heard that
 * word. This suite scans the rendered DOM of every screen, in both
 * languages, for the protocol vocabulary a member never signed up to read:
 * `mandate`, `presenter`, `valence`, a raw `household id` / `offer id`
 * label, `Service state`, and a clause or section citation, checked in
 * either language; and, only where the screen renders in Japanese, the raw
 * English state words `offered` and `presented` leaking past the
 * translation table (in English prose "was offered until" and "presented"
 * are ordinary words, so they are not banned there). A hit here is the
 * screen's own copy, never a business name: every merchant, maker and
 * carrier below is named so that it shares no substring with any of these
 * words, unlike `offerRow()`'s and `candidate()`'s own defaults
 * ("presenter-a", "shop-x").
 */
describe("no protocol word reaches a member, in either language", () => {
  const ALWAYS_BANNED: readonly RegExp[] = [
    /\bmandate\b/i,
    /\bpresenter\b/i,
    /\bvalence\b/i,
    /household id/i,
    /offer id/i,
    /service state/i,
    /clause\s*\d/i,
    /§\s*\d/,
  ];
  const JAPANESE_SCREEN_BANNED: readonly RegExp[] = [...ALWAYS_BANNED, /\boffered\b/i, /\bpresented\b/i];

  function assertClean(node: Element, lang: string, where: string) {
    const body = text(node);
    for (const word of lang === "ja-JP" ? JAPANESE_SCREEN_BANNED : ALWAYS_BANNED) {
      expect(body, `${where} (${lang}) matched ${word} in: ${body.slice(0, 400)}`).not.toMatch(word);
    }
  }

  /** A button by its copy key, whichever language it rendered in. */
  function findButton(container: ParentNode, key: string): HTMLButtonElement {
    const en = t("en", key);
    const ja = t("ja", key);
    const found = [...container.querySelectorAll("button")].find((b) => text(b) === en || text(b) === ja);
    if (!found) throw new Error(`no button for "${key}" (en="${en}" ja="${ja}")`);
    return found as HTMLButtonElement;
  }

  /**
   * `LANG` binds when the bundled script runs (`pickLanguage(navigator.language)`
   * at module load), not when this file does, so `navigator.language` is set
   * before each fresh `render()` re-evaluates it.
   */
  async function bothLanguages(build: () => Promise<Element>, label: string) {
    for (const lang of ["en-US", "ja-JP"]) {
      Object.defineProperty(globalThis.navigator, "language", { value: lang, configurable: true });
      assertClean(await build(), lang, label);
    }
  }

  // Fixture identifiers that share no substring with any banned word, unlike
  // `offerRow()`'s and `candidate()`'s own defaults ("presenter-a", "shop-x").
  const AGENT = "Aoyama Mercantile";
  const MAKER = "Aoyama Workshop";
  const CARRIER = "Local Courier";
  const CO_SIGNER = "Family Co-signer";
  const FULL_MANDATE = {
    id: "clean-mandate-id",
    household: MEMBER.household,
    ceiling_out_of_network: 100_000,
    ceiling_daily: 5_000,
    cooling_seconds: 3_600,
    co_signers: [CO_SIGNER],
    lapses_at: 9_999_999_999_999,
    version: 3,
  };
  const CLEAN_STANDING = { merchant: AGENT, product: null, version: "d-1", items: [{ label: "returns", value: "as published" }] };

  test("setup", async () => {
    await bothLanguages(() => render(() => ({ status: 404, body: {} }), null), "setup");
  });

  test("account, with About this account open", async () => {
    await bothLanguages(async () => {
      const app = await render((url) => (url === "/config" ? { status: 200, body: CONFIG } : url.startsWith("/api/offers?") ? { status: 200, body: { offers: [] } } : { status: 404, body: {} }));
      findButton(app, "Account").click();
      const account = await settled();
      account.querySelector("details summary")?.dispatchEvent(new Event("click", { bubbles: true }));
      return account;
    }, "account");
  });

  test("the approval screen and its review step, with a price band, a reminder, an exploration tag, a gift and an excluded line", async () => {
    const candidates = [
      candidate({ id: "c-1", merchant: AGENT, maker: MAKER, ships: CARRIER, is_exploration: true }),
      candidate({ id: "c-2", product: "miso-a", merchant: AGENT, maker: MAKER, ships: CARRIER, given_by: MAKER, disclosure: { merchant: AGENT, product: null } }),
    ];
    await bothLanguages(async () => {
      const app = await render((url) => {
        if (url === "/config") return { status: 200, body: { presenters: [AGENT] } };
        if (url.startsWith("/api/offers?")) return { status: 200, body: { offers: [offerRow({ presenter: AGENT, candidates: [rowCand({ id: "c-1" })] })] } };
        if (url.includes("/_node/mandates/")) return { status: 200, body: FULL_MANDATE };
        if (url.includes("/approval")) {
          return {
            status: 200,
            body: {
              offer: "o-1", presenter: AGENT, expires_at: 9_999_999_999_999, reminded: true,
              price_band: { min: 500, max: 1500 },
              mandate: { kind: "standing", scope: "groceries", lapses_at: 9_999_999_999_999 },
              candidates, disclosures: [CLEAN_STANDING], carriage: 300,
              excluded: [{ product: "coffee-a", reason: "outside_mandate" }],
            },
          };
        }
        return { status: 404, body: {} };
      });
      findButton(app, "Open").click();
      const browsing = await settled();
      assertClean(browsing, (navigator as { language: string }).language, "approval (browsing)");
      findButton(document, "Keep").click();
      findButton(document, "Review").click();
      return settled();
    }, "approval (review)");
  });

  test("protections (Limits), with co-signers named", async () => {
    await bothLanguages(async () => {
      const app = await render((url) => {
        if (url === "/config") return { status: 200, body: CONFIG };
        if (url.startsWith("/api/offers?")) return { status: 200, body: { offers: [] } };
        if (url.includes("/_node/mandates/")) return { status: 200, body: FULL_MANDATE };
        return { status: 404, body: {} };
      });
      findButton(app, "Limits").click();
      return settled();
    }, "protections");
  });

  test("the statement screen and its review step", async () => {
    const LINE = { candidate: "c-1", product: "tea-a", merchant: AGENT, maker: MAKER, ships: CARRIER, given_by: null, valence: "consumed", quantity: 1, unit_price: 1200, amount: 1200, disclosure: { merchant: AGENT, product: null } };
    await bothLanguages(async () => {
      const app = await render((url) => {
        if (url === "/config") return { status: 200, body: { presenters: [AGENT] } };
        if (url.startsWith("/api/offers?")) {
          return { status: 200, body: { offers: [offerRow({ presenter: AGENT, binding: "physical", state: "decided", candidates: [rowCand({ id: "c-1", valence: "consumed" })] })] } };
        }
        if (url.includes("/statement")) return { status: 200, body: { offer: "o-1", household: MEMBER.household, expires_at: 9_999_999_999_999, lines: [LINE], disclosures: [CLEAN_STANDING], carriage: 500 } };
        return { status: 404, body: {} };
      });
      findButton(app, "Open").click();
      const browsing = await settled();
      assertClean(browsing, (navigator as { language: string }).language, "statement (browsing)");
      findButton(document, "Review and sign").click();
      return settled();
    }, "statement (review)");
  });

  test("leaving this host, with a co-signer blocker", async () => {
    await bothLanguages(async () => {
      const app = await render((url) => {
        if (url === "/config") return { status: 200, body: CONFIG };
        if (url.startsWith("/api/offers?")) return { status: 200, body: { offers: [] } };
        if (url.includes("/leave")) return { status: 200, body: { household: MEMBER.household, blockers: [{ kind: "co_signer", id: "clean-blocker-id" }] } };
        return { status: 404, body: {} };
      });
      findButton(app, "Account").click();
      const account = await settled();
      findButton(account, "Delete account").click();
      return settled();
    }, "leave");
  });
});
