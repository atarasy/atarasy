import { pickLanguage, t } from "./copy.js";
import { MemberWebClient, MemberWebError, type MemberOffer } from "./member-api.js";
import { decisionView } from "./member-decision-view.js";
import { mandateView } from "./member-mandate-view.js";
import { physicalStatementView } from "./member-statement-view.js";
import { withdrawalView } from "./member-withdrawal-view.js";

const language = pickLanguage(navigator.language);
const L = (key: string, ...args: (string | number)[]) => t(language, key, ...args);
document.documentElement.lang = language;
const app = document.querySelector("main")!;
const client = new MemberWebClient(document.querySelector<HTMLMetaElement>('meta[name="atarasy-environment"]')?.content);
let view = 0;
let expirationTimer = 0;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function statusLine(): HTMLParagraphElement {
  const line = element("p");
  line.setAttribute("role", "status");
  return line;
}

function errorText(error: unknown): string {
  if (error instanceof MemberWebError && error.code === "unsupported") {
    return L("Use a current browser with passkey support.");
  }
  if (error instanceof MemberWebError && error.code === "session") return L("Sign in to continue.");
  return L("The member service did not complete the request.");
}

function showSignIn(message?: string): void {
  view++;
  window.clearTimeout(expirationTimer);
  const signIn = element("button", L("Sign in with passkey"));
  const invite = element("input");
  invite.type = "password";
  invite.name = "invitation";
  invite.autocomplete = "off";
  invite.maxLength = 512;
  invite.required = true;
  const label = element("label", L("Invitation code"));
  label.append(invite);
  const create = element("button", L("Create passkey"));
  create.type = "submit";
  const invitation = element("form");
  invitation.append(label, create);
  const enrollment = element("details");
  enrollment.append(element("summary", L("Use an invitation")), invitation);
  const status = statusLine();
  if (message) status.textContent = message;
  const current = view;
  const work = async (action: () => Promise<void>) => {
    if (signIn.disabled) return;
    signIn.disabled = create.disabled = invite.disabled = true;
    status.textContent = "";
    try {
      await action();
    } catch (error) {
      if (current === view) status.textContent = errorText(error);
    } finally {
      signIn.disabled = create.disabled = invite.disabled = false;
    }
  };
  signIn.onclick = () => void work(async () => {
    const expiresAt = await client.signIn();
    if (current === view) showInbox(expiresAt);
  });
  invitation.onsubmit = event => {
    event.preventDefault();
    const code = invite.value.trim();
    invite.value = "";
    if (!code) return;
    void work(async () => {
      await client.enroll(code);
      if (current === view) {
        enrollment.open = false;
        status.textContent = L("Passkey created. Sign in to continue.");
        signIn.focus();
      }
    });
  };
  app.replaceChildren(element("h1", "Atarasy"), signIn, enrollment, status);
}

function showInbox(expiresAt: number): void {
  const current = ++view;
  const heading = element("h1", L("Inbox"));
  const refresh = element("button", L("Refresh"));
  const limits = element("button", L("Limits"));
  const signOut = element("button", L("Sign out"));
  const status = statusLine();
  const list = element("ul");
  list.className = "offers";
  const actions = element("div");
  actions.className = "actions";
  actions.append(refresh, limits, signOut);
  app.replaceChildren(heading, actions, status, list);
  const expire = () => {
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      client.clear();
      showSignIn(L("Sign in to continue."));
    } else {
      expirationTimer = window.setTimeout(expire, Math.min(remaining, 2_147_483_647));
    }
  };
  expire();
  function previousOperation(): void {
    const item = element("li");
    const title = element("h2", L("Check your previous submission"));
    const check = element("button", L("Check result"));
    const cancel = element("button", L("Cancel pending submission"));
    cancel.hidden = true;
    const clear = element("button", L("Clear saved check"));
    clear.hidden = true;
    let closedStatement: string | undefined;
    async function work(action: () => Promise<string | undefined>) {
      if (check.disabled || current !== view) return;
      check.disabled = cancel.disabled = clear.disabled = refresh.disabled = true;
      status.textContent = L("Loading.");
      let message: string | undefined;
      try {
        message = await action();
      } catch {
        if (current === view) status.textContent = L("The previous result is still unknown.");
      } finally {
        check.disabled = cancel.disabled = clear.disabled = refresh.disabled = false;
      }
      if (message && current === view) await load(L(message));
    }
    check.onclick = () => void work(async () => {
      const result = await client.checkPreviousOperation();
      if (current !== view) return;
      closedStatement = typeof result === "object" ? result.closedStatement : undefined;
      clear.hidden = closedStatement === undefined;
      if (closedStatement) {
        cancel.hidden = true;
        status.textContent = L("The offer has a recorded statement. Your saved check could not verify its receipt. You can clear the check and read the offer history.");
        return;
      }
      if (result === "committed") return "Your previous submission was recorded.";
      if (result === "cancelled") return "The previous submission did not take effect.";
      if (result === "none") return "There is no saved submission.";
      cancel.hidden = result !== "prepared";
      status.textContent = L(result === "prepared" ? "The host has only prepared this submission. You can check again or cancel it." : "The previous result is still unknown.");
    });
    cancel.onclick = () => void work(async () => {
      await client.cancelPreviousOperation();
      return "The previous submission did not take effect.";
    });
    clear.onclick = () => void work(async () => {
      if (!closedStatement) return;
      const result = await client.checkPreviousOperation(closedStatement);
      if (result === "statement_check_cleared") return "Saved check cleared. Open the offer history to see what was recorded.";
      if (result === "committed") return "Your previous submission was recorded.";
      clear.hidden = true;
      closedStatement = undefined;
      status.textContent = L("The previous result is still unknown.");
    });
    item.append(title, check, cancel, clear);
    list.replaceChildren(item);
    status.textContent = L("Check the result before signing again.");
  }
  async function showOperationHistory(offer: MemberOffer, before?: string) {
    if (refresh.disabled || current !== view) return;
    refresh.disabled = true;
    status.textContent = L("Loading.");
    try {
      const history = await client.operationHistory(offer, before);
      if (current !== view) return;
      const heading = element("h2", L("Submission history"));
      heading.tabIndex = -1;
      const back = element("button", L("Back to offers"));
      back.onclick = () => void load();
      const panel = element("li");
      const results = element("ul");
      const names = {
        physical_statement: "Statement",
        digital_decision: "Decision",
        digital_withdrawal: "Withdrawal",
      } as const;
      const descriptions = {
        prepared: "Prepared, awaiting submission",
        dispatching: "Result not yet confirmed",
        uncertain: "Result not yet confirmed",
        committed: "Recorded",
        cancelled: "Cancelled",
        refused: "Refused",
        expired: "Expired before submission",
      } as const;
      for (const entry of history.entries) {
        const row = element("li");
        const date = new Date(entry.createdAt);
        if (Number.isNaN(date.getTime())) throw new MemberWebError("malformed");
        row.append(element("strong", L(names[entry.kind])), element("p", L(descriptions[entry.state])));
        if (!entry.current) row.append(element("p", L("Earlier offer version")));
        row.append(element("p", date.toLocaleString(language)));
        results.append(row);
      }
      panel.append(heading, element("p", offer.products.join(", ") || L("Offer")), back);
      if (history.entries.length) panel.append(results);
      else panel.append(element("p", L("There are no submissions for this offer.")));
      if (history.next) {
        const older = element("button", L("Older submissions"));
        older.onclick = () => void showOperationHistory(offer, history.next ?? undefined);
        panel.append(older);
      }
      list.replaceChildren(panel);
      status.textContent = "";
      heading.focus();
    } catch (error) {
      if (current === view) status.textContent = errorText(error);
    } finally {
      refresh.disabled = false;
    }
  }

  async function load(message?: string) {
    if (refresh.disabled || current !== view) return;
    refresh.disabled = true;
    status.textContent = L("Loading.");
    list.replaceChildren();
    try {
      if (client.hasPreviousOperation()) {
        previousOperation();
        return;
      }
      const offers = await client.offers();
      if (current !== view) return;
      for (const offer of offers) {
        const item = element("li");
        item.append(element("h2", offer.products.join(", ") || L("Offer")), element("p", offer.presenter));
        const { decision, statement, withdrawal } = offer;
        if (decision || statement || withdrawal) {
          const open = element("button", L(decision ? "Open" : statement ? "Open statement" : withdrawal?.needsLookup ? "Check withdrawal" : "Review withdrawal"));
          open.onclick = async () => {
            if (refresh.disabled || current !== view) return;
            refresh.disabled = true;
            status.textContent = L("Loading.");
            try {
              const exit = (notice?: string) => {
                if (current !== view) return;
                refresh.disabled = false;
                void load(notice);
              };
              let review: HTMLElement;
              if (decision) {
                const draft = await client.openDecision(decision);
                if (current !== view) return;
                review = decisionView(client, draft, L, language, exit);
              } else if (statement) {
                const draft = await client.openStatement(statement);
                if (current !== view) return;
                review = physicalStatementView(client, draft, L, language, exit);
              } else if (withdrawal) {
                const draft = await client.prepareWithdrawal(withdrawal);
                if (current !== view) return;
                review = withdrawalView(client, draft, L, language, exit);
              } else {
                return;
              }
              status.textContent = "";
              const panel = element("li");
              panel.append(review);
              list.replaceChildren(panel);
              review.querySelector("h2")?.focus();
            } catch (error) {
              if (current !== view) return;
              refresh.disabled = false;
              status.textContent = withdrawal && error instanceof MemberWebError && error.status === 404
                ? L("Withdrawal is unavailable. The cooling window may have closed.") : errorText(error);
            }
          };
          item.append(open);
        }
        const history = element("button", L("Submission history"));
        history.onclick = () => void showOperationHistory(offer);
        item.append(history);
        list.append(item);
      }
      status.textContent = message ?? (offers.length ? "" : L("Nothing is waiting."));
    } catch (error) {
      if (current !== view) return;
      if (error instanceof MemberWebError && error.code === "session") {
        client.clear();
        showSignIn(errorText(error));
      } else {
        status.textContent = errorText(error);
      }
    } finally {
      refresh.disabled = false;
    }
  }
  refresh.onclick = () => void load();
  limits.onclick = async () => {
    if (refresh.disabled || current !== view) return;
    refresh.disabled = true;
    status.textContent = L("Loading.");
    try {
      const initial = await client.openInitialMandate();
      if (current !== view) return;
      status.textContent = "";
      const review = mandateView(client, initial, L, language, notice => {
        if (current !== view) return;
        refresh.disabled = false;
        void load(notice);
      });
      const panel = element("li");
      panel.append(review);
      list.replaceChildren(panel);
      review.querySelector("h2")?.focus();
    } catch (error) {
      if (current !== view) return;
      refresh.disabled = false;
      status.textContent = errorText(error);
    }
  };
  signOut.onclick = () => {
    const pending = client.signOut();
    showSignIn();
    const signedOutView = view;
    void pending.catch(() => {
      if (signedOutView === view) showSignIn(L("Signed out here. Server sign-out could not be confirmed."));
    });
  };
  void load();
}

window.addEventListener("pagehide", () => {
  client.clear();
  showSignIn();
});
showSignIn();
