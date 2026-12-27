import { expect, spyOn, test } from "bun:test";
import fixture from "../android/app/src/test/resources/member-operation-runtime.json";
import { challengeFor, unchangedOperation } from "../src/client/member-operation.js";
import { committedStatement, statementDraft, statementReview } from "../src/client/member-statement.js";

test("validates the frozen hosted physical statement and the receipt bound to its signature", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_001);
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://unit.example") });
  try {
    const { prepared, committed } = fixture;
    const { statement, mandate } = prepared.review;
    const offer = { id: statement.offer, presenter: committed.receipt.signed_by };
    const detail = {
      ...offer, household: statement.household, binding: "physical", giver: null, state: "decided",
      expires_at: statement.expires_at, mandate: mandate.id, disclosures: statement.disclosures,
      candidates: statement.lines.map(line => ({ ...line, id: line.candidate })),
    };
    const unsigned = { ...statement, challenge: await challengeFor(prepared.canonical) };
    const draft = await statementDraft(offer, statement.household, detail, unsigned, mandate);
    const review = await statementReview(prepared, draft, new Set(), "test", prepared.expiresAt + 10_000);
    expect(review.charged).toBe(1200);
    expect(draft.carriage).toBe(550);
    expect(unchangedOperation(prepared, review)).toBe(true);
    const changed = { ...prepared, review: { ...prepared.review, statement: { ...statement, carriage: 551 } } };
    expect(unchangedOperation(changed, review)).toBe(false);
    await expect(statementReview(changed, draft, new Set(), "test", prepared.expiresAt + 10_000)).rejects.toThrow();
    await expect(statementReview(prepared, draft, new Set([statement.lines[0]!.candidate]), "test",
      prepared.expiresAt + 10_000)).rejects.toThrow();
    await expect(statementDraft(offer, statement.household, detail, { ...unsigned, lines: [] }, mandate)).rejects.toThrow();
    expect(committedStatement(committed, review, committed.receipt.confirmation)).toBe(1200);
    expect(committedStatement(committed, review, undefined)).toBeUndefined();
    expect(committedStatement({ ...committed, receipt: { ...committed.receipt, charged: 1750 } },
      review, committed.receipt.confirmation)).toBeUndefined();
  } finally {
    clock.mockRestore();
    if (locationDescriptor) Object.defineProperty(globalThis, "location", locationDescriptor);
    else Reflect.deleteProperty(globalThis, "location");
  }
});
