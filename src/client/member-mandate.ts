import { canonicalMandate, type Mandate } from "../shared/mandate.js";

type Json = Record<string, unknown>;

export type MandateReview = {
  mandate: Mandate;
  canonical: string;
  publicKey: PublicKeyCredentialRequestOptionsJSON;
};

function requireValue(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid mandate review");
}

function object(value: unknown): Json {
  requireValue(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Json;
}

function number(value: unknown): number {
  requireValue(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

export function householdMandate(value: unknown, household: string): Mandate {
  const row = object(value);
  const id = household + ".1";
  const { co_signers } = row;
  requireValue(Object.keys(row).sort().join(",") ===
    "ceiling_daily,ceiling_out_of_network,co_signers,cooling_seconds,household,id,lapses_at,version" &&
    row.id === id && row.household === household && Array.isArray(co_signers) &&
    co_signers.every(value => typeof value === "string" && !!value && value.isWellFormed()) &&
    new Set(co_signers).size === co_signers.length);
  const version = number(row.version);
  const lapsesAt = number(row.lapses_at);
  requireValue(version >= 1 && Number.isFinite(new Date(lapsesAt).getTime()));
  return {
    id, household, version, lapses_at: lapsesAt,
    ceiling_out_of_network: number(row.ceiling_out_of_network),
    ceiling_daily: row.ceiling_daily === null ? null : number(row.ceiling_daily),
    cooling_seconds: row.cooling_seconds === null ? null : number(row.cooling_seconds),
    co_signers: co_signers.slice(),
  };
}

const base64 = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));

export async function prepareMandate(value: Json, expected: Mandate, hostname: string): Promise<MandateReview> {
  requireValue(Object.keys(value).sort().join(",") === "mandate,publicKey");
  const mandate = householdMandate(value.mandate, expected.household);
  const canonical = canonicalMandate(mandate, hostname);
  requireValue(mandate.version === 1 && mandate.lapses_at > Date.now() && canonical === canonicalMandate(expected, hostname));
  const options = object(value.publicKey);
  requireValue(Object.keys(options).sort().join(",") === "allowCredentials,challenge,rpId,userVerification" &&
    options.rpId === hostname && options.userVerification === "required" &&
    Array.isArray(options.allowCredentials) && options.allowCredentials.length > 0);
  const allowCredentials = options.allowCredentials.map(value => {
    const row = object(value);
    const { id } = row;
    requireValue(Object.keys(row).sort().join(",") === "id,type" &&
      row.type === "public-key" && typeof id === "string" && /^[A-Za-z0-9_-]{1,2048}$/.test(id));
    return { type: "public-key" as const, id };
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  requireValue(new Set(allowCredentials.map(c => c.id)).size === allowCredentials.length);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const challenge = base64(hash).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  requireValue(options.challenge === challenge);
  return { mandate, canonical, publicKey: { challenge, rpId: hostname, userVerification: "required", allowCredentials } };
}

export function mandateAssertion(credential: Credential | null, review: MandateReview, origin: string): Json {
  requireValue(credential instanceof PublicKeyCredential &&
    credential.response instanceof AuthenticatorAssertionResponse &&
    review.publicKey.allowCredentials?.some(value => value.id === credential.id));
  const { clientDataJSON, authenticatorData, signature } = credential.response;
  requireValue([clientDataJSON, authenticatorData, signature].every(bytes => bytes.byteLength > 0 && bytes.byteLength <= 3072));
  const clientData = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientDataJSON)));
  requireValue(clientData.type === "webauthn.get" && clientData.origin === origin &&
    clientData.challenge === review.publicKey.challenge &&
    (clientData.crossOrigin === undefined || clientData.crossOrigin === false) && !Object.hasOwn(clientData, "topOrigin"));
  return { authenticator_data: base64(authenticatorData), client_data_json: base64(clientDataJSON), signature: base64(signature) };
}
