import type { MemberWebClient } from "./member-api.js";
import type { Mandate } from "../shared/mandate.js";

type Translate = (key: string, ...args: (string | number)[]) => string;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function mandateView(
  client: MemberWebClient, value: { mandate: Mandate; awaitingSignature: boolean } | undefined,
  L: Translate, language: string, exit: (message?: string) => void,
): HTMLElement {
  const section = document.createElement("section");
  const heading = element("h2", L(value?.awaitingSignature ? "Review and sign your limits" : "Limits"));
  heading.tabIndex = -1;
  const status = element("p", "");
  status.setAttribute("role", "status");
  const back = element("button", L("Back"));
  back.onclick = () => { client.closeInitialMandate(); exit(); };
  section.append(heading);
  if (!value) {
    section.append(element("p", L("No limits are recorded for this account yet.")), back);
    return section;
  }

  const { mandate, awaitingSignature } = value;
  const count = new Intl.NumberFormat(language);
  const amount = (n: number) => count.format(n);
  const date = new Date(mandate.lapses_at).toLocaleString(language);
  section.append(
    element("p", L("Outside-network limit: %@.", amount(mandate.ceiling_out_of_network))),
    element("p", mandate.ceiling_daily === null ? L("No daily limit") : L("Daily limit: %@.", amount(mandate.ceiling_daily))),
    element("p", mandate.cooling_seconds === null ? L("No cooling window") : L("Cooling window: %@ seconds.", amount(mandate.cooling_seconds))),
    element("p", mandate.co_signers.length ? L("Co-signers: %@.", mandate.co_signers.join(", ")) : L("No co-signers")),
    element("p", L("Limits %@", mandate.version)),
    element("p", L("Limits expire %@.", date)),
    element("p", L("Amounts are shown in the host’s units.")),
    status,
  );
  if (!awaitingSignature) {
    section.append(back);
    return section;
  }

  const sign = element("button", L("Sign with passkey"));
  const check = element("button", L("Check limits"));
  check.onclick = async () => {
    check.disabled = true;
    if (await client.checkInitialMandate()) {
      exit(L("Limits recorded"));
    } else {
      status.textContent = L("The recorded limits could not be confirmed yet.");
      check.disabled = false;
    }
  };
  sign.onclick = async () => {
    if (sign.disabled) return;
    sign.disabled = back.disabled = true;
    status.textContent = "";
    try {
      if (await client.confirmInitialMandate()) {
        exit(L("Limits recorded"));
      } else {
        status.textContent = L("The recorded limits could not be confirmed yet.");
        sign.replaceWith(check);
        back.remove();
        check.focus();
      }
    } catch {
      status.textContent = L("The signature was not sent. Review your limits and try again.");
      sign.disabled = back.disabled = false;
    }
  };
  section.append(sign, back);
  return section;
}
