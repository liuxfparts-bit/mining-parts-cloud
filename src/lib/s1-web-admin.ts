/**
 * KPY-RFQ-RESUME-R02-FIX01
 * Web trusted-admin identity adapter for the existing S1 reliable-task controller.
 *
 * The CLI controller reads its identity key from a root-owned trusted-admin.json
 * (see loadTrustedAdmin in s1-reliable-task.ts). A normal admin web request has
 * no such file, but it does have an Auth.js session. This adapter ONLY supplies
 * the identity key inside an AsyncLocalStorage scope; it never makes an
 * authorization decision. authenticateTrustedAdmin() still re-reads the User row
 * from the database and still runs inv.requireAdmin() in the locked transaction,
 * exactly as before. The CLI path is untouched when no web scope exists.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface WebAdminIdentity {
  userId: number;
  email: string;
}

const store = new AsyncLocalStorage<WebAdminIdentity>();

/** Returns the web identity key for the current controller call chain, or null on the CLI path. */
export function currentWebAdmin(): WebAdminIdentity | null {
  return store.getStore() ?? null;
}

/** Run a controller call chain under a validated, database-derived admin identity. */
export function withWebTrustedAdmin<T>(identity: WebAdminIdentity, fn: () => Promise<T>): Promise<T> {
  if (
    !identity ||
    !Number.isSafeInteger(identity.userId) ||
    identity.userId <= 0 ||
    typeof identity.email !== "string" ||
    !identity.email
  ) {
    return Promise.reject(new Error("WEB_ADMIN_IDENTITY_INVALID"));
  }
  return store.run({ userId: identity.userId, email: identity.email }, fn);
}
