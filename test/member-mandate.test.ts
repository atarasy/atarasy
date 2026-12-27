import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { householdMandate, prepareMandate } from "../src/client/member-mandate.js";

const household = "key:" + "A".repeat(43);
const host = "member.example";
const mandate = {
  id: household + ".1", household, version: 1, ceiling_out_of_network: 0, ceiling_daily: null,
  cooling_seconds: 300, co_signers: [], lapses_at: 1_800_000_000_001,
};
const canonical = ["valence.mandate.2", host, mandate.id, household, "0", "", "300", "", "1800000000001", "1"].join("\n");
const challenge = createHash("sha256").update(canonical).digest("base64url");
const publicKey = {
  rpId: host, challenge, userVerification: "required", allowCredentials: [{ id: "YQ", type: "public-key" }],
};

test("initial mandate review checks the exact household, terms and challenge", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  try {
    const review = await prepareMandate({ mandate, publicKey }, mandate, host);
    expect(review.canonical).toBe(canonical);
    expect(review.publicKey.challenge).toBe(challenge);
    await expect(prepareMandate({ mandate: { ...mandate, ceiling_daily: 500 }, publicKey }, mandate, host)).rejects.toThrow();
    await expect(prepareMandate({ mandate, publicKey: { ...publicKey, rpId: "elsewhere.example" } }, mandate, host)).rejects.toThrow();
    await expect(prepareMandate({ mandate, publicKey: { ...publicKey, challenge: "A".repeat(43) } }, mandate, host)).rejects.toThrow();
    expect(() => householdMandate({ ...mandate, version: 0 }, household)).toThrow();
    expect(() => householdMandate({ ...mandate, id: household + ".2" }, household)).toThrow();
    expect(() => householdMandate({ ...mandate, lapses_at: Number.MAX_SAFE_INTEGER }, household)).toThrow();
  } finally {
    clock.mockRestore();
  }
});
