import { blocksFor, type Block } from "../shared/screen.js";

export type Json = Record<string, unknown>;
export type OfferScope = { id: string; presenter: string };
export type PreparedOperation = {
  id: string; expiresAt: number; fingerprint: string; requestDigest: string;
  publicKey: PublicKeyCredentialRequestOptionsJSON; credential: string;
};

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digestText = /^[a-f0-9]{64}$/;

export function requireValue(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid member operation");
}

export function object(v: unknown): Json {
  requireValue(typeof v === "object" && v !== null && !Array.isArray(v));
  return v as Json;
}

export function text(v: unknown): string {
  requireValue(typeof v === "string" && v.length > 0);
  return v;
}

export function number(v: unknown): number {
  requireValue(typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  return v;
}

export function list(v: unknown): unknown[] {
  requireValue(Array.isArray(v));
  return v;
}

export function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  const row = value as Json;
  return "{" + Object.keys(row).sort().map(key => JSON.stringify(key) + ":" + stable(row[key])).join(",") + "}";
}

export function checkedDisclosures(value: unknown): Block[] {
  const disclosures: Block[] = list(value).map(value => {
    const row = object(value);
    const items = list(row.items).map(item => {
      const field = object(item);
      requireValue(typeof field.value === "string");
      return { label: text(field.label), value: field.value };
    });
    let contact: Block["contact"];
    if (row.contact !== undefined) {
      const raw = object(row.contact);
      requireValue(raw.kind === "email" || raw.kind === "tel" || raw.kind === "url");
      contact = { kind: raw.kind, value: text(raw.value) };
    }
    return { merchant: text(row.merchant), product: row.product === null ? null : text(row.product), items, contact };
  });
  requireValue(new Set(disclosures.map(block => stable([block.merchant, block.product]))).size === disclosures.length);
  return disclosures;
}

export function governingTerms(disclosures: Block[], row: Json) {
  const chosen = object(row.disclosure);
  const merchant = text(row.merchant);
  const product = text(row.product);
  const terms = blocksFor(disclosures, { merchant, product });
  requireValue(terms.some(term => term.scope === "standing") && chosen.merchant === merchant && chosen.product === terms[0]?.block.product);
  return terms;
}

async function digest(text: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function digestHex(text: string): Promise<string> {
  return Array.from(await digest(text), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function challengeFor(text: string): Promise<string> {
  const hash = await digest(text);
  return btoa(String.fromCharCode(...hash)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export async function preparedOperation(
  reply: Json, profile: string, canonical: string, environment: string, latestExpiry: number,
): Promise<PreparedOperation> {
  const { operationID, requestDigest, reviewedRevision, expiresAt } = reply;
  requireValue(reply.profile === profile && reply.operationState === "prepared" && typeof operationID === "string" && uuid.test(operationID) &&
    typeof requestDigest === "string" && digestText.test(requestDigest) && typeof reviewedRevision === "string" && digestText.test(reviewedRevision) &&
    typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > Date.now() &&
    expiresAt <= latestExpiry && reply.canonical === canonical);
  const options = object(reply.publicKey);
  const allowed = list(options.allowCredentials);
  requireValue(Object.keys(options).sort().join(",") === "allowCredentials,challenge,rpId,userVerification" &&
    allowed.length === 1 && options.rpId === location.hostname && options.userVerification === "required");
  const credential = object(allowed[0]);
  const credentialID = text(credential.id);
  requireValue(Object.keys(credential).sort().join(",") === "id,type" && credential.type === "public-key" && /^[A-Za-z0-9_-]{1,2048}$/.test(credentialID));
  const scope = JSON.stringify([1, environment, location.origin, location.hostname]);
  const challenge = await challengeFor(JSON.stringify([profile, scope, operationID, requestDigest, reviewedRevision]));
  requireValue(challenge === options.challenge);
  const publicKey: PublicKeyCredentialRequestOptionsJSON = {
    challenge, rpId: location.hostname, userVerification: "required", allowCredentials: [{ id: credentialID, type: "public-key" }],
  };
  return { id: operationID, expiresAt, fingerprint: stable(reply), requestDigest, publicKey, credential: credentialID };
}

export function unchangedOperation(reply: Json, review: PreparedOperation): boolean {
  return review.expiresAt > Date.now() && stable(reply) === review.fingerprint;
}
