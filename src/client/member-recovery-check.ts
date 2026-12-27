import type { DecisionReview } from "./member-decision.js";
import { digestHex, list, number, object, stable, uuid, type Json } from "./member-operation.js";
import type { StatementReview } from "./member-statement.js";
import { decisionTermsDigest, reopenedOffer, type DecisionReference, type WithdrawalReview } from "./member-withdrawal.js";

export type MemberReview = DecisionReview | StatementReview | WithdrawalReview;
type Kind = "decision" | "statement" | "withdrawal";
export type RecoveryReference = { id: string; kind: Kind; digest: string; reviewDigest?: string };

function choices(lines: unknown[]): string {
  return stable(lines.map(object).map(line => [line.candidate, line.valence, line.kept_as ?? null]).map(stable).sort());
}

export async function recoveryReference(review: MemberReview, signature?: string): Promise<RecoveryReference> {
  if ("original" in review) {
    const projection = [review.original.id, review.nextIncarnation, reopenedOffer(review.original.result)];
    return { id: review.id, kind: "withdrawal", digest: await digestHex(stable(projection)) };
  }
  const { draft } = review;
  const { id, presenter } = draft.offer;
  const projection = "disputed" in review
    ? [id, draft.household, presenter, "agent", review.charged, signature]
    : [id, draft.household, presenter, draft.mandate.id, "digital", choices(review.decisions)];
  const digest = await digestHex(stable(projection));
  if ("disputed" in review) return { id: review.id, kind: "statement", digest };
  return { id: review.id, kind: "decision", digest, reviewDigest: await decisionTermsDigest(review) };
}

export async function recoveryMatches(ref: RecoveryReference, reply: Json): Promise<boolean> {
  if (reply.operationID !== ref.id || reply.operationState !== "committed") return false;
  let projection: unknown[];
  if (ref.kind === "decision") {
    const decision = object(reply.decision);
    if (decision.state !== "decided" && decision.state !== "settled") return false;
    projection = [decision.id, decision.household, decision.presenter, decision.mandate, decision.binding,
      choices(list(decision.candidates).map(value => {
        const line = object(value);
        return { candidate: line.id, valence: line.valence, kept_as: line.kept_as };
      }))];
  } else if (ref.kind === "statement") {
    const receipt = object(reply.receipt);
    projection = [receipt.offer, receipt.payer, receipt.signed_by, receipt.signed_as, number(receipt.charged), receipt.confirmation];
  } else {
    const withdrawal = object(reply.withdrawal);
    projection = [withdrawal.decisionOperationID, withdrawal.nextIncarnation, withdrawal.offer];
  }
  return await digestHex(stable(projection)) === ref.digest;
}

const prefix = "atarasy.member.pending.1:";

export async function recoveryKey(environment: string, household: string, credential: string): Promise<string> {
  return prefix + await digestHex(stable([location.origin, environment, household, credential]));
}

function recoveryIn(storage: "localStorage" | "sessionStorage", key: string): RecoveryReference | undefined {
  try {
    const value = window[storage].getItem(key);
    if (!value || value.length > 256) return;
    const row = object(JSON.parse(value));
    const fields = Object.keys(row).sort().join(",");
    const reviewDigest = row.reviewDigest;
    const reviewedDecision = fields === "digest,id,kind,reviewDigest" &&
      row.kind === "decision" && typeof reviewDigest === "string" && /^[a-f0-9]{64}$/.test(reviewDigest);
    if ((fields === "digest,id,kind" || reviewedDecision) && typeof row.id === "string" && uuid.test(row.id) &&
        (row.kind === "decision" || row.kind === "statement" || row.kind === "withdrawal") &&
        typeof row.digest === "string" && /^[a-f0-9]{64}$/.test(row.digest)) {
      return { id: row.id, kind: row.kind, digest: row.digest, ...(reviewedDecision && { reviewDigest }) };
    }
  } catch {
    // A browser can deny access to storage.
  }
}

export function readRecovery(key: string): RecoveryReference | undefined {
  return recoveryIn("localStorage", key) ?? recoveryIn("sessionStorage", key);
}

export class RecoveryUnavailable extends Error {
  constructor() { super("Browser submission recovery unavailable"); }
}

export const recoveryUnavailableMessage = "To send this review, allow this site to save data or use a browser that supports coordinating tabs.";

export async function withRecoveryLock<T>(key: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  let acquired = false;
  try {
    return await navigator.locks.request(key, { mode: "exclusive", signal }, () => {
      acquired = true;
      return work();
    }) as T;
  } catch (error) {
    if (acquired || signal.aborted) throw error;
    throw new RecoveryUnavailable();
  }
}

export function checkRecoveryStorage(key: string): void {
  try {
    const store = window.localStorage;
    if (store.getItem(key) !== null) throw new Error("A prior submission still needs to be checked.");
    // A separate probe never looks like a submitted operation after a tab crash.
    const probe = key + ":check:" + crypto.randomUUID();
    try {
      store.setItem(probe, "1");
      if (store.getItem(probe) !== "1") throw new RecoveryUnavailable();
    } finally {
      store.removeItem(probe);
    }
  } catch {
    throw new RecoveryUnavailable();
  }
}

export function saveRecovery(key: string, ref: RecoveryReference): void {
  try {
    const store = window.localStorage;
    if (store.getItem(key) !== null) throw new Error("A prior submission still needs to be checked.");
    const value = JSON.stringify(ref);
    store.setItem(key, value);
    if (store.getItem(key) !== value) throw new RecoveryUnavailable();
  } catch {
    throw new RecoveryUnavailable();
  }
}

export function forgetRecovery(key: string, id: string): void {
  for (const store of ["localStorage", "sessionStorage"] as const) {
    if (recoveryIn(store, key)?.id !== id) continue;
    try { window[store].removeItem(key); } catch {}
  }
}

export async function decisionKey(key: string, offer: string): Promise<string> {
  return key + ":decision:" + await digestHex(offer);
}

export function readDecision(key: string): DecisionReference | undefined {
  try {
    const value = window.sessionStorage.getItem(key);
    if (!value || value.length > 256) return;
    const row = object(JSON.parse(value));
    if (Object.keys(row).sort().join(",") === "decidedAt,digest,id" &&
        typeof row.id === "string" && uuid.test(row.id) &&
        typeof row.digest === "string" && /^[a-f0-9]{64}$/.test(row.digest)) {
      return { id: row.id, decidedAt: number(row.decidedAt), digest: row.digest };
    }
  } catch {
    // A browser can deny access to tab storage.
  }
}

export function saveDecision(key: string, ref: DecisionReference): void {
  try { window.sessionStorage.setItem(key, JSON.stringify(ref)); } catch {}
}

export function forgetDecision(key: string, id: string): void {
  if (readDecision(key)?.id !== id) return;
  try { window.sessionStorage.removeItem(key); } catch {}
}
