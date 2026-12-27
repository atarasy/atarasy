import { canonicalDecisions, type Decision } from "../shared/canonical.js";
import { goodsTitle } from "../shared/format.js";
import {
  checkedDisclosures, governingTerms, list, number, object, preparedOperation,
  requireValue, stable, text, uuid, type Json, type OfferScope, type PreparedOperation,
} from "./member-operation.js";

export type DecisionOffer = OfferScope;
export type DecisionChoice = "keep" | "decline";
export type DecisionLine = {
  id: string; title: string; quantity: number; unitPrice: number; merchant: string; maker: string; carrier: string;
  giver: string | null; exploration: boolean; alternatives: string[]; argument: string;
  terms: ReturnType<typeof governingTerms>;
};

export type DecisionDraft = {
  offer: DecisionOffer; household: string; expiresAt: number; lines: DecisionLine[]; carriage: number;
  limit: { daily: number | null; outside: number; cooling: number | null; signers: string[]; lapsesAt: number };
  scope: string; band: { min: number; max: number } | null;
  approval: Json; mandate: Json; recordedLines: Map<string, string>;
};

export type DecisionReview = PreparedOperation & {
  goods: number; carriage: number; total: number; draft: DecisionDraft; decisions: Decision[]; terms: Json;
};

const profile = "atarasy.member-decision-authorisation.1";

function itemTerms(row: Json): string {
  return stable([row.id, row.product, row.name ?? null, row.variant ?? null, row.quantity, row.unit_price,
    row.merchant, row.maker, row.ships, row.given_by, row.is_exploration]);
}

function choicesOnWire(v: unknown): Decision[] {
  return list(v).map(value => {
    const row = object(value);
    const fields = Object.keys(row).sort().join(",");
    requireValue(typeof row.candidate === "string" && uuid.test(row.candidate));
    if (fields === "candidate,kept_as,valence" && row.valence === "kept" && row.kept_as === "self") {
      return { candidate: row.candidate, valence: "kept", kept_as: "self" };
    }
    requireValue(fields === "candidate,valence" && row.valence === "returned");
    return { candidate: row.candidate, valence: "returned" };
  });
}

export function decisionDraft(offer: DecisionOffer, household: string, detail: Json, approval: Json, mandate: Json): DecisionDraft {
  requireValue(detail.id === offer.id && detail.household === household && detail.presenter === offer.presenter &&
    detail.binding === "digital" && detail.state === "presented" && approval.offer === offer.id && approval.presenter === offer.presenter &&
    detail.mandate === mandate.id && mandate.household === household && detail.expires_at === approval.expires_at &&
    stable(detail.price_band) === stable(approval.price_band) &&
    stable(detail.disclosures) === stable(approval.disclosures));
  const expiresAt = number(detail.expires_at);
  requireValue(expiresAt > Date.now());
  const carriage = number(approval.carriage);
  const originals = list(detail.candidates).map(object);
  const recordedLines = new Map(originals.map(row => [text(row.id), itemTerms(row)]));
  const approvals = list(approval.candidates).map(object);
  requireValue(approvals.length > 0 && approvals.length <= 1000 && approvals.length === originals.length &&
    recordedLines.size === originals.length && new Set(approvals.map(row => row.id)).size === approvals.length);
  const disclosures = checkedDisclosures(approval.disclosures);
  const lines = approvals.map(row => {
    const id = text(row.id);
    requireValue(uuid.test(id) && row.valence === "offered" && recordedLines.get(id) === itemTerms(row));
    const merchant = text(row.merchant);
    const product = text(row.product);
    const terms = governingTerms(disclosures, row);
    const quantity = number(row.quantity);
    const unitPrice = number(row.unit_price);
    requireValue(quantity > 0 && Number.isSafeInteger(quantity * unitPrice) && typeof row.is_exploration === "boolean");
    return {
      id, title: goodsTitle({ product, name: typeof row.name === "string" ? row.name : null,
        variant: typeof row.variant === "string" ? row.variant : null }),
      quantity, unitPrice, merchant, maker: text(row.maker), carrier: text(row.ships),
      giver: row.given_by === null ? null : text(row.given_by), exploration: row.is_exploration,
      alternatives: list(row.alternatives).map(text), argument: text(row.argument_against), terms,
    };
  });
  const limited = (v: unknown) => v === null ? null : number(v);
  const limit = { daily: limited(mandate.ceiling_daily), outside: number(mandate.ceiling_out_of_network),
    cooling: limited(mandate.cooling_seconds), signers: list(mandate.co_signers).map(text), lapsesAt: number(mandate.lapses_at) };
  const band = approval.price_band === null ? null : object(approval.price_band);
  return { offer, household, expiresAt, lines, carriage, limit, scope: text(object(approval.mandate).scope),
    band: band ? { min: number(band.min), max: number(band.max) } : null, approval, mandate, recordedLines };
}

export function decisionChoices(draft: DecisionDraft, choices: Map<string, DecisionChoice>): Decision[] {
  requireValue(choices.size === draft.lines.length);
  return draft.lines.map(({ id }) => {
    const choice = choices.get(id);
    requireValue(choice === "keep" || choice === "decline");
    return choice === "keep" ? { candidate: id, valence: "kept", kept_as: "self" } : { candidate: id, valence: "returned" };
  });
}

export async function decisionReview(reply: Json, draft: DecisionDraft, decisions: Decision[], environment: string, sessionExpiry: number): Promise<DecisionReview> {
  const canonical = canonicalDecisions(draft.offer.id, decisions);
  requireValue(Object.keys(reply).sort().join(",") === "canonical,expiresAt,operationID,operationState,profile,publicKey,requestDigest,review,reviewedRevision");
  const operation = await preparedOperation(reply, profile, canonical, environment, Math.min(sessionExpiry, draft.expiresAt, draft.limit.lapsesAt));
  const review = object(reply.review);
  requireValue(Object.keys(review).sort().join(",") === "approval,carriage,decisions,goods,mandate,total" &&
    stable(review.approval) === stable(draft.approval) && stable(review.mandate) === stable(draft.mandate) &&
    canonicalDecisions(draft.offer.id, choicesOnWire(review.decisions)) === canonical);
  const goods = draft.lines.reduce((sum, line, index) => sum + (decisions[index]?.valence === "kept" && !line.giver ? line.quantity * line.unitPrice : 0), 0);
  const total = goods + draft.carriage;
  requireValue(Number.isSafeInteger(total) && review.goods === goods && review.carriage === draft.carriage && review.total === total);
  return { ...operation, goods, carriage: draft.carriage, total, draft, decisions, terms: review };
}

export function committedDecision(reply: Json, review: DecisionReview): boolean {
  if (reply.operationID !== review.id || reply.operationState !== "committed") return false;
  const result = object(reply.decision);
  const { draft } = review;
  if (result.id !== draft.offer.id || result.presenter !== draft.offer.presenter || result.household !== draft.household ||
      result.mandate !== draft.mandate.id || result.binding !== "digital" || !["decided", "settled"].includes(String(result.state)) ||
      typeof result.decided_at !== "number" || !Number.isSafeInteger(result.decided_at) || result.decided_at < 0 || result.decided_at >= review.expiresAt) return false;
  return committedLines(result, draft.recordedLines, review.decisions);
}

export function committedDecisionTerms(result: Json, terms: Json): boolean {
  const candidates = list(object(terms.approval).candidates).map(object);
  const recorded = new Map(candidates.map(row => [text(row.id), itemTerms(row)]));
  return result.mandate === object(terms.mandate).id && recorded.size === candidates.length &&
    committedLines(result, recorded, choicesOnWire(terms.decisions));
}

function committedLines(result: Json, expected: ReadonlyMap<string, string>, decisions: Decision[]): boolean {
  const candidates = list(result.candidates);
  const lines = new Map(candidates.map(value => {
    const row = object(value);
    return [row.id, row];
  }));
  if (lines.size !== expected.size || candidates.length !== expected.size ||
      decisions.length !== expected.size || new Set(decisions.map(choice => choice.candidate)).size !== expected.size) return false;
  return decisions.every(choice => {
    const line = lines.get(choice.candidate);
    return line && expected.get(choice.candidate) === itemTerms(line) &&
      line.valence === choice.valence && line.decided_at === result.decided_at &&
      (line.kept_as ?? null) === (choice.kept_as ?? null) && line.lineage == null;
  });
}
