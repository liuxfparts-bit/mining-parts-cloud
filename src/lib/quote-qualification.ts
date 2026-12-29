import type { PrismaClient, Prisma } from "@prisma/client";
import { canSupplierOperateRfq } from "@/lib/rfq-operating";
import { supplierG1Errors } from "@/lib/public-qualification";
import { supplierWritePolicyAllowsStatus } from "@/lib/supplier-write-access";
import { evaluateRfqQuoteDeadline, type RfqDeadlineFields } from "@/lib/rfq-deadline";

/**
 * ============================================================
 * RFQ35-QUOTE-QUALIFICATION-01 — 统一服务端报价资格判断
 * ----------------------------------------------------------------------------
 * 普通报价（/api/quote）与 Excel 批量报价（/api/bulk/quotes）共用本函数，
 * 避免复制两份规则；两入口对同一供应商/同一询价得到相同资格结论。
 *
 * 复用已批准规则（本文件不修改任何规则定义）：
 *  - BUSINESS 写授权中的供应商状态门禁：supplierWritePolicyAllowsStatus("BUSINESS", ...)
 *  - 正式经营 REAL 门禁 + 冻结可见性：canSupplierOperateRfq
 *  - 询价状态：COLLECTING / QUOTED
 *  - 公开询价 G1-plus：supplierG1Errors（VERIFIED + approvedAt + approvedBy + businessLicense + 无 DISABLED）
 *
 * 受邀/匹配询价：非 PUBLIC，跳过 G1-plus，沿用原授权与认证状态标注。
 * 新建与修改报价：本判断不区分，结论一致；终态限制仍由各入口既有逻辑处理。
 *
 * 参数 db 允许传入事务客户端（tx），用于确认阶段在行锁内以当前状态重新判断。
 * ============================================================
 */
export type RfqQualificationShape = RfqDeadlineFields & {
  id: number;
  visibility: unknown;
  matchedSuppliers?: unknown;
  businessAuthenticity?: unknown;
  status: string;
};

// 仅需 supplier / user 两段读取；PrismaClient 与事务客户端均满足。
type QualDb = Pick<PrismaClient, "supplier" | "user">;

export type QuoteQualificationResult =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 404; code: string; error: string; reasons?: string[] };

/**
 * 事务内复核失败时抛出的结构化错误：在事务外按原 code/status/reasons 还原 HTTP 语义，
 * 同时确保事务回滚（批次状态、报价、明细、附件均保持失败前状态）。
 * 仅用于错误传递，不含任何故障注入逻辑。
 */
export class QuoteQualificationError extends Error {
  readonly code: string;
  readonly httpStatus: 400 | 403 | 404;
  readonly reasons?: string[];
  constructor(result: { status: 400 | 403 | 404; code: string; error: string; reasons?: string[] }) {
    super(result.error);
    this.name = "QuoteQualificationError";
    this.code = result.code;
    this.httpStatus = result.status;
    this.reasons = result.reasons;
  }
}

/** 并发重复确认：批次唯一确认 count!==1 时抛出，映射为 409。 */
export class BatchConcurrentConfirmError extends Error {
  constructor() {
    super("批次已被确认，禁止重复提交");
    this.name = "BatchConcurrentConfirmError";
  }
}

export async function evaluateSupplierQuoteQualification(params: {
  supplierId: number;
  rfq: RfqQualificationShape | null;
  db?: QualDb;
}): Promise<QuoteQualificationResult> {
  const { supplierId, rfq } = params;
  const db: QualDb = params.db || (require("@/lib/prisma").prisma as QualDb);

  // 询价不存在
  if (!rfq) {
    return { ok: false, status: 404, code: "RFQ_NOT_FOUND", error: "询价单不存在" };
  }

  // 1) 正式经营 REAL 门禁 + 冻结可见性（复用既有判定，不改规则）
  if (!canSupplierOperateRfq(rfq as any, supplierId)) {
    return { ok: false, status: 403, code: "FORBIDDEN", error: "无权访问该询价或提交报价" };
  }

  // 2) 询价状态（沿用既有规则）
  if (!["COLLECTING", "QUOTED"].includes(rfq.status)) {
    return { ok: false, status: 400, code: "RFQ_CLOSED", error: "该询价已关闭，无法报价" };
  }

  const deadline = evaluateRfqQuoteDeadline(rfq, new Date());
  if (!deadline.ok) {
    return {
      ok: false,
      status: 400,
      code: deadline.code,
      error: deadline.code === "DENY_AT_OR_AFTER_DEADLINE"
        ? "报价已截止；截止时刻及之后不能首次报价或重新报价"
        : "该询价截止时间来源或时区不明确，不能在线写入报价",
    };
  }

  // 3) BUSINESS 写授权中的供应商状态门禁（复用既有规则语义）
  const supplier = await db.supplier.findUnique({
    where: { id: supplierId },
    select: { verifiedStatus: true, approvedAt: true, approvedBy: true, businessLicense: true },
  } as Prisma.SupplierFindUniqueArgs);
  if (!supplier) {
    return { ok: false, status: 403, code: "SUPPLIER_NOT_FOUND", error: "供应商资料不存在" };
  }
  if (!supplierWritePolicyAllowsStatus("BUSINESS", supplier.verifiedStatus)) {
    return { ok: false, status: 403, code: "SUPPLIER_DISABLED", error: "供应商企业当前不可执行此操作" };
  }

  // 4) 公开询价 G1-plus（沿用既有规则与拒绝原因）
  if (rfq.visibility === "PUBLIC") {
    const disabledUsers = await db.user.count({ where: { supplierId, status: "DISABLED" } } as Prisma.UserCountArgs);
    const g1Errors = supplierG1Errors({
      verifiedStatus: supplier.verifiedStatus,
      approvedAt: supplier.approvedAt ?? null,
      approvedBy: supplier.approvedBy ?? null,
      businessLicense: supplier.businessLicense ?? null,
      disabledUserCount: disabledUsers,
    });
    if (g1Errors.length > 0) {
      return {
        ok: false,
        status: 403,
        code: "SUPPLIER_NOT_PUBLICLY_QUALIFIED",
        error: "公开询价报价要求企业认证完整（营业执照、审批链、无禁用账号）。请先完善企业认证，或通过受邀询价报价。",
        reasons: g1Errors,
      };
    }
  }

  return { ok: true };
}

/** Call only after the RFQ lock, with clock_timestamp(); never infer legacy provenance. */
export function evaluateResubmissionCutoff(expiresAt: Date | null,
    provenance: "EXPLICIT_UTC_CONVENTION" | "UNKNOWN_LEGACY" | null, lockedNow: Date) {
  if (expiresAt === null) return { ok: true, code: "ALLOW_NULL_BY_STATE" };
  if (provenance !== "EXPLICIT_UTC_CONVENTION" || !Number.isFinite(expiresAt.getTime())) {
    console.warn("QUOTE_RESUBMIT_AMBIGUOUS_TIMEZONE");
    return { ok: false, code: "DENY_AMBIGUOUS_TIMEZONE" };
  }
  return Number.isFinite(lockedNow.getTime()) && lockedNow.getTime() < expiresAt.getTime()
    ? { ok: true, code: "ALLOW_BEFORE_DEADLINE" }
    : { ok: false, code: "DENY_AT_OR_AFTER_DEADLINE" };
}
