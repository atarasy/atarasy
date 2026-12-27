import { decisionChoices, decisionDraft, decisionReview,
  type DecisionChoice, type DecisionDraft, type DecisionOffer, type DecisionReview } from "./member-decision.js";
import { unchangedOperation, type OfferScope, type PreparedOperation } from "./member-operation.js";
import { closedStatementReview, committedStatement, statementDraft, statementReview, type StatementDraft, type StatementReview } from "./member-statement.js";
import { committedDecisionReadback, committedWithdrawal, decisionReference, reconcileDecision, recordedDecision, reopenDecision, withdrawalReview, type RecordedDecision, type WithdrawalReview } from "./member-withdrawal.js";
import { checkRecoveryStorage, decisionKey, forgetDecision, forgetRecovery, readDecision, readRecovery, recoveryKey, recoveryMatches, recoveryReference, saveDecision, saveRecovery, withRecoveryLock, type MemberReview } from "./member-recovery-check.js";
import { householdMandate, mandateAssertion, prepareMandate, type MandateReview } from "./member-mandate.js";
import { canonicalMandate, type Mandate } from "../shared/mandate.js";

type JsonObject = Record<string, unknown>;

type Session = {
  id: string;
  household: string;
  presenters: string[];
  expiresAt: number;
};

export type MemberOffer = {
  id: string;
  presenter: string;
  products: string[];
  decision?: DecisionOffer;
  statement?: OfferScope;
  withdrawal?: OfferScope & { needsLookup: boolean };
};

export type PreviousResult = "none" | "committed" | "cancelled" | "prepared" | "unknown" | "statement_check_cleared"
  | { closedStatement: string };

const historyKinds = ["physical_statement", "digital_decision", "digital_withdrawal"] as const;
const historyStates = ["prepared", "dispatching", "uncertain", "committed", "cancelled", "refused", "expired"] as const;
type HistoryKind = typeof historyKinds[number];
type HistoryState = typeof historyStates[number];
export type OperationHistory = {
  entries: { operationID: string; kind: HistoryKind; state: HistoryState; createdAt: number; current: boolean }[];
  next: string | null;
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const memberName = /^key:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const bearer = /^amr1_[A-Za-z0-9_-]{43}$/;

export class MemberWebError extends Error {
  constructor(readonly code: "unsupported" | "unavailable" | "refused" | "session" | "malformed" | "operation_finished", readonly status?: number) {
    super(code);
  }
}

function object(value: unknown): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MemberWebError("malformed");
  }
  return value as JsonObject;
}

function keys(value: JsonObject, expected: string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function expires(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > Date.now();
}

function currentSession(value: JsonObject, grant: { id: string; expiresAt: number }): Session {
  const { id, household, presenters, expiresAt } = value;
  if (!keys(value, ["id", "household", "presenters", "expiresAt"]) ||
      id !== grant.id || expiresAt !== grant.expiresAt || !expires(expiresAt) ||
      typeof household !== "string" || !memberName.test(household) ||
      !Array.isArray(presenters) || presenters.some(presenter => typeof presenter !== "string" || !presenter)) {
    throw new MemberWebError("malformed");
  }
  return { id: grant.id, household, presenters: [...new Set<string>(presenters)], expiresAt };
}

async function offer(value: unknown, household: string, presenter: string, recorded: ReadonlyMap<string, RecordedDecision>, key: string): Promise<MemberOffer> {
  const row = object(value);
  if (row.household !== household || row.presenter !== presenter ||
      typeof row.id !== "string" || !uuid.test(row.id) || typeof row.state !== "string" ||
      !Array.isArray(row.candidates)) {
    throw new MemberWebError("malformed");
  }
  const products = row.candidates.map(candidate => {
    const line = object(candidate);
    if (typeof line.product !== "string") throw new MemberWebError("malformed");
    return typeof line.name === "string" && line.name ? line.name : line.product;
  });
  const scope = { id: row.id, presenter };
  const decision = row.binding === "digital" && row.state === "presented" ? scope : undefined;
  const statement = row.binding === "physical" && row.giver === null && (row.state === "decided" || row.state === "expired") &&
    row.candidates.some(value => { const c = object(value); return c.valence === "consumed" || (c.valence === "lost" && c.collected_as === "missing"); }) ? scope : undefined;
  let withdrawal: MemberOffer["withdrawal"];
  if (row.binding === "digital" && row.state === "decided") {
    const decidedAt = recorded.get(row.id)?.result.decided_at ?? readDecision(await decisionKey(key, row.id))?.decidedAt;
    withdrawal = { ...scope, needsLookup: typeof decidedAt !== "number" || decidedAt !== row.decided_at };
  }
  return { id: row.id, presenter, products, decision, statement, withdrawal };
}

type RequestOptions = {
  status: 200 | 201 | 204;
  body?: JsonObject;
  token?: string;
  signal?: AbortSignal;
};

async function request(path: string, { status, body, token, signal }: RequestOptions): Promise<JsonObject> {
  const deadline = AbortSignal.timeout(15_000);
  const headers = new Headers({ accept: "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (body) headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(path, {
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      headers,
      mode: "same-origin",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
  } catch {
    throw new MemberWebError("unavailable");
  }
  if (response.status !== status) {
    void response.body?.cancel().catch(() => {});
    throw new MemberWebError(response.status === 401 && token ? "session" : "refused", response.status);
  }
  if (status === 204) return {};
  if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    void response.body?.cancel().catch(() => {});
    throw new MemberWebError("malformed");
  }
  try {
    return object(await response.json());
  } catch {
    throw new MemberWebError("malformed");
  }
}

function supportedPasskeys(): boolean {
  return window.isSecureContext && window.top === window &&
    typeof PublicKeyCredential !== "undefined" &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.prototype.toJSON === "function";
}

async function passkey(flow: JsonObject, registration: boolean, signal: AbortSignal): Promise<JsonObject> {
  if (!keys(flow, ["id", "expiresAt", "publicKey"]) ||
      typeof flow.id !== "string" || !uuid.test(flow.id) || !expires(flow.expiresAt)) {
    throw new MemberWebError("malformed");
  }
  const options = object(flow.publicKey);
  const { challenge, timeout } = options;
  if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(challenge) ||
      typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3_600_000) {
    throw new MemberWebError("malformed");
  }
  let credential: Credential | null;
  if (registration) {
    const { rp, authenticatorSelection, attestation } = options;
    const selection = object(authenticatorSelection);
    if (object(rp).id !== location.hostname || selection.userVerification !== "required" ||
        selection.residentKey !== "required" || attestation !== "none") {
      throw new MemberWebError("malformed");
    }
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options as unknown as PublicKeyCredentialCreationOptionsJSON);
    credential = await navigator.credentials.create({ publicKey, signal });
  } else {
    if (options.rpId !== location.hostname || options.userVerification !== "required" ||
        !Array.isArray(options.allowCredentials) || options.allowCredentials.length !== 0) {
      throw new MemberWebError("malformed");
    }
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options as unknown as PublicKeyCredentialRequestOptionsJSON);
    credential = await navigator.credentials.get({ publicKey, signal });
  }
  signal.throwIfAborted();
  if (!(credential instanceof PublicKeyCredential) || !expires(flow.expiresAt)) {
    throw new MemberWebError("refused");
  }
  return { id: flow.id, response: credential.toJSON() };
}

export class MemberWebClient {
  #lifetime = new AbortController();
  #active?: { token: string; session: Session; credential: string; recoveryKey: string };
  #draft?: DecisionDraft;
  #statementDraft?: StatementDraft;
  #review?: MemberReview;
  #recordedDecisions = new Map<string, RecordedDecision>();
  #attempted = false;
  #statementSignature?: string;
  #mandateReview?: MandateReview;
  #mandateAttempted = false;

  constructor(private readonly environment = "production") {}

  clear(): void {
    this.#active = undefined;
    this.#draft = undefined;
    this.#statementDraft = undefined;
    this.#review = undefined;
    this.#recordedDecisions.clear();
    this.#attempted = false;
    this.#statementSignature = undefined;
    this.#mandateReview = undefined;
    this.#mandateAttempted = false;
    this.#lifetime.abort();
    this.#lifetime = new AbortController();
  }

  async enroll(invitation: string): Promise<void> {
    if (!supportedPasskeys()) throw new MemberWebError("unsupported");
    this.clear();
    const { signal } = this.#lifetime;
    const flow = await request("/auth/enrollment/options", { status: 200, body: { invitation }, signal });
    const body = await passkey(flow, true, signal);
    const reply = await request("/auth/enrollment/verify", { status: 201, body, signal });
    signal.throwIfAborted();
    if (!keys(reply, ["registered"]) || reply.registered !== true) throw new MemberWebError("malformed");
  }

  async signIn(): Promise<number> {
    if (!supportedPasskeys()) throw new MemberWebError("unsupported");
    this.clear();
    const { signal } = this.#lifetime;
    const flow = await request("/auth/login/options", { status: 200, body: {}, signal });
    const body = await passkey(flow, false, signal);
    const grant = await request("/auth/login/verify", { status: 200, body, signal });
    const { id, token, expiresAt } = grant;
    if (!keys(grant, ["id", "token", "expiresAt"]) || typeof id !== "string" || !id ||
        typeof token !== "string" || !bearer.test(token) || !expires(expiresAt)) {
      throw new MemberWebError("malformed");
    }
    try {
      const reply = await request("/auth/session", { status: 200, token, signal });
      const session = currentSession(reply, { id, expiresAt });
      const credential = object(body.response).id;
      if (typeof credential !== "string" || !/^[A-Za-z0-9_-]{1,2048}$/.test(credential)) throw new MemberWebError("malformed");
      const key = await recoveryKey(this.environment, session.household, credential);
      signal.throwIfAborted();
      this.#active = { token, session, credential, recoveryKey: key };
      return session.expiresAt;
    } catch (failure) {
      await request("/auth/logout", { status: 204, body: {}, token }).catch(() => {});
      throw failure;
    }
  }

  async offers(): Promise<MemberOffer[]> {
    const active = this.#active;
    if (!active || !expires(active.session.expiresAt)) {
      this.clear();
      throw new MemberWebError("session");
    }
    const { signal } = this.#lifetime;
    const { household, presenters, expiresAt } = active.session;
    const { token } = active;
    const offers: MemberOffer[] = [];
    for (const presenter of presenters) {
      const query = new URLSearchParams({ household, presenter });
      const reply = await request(`/offers?${query}`, { status: 200, token, signal });
      if (!Array.isArray(reply.offers)) throw new MemberWebError("malformed");
      offers.push(...await Promise.all(reply.offers.map(row => offer(row, household, presenter, this.#recordedDecisions, active.recoveryKey))));
    }
    signal.throwIfAborted();
    if (!expires(expiresAt)) {
      this.clear();
      throw new MemberWebError("session");
    }
    return offers;
  }

  #authority() {
    if (!this.#active || !expires(this.#active.session.expiresAt)) throw new MemberWebError("session");
    return { ...this.#active, signal: this.#lifetime.signal };
  }

  async operationHistory(offer: OfferScope, before?: string): Promise<OperationHistory> {
    const { token, signal, session } = this.#authority();
    if (!uuid.test(offer.id) || !session.presenters.includes(offer.presenter) || (before !== undefined && !uuid.test(before))) {
      throw new MemberWebError("refused");
    }
    const path = `/member/operations/history/${offer.id}${before ? `/${before}` : ""}`;
    const reply = await request(path, { status: 200, token, signal });
    if (!keys(reply, ["profile", "offer", "presenter", "entries", "next"]) ||
        reply.profile !== "atarasy.member-operation-history.1" || reply.offer !== offer.id || reply.presenter !== offer.presenter ||
        !Array.isArray(reply.entries) || reply.entries.length > 20) throw new MemberWebError("malformed");
    const entries = reply.entries.map(value => {
      const entry = object(value);
      const { operationID, kind, state, createdAt, current } = entry;
      if (!keys(entry, ["operationID", "kind", "state", "createdAt", "current"]) ||
          typeof operationID !== "string" || !uuid.test(operationID) || operationID === before ||
          !historyKinds.includes(kind as HistoryKind) || !historyStates.includes(state as HistoryState) ||
          typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0 || typeof current !== "boolean") {
        throw new MemberWebError("malformed");
      }
      return { operationID, kind: kind as HistoryKind, state: state as HistoryState, createdAt, current };
    });
    const { next } = reply;
    if (new Set(entries.map(entry => entry.operationID)).size !== entries.length ||
        (next !== null && (typeof next !== "string" || entries.length !== 20 || next !== entries.at(-1)?.operationID))) {
      throw new MemberWebError("malformed");
    }
    signal.throwIfAborted();
    return { entries, next };
  }

  hasPreviousOperation(): boolean {
    return !!readRecovery(this.#authority().recoveryKey);
  }

  async checkPreviousOperation(clearStatement?: string): Promise<PreviousResult> {
    const { signal, recoveryKey } = this.#authority();
    return withRecoveryLock(recoveryKey, signal, () => {
      signal.throwIfAborted();
      return this.#readPreviousOperation(clearStatement);
    });
  }

  async #readPreviousOperation(clearStatement?: string): Promise<PreviousResult> {
    const { token, signal, session, credential, recoveryKey: key } = this.#authority();
    const ref = readRecovery(key);
    if (!ref) return "none";
    if (clearStatement !== undefined && (ref.kind !== "statement" || ref.id !== clearStatement)) {
      throw new MemberWebError("refused");
    }
    const reply = await request(`/member/operations/${ref.id}/outcome`, { status: 200, token, signal });
    let result: PreviousResult = "unknown";
    if (await recoveryMatches(ref, reply)) {
      result = "committed";
      if (ref.kind === "withdrawal") {
        const outcome = object(reply.withdrawal);
        const offer = object(outcome.offer);
        if (typeof offer.id !== "string" || !uuid.test(offer.id) || typeof outcome.decisionOperationID !== "string") {
          throw new MemberWebError("malformed");
        }
        const storageKey = await decisionKey(key, offer.id);
        signal.throwIfAborted();
        forgetDecision(storageKey, outcome.decisionOperationID);
      } else if (ref.kind === "decision" && ref.reviewDigest) {
        const decision = object(reply.decision);
        if (decision.state === "decided") {
          if (typeof decision.id !== "string" || !uuid.test(decision.id) || typeof decision.presenter !== "string" ||
              !session.presenters.includes(decision.presenter)) throw new MemberWebError("malformed");
          const signed = await request(`/member/operations/${ref.id}`, { status: 200, token, signal });
          const original = await reconcileDecision(ref.id, ref.reviewDigest, signed, reply,
            { id: decision.id, household: session.household, presenter: decision.presenter, credential });
          const storageKey = await decisionKey(key, decision.id);
          const reference = await decisionReference(original);
          signal.throwIfAborted();
          this.#recordedDecisions.set(decision.id, original);
          saveDecision(storageKey, reference);
        }
      }
    } else if (reply.operationID === ref.id) {
      if (reply.operationState === "cancelled" || reply.operationState === "refused") result = "cancelled";
      else if (reply.operationState === "prepared") result = "prepared";
      else if (ref.kind === "statement" && reply.operationState === "committed") {
        const receipt = object(reply.receipt);
        if (typeof receipt.offer === "string" && uuid.test(receipt.offer) && typeof receipt.signed_by === "string" &&
            session.presenters.includes(receipt.signed_by) && receipt.payer === session.household && receipt.signed_as === "agent") {
          const readback = await request(`/member/operations/${ref.id}`, { status: 200, token, signal });
          if (closedStatementReview(readback, ref.id, receipt.offer, session.household, credential)) {
            result = clearStatement === ref.id ? "statement_check_cleared" : { closedStatement: ref.id };
          }
        }
      }
    }
    signal.throwIfAborted();
    if (result === "committed" || result === "cancelled" || result === "statement_check_cleared") {
      forgetRecovery(key, ref.id);
      if (result === "statement_check_cleared" && readRecovery(key)?.id === ref.id) {
        throw new MemberWebError("refused");
      }
    }
    return result;
  }

  async cancelPreviousOperation(): Promise<void> {
    const { token, signal, recoveryKey: key } = this.#authority();
    await withRecoveryLock(key, signal, async () => {
      signal.throwIfAborted();
      const ref = readRecovery(key);
      if (!ref || this.#review) throw new MemberWebError("refused");
      const result = await request(`/member/operations/${ref.id}/cancel`, { status: 200, token, signal, body: {} });
      signal.throwIfAborted();
      if (result.cancelled !== true) throw new MemberWebError("refused");
      forgetRecovery(key, ref.id);
    });
  }

  async openInitialMandate(): Promise<{ mandate: Mandate; awaitingSignature: boolean } | undefined> {
    const authority = this.#authority();
    const { session, token, signal } = authority;
    if (this.#mandateAttempted) throw new MemberWebError("refused");
    this.#mandateReview = undefined;
    const id = `${session.household}.1`;
    const response = await request("/member/mandates/list", { status: 200, token, signal, body: {} });
    if (!Array.isArray(response.mandates)) throw new MemberWebError("malformed");
    const claims = response.mandates.filter(value => object(value).id === id);
    if (claims.length > 1) throw new MemberWebError("malformed");
    if (!claims.length) {
      try {
        const mandate = await this.#recordedMandate(authority);
        signal.throwIfAborted();
        return { mandate, awaitingSignature: false };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof MemberWebError && error.status === 404) return;
        throw error;
      }
    }
    const claim = householdMandate(claims[0], session.household);
    const value = await request("/member/mandates/prepare", { status: 200, token, signal, body: { mandate: id } });
    const review = await prepareMandate(value, claim, location.hostname);
    signal.throwIfAborted();
    this.#mandateReview = review;
    return { mandate: review.mandate, awaitingSignature: true };
  }

  async confirmInitialMandate(): Promise<boolean> {
    const authority = this.#authority();
    const { token, signal, session } = authority;
    const review = this.#mandateReview;
    if (!review || this.#mandateAttempted || !supportedPasskeys()) throw new MemberWebError("refused");
    const mandate = review.mandate.id;
    const recheck = async () => {
      const value = await request("/member/mandates/prepare", { status: 200, token, signal, body: { mandate } });
      const fresh = await prepareMandate(value, review.mandate, location.hostname);
      signal.throwIfAborted();
      if (this.#mandateAttempted || this.#mandateReview !== review || JSON.stringify(fresh.publicKey) !== JSON.stringify(review.publicKey) ||
          !expires(session.expiresAt)) throw new MemberWebError("refused");
    };
    await recheck();
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(review.publicKey);
    const credential = await navigator.credentials.get({ publicKey, signal });
    const assertion = mandateAssertion(credential, review, location.origin);
    await recheck();
    this.#mandateAttempted = true;
    try {
      await request("/member/mandates/submit", { status: 200, token, signal, body: { mandate, assertion } });
    } catch {
      // The host may have applied the signature before the response was lost.
    }
    return this.checkInitialMandate();
  }

  async checkInitialMandate(): Promise<boolean> {
    const review = this.#mandateReview;
    if (!review || !this.#mandateAttempted) return false;
    try {
      const authority = this.#authority();
      const saved = await this.#recordedMandate(authority);
      if (authority.signal.aborted || this.#mandateReview !== review || canonicalMandate(saved, location.hostname) !== review.canonical) return false;
      this.#mandateReview = undefined;
      this.#mandateAttempted = false;
      return true;
    } catch {
      return false;
    }
  }

  closeInitialMandate(): void {
    if (!this.#mandateAttempted) this.#mandateReview = undefined;
  }

  async #recordedMandate({ session, token, signal }: { session: Session; token: string; signal: AbortSignal }): Promise<Mandate> {
    const path = `/_node/mandates/${encodeURIComponent(`${session.household}.1`)}`;
    return householdMandate(await request(path, { status: 200, token, signal }), session.household);
  }

  async #offerForReview(offer: OfferScope, authority: { session: Session; token: string; signal: AbortSignal }) {
    const { session, token, signal } = authority;
    if (this.#review || !uuid.test(offer.id) || !session.presenters.includes(offer.presenter)) throw new MemberWebError("refused");
    const path = `/offers/${offer.id}`;
    const detail = await request(path, { status: 200, token, signal });
    if (detail.id !== offer.id || detail.household !== session.household || detail.presenter !== offer.presenter ||
        typeof detail.mandate !== "string" || !detail.mandate.startsWith(`${session.household}.`) ||
        !/^[A-Za-z0-9_.:-]+$/.test(detail.mandate)) throw new MemberWebError("malformed");
    const mandate = await request(`/_node/mandates/${encodeURIComponent(detail.mandate)}`, { status: 200, token, signal });
    return { detail, mandate, path };
  }

  async openDecision(offer: DecisionOffer): Promise<DecisionDraft> {
    const authority = this.#authority();
    const { session, token, signal } = authority;
    const { detail, mandate, path } = await this.#offerForReview(offer, authority);
    const approval = await request(`${path}/approval`, { status: 200, token, signal });
    signal.throwIfAborted();
    const draft = decisionDraft(offer, session.household, detail, approval, mandate);
    this.#draft = draft;
    return draft;
  }

  async prepareDecision(choices: Map<string, DecisionChoice>): Promise<DecisionReview> {
    const { session, token, signal } = this.#authority();
    const draft = this.#draft;
    if (!draft || this.#review || !expires(draft.expiresAt)) throw new MemberWebError("refused");
    const decisions = decisionChoices(draft, choices);
    const reply = await request("/member/decisions/prepare", { status: 200, token, signal, body: { offer: draft.offer.id, decisions } });
    const review = await decisionReview(reply, draft, decisions, this.environment, session.expiresAt);
    signal.throwIfAborted();
    if (draft !== this.#draft) throw new MemberWebError("refused");
    this.#review = review;
    return review;
  }

  async confirmDecision(): Promise<boolean> {
    const review = this.#review;
    if (!review || !("decisions" in review)) throw new MemberWebError("refused");
    const response = await this.#submitOperation(review);
    try { return !!response && await this.#recordDecision(response, review); } catch { return false; }
  }

  async checkDecision(): Promise<boolean> {
    const review = this.#review;
    if (!review || !("decisions" in review)) throw new MemberWebError("refused");
    return this.#recordDecision(await this.#operationOutcome(review), review);
  }

  async #recordDecision(response: JsonObject, review: DecisionReview): Promise<boolean> {
    const original = recordedDecision(response, review);
    if (!original || this.#review !== review) return false;
    const { signal, recoveryKey: key } = this.#authority();
    const offer = review.draft.offer.id;
    if (original.result.state === "decided") {
      const storageKey = await decisionKey(key, offer);
      const ref = await decisionReference(original);
      signal.throwIfAborted();
      if (this.#review !== review) return false;
      this.#recordedDecisions.set(offer, original);
      saveDecision(storageKey, ref);
    } else this.#recordedDecisions.delete(offer);
    await this.#forgetOperation(review.id);
    return true;
  }

  async prepareWithdrawal(offer: OfferScope & { needsLookup?: boolean }): Promise<WithdrawalReview> {
    const { session, token, signal, credential, recoveryKey: key } = this.#authority();
    if (this.#review || !uuid.test(offer.id) || !session.presenters.includes(offer.presenter)) {
      throw new MemberWebError("refused");
    }
    let original = offer.needsLookup ? undefined : this.#recordedDecisions.get(offer.id);
    let expectedRevision: string | undefined;
    if (!original) {
      const scope = { id: offer.id, presenter: offer.presenter, household: session.household, credential };
      const ref = offer.needsLookup ? undefined : readDecision(await decisionKey(key, offer.id));
      let decisionID = ref?.id;
      if (!decisionID) {
        const located = await request(`/member/withdrawals/eligible/${offer.id}`, { status: 200, token, signal });
        if (!keys(located, ["profile", "offer", "decisionOperationID", "reviewedRevision"]) ||
            located.profile !== "atarasy.member-withdrawal-reference.1" || located.offer !== offer.id ||
            typeof located.decisionOperationID !== "string" || !uuid.test(located.decisionOperationID) ||
            typeof located.reviewedRevision !== "string" || !/^[a-f0-9]{64}$/.test(located.reviewedRevision)) {
          throw new MemberWebError("malformed");
        }
        decisionID = located.decisionOperationID;
        expectedRevision = located.reviewedRevision;
      }
      const path = `/member/operations/${decisionID}`;
      const signed = await request(path, { status: 200, token, signal });
      const outcome = await request(`${path}/outcome`, { status: 200, token, signal });
      original = ref ? await reopenDecision(ref, signed, outcome, scope) : committedDecisionReadback(decisionID, signed, outcome, scope);
    }
    signal.throwIfAborted();
    if (this.#review || original.credential !== credential || original.result.household !== session.household ||
        original.result.presenter !== offer.presenter || original.result.id !== offer.id) throw new MemberWebError("refused");
    const response = await request("/member/withdrawals/prepare", {
      status: 200, token, signal, body: { decisionOperationID: original.id },
    });
    if (expectedRevision && response.reviewedRevision !== expectedRevision) throw new MemberWebError("refused");
    const review = await withdrawalReview(response, original, this.environment, session.expiresAt);
    signal.throwIfAborted();
    if (this.#review || !expires(session.expiresAt)) throw new MemberWebError("refused");
    this.#review = review;
    return review;
  }

  async confirmWithdrawal(): Promise<boolean> {
    const review = this.#review;
    if (!review || !("original" in review)) throw new MemberWebError("refused");
    const response = await this.#submitOperation(review);
    try { return !!response && await this.#recordWithdrawal(response, review); } catch { return false; }
  }

  async checkWithdrawal(): Promise<boolean> {
    const review = this.#review;
    if (!review || !("original" in review)) throw new MemberWebError("refused");
    return this.#recordWithdrawal(await this.#operationOutcome(review), review);
  }

  async #recordWithdrawal(response: JsonObject, review: WithdrawalReview): Promise<boolean> {
    if (this.#review !== review || !committedWithdrawal(response, review)) return false;
    const { signal, recoveryKey: key } = this.#authority();
    const offer = String(review.original.result.id);
    const storageKey = await decisionKey(key, offer);
    signal.throwIfAborted();
    if (this.#review !== review) return false;
    this.#recordedDecisions.delete(offer);
    forgetDecision(storageKey, review.original.id);
    await this.#forgetOperation(review.id);
    return true;
  }

  async openStatement(offer: OfferScope): Promise<StatementDraft> {
    const authority = this.#authority();
    const { session, token, signal } = authority;
    const { detail, mandate, path } = await this.#offerForReview(offer, authority);
    const statement = await request(`${path}/statement`, { status: 200, token, signal });
    const draft = await statementDraft(offer, session.household, detail, statement, mandate);
    signal.throwIfAborted();
    this.#statementDraft = draft;
    return draft;
  }

  async prepareStatement(disputed: ReadonlySet<string>): Promise<StatementReview> {
    const { session, token, signal } = this.#authority();
    const draft = this.#statementDraft;
    if (!draft || this.#review) throw new MemberWebError("refused");
    const selected = new Set(disputed);
    const response = await request("/member/statements/prepare", { status: 200, token, signal, body: { offer: draft.offer.id, disputed: [...selected].sort() } });
    const review = await statementReview(response, draft, selected, this.environment, session.expiresAt);
    signal.throwIfAborted();
    if (draft !== this.#statementDraft) throw new MemberWebError("refused");
    this.#review = review;
    return review;
  }

  async confirmStatement(): Promise<number | undefined> {
    const review = this.#review;
    if (!review || !("disputed" in review)) throw new MemberWebError("refused");
    const response = await this.#submitOperation(review);
    if (!response) return;
    try { return await this.#recordStatement(response, review); } catch { return; }
  }

  async checkStatement(): Promise<number | undefined> {
    const review = this.#review;
    if (!review || !("disputed" in review)) throw new MemberWebError("refused");
    return this.#recordStatement(await this.#operationOutcome(review), review);
  }

  async #recordStatement(response: JsonObject, review: StatementReview): Promise<number | undefined> {
    if (this.#review !== review) return;
    const charged = committedStatement(response, review, this.#statementSignature);
    if (charged !== undefined) await this.#forgetOperation(review.id);
    return charged;
  }

  async #forgetOperation(id: string): Promise<void> {
    if (!this.#active) return;
    const { recoveryKey: key, signal } = this.#authority();
    await withRecoveryLock(key, signal, async () => {
      signal.throwIfAborted();
      forgetRecovery(key, id);
    });
  }

  async #submitOperation(review: MemberReview): Promise<JsonObject | undefined> {
    const { token, signal, session, recoveryKey: key } = this.#authority();
    if (this.#attempted || readRecovery(key) || !supportedPasskeys()) throw new MemberWebError("refused");
    const path = `/member/operations/${review.id}`;
    await withRecoveryLock(key, signal, async () => {
      signal.throwIfAborted();
      checkRecoveryStorage(key);
    });
    const recheck = async () => {
      const fresh = await request(path, { status: 200, token, signal });
      signal.throwIfAborted();
      if (this.#review !== review || this.#attempted || !expires(session.expiresAt)) throw new MemberWebError("refused");
      if (fresh.operationID === review.id &&
          (fresh.operationState === "committed" || fresh.operationState === "cancelled" || fresh.operationState === "refused")) {
        this.#review = undefined;
        throw new MemberWebError("operation_finished");
      }
      if (!unchangedOperation(fresh, review)) throw new MemberWebError("refused");
    };
    await recheck();
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(review.publicKey);
    const credential = await navigator.credentials.get({ publicKey, signal });
    if (!(credential instanceof PublicKeyCredential) || credential.id !== review.credential) throw new MemberWebError("refused");
    const assertion = credential.toJSON();
    let statementSignature: string | undefined;
    if ("disputed" in review) {
      const signature = object(assertion.response).signature;
      if (typeof signature !== "string" || !signature) throw new MemberWebError("malformed");
      statementSignature = signature;
    }
    const ref = await recoveryReference(review, statementSignature);
    return withRecoveryLock(key, signal, async () => {
      signal.throwIfAborted();
      if (this.#review !== review || this.#attempted || readRecovery(key) || !expires(review.expiresAt) || !expires(session.expiresAt)) {
        throw new MemberWebError("refused");
      }
      // Another tab may have submitted and cleared its receipt while the passkey prompt was open.
      await recheck();
      saveRecovery(key, ref);
      this.#statementSignature = statementSignature;
      this.#attempted = true;
      try {
        const response = await request(`${path}/submit`, { status: 200, token, signal, body: { assertion } });
        signal.throwIfAborted();
        return response;
      } catch {
        return;
      }
    });
  }

  async #operationOutcome(review: PreparedOperation): Promise<JsonObject> {
    const { token, signal } = this.#authority();
    if (!this.#attempted) throw new MemberWebError("refused");
    const response = await request(`/member/operations/${review.id}/outcome`, { status: 200, token, signal });
    signal.throwIfAborted();
    return response;
  }

  async closeOperation(): Promise<void> {
    const review = this.#review;
    if (review && !this.#attempted) {
      const { token, signal } = this.#authority();
      const result = await request(`/member/operations/${review.id}/cancel`, { status: 200, token, signal, body: {} });
      signal.throwIfAborted();
      if (result.cancelled !== true) throw new MemberWebError("refused");
    }
    this.#draft = this.#statementDraft = this.#review = undefined;
    this.#attempted = false;
    this.#statementSignature = undefined;
  }

  async signOut(): Promise<void> {
    const token = this.#active?.token;
    this.clear();
    if (token) await request("/auth/logout", { status: 204, body: {}, token });
  }
}
