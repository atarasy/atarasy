import { goodsTitle } from "../shared/format.js";
import { committedDecision, committedDecisionTerms, type DecisionReview } from "./member-decision.js";
import { digestHex, list, number, object, preparedOperation, requireValue, stable, text, type Json, type PreparedOperation } from "./member-operation.js";

export type RecordedDecision = { id: string; requestDigest: string; credential: string; terms: Json; result: Json };
export type DecisionReference = { id: string; decidedAt: number; digest: string };

export type WithdrawalReview = PreparedOperation & {
  original: RecordedDecision; coolingEndsAt: number; nextIncarnation: number;
};

const profile = "atarasy.member-withdrawal-authorisation.1";

export function recordedDecision(reply: Json, review: DecisionReview): RecordedDecision | undefined {
  if (!committedDecision(reply, review)) return;
  return { id: review.id, requestDigest: review.requestDigest, credential: review.credential, terms: review.terms, result: object(reply.decision) };
}

export async function decisionReference(original: RecordedDecision): Promise<DecisionReference> {
  const { id, requestDigest, terms, result } = original;
  return { id, decidedAt: number(result.decided_at), digest: await digestHex(stable([id, requestDigest, terms, result])) };
}

type DecisionScope = { id: string; household: string; presenter: string; credential: string };

export function committedDecisionReadback(id: string, signed: Json, outcome: Json, scope: DecisionScope): RecordedDecision {
  const result = object(outcome.decision);
  const terms = object(signed.review);
  const requestDigest = text(signed.requestDigest);
  const allowed = list(object(signed.publicKey).allowCredentials);
  requireValue(signed.profile === "atarasy.member-decision-authorisation.1" &&
    /^[a-f0-9]{64}$/.test(requestDigest) && signed.operationID === id && outcome.operationID === id &&
    signed.operationState === "committed" && outcome.operationState === "committed" &&
    allowed.length === 1 && object(allowed[0]).id === scope.credential &&
    result.state === "decided" && result.binding === "digital" &&
    result.id === scope.id && result.household === scope.household && result.presenter === scope.presenter &&
    number(result.decided_at) < number(signed.expiresAt) && committedDecisionTerms(result, terms));
  return { id, requestDigest, credential: scope.credential, terms, result };
}

export async function decisionTermsDigest(decision: Pick<RecordedDecision, "id" | "requestDigest" | "terms">): Promise<string> {
  return digestHex(stable([decision.id, decision.requestDigest, decision.terms]));
}

export async function reconcileDecision(id: string, reviewDigest: string, signed: Json, outcome: Json, scope: DecisionScope): Promise<RecordedDecision> {
  const original = committedDecisionReadback(id, signed, outcome, scope);
  requireValue(await decisionTermsDigest(original) === reviewDigest);
  return original;
}

export async function reopenDecision(ref: DecisionReference, signed: Json, outcome: Json, scope: DecisionScope): Promise<RecordedDecision> {
  const original = committedDecisionReadback(ref.id, signed, outcome, scope);
  requireValue(original.result.decided_at === ref.decidedAt && (await decisionReference(original)).digest === ref.digest);
  return original;
}

export function withdrawalDisplay(original: RecordedDecision) {
  const { terms, result } = original;
  const lines = list(result.candidates).map(value => {
    const row = object(value);
    return {
      title: goodsTitle({ product: text(row.product), name: typeof row.name === "string" ? row.name : null,
        variant: typeof row.variant === "string" ? row.variant : null }),
      merchant: text(row.merchant),
      kept: row.valence === "kept",
    };
  });
  return { lines, presenter: text(result.presenter), goods: number(terms.goods), carriage: number(terms.carriage), total: number(terms.total) };
}

export async function withdrawalReview(reply: Json, original: RecordedDecision, environment: string, sessionExpiry: number): Promise<WithdrawalReview> {
  const { id, requestDigest, credential, terms, result } = original;
  const view = object(reply.review);
  const eligibility = object(view.eligibility);
  const decidedAt = number(result.decided_at);
  const coolingEndsAt = number(eligibility.coolingEndsAt);
  const incarnation = number(view.incarnation);
  const generation = text(eligibility.decisionRevision);
  const canonical = ["valence.member-withdrawal.1", result.id, decidedAt, generation].join("\n");
  requireValue(Object.keys(reply).sort().join(",") === "canonical,expiresAt,operationID,operationState,profile,publicKey,requestDigest,review,reviewedRevision" &&
    Object.keys(view).sort().join(",") === "decisionOperationID,decisionReview,eligibility,incarnation,mandate,offer" &&
    Object.keys(eligibility).sort().join(",") === "canonical,coolingEndsAt,decidedAt,decisionRevision,offer" &&
    result.state === "decided" && view.decisionOperationID === id && stable(view.offer) === stable(result) &&
    stable(view.decisionReview) === stable(terms) && stable(view.mandate) === stable(object(terms.mandate)) &&
    eligibility.offer === result.id && eligibility.decidedAt === decidedAt && eligibility.canonical === canonical &&
    /^[a-f0-9]{64}$/.test(generation) && decidedAt < coolingEndsAt && Number.isFinite(new Date(coolingEndsAt).getTime()) &&
    incarnation < Number.MAX_SAFE_INTEGER);
  const originalReceiptDigest = await digestHex(stable(result));
  const revision = await digestHex(stable({ view, originalRequestDigest: requestDigest, originalReceiptDigest }));
  requireValue(reply.reviewedRevision === revision);
  const operation = await preparedOperation(reply, profile, canonical, environment, Math.min(coolingEndsAt, sessionExpiry));
  requireValue(operation.credential === credential && operation.id !== id);
  return { ...operation, original, coolingEndsAt, nextIncarnation: incarnation + 1 };
}

export function reopenedOffer(original: Json): Json {
  return {
    ...original, state: "presented", decided_at: null,
    candidates: list(original.candidates).map(value => ({
      ...object(value), valence: "offered", decided_at: null, kept_as: null, lineage: null,
    })),
  };
}

export function committedWithdrawal(reply: Json, review: WithdrawalReview): boolean {
  if (reply.operationID !== review.id || reply.operationState !== "committed") return false;
  const outcome = object(reply.withdrawal);
  return outcome.decisionOperationID === review.original.id && outcome.nextIncarnation === review.nextIncarnation &&
    stable(outcome.offer) === stable(reopenedOffer(review.original.result));
}
