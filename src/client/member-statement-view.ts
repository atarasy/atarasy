import { disputable, statementTotal } from "../shared/screen.js";
import { MemberWebError, type MemberWebClient } from "./member-api.js";
import type { PhysicalLine, StatementDraft, StatementReview } from "./member-statement.js";
import { RecoveryUnavailable, recoveryUnavailableMessage } from "./member-recovery-check.js";

type Translate = (key: string, ...args: (string | number)[]) => string;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

const states: Record<PhysicalLine["valence"], string> = {
  kept: "Kept", defaulted: "Kept by default", consumed: "Recorded as used", lost: "Recorded as missing",
};

export function physicalStatementView(client: MemberWebClient, draft: StatementDraft, L: Translate, language: string, exit: (message?: string) => void): HTMLElement {
  const panel = element("section");
  const status = element("p");
  status.setAttribute("role", "status");
  const selected = new Set<string>();
  const amounts = new Intl.NumberFormat(language);
  let busy = false;
  let controls: (HTMLButtonElement | HTMLInputElement)[] = [];

  async function work(action: () => Promise<void>, message: string) {
    if (busy) return;
    busy = true;
    for (const control of controls) control.disabled = true;
    status.textContent = "";
    try {
      await action();
    } catch (failure) {
      if (failure instanceof MemberWebError && failure.code === "operation_finished") {
        status.textContent = L("This review is closed. Return to the offer to check its history.");
      } else {
        status.textContent = L(failure instanceof RecoveryUnavailable ? recoveryUnavailableMessage : message);
      }
    } finally {
      busy = false;
      for (const control of controls) control.disabled = false;
    }
  }

  async function recorded(charged: number) {
    await client.closeOperation();
    exit(L("Statement recorded. Goods charged: %@. Carriage is separate.", amounts.format(charged)));
  }

  function unknown() {
    const heading = element("h2", L("Result not known yet"));
    status.textContent = L("Check the recorded result before signing again.");
    const check = element("button", L("Check result"));
    check.onclick = () => void work(async () => {
      const charged = await client.checkStatement();
      if (charged === undefined) status.textContent = L("Result not known yet");
      else await recorded(charged);
    }, "Result not known yet");
    controls = [check];
    panel.replaceChildren(heading, status, check);
    check.focus();
  }

  function draw(review?: StatementReview) {
    const heading = element("h2", L(review ? "Review the statement" : "Statement"));
    heading.tabIndex = -1;
    const form = element("form");
    const choices: HTMLInputElement[] = [];
    form.className = "decision";
    form.append(heading, element("p", draft.offer.presenter));
    const total = element("p");
    const updateTotal = () => {
      total.textContent = L("Goods to charge: %@.", amounts.format(review?.charged ?? statementTotal(draft.lines, selected)));
    };
    for (const line of draft.lines) {
      const item = element("fieldset");
      item.append(element("legend", line.title), element("p", L(states[line.valence])),
        element("p", L("%@ × %@ per unit", amounts.format(line.quantity), amounts.format(line.unitPrice))),
        element("p", L("Line amount: %@.", amounts.format(line.amount))),
        element("p", L("Sold by %@ · Made by %@ · Ships with %@", line.merchant, line.maker, line.carrier)));
      if (line.giver) item.append(element("p", L("Gift from %@", line.giver)));
      if (line.note) item.append(element("p", L("Collection note: %@", line.note)));
      for (const { block, scope } of line.terms) {
        const terms = element("dl");
        for (const field of block.items) terms.append(element("dt", field.label), element("dd", field.value));
        if (block.contact) terms.append(element("dt", L("Contact")), element("dd", block.contact.value));
        item.append(element("h3", L(scope === "product" ? "Product terms" : "Shop terms")), terms);
      }
      if (review) {
        if (review.disputed.has(line.candidate)) item.append(element("p", L("Disputed")));
      } else if (disputable(line)) {
        const label = element("label", L("Dispute this line"));
        const input = element("input");
        input.type = "checkbox";
        input.checked = selected.has(line.candidate);
        input.onchange = () => {
          if (input.checked) selected.add(line.candidate);
          else selected.delete(line.candidate);
          updateTotal();
        };
        label.prepend(input);
        item.append(label);
        choices.push(input);
      }
      form.append(item);
    }
    if (review) {
      form.append(element("p", L("Signing confirms what the collection recorded, except the lines you marked, and lets %@ charge the goods amount below.", draft.offer.presenter)));
      if (draft.lines.some(line => line.valence === "lost")) {
        form.append(element("p", L("Signing shows you were told which items the collection did not find. It is not you agreeing they are missing or taking responsibility for them; you are never charged for them, and you can say any of them was there.")));
      }
    }
    updateTotal();
    form.append(total, element("p", L("Carriage: %@.", amounts.format(draft.carriage))),
      element("p", L("Carriage is separate from the goods charge.")),
      element("p", L("Amounts are shown in the host’s units.")));
    const back = element("button", L("Back"));
    back.type = "button";
    back.onclick = () => void work(async () => { await client.closeOperation(); exit(); }, "The review could not be closed.");
    const proceed = element("button", L(review ? "Sign this statement" : "Review the statement"));
    form.onsubmit = event => {
      event.preventDefault();
      void work(async () => {
        if (!review) draw(await client.prepareStatement(selected));
        else {
          const charged = await client.confirmStatement();
          if (charged === undefined) unknown();
          else await recorded(charged);
        }
      }, review ? "The statement was not sent. Review it and try again." : "The reviewed terms could not be confirmed.");
    };
    controls = [...choices, proceed, back];
    form.append(proceed, back);
    panel.replaceChildren(form, status);
    heading.focus();
  }

  draw();
  return panel;
}
