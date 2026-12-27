import { MemberWebError, type MemberWebClient } from "./member-api.js";
import { withdrawalDisplay, type WithdrawalReview } from "./member-withdrawal.js";
import { RecoveryUnavailable, recoveryUnavailableMessage } from "./member-recovery-check.js";

type Translate = (key: string, ...args: (string | number)[]) => string;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

export function withdrawalView(client: MemberWebClient, review: WithdrawalReview, L: Translate, language: string,
  exit: (message?: string) => void): HTMLElement {
  const panel = element("section");
  const status = element("p");
  status.setAttribute("role", "status");
  const decision = withdrawalDisplay(review.original);
  const amount = new Intl.NumberFormat(language);
  const heading = element("h2", L("Review withdrawal"));
  heading.tabIndex = -1;
  const lines = element("ul");
  for (const line of decision.lines) {
    lines.append(element("li", L(line.kept ? "Kept %@ from %@." : "Declined %@ from %@.", line.title, line.merchant)));
  }
  const back = element("button", L("Back"));
  const submit = element("button", L("Sign withdrawal with passkey"));
  let busy = false;
  let controls = [back, submit];
  async function work(action: () => Promise<void>, error: string) {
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
        status.textContent = L(failure instanceof RecoveryUnavailable ? recoveryUnavailableMessage : error);
      }
    } finally {
      busy = false;
      for (const control of controls) control.disabled = false;
    }
  }
  async function recorded() {
    await client.closeOperation();
    exit(L("Withdrawal recorded"));
  }
  function unknown() {
    const check = element("button", L("Check result"));
    controls = [check];
    const title = element("h2", L("Result not known yet"));
    status.textContent = L("Check the recorded result before signing again.");
    panel.replaceChildren(title, status, check);
    check.onclick = () => void work(async () => {
      if (await client.checkWithdrawal()) await recorded();
      else status.textContent = L("Result not known yet");
    }, "Result not known yet");
    check.focus();
  }
  submit.onclick = () => void work(async () => {
    if (await client.confirmWithdrawal()) await recorded();
    else unknown();
  }, "The withdrawal was not sent. Review it and try again.");
  back.onclick = () => void work(async () => { await client.closeOperation(); exit(); }, "The review could not be closed.");
  panel.append(heading, element("p", decision.presenter), lines,
    element("p", L("Goods: %@.", amount.format(decision.goods))),
    element("p", L("Carriage: %@.", amount.format(decision.carriage))),
    element("p", L("Total in this review: %@.", amount.format(decision.total))),
    element("p", L("Amounts are shown in the host’s units.")),
    element("p", L("Cooling window ends %@.", new Date(review.coolingEndsAt).toLocaleString(language))),
    element("p", L("Review expires %@.", new Date(review.expiresAt).toLocaleString(language))),
    element("p", L("Signing takes back this decision.")),
    submit, back, status);
  return panel;
}
