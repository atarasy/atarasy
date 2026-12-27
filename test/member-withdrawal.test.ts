import { expect, spyOn, test } from "bun:test";
import fixture from "../android/app/src/test/resources/member-withdrawal-runtime.json";
import { decisionDraft, decisionReview } from "../src/client/member-decision.js";
import { unchangedOperation } from "../src/client/member-operation.js";
import { committedWithdrawal, decisionReference, decisionTermsDigest, reconcileDecision, recordedDecision, reopenDecision, withdrawalDisplay, withdrawalReview } from "../src/client/member-withdrawal.js";

test("binds the withdrawal to the original signed decision, cooling window and exact next generation", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(fixture.environment.origin) });
  try {
    const { decisionPrepared, decisionOutcome, withdrawalPrepared, withdrawalOutcome, session, environment } = fixture;
    const { approval, mandate, decisions } = decisionPrepared.review;
    const { decision } = decisionOutcome;
    const scope = { id: decision.id, presenter: decision.presenter };
    const draft = decisionDraft(scope, session.household, { ...decision, state: "presented" }, approval, mandate);
    const choices = decisions.map(row => row.valence === "kept"
      ? { candidate: row.candidate, valence: "kept" as const, kept_as: "self" as const }
      : { candidate: row.candidate, valence: "returned" as const });
    const review = await decisionReview(decisionPrepared, draft, choices, environment.name, session.expiresAt);
    const original = recordedDecision(decisionOutcome, review)!;
    const ref = await decisionReference(original);
    const signed = { ...decisionPrepared, operationState: "committed" };
    const authorised = { ...scope, household: session.household, credential: review.credential };
    const reopened = await reopenDecision(ref, signed, decisionOutcome, authorised);
    expect(reopened).toEqual(original);
    const reviewDigest = await decisionTermsDigest(review);
    expect(await reconcileDecision(ref.id, reviewDigest, signed, decisionOutcome, authorised)).toEqual(original);
    const changedLine = { ...decision.candidates[0], unit_price: decision.candidates[0]!.unit_price + 1 };
    const changedOutcome = { ...decisionOutcome, decision: { ...decision, candidates: [changedLine, ...decision.candidates.slice(1)] } };
    await expect(reconcileDecision(ref.id, reviewDigest, signed, changedOutcome, authorised)).rejects.toThrow();
    await expect(reconcileDecision(ref.id, reviewDigest, { ...signed, review: { ...signed.review, carriage: 1000 } },
      decisionOutcome, authorised)).rejects.toThrow();
    expect(withdrawalDisplay(reopened)).toEqual(withdrawalDisplay(original));
    await expect(reopenDecision(ref, signed, decisionOutcome, { ...authorised, credential: "different" })).rejects.toThrow();
    await expect(reopenDecision(ref, signed, decisionOutcome, { ...authorised, household: "different" })).rejects.toThrow();
    await expect(reopenDecision(ref, { ...signed, review: { ...signed.review, carriage: 1000 } },
      decisionOutcome, authorised)).rejects.toThrow();
    await expect(reopenDecision(ref, signed, { ...decisionOutcome, decision: { ...decision, decided_at: ref.decidedAt + 1 } },
      authorised)).rejects.toThrow();
    clock.mockReturnValue(1_800_000_000_002);
    const verify = (reply: Record<string, unknown>) => withdrawalReview(reply, original, environment.name, session.expiresAt);
    const withdrawal = await verify(withdrawalPrepared);
    expect(withdrawal.nextIncarnation).toBe(1);
    expect(unchangedOperation(withdrawalPrepared, withdrawal)).toBe(true);
    expect(committedWithdrawal(withdrawalOutcome, withdrawal)).toBe(true);
    await expect(verify({
      ...withdrawalPrepared, review: { ...withdrawalPrepared.review, decisionOperationID: review.credential },
    })).rejects.toThrow();
    const eligibility = { ...withdrawalPrepared.review.eligibility, coolingEndsAt: withdrawal.coolingEndsAt + 1000 };
    await expect(verify({ ...withdrawalPrepared, review: { ...withdrawalPrepared.review, eligibility } })).rejects.toThrow();
    expect(committedWithdrawal({ ...withdrawalOutcome, withdrawal: {
      ...withdrawalOutcome.withdrawal, nextIncarnation: 2,
    } }, withdrawal)).toBe(false);
    expect(committedWithdrawal({ ...withdrawalOutcome, withdrawal: {
      ...withdrawalOutcome.withdrawal, offer: { ...withdrawalOutcome.withdrawal.offer, household: "other" },
    } }, withdrawal)).toBe(false);
  } finally {
    clock.mockRestore();
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
});
