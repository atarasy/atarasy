import { expect, test } from "bun:test";
import { checkRecoveryStorage, decisionKey, forgetDecision, forgetRecovery, readDecision, readRecovery, recoveryKey, RecoveryUnavailable, saveDecision, saveRecovery, withRecoveryLock } from "../src/client/member-recovery-check.js";

test("a submitted operation reference survives a recreated client without revealing it under another passkey or household", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const storage = () => {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    };
  };
  const localStorage = storage();
  const tab = { localStorage, sessionStorage: storage() };
  Object.defineProperty(globalThis, "window", { configurable: true, value: tab });
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://unit.example") });
  try {
    const reference = { id: "0bce9470-5a9b-4a00-b691-268d06bbdfa7", kind: "decision" as const, digest: "a".repeat(64) };
    const key = await recoveryKey("test", "fixture-house", "fixture-credential");
    saveRecovery(key, reference);
    expect(tab.sessionStorage.getItem(key)).toBeNull();
    tab.sessionStorage = storage();
    expect(() => saveRecovery(key, { ...reference, id: "b8884bbc-a9d0-460d-bc40-61c51bc50daf" })).toThrow();
    expect(() => saveRecovery(key, reference)).toThrow();
    expect(readRecovery(await recoveryKey("test", "fixture-house", "fixture-credential"))).toEqual(reference);
    expect(readRecovery(await recoveryKey("test", "fixture-house", "different-credential"))).toBeUndefined();
    expect(readRecovery(await recoveryKey("test", "other-house", "fixture-credential"))).toBeUndefined();
    expect(readRecovery(await recoveryKey("production", "fixture-house", "fixture-credential"))).toBeUndefined();
    expect(key).not.toContain("fixture");
    const decision = { id: reference.id, digest: reference.digest, decidedAt: 1_800_000_000_000 };
    const storageKey = await decisionKey(key, "fixture-offer");
    saveDecision(storageKey, decision);
    expect(storageKey).not.toContain("fixture-offer");
    expect(readDecision(await decisionKey(await recoveryKey("test", "fixture-house", "fixture-credential"), "fixture-offer"))).toEqual(decision);
    expect(readDecision(await decisionKey(await recoveryKey("test", "fixture-house", "different-credential"), "fixture-offer"))).toBeUndefined();
    expect(readDecision(await decisionKey(key, "another-offer"))).toBeUndefined();
    forgetDecision(storageKey, "other-operation");
    expect(readDecision(storageKey)).toEqual(decision);
    forgetDecision(storageKey, decision.id);
    expect(readDecision(storageKey)).toBeUndefined();
    forgetRecovery(key, "other-operation");
    expect(readRecovery(key)).toEqual(reference);
    forgetRecovery(key, reference.id);
    expect(readRecovery(key)).toBeUndefined();
    localStorage.setItem(key, "corrupt");
    expect(() => saveRecovery(key, reference)).toThrow();
    localStorage.removeItem(key);
    tab.sessionStorage.setItem(key, JSON.stringify(reference));
    expect(readRecovery(key)).toEqual(reference);
    forgetRecovery(key, reference.id);
    expect(readRecovery(key)).toBeUndefined();
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousLocation) Object.defineProperty(globalThis, "location", previousLocation);
    else Reflect.deleteProperty(globalThis, "location");
  }
});


test("the storage preflight clears its own probe and preserves an existing recovery reference", () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "window");
  const data = new Map<string, string>();
  const store = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
  const key = "synthetic-scope";
  const ref = { id: "0bce9470-5a9b-4a00-b691-268d06bbdfa7", kind: "decision" as const, digest: "a".repeat(64) };
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: store } });
    checkRecoveryStorage(key);
    expect(data.size).toBe(0);
    saveRecovery(key, ref);
    expect(() => checkRecoveryStorage(key)).toThrow(RecoveryUnavailable);
    expect(data.get(key)).toBe(JSON.stringify(ref));
    data.clear();
    store.setItem = () => {};
    expect(() => checkRecoveryStorage(key)).toThrow(RecoveryUnavailable);
    expect(() => saveRecovery(key, ref)).toThrow(RecoveryUnavailable);
    expect(data.size).toBe(0);
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      get localStorage() { throw new DOMException("Fixture storage refused", "SecurityError"); },
    } });
    expect(() => checkRecoveryStorage(key)).toThrow(RecoveryUnavailable);
    expect(() => saveRecovery(key, ref)).toThrow(RecoveryUnavailable);
  } finally {
    if (old) Object.defineProperty(globalThis, "window", old);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("lock refusal stops protected work and preserves errors from inside the lock", async () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const signal = new AbortController().signal;
  const inside = new Error("Fixture work error");
  let calls = 0;
  const work = async () => { calls++; throw inside; };
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    await expect(withRecoveryLock("fixture", signal, work)).rejects.toBeInstanceOf(RecoveryUnavailable);
    expect(calls).toBe(0);
    const request = async (_key: string, _options: unknown, action: () => Promise<void>) => action();
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request } } });
    await expect(withRecoveryLock("fixture", signal, work)).rejects.toBe(inside);
    expect(calls).toBe(1);
  } finally {
    if (old) Object.defineProperty(globalThis, "navigator", old);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});
