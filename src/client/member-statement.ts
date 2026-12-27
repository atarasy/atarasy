import { canonicalStatement, type StatementLine } from "../shared/canonical.js";
import { goodsTitle } from "../shared/format.js";
import { disputable, statementTotal } from "../shared/screen.js";
import {
  challengeFor, checkedDisclosures, governingTerms, list, number, object, preparedOperation,
  requireValue, stable, text, uuid, type Json, type OfferScope, type PreparedOperation,
} from "./member-operation.js";

export type PhysicalLine = Omit<StatementLine, "disputed"> & {
  title: string; merchant: string; maker: string; carrier: string; note: string | null;
  quantity: number; unitPrice: number; giver: string | null;
  terms: ReturnType<typeof governingTerms>;
};

export type StatementDraft = {
  offer: OfferScope; household: string; carriage: number; lines: PhysicalLine[];
  terms: Json; mandate: Json; inventory: Map<string, Json>;
};

export type StatementReview = PreparedOperation & {
  draft: StatementDraft; disputed: Set<string>; charged: number;
};

const profile = "atarasy.member-statement-authorisation.1";

function names(row: Json): string {
  return stable([row.product, row.name ?? null, row.variant ?? null, row.merchant, row.maker, row.ships]);
}

function signedLines(lines: PhysicalLine[], disputed: ReadonlySet<string>): StatementLine[] {
  return lines.map(({ candidate, valence, amount }) => ({ candidate, valence, amount, disputed: disputed.has(candidate) }));
}

export async function statementDraft(offer: OfferScope, household: string, detail: Json, statement: Json, mandate: Json): Promise<StatementDraft> {
  requireValue(detail.id === offer.id && detail.household === household && detail.presenter === offer.presenter &&
    detail.binding === "physical" && detail.giver === null && (detail.state === "decided" || detail.state === "expired") &&
    statement.offer === offer.id && statement.household === household && statement.expires_at === detail.expires_at &&
    mandate.id === detail.mandate && mandate.household === household && stable(statement.disclosures) === stable(detail.disclosures));
  const { challenge, ...terms } = statement;
  const carriage = number(terms.carriage);
  const candidates = list(detail.candidates).map(object);
  const inventory = new Map(candidates.map(candidate => [text(candidate.id), candidate]));
  requireValue(inventory.size === candidates.length && candidates.every(candidate => uuid.test(text(candidate.id)) &&
    ["kept", "defaulted", "consumed", "lost", "returned"].includes(String(candidate.valence))));
  const disclosures = checkedDisclosures(terms.disclosures);
  const seen = new Set<string>();
  const lines = list(terms.lines).map<PhysicalLine>(row => {
    const line = object(row);
    const candidate = text(line.candidate);
    const original = inventory.get(candidate);
    requireValue(original && !seen.has(candidate) && names(line) === names(original) && line.quantity === original.quantity &&
      line.unit_price === original.unit_price && line.given_by === original.given_by && line.valence === original.valence);
    const { valence } = line;
    requireValue(valence === "kept" || valence === "defaulted" || valence === "consumed" || (valence === "lost" && original.collected_as === "missing"));
    const price = number(line.unit_price);
    const quantity = number(line.quantity);
    requireValue(quantity > 0 && Number.isSafeInteger(price * quantity) &&
      (line.given_by === null || typeof line.given_by === "string"));
    const amount = valence === "lost" || line.given_by ? 0 : price * quantity;
    requireValue(line.amount === amount && (line.note == null || (valence === "lost" && typeof line.note === "string")));
    seen.add(candidate);
    return {
      candidate, valence, amount, title: goodsTitle({ product: text(line.product), name: typeof line.name === "string" ? line.name : null,
        variant: typeof line.variant === "string" ? line.variant : null }), merchant: text(line.merchant), maker: text(line.maker),
      carrier: text(line.ships), note: line.note ?? null, terms: governingTerms(disclosures, line),
      quantity, unitPrice: price, giver: line.given_by,
    };
  });
  requireValue(lines.some(disputable) && candidates.every(candidate => seen.has(text(candidate.id)) ||
    candidate.valence === "returned" || (candidate.valence === "lost" && candidate.collected_as !== "missing")));
  number(statementTotal(lines, new Set()));
  const unsigned = canonicalStatement(offer.id, carriage, signedLines(lines, new Set()));
  requireValue(challenge === await challengeFor(unsigned));
  return { offer, household, carriage, lines, terms, mandate, inventory };
}

export async function statementReview(reply: Json, draft: StatementDraft, selection: ReadonlySet<string>, environment: string, sessionExpiry: number): Promise<StatementReview> {
  const disputed = new Set(selection);
  requireValue([...disputed].every(id => draft.lines.some(line => line.candidate === id && disputable(line))));
  requireValue(Object.keys(reply).sort().join(",") ===
    "authorisation,canonical,expiresAt,operationID,operationState,profile,publicKey,requestDigest,review,reviewedRevision" &&
    reply.authorisation === "prepared");
  const expected = canonicalStatement(draft.offer.id, draft.carriage, signedLines(draft.lines, disputed));
  const review = object(reply.review);
  requireValue(Object.keys(review).sort().join(",") === "disputed,mandate,statement" &&
    stable(review.statement) === stable(draft.terms) && stable(review.mandate) === stable(draft.mandate) &&
    stable(review.disputed) === stable([...disputed].sort()));
  const operation = await preparedOperation(reply, profile, expected, environment, Math.min(sessionExpiry, number(draft.mandate.lapses_at)));
  return { ...operation, draft, disputed, charged: number(statementTotal(draft.lines, disputed)) };
}

export function closedStatementReview(
  reply: Json, operationID: string, offer: string, household: string, credential: string,
): boolean {
  if (reply.profile !== profile || reply.operationID !== operationID ||
      reply.operationState !== "committed" || reply.authorisation !== "verified") return false;
  const { statement, mandate } = object(reply.review);
  const statementScope = object(statement);
  const mandateScope = object(mandate);
  const options = object(reply.publicKey);
  const allowed = list(options.allowCredentials);
  if (allowed.length !== 1) return false;
  const registered = object(allowed[0]);
  return statementScope.offer === offer && statementScope.household === household &&
    mandateScope.household === household && options.rpId === location.hostname &&
    options.userVerification === "required" && registered.type === "public-key" && registered.id === credential;
}

export function committedStatement(reply: Json, review: StatementReview, signature: string | undefined): number | undefined {
  if (!signature || reply.operationID !== review.id || reply.operationState !== "committed") return;
  const receipt = object(reply.receipt);
  const { draft, disputed } = review;
  if (receipt.offer !== draft.offer.id || receipt.payer !== draft.household || receipt.signed_by !== draft.offer.presenter ||
    receipt.signed_as !== "agent" || receipt.confirmation !== signature || number(receipt.settled_at) >= review.expiresAt ||
    typeof receipt.receipt !== "string" || !receipt.receipt || receipt.charged !== review.charged) return;
  const expected = new Map(draft.lines.map(line => [line.candidate, line]));
  const seen = new Set<string>();
  let kept = 0;
  let consumed = 0;
  let loss = 0;
  let contested = 0;
  for (const item of list(receipt.lines)) {
    const line = object(item);
    const id = text(line.candidate);
    const signed = expected.get(id);
    const original = draft.inventory.get(id);
    if (!original || seen.has(id) || original.valence !== line.valence || names(original) !== names(line) ||
      line.disputed !== disputed.has(id)) return;
    const amount = number(line.amount);
    if (line.valence === "lost") {
      if (amount !== number(original.quantity) * number(original.unit_price)) return;
      loss = number(loss + amount);
    } else {
      if (!signed || amount !== signed.amount) return;
      if (line.valence === "consumed") {
        if (line.disputed) contested = number(contested + amount);
        else consumed = number(consumed + amount);
      } else {
        kept = number(kept + amount);
      }
    }
    seen.add(id);
  }
  if ([...draft.inventory].some(([id, candidate]) => candidate.valence !== "returned" && !seen.has(id)) ||
    receipt.kept_amount !== kept || receipt.consumed_amount !== consumed ||
    receipt.lost_amount !== loss || receipt.disputed_amount !== contested || number(kept + consumed) !== review.charged) return;
  return review.charged;
}
