import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";
import { captureQuoteSession } from "@/lib/quote-session";
import { quoteEditBlock, QUOTE_RESUBMISSION_ENABLED } from "@/lib/quote-lifecycle";
import { evaluateSupplierQuoteQualification, QuoteQualificationError } from "@/lib/quote-qualification";
import { evaluateRfqQuoteDeadline, type RfqDeadlineFields } from "@/lib/rfq-deadline";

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
  constructor(readonly code: string, message: string, readonly httpStatus: 400 | 401 | 403 | 409 = 409) {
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
  const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  const deadline = evaluateRfqQuoteDeadline(rfq, clock.now);
  if (!deadline.ok) {
    throw new QuoteWriteConflict(
      deadline.code,
      deadline.code === "DENY_AT_OR_AFTER_DEADLINE"
        ? "报价已截止，服务端数据库时钟判定截止时刻及之后不能写入"
        : "询价截止时间来源或时区不明确，不能写入报价",
      400
    );
  }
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
  const target = (error as { meta?: { target?: unknown } } | null)?.meta?.target;
  if (db?.code === "P2002" && (target === "Quote_supplierId_resubmissionRequestId_key" ||
      (Array.isArray(target) && target.join(",") === "supplierId,resubmissionRequestId"))) {
    return new QuoteWriteConflict("QUOTE_REQUEST_REPLAY_CONFLICT", "请求编号与原提交不一致，请重新核对");
  }
  if (db?.code === "P2010" && db.meta?.code === "55P03") {
    return new QuoteWriteConflict("QUOTE_LOCK_TIMEOUT", "报价正在处理中，请刷新并核对报价状态后再提交");
  }
}

export function assertQuoteEditable(quote: { status: unknown } | null | undefined) {
  const block = quoteEditBlock(quote);
  if (block) throw new QuoteWriteConflict(block.code, block.error);
}

type QuoteTarget = { id: number; versionNo: number; status: string };
export type OrdinaryQuoteBinding = { requestId?: string; intent: "CREATE" | "UPDATE" | "RESUBMIT"; expectedQuoteId: number | null; expectedVersion: number | null };

/** Legacy ordinary forms are safe only on the original, single-version series. */
export function bindOrdinaryQuote(quote: QuoteTarget | null, input?: { intent?: unknown; expectedQuoteId?: unknown; expectedVersion?: unknown; requestId?: unknown }): OrdinaryQuoteBinding {
  if (input?.intent === "RESUBMIT" && !QUOTE_RESUBMISSION_ENABLED) throw new QuoteWriteConflict("QUOTE_RESUBMIT_DISABLED", "重新报价尚未开放");
  if (input?.intent === "RESUBMIT") {
    const expectedQuoteId = Number(input.expectedQuoteId);
    const expectedVersion = Number(input.expectedVersion);
    if (!Number.isSafeInteger(expectedQuoteId) || expectedQuoteId <= 0 ||
        !Number.isSafeInteger(expectedVersion) || expectedVersion <= 0 ||
        typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.requestId)) {
      throw new QuoteWriteConflict("QUOTE_VERSION_CONFLICT", "重新报价缺少有效目标或请求编号，请刷新或重新预览");
    }
    return { intent: "RESUBMIT", expectedQuoteId, expectedVersion, requestId: input.requestId };
  }
  const explicit = input && Object.values(input).some(value => value !== undefined && value !== null);
  const binding: OrdinaryQuoteBinding = quote
    ? { intent: "UPDATE", expectedQuoteId: quote.id, expectedVersion: quote.versionNo ?? 1 }
    : { intent: "CREATE", expectedQuoteId: null, expectedVersion: null };
  if (explicit) {
    if (input.intent !== binding.intent ||
        (input.expectedQuoteId == null || input.expectedQuoteId === "" ? null : Number(input.expectedQuoteId)) !== binding.expectedQuoteId ||
        (input.expectedVersion == null || input.expectedVersion === "" ? null : Number(input.expectedVersion)) !== binding.expectedVersion) {
      throw new QuoteWriteConflict("QUOTE_VERSION_CONFLICT", "报价目标已变化，请刷新或重新预览");
    }
  } else if (quote && (quote.versionNo ?? 1) !== 1) {
    throw new QuoteWriteConflict("QUOTE_VERSION_CONFLICT", "历史请求缺少版本目标，请刷新或重新预览");
  }
  assertQuoteEditable(quote);
  return binding;
}

export function assertOrdinaryQuoteBinding(quote: QuoteTarget | null, binding: OrdinaryQuoteBinding | undefined) {
  if (!binding || !["CREATE", "UPDATE"].includes(binding.intent)) {
    throw new QuoteWriteConflict("QUOTE_VERSION_CONFLICT", "预览缺少报价目标，请重新预览");
  }
  bindOrdinaryQuote(quote, binding);
}

type Rfq = RfqDeadlineFields & { id: number; status: string; businessAuthenticity: string };
type Target = { id: number; versionNo: number; status: string; businessAuthenticity: string };

export function allowsResubmission(rfq: Rfq, latest: Target | null, hasAccepted: boolean) {
  return QUOTE_RESUBMISSION_ENABLED && rfq.businessAuthenticity === "REAL" &&
    ["COLLECTING", "QUOTED"].includes(rfq.status) && latest?.businessAuthenticity === "REAL" &&
    latest.status === "WITHDRAWN" && !hasAccepted;
}

export async function mayOfferResubmission(rfq: Rfq, latest: Target | null, supplierId: number) {
  if (!allowsResubmission(rfq, latest, false)) return false;
  const access = await resolveQuoteAccess();
  if (!access.ok || access.supplierId !== supplierId) return false;
  const { prisma } = await import("@/lib/prisma");
  return !(await prisma.quote.count({ where: { rfqId: rfq.id, status: "ACCEPTED" } }));
}

/** List only latest withdrawn quotes that this supplier can resubmit. */
export async function supplierResubmissionTargets(supplierId: number, rfqIds?: number[]) {
  const targets = new Map<number, number>();
  if (!QUOTE_RESUBMISSION_ENABLED || rfqIds?.length === 0) return targets;
  const access = await resolveQuoteAccess();
  if (!access.ok || access.supplierId !== supplierId) return targets;
  const { prisma } = await import("@/lib/prisma");
  const candidates = await prisma.quote.findMany({ where: {
    supplierId, rfqId: rfqIds ? { in: rfqIds } : undefined, successor: null, status: "WITHDRAWN", businessAuthenticity: "REAL",
    rfq: { status: { in: ["COLLECTING", "QUOTED"] }, businessAuthenticity: "REAL", quotes: { none: { status: "ACCEPTED" } } },
  }, select: { id: true, rfq: { select: { id: true, status: true, visibility: true, matchedSuppliers: true, businessAuthenticity: true, expiresAt: true, deadlineSource: true, deadlineTimeZone: true, deadlineLocalValue: true, deadlineRecordedAt: true } } } });
  for (const quote of candidates) {
    if ((await evaluateSupplierQuoteQualification({ supplierId, rfq: quote.rfq })).ok) targets.set(quote.rfq.id, quote.id);
  }
  return targets;
}

export async function checkResubmission(tx: Prisma.TransactionClient, rfq: Rfq,
    latest: Target | null, binding: OrdinaryQuoteBinding) {
  if (!QUOTE_RESUBMISSION_ENABLED) throw new QuoteWriteConflict("QUOTE_RESUBMIT_DISABLED", "重新报价尚未开放");
  if (!latest || latest.id !== binding.expectedQuoteId || latest.versionNo !== binding.expectedVersion)
    throw new QuoteWriteConflict("QUOTE_VERSION_CONFLICT", "报价目标已变化，请刷新或重新预览");
  const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  const cutoff = evaluateRfqQuoteDeadline(rfq, clock.now);
  if (!cutoff.ok) {
    throw new QuoteWriteConflict(
      cutoff.code,
      cutoff.code === "DENY_AT_OR_AFTER_DEADLINE" ? "报价已截止，不能重新报价" : "无法确认询价截止时间来源，不能重新报价",
      400
    );
  }
  const accepted = await tx.quote.count({ where: { rfqId: rfq.id, status: "ACCEPTED" } });
  if (!allowsResubmission(rfq, latest, accepted > 0))
    throw new QuoteWriteConflict("QUOTE_RESUBMIT_NOT_ALLOWED", "当前询价或报价状态不允许重新报价");
}

// A stable object encoding also works for JSONB previews whose key order changed on storage.
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

export async function resubmissionResult(tx: Prisma.TransactionClient, rfqId: number, supplierId: number,
    actorId: number, binding: OrdinaryQuoteBinding, content: unknown) {
  const requestId = binding.requestId!;
  const hash = createHash("sha256").update(canonical({ rfqId, supplierId, actorId, binding, content })).digest("hex");
  const replay = await tx.quote.findUnique({ where: { Quote_supplierId_resubmissionRequestId_key: { supplierId, resubmissionRequestId: requestId } } });
  if (replay && (replay.businessAuthenticity !== "REAL" || replay.rfqId !== rfqId || replay.resubmittedByUserId !== actorId ||
      replay.previousQuoteId !== binding.expectedQuoteId || replay.resubmissionRequestHash !== hash))
    throw new QuoteWriteConflict("QUOTE_REQUEST_REPLAY_CONFLICT", "请求编号与原提交不一致，请重新核对");
  return { replay, data: { versionNo: binding.expectedVersion! + 1, previousQuoteId: binding.expectedQuoteId!,
    resubmissionRequestId: requestId, resubmissionRequestHash: hash, resubmittedByUserId: actorId } };
}
