export const referenceTokenHeader = "x-valence-reference-token";

export function requireReferenceToken(value: string | undefined): string {
  if (value?.length !== 64 || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error("Set VALENCE_REFERENCE_TOKEN to the local engine's 64-character lowercase hexadecimal token.");
  }
  return value;
}
