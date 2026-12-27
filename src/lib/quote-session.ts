import { AsyncLocalStorage } from "node:async_hooks";

// This context exists only while the canonical supplier gate calls server-side auth().
// No session metadata is added to the public Auth.js response.
type Identity = { userId: number; version: number };
type Pending = { identity?: Identity; ambiguous?: boolean };
const captures = new AsyncLocalStorage<Pending>();

export function recordQuoteSession(userId: number, version: unknown) {
  const current = captures.getStore();
  if (!current) return;
  if (current.identity || !Number.isSafeInteger(userId) || userId <= 0 ||
      typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    current.ambiguous = true;
    return;
  }
  current.identity = { userId, version };
}

export async function captureQuoteSession<T>(resolve: () => Promise<T>) {
  const pending: Pending = {};
  const value = await captures.run(pending, resolve);
  return { value, identity: pending.ambiguous ? undefined : pending.identity };
}
