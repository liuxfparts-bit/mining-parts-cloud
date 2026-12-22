/**
 * ============================================================================
 * KPY-V2-S1-01 —— 本地确定性合成询盘匹配与需求草稿
 * ----------------------------------------------------------------------------
 * 契约依据：S1-MINIMUM-DATA-CONTRACT §5
 *  - 只读隔离库；只做确定性字符串/归一化匹配，不调用任何外部模型或 ND-AI；
 *  - 输出 MATCH_EXACT / MATCH_CANDIDATE / AMBIGUOUS / UNKNOWN / BLOCKED；
 *  - 候选不等于确认；不创建 RFQ / Quote / 订单，不外发，不进入公共搜索索引；
 *  - 草稿中的技术值只来自"已核准值投影"，事实引用 ID 仅内部可读。
 * ============================================================================
 */
import { prisma } from "@/lib/prisma";
import { normalizePartNumber, PUBLIC_PN_WHERE } from "@/lib/part-number";
import { loadApprovedMap } from "@/lib/s1-projection";

export interface InquiryRow {
  source_row_id: string;
  raw_pn: string | null;
  brand_hint?: string | null;
  model_hint?: string | null;
  qty?: number | null;
  unit?: string | null;
}

export type MatchStatus = "MATCH_EXACT" | "MATCH_CANDIDATE" | "AMBIGUOUS" | "UNKNOWN" | "BLOCKED";

export interface DraftMatch {
  source_row_id: string;
  status: MatchStatus;
  matched: {
    partNumberId: number;
    number: string;
    name: string;
    brand: string | null;
    verificationStatus: string;
    pendingVerification: boolean;
    equipment: string[];
    internalFactRefs: string[];
  } | null;
  candidates: { partNumberId: number; number: string; name: string }[];
  matchMethod: string | null;
  unresolvedReason: string | null;
  qty: number | null;
  unit: string | null;
  confirmRequired: boolean;
}

export interface DraftResult {
  draftVersion: string;
  policyVersion: string;
  sourceKind: "SYNTHETIC";
  generatedAt: string;
  totals: Record<MatchStatus, number>;
  externalCallAttempted: false;
  sideEffects: { rfqCreated: 0; quoteCreated: 0; orderCreated: 0; externalTransfer: 0 };
  rows: DraftMatch[];
}

export async function buildMatchDraft(rows: InquiryRow[]): Promise<DraftResult> {
  const totals: Record<MatchStatus, number> = {
    MATCH_EXACT: 0, MATCH_CANDIDATE: 0, AMBIGUOUS: 0, UNKNOWN: 0, BLOCKED: 0,
  };
  const out: DraftMatch[] = [];

  for (const row of rows) {
    const raw = (row.raw_pn || "").trim();
    const normalized = normalizePartNumber(raw);
    const base: DraftMatch = {
      source_row_id: row.source_row_id,
      status: "UNKNOWN",
      matched: null,
      candidates: [],
      matchMethod: null,
      unresolvedReason: null,
      qty: typeof row.qty === "number" ? row.qty : null,
      unit: row.unit ?? null,
      confirmRequired: true,
    };

    if (!raw) {
      out.push({ ...base, status: "UNKNOWN", unresolvedReason: "RAW_PN_MISSING" });
      totals.UNKNOWN += 1;
      continue;
    }

    // 与公共查询同一业务资格谓词；再用"已核准值投影"判断是否可输出技术值
    const exact = await prisma.partNumber.findMany({
      where: { ...PUBLIC_PN_WHERE, number: { equals: raw, mode: "insensitive" } },
      select: { id: true, number: true, name: true },
      take: 5,
    });
    const normalizedHits = exact.length
      ? []
      : await prisma.partNumber.findMany({
          where: { ...PUBLIC_PN_WHERE, normalizedPartNumber: { equals: normalized, mode: "insensitive" } },
          select: { id: true, number: true, name: true },
          take: 6,
        });

    const pool = exact.length ? exact : normalizedHits;
    const method = exact.length ? "EXACT_NUMBER" : normalizedHits.length ? "NORMALIZED_NUMBER" : null;

    if (pool.length === 0) {
      // 是否存在但被安全扣留（已核准投影缺失）→ BLOCKED 而非 UNKNOWN
      const existing = await prisma.partNumber.findFirst({
        where: {
          OR: [
            { number: { equals: raw, mode: "insensitive" } },
            ...(normalized ? [{ normalizedPartNumber: { equals: normalized, mode: "insensitive" as const } }] : []),
          ],
        },
        select: { id: true, s1PublicProjections: { select: { scene: true, active: true } } },
      });
      if (existing) {
        const blocked = (existing.s1PublicProjections || []).length === 0;
        out.push({
          ...base,
          status: "BLOCKED",
          unresolvedReason: blocked ? "PUBLIC_PROJECTION_WITHHELD" : "NOT_PUBLICLY_ELIGIBLE",
        });
        totals.BLOCKED += 1;
      } else {
        out.push({ ...base, status: "UNKNOWN", unresolvedReason: "NO_RECORD" });
        totals.UNKNOWN += 1;
      }
      continue;
    }

    if (pool.length > 1) {
      out.push({
        ...base,
        status: "AMBIGUOUS",
        candidates: pool.map((p) => ({ partNumberId: p.id, number: p.number, name: p.name })),
        matchMethod: method,
        unresolvedReason: "MULTIPLE_CANDIDATES",
      });
      totals.AMBIGUOUS += 1;
      continue;
    }

    const hit = pool[0];
    const approvals = await loadApprovedMap("pn_search", [hit.id]);
    const approved = approvals.get(hit.id);
    if (!approved) {
      out.push({
        ...base,
        status: "BLOCKED",
        matchMethod: method,
        unresolvedReason: "PUBLIC_PROJECTION_WITHHELD",
        candidates: [{ partNumberId: hit.id, number: hit.number, name: hit.name }],
      });
      totals.BLOCKED += 1;
      continue;
    }

    const facts = await prisma.s1FactVersion.findMany({
      where: { subjectType: "PART_NUMBER", subjectRef: String(hit.id), active: true },
      select: { factId: true, version: true },
    });

    const status: MatchStatus = method === "EXACT_NUMBER" ? "MATCH_EXACT" : "MATCH_CANDIDATE";
    out.push({
      ...base,
      status,
      matchMethod: method,
      matched: {
        partNumberId: hit.id,
        number: approved.number,
        name: approved.name,
        brand: approved.brandName,
        verificationStatus: approved.verificationStatus,
        pendingVerification: approved.verificationStatus === "UNVERIFIED",
        equipment: approved.equipment.map((e) => `${e.brandName} ${e.model}`),
        internalFactRefs: facts.map((f) => `${f.factId}@${f.version}`),
      },
      confirmRequired: true,
      unresolvedReason: method === "NORMALIZED_NUMBER" ? "NORMALIZED_CANDIDATE_NOT_CONFIRMED" : null,
    });
    totals[status] += 1;
  }

  return {
    draftVersion: "S1-01-DRAFT-1.0",
    policyVersion: "S1-01-POLICY-1.0",
    sourceKind: "SYNTHETIC",
    generatedAt: new Date().toISOString(),
    totals,
    externalCallAttempted: false,
    sideEffects: { rfqCreated: 0, quoteCreated: 0, orderCreated: 0, externalTransfer: 0 },
    rows: out,
  };
}
