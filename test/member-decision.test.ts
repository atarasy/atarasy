import { expect, spyOn, test } from "bun:test";
import fixture from "../android/app/src/test/resources/member-digital-runtime.json";
import { committedDecision, decisionChoices, decisionDraft, decisionReview } from "../src/client/member-decision.js";
import { unchangedOperation } from "../src/client/member-operation.js";

function draft() {
  const { detail, session, prepared } = fixture;
  return decisionDraft({ id: detail.id, presenter: detail.presenter }, session.household,
    detail, prepared.review.approval, prepared.review.mandate);
}

test("validates the bound challenge and exact frozen terms against the hosted decision fixture", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_001);
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(fixture.environment.origin) });
  try {
    const local = draft();
    const selections = new Map(local.lines.map(line => [line.id, "keep" as const]));
    const decisions = decisionChoices(local, selections);
    const prepare = (response: Record<string, unknown>, environment: string = fixture.environment.name) =>
      decisionReview(response, local, decisions, environment, fixture.session.expiresAt);
    const reviewed = await prepare(fixture.prepared);
    expect(reviewed.total).toBe(1750);
    expect(unchangedOperation(fixture.prepared, reviewed)).toBe(true);
    expect(unchangedOperation({ ...fixture.prepared, reviewedRevision: "0".repeat(64) }, reviewed)).toBe(false);
    const differentTerms = { ...fixture.prepared, review: { ...fixture.prepared.review, carriage: 0, total: 1200 } };
    await expect(prepare(differentTerms)).rejects.toThrow();
    await expect(prepare(fixture.prepared, "production")).rejects.toThrow();
    expect(committedDecision(fixture.committed, reviewed)).toBe(true);
    expect(committedDecision({ ...fixture.committed, operationID: "other" }, reviewed)).toBe(false);
    expect(committedDecision({ ...fixture.committed, decision: { ...fixture.committed.decision, household: "other" } }, reviewed)).toBe(false);
  } finally {
    clock.mockRestore();
    if (old) Object.defineProperty(globalThis, "location", old);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("requires a choice for every offered line", () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_001);
  try {
    expect(() => decisionChoices(draft(), new Map())).toThrow();
  } finally {
    clock.mockRestore();
  }
});

test("keeps both product and standing terms in the order the member reviews them", () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_001);
  try {
    const { detail, prepared, session } = fixture;
    const approval = prepared.review.approval;
    const line = approval.candidates[0]!;
    const standing = approval.disclosures.find(block => block.merchant === line.merchant && block.product === null)!;
    const specific = { ...standing, product: line.product, items: [{ label: "Fixture", value: "Product terms" }] };
    const disclosures = [...approval.disclosures, specific];
    const local = decisionDraft({ id: detail.id, presenter: detail.presenter }, session.household, { ...detail, disclosures },
      { ...approval, disclosures, candidates: [{ ...line, disclosure: { merchant: line.merchant, product: line.product } }] }, prepared.review.mandate);
    expect(local.lines[0]?.terms.map(({ scope }) => scope)).toEqual(["product", "standing"]);
  } finally {
    clock.mockRestore();
  }
});
