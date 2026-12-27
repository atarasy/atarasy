import { MemberWebError, type MemberWebClient } from "./member-api.js";
import type { DecisionChoice, DecisionDraft, DecisionReview } from "./member-decision.js";
import { RecoveryUnavailable, recoveryUnavailableMessage } from "./member-recovery-check.js";

type Translate = (key: string, ...args: (string | number)[]) => string;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

export function decisionView(
  client: MemberWebClient, draft: DecisionDraft, L: Translate, language: string,
  exit: (message?: string) => void,
): HTMLElement {
  const section = element("section");
  const status = element("p");
  status.setAttribute("role", "status");
  const choices = new Map<string, DecisionChoice>();
  const amount = (n: number) => new Intl.NumberFormat(language).format(n);
  const date = (n: number) => new Date(n).toLocaleString(language);
  let busy = false;
  let buttons: HTMLButtonElement[] = [];

  async function work(action: () => Promise<void>, error: string) {
    if (busy) return;
    busy = true;
    buttons.forEach(button => { button.disabled = true; });
    status.textContent = "";
    try {
      await action();
    } catch (failure) {
      if (failure instanceof MemberWebError && failure.code === "operation_finished") {
        status.textContent = L("This review is closed. Return to the offer to check its history.");
      } else {
        status.textContent = L(failure instanceof RecoveryUnavailable ? recoveryUnavailableMessage : error);
      }
    } finally {
      busy = false;
      buttons.forEach(button => { button.disabled = false; });
    }
  }

  function draw(review?: DecisionReview) {
    const form = element("form");
    form.className = "decision";
    const heading = element("h2", L(review ? "Confirm your decision" : "Choose for each item"));
    heading.tabIndex = -1;
    form.append(heading, element("p", draft.offer.presenter),
      element("p", L("Scope: %@.", draft.scope)),
      element("p", L("Offer closes %@.", date(draft.expiresAt))));
    if (draft.band) form.append(element("p", L("Price range: %@–%@.", amount(draft.band.min), amount(draft.band.max))));
    for (const line of draft.lines) {
      const item = element("fieldset");
      item.append(element("legend", line.title),
        element("p", L("%@ × %@ per unit", amount(line.quantity), amount(line.unitPrice))),
        element("p", L("Sold by %@ · Made by %@ · Ships with %@", line.merchant, line.maker, line.carrier)));
      if (line.giver) item.append(element("p", L("Gift from %@", line.giver)));
      if (line.exploration) item.append(element("p", L("Exploration")));
      if (line.alternatives.length) item.append(element("p", L("Alternatives: %@", line.alternatives.join(", "))));
      item.append(element("p", L("Reason to decline: %@", line.argument)));
      for (const { block, scope } of line.terms) {
        const terms = element("dl");
        for (const field of block.items) terms.append(element("dt", field.label), element("dd", field.value));
        if (block.contact) terms.append(element("dt", L("Contact")), element("dd", block.contact.value));
        item.append(element("h3", L(scope === "product" ? "Product terms" : "Shop terms")), terms);
      }
      if (review) {
        item.append(element("p", L(choices.get(line.id) === "keep" ? "Keep" : "Decline")));
      } else {
        for (const value of ["keep", "decline"] as const) {
          const label = element("label", L(value === "keep" ? "Keep" : "Decline"));
          const input = element("input");
          input.type = "radio";
          input.name = line.id;
          input.required = true;
          input.checked = choices.get(line.id) === value;
          input.onchange = () => { choices.set(line.id, value); };
          label.prepend(input);
          item.append(label);
        }
      }
      form.append(item);
    }
    const limits = element("section");
    limits.append(element("h3", L("Limits")),
      element("p", L("Outside-network limit: %@.", amount(draft.limit.outside))),
      element("p", L("Limits expire %@.", date(draft.limit.lapsesAt))));
    if (draft.limit.daily !== null) limits.append(element("p", L("Daily limit: %@.", amount(draft.limit.daily))));
    if (draft.limit.cooling !== null) limits.append(element("p", L("Cooling window: %@ seconds.", amount(draft.limit.cooling))));
    if (draft.limit.signers.length) limits.append(element("p", L("Co-signers: %@.", draft.limit.signers.join(", "))));
    form.append(limits, element("p", L("Carriage: %@.", amount(draft.carriage))));
    if (review) {
      form.append(element("p", L("Goods: %@.", amount(review.goods))),
        element("p", L("Total in this review: %@.", amount(review.total))),
        element("p", L("Amounts are shown in the host’s units.")),
        element("p", L("Review expires %@.", date(review.expiresAt))));
    }
    const proceed = element("button", L(review ? "Sign with passkey" : "Review decision"));
    const cancel = element("button", L("Back"));
    cancel.type = "button";
    cancel.onclick = () => void work(async () => { await client.closeOperation(); exit(); }, "The review could not be closed.");
    form.onsubmit = event => {
      event.preventDefault();
      void work(async () => {
        if (!review) {
          draw(await client.prepareDecision(choices));
          return;
        }
        if (await client.confirmDecision()) {
          await client.closeOperation();
          exit(L("Decision recorded"));
        } else {
          showUnknown();
        }
      }, review ? "The decision was not sent. Check the review and try again." : "The reviewed terms could not be confirmed.");
    };
    buttons = [proceed, cancel];
    form.append(proceed, cancel);
    section.replaceChildren(form, status);
    heading.focus();
  }

  function showUnknown() {
    const check = element("button", L("Check result"));
    const title = element("h2", L("Result not known yet"));
    status.textContent = L("Check the recorded result before signing again.");
    check.onclick = () => void work(async () => {
      if (await client.checkDecision()) {
        await client.closeOperation();
        exit(L("Decision recorded"));
      } else {
        status.textContent = L("Result not known yet");
      }
    }, "Result not known yet");
    buttons = [check];
    section.replaceChildren(title, status, check);
    check.focus();
  }

  draw();
  return section;
}
