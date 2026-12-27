import type { Prisma } from "@prisma/client";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";
import { captureQuoteSession } from "@/lib/quote-session";
import { quoteEditBlock } from "@/lib/quote-lifecycle";
import { evaluateSupplierQuoteQualification, QuoteQualificationError } from "@/lib/quote-qualification";

const expired = { ok: false, status: 401, code: "UNAUTHORIZED", message: "登录凭证已过期，请重新登录" } as const;

export async function resolveQuoteAccess() {
  const { value, identity } = await captureQuoteSession(() => resolveSupplierWriteAccess("BUSINESS"));
  if (!value.ok) return value;
  if (!identity || identity.userId !== value.userId) return expired;
  return { ...value, version: identity.version };
}

type Actor = Extract<Awaited<ReturnType<typeof resolveQuoteAccess>>, { ok: true }>;
type Account = { role: string; status: string; supplierId: number | null; sessionVersion: number };

export class QuoteWriteConflict extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus: 401 | 403 | 409 = 409) {
    super(message);
  }
}

// All three writers lock the same rows in order. Never switch to a newly bound supplier.
export async function lockQuoteActor(tx: Prisma.TransactionClient, rfqId: number, actor: Actor) {
  await tx.$queryRaw`SELECT "id" FROM "RFQ" WHERE "id" = ${rfqId} FOR UPDATE`;
  const [account] = await tx.$queryRaw<Account[]>`
    SELECT "role", "status", "supplierId", "sessionVersion"
    FROM "User" WHERE "id" = ${actor.userId} FOR SHARE`;
  if (!account) throw new QuoteWriteConflict(expired.code, expired.message, 401);
  if (account.role !== "SUPPLIER") throw new QuoteWriteConflict("SUPPLIER_ROLE_REQUIRED", "仅供应商账号可执行此操作", 403);
  if (account.status !== "ACTIVE") throw new QuoteWriteConflict("SUPPLIER_ACCOUNT_INACTIVE", "供应商账号当前不可用", 403);
  if (!account.supplierId) throw new QuoteWriteConflict("SUPPLIER_NOT_BOUND", "账号未绑定供应商资料", 403);
  if (account.supplierId !== actor.supplierId) {
    throw new QuoteWriteConflict("SUPPLIER_BINDING_CHANGED", "所属企业已变更，请刷新并核对后重新报价", 403);
  }
  if (account.sessionVersion !== actor.version) throw new QuoteWriteConflict(expired.code, expired.message, 401);
  await tx.$queryRaw`SELECT "id" FROM "Supplier" WHERE "id" = ${actor.supplierId} FOR SHARE`;
  const rfq = await tx.rFQ.findUnique({ where: { id: rfqId } });
  const result = await evaluateSupplierQuoteQualification({ supplierId: actor.supplierId, rfq, db: tx });
  if (!result.ok) throw new QuoteQualificationError(result);
  return rfq!;
}

export async function recheckQuoteItems(tx: Prisma.TransactionClient, rfqId: number,
    snapshot: ReadonlyArray<{ id: number; quantity: number }>) {
  const prior = new Map(snapshot.map(item => [item.id, item.quantity]));
  const rows = await tx.rFQItem.findMany({
    where: { rfqId, id: { in: [...prior.keys()] } }, select: { id: true, quantity: true },
  });
  if (rows.length !== prior.size || rows.some(item => prior.get(item.id) !== item.quantity)) {
    throw new QuoteWriteConflict("RFQ_ITEMS_CHANGED", "询价明细已变更，请刷新后重新核对");
  }
  return new Map(rows.map(item => [item.id, item.quantity]));
}

// Only an identified lock timeout is safe to present as a retryable contention.
// Unknown database failures keep their original 5xx behavior.
export function quoteLockTimeout(error: unknown): QuoteWriteConflict | undefined {
  const db = error as { code?: unknown; meta?: { code?: unknown } } | null;
  if (db?.code === "P2010" && db.meta?.code === "55P03") {
    return new QuoteWriteConflict("QUOTE_LOCK_TIMEOUT", "报价正在处理中，请刷新并核对报价状态后再提交");
  }
}

export function assertQuoteEditable(quote: { status: unknown } | null | undefined) {
  const block = quoteEditBlock(quote);
  if (block) throw new QuoteWriteConflict(block.code, block.error);
}
