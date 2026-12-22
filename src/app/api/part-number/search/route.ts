import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { normalizePartNumber, PUBLIC_PN_WHERE, PUBLIC_FITMENT_WHERE } from "@/lib/part-number";
import { buildTierWheres, parseSearchParams } from "@/lib/part-number-search";
import { PUBLIC_PN_SEARCH_SELECT } from "@/lib/public-pn-fields";
import { projectionRelationFilter, toPublicSearchItem, type ApprovedValues } from "@/lib/s1-projection";
import {
  ReadBudgetError,
  ReadOverloadedError,
  collectCandidates,
  invalidateFailedProjections,
  readCandidateScopeInTx,
  withApprovedRead,
  type CandidateProjection,
  type ScopeFailure,
} from "@/lib/s1-read-tx";
import {
  SEARCH_CANDIDATE_CAP,
  buildNoResultTelemetry,
  countNormalizedCollisions,
  planCandidateWindow,
  sliceItems,
} from "@/lib/s1-search-window";

// KPY-SEC-P0-01/02：公共响应采用显式字段白名单，禁止整行序列化。
// KPY-V2-S1-01：在业务资格谓词（PUBLIC_PN_WHERE / G5）不变的前提下，
// 追加"已核准值投影"前置条件——未获逐场景批准、或来源指纹/事实依赖变化的记录一律扣留。
//
// KPY-UNIFIED-IMPL-01（A 线，ROUND-10 AB-01/AB-02）：
//  1) 一致性视图：候选查询、投影复核、来源行、事实依赖、计数、分页与当前页行
//     全部在**同一 RepeatableRead 快照**内完成（s1-read-tx.withApprovedRead）；
//     total 只由"快照内可渲染的已核准候选"计算，因此不存在"算完 total 再扣留"的缺口；
//  2) 规模化：只核验本次命中候选（上限 2000，取 2001 探测溢出），
//     超限明确 503，不返回伪总数；深页码返回空页而不是伪结果；
//  3) 治理失效在事务提交后单独执行，与读取结果分离；
//  4) 遥测：默认只留聚合统计；仅在配置遥测密钥时写入 HMAC 摘要（AB-06）。
const SELECT = PUBLIC_PN_SEARCH_SELECT;

const ORDER: { number?: "asc" | "desc"; id?: "asc" | "desc" }[] = [{ number: "asc" }, { id: "asc" }];

export const dynamic = "force-dynamic";

/** 外层 query 回显限制：未通过输入形态检查的原始输入不回显（记录候选兼容变更）
 *  - 长度上限 40（件号/品牌/型号的合法形态不可能更长）；
 *  - 含 : / \ @ 等连接串/账号形态字符一律不回显，避免把用户误贴的凭证回写到响应与日志。 */
const SAFE_QUERY_ECHO = /^[\x20-\x7E\u4e00-\u9fff]{0,40}$/;
const ECHO_FORBIDDEN = /[:\/@\\]/;
const safeEcho = (value: string) => SAFE_QUERY_ECHO.test(value) && !ECHO_FORBIDDEN.test(value);

const NO_STORE = { "Cache-Control": "no-store" } as const;

function jsonNoStore(body: unknown, init?: { status?: number }) {
  return NextResponse.json(body, { status: init?.status ?? 200, headers: NO_STORE });
}

/** 已核准值必须具备可渲染的最小结构，否则视为不可输出（不回退到数据库原文）。 */
function renderableApproved(fields: unknown): ApprovedValues | null {
  if (!fields || typeof fields !== "object") return null;
  const value = fields as ApprovedValues;
  if (typeof value.number !== "string" || !value.number) return null;
  if (typeof value.name !== "string" || !value.name) return null;
  if (!Array.isArray(value.equipment)) return null;
  return value;
}

export async function GET(req: Request) {
  const parsed = parseSearchParams(new URL(req.url).searchParams);
  if (!parsed.ok) {
    return jsonNoStore({ error: parsed.error, code: "INVALID_PARAM" }, { status: 400 });
  }

  const { q, brandId, equipmentId, categoryId, page, pageSize } = parsed.params;
  const normalized = normalizePartNumber(q);

  // 1) 过滤条件与公开门槛同为 AND 关系；门槛不可被参数绕过。
  const filters: Record<string, any>[] = [];
  if (brandId !== null) filters.push({ brandId });
  if (equipmentId !== null) {
    filters.push({
      equipmentRelations: { some: { ...PUBLIC_FITMENT_WHERE, equipmentModelId: equipmentId } },
    });
  }
  if (categoryId !== null) filters.push({ categoryId });

  if (!q && filters.length === 0) {
    return jsonNoStore({
      items: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
      hasMore: false,
      query: { q, brandId, equipmentId, categoryId, policyVersion: "S1-01-POLICY-1.0" },
    });
  }

  // 2) 安全集合 = 原有公开资格 AND 本场景 active 投影
  const base: Record<string, any> = { ...PUBLIC_PN_WHERE, ...projectionRelationFilter("pn_search") };
  if (filters.length) base.AND = filters;

  const tiers = buildTierWheres(base, q, normalized, PUBLIC_FITMENT_WHERE);

  // 3) 单一快照：候选 → 复核 → 计数 → 分页 → 当前页行，全部在同一事务内。
  type ReadResult =
    | { overflow: true }
    | {
        overflow: false;
        total: number;
        totalPages: number;
        hasMore: boolean;
        items: any[];
        candidates: { id: number; normalizedPartNumber: string | null }[];
        approved: Map<number, CandidateProjection>;
        failures: ScopeFailure[];
      };

  let read: ReadResult;
  try {
    read = await withApprovedRead<ReadResult>(async (tx) => {
      const collection = await collectCandidates(tx, tiers, {
        cap: SEARCH_CANDIDATE_CAP,
        order: ORDER,
      });
      if (collection.overflow) return { overflow: true };

      const scope = await readCandidateScopeInTx(
        tx,
        "pn_search",
        collection.rows.map((row) => row.id)
      );

      // 只有"有投影 + 投影已批准 + 核准值可渲染"的候选才进入结果集。
      // total / 分页 / 输出都基于这一个集合，后续不再二次过滤。
      const renderable: { id: number; approved: ApprovedValues }[] = [];
      for (const row of collection.rows) {
        const projection = scope.approved.get(row.id);
        if (!projection) continue;
        const approved = renderableApproved(projection.fieldsJson);
        if (!approved) continue;
        renderable.push({ id: row.id, approved });
      }

      const total = renderable.length;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
      const window = planCandidateWindow(page, pageSize, total);
      const pageEntries = sliceItems(renderable, window.skip, window.take);
      const pageIds = pageEntries.map((entry) => entry.id);

      // 只取当前页的行数据（用于 supplierCount 等非知识值）；知识值一律来自核准投影。
      const rows = pageIds.length
        ? await tx.partNumber.findMany({ where: { id: { in: pageIds } }, select: SELECT })
        : [];
      const rowById = new Map(rows.map((row) => [row.id, row]));

      const items: any[] = [];
      for (const entry of pageEntries) {
        const row = rowById.get(entry.id);
        // 快照内行不应缺失；若缺失（例如被硬删除），从本页移除并同步计数，
        // 绝不让 total 与实际输出不一致。
        if (!row) continue;
        items.push(toPublicSearchItem(entry.approved, { supplierCount: row.supplierCount ?? 0 }));
      }

      const dropped = pageEntries.length - items.length;
      const adjustedTotal = total - dropped;
      const adjustedPages = adjustedTotal === 0 ? 0 : Math.ceil(adjustedTotal / pageSize);

      return {
        overflow: false,
        total: adjustedTotal,
        totalPages: adjustedPages,
        hasMore: page < adjustedPages,
        items,
        candidates: collection.rows,
        approved: scope.approved,
        failures: scope.failures,
      };
    });
  } catch (error) {
    if (error instanceof ReadBudgetError || error instanceof ReadOverloadedError) {
      return jsonNoStore(
        { error: "知识查询当前繁忙，请稍后重试", code: error.code },
        { status: 503 }
      );
    }
    return jsonNoStore(
      { error: "知识查询当前不可用，请稍后重试", code: "SCOPE_VALIDATION_UNAVAILABLE" },
      { status: 503 }
    );
  }

  if (read.overflow) {
    return jsonNoStore(
      {
        error: `检索命中超过单次可核验上限（${SEARCH_CANDIDATE_CAP} 条），请收窄条件（件号/品牌/设备）后重试`,
        code: "SAFETY_BUDGET_EXCEEDED",
      },
      { status: 503 }
    );
  }

  // 4) 治理失效在提交后执行，与本次读取结果分离（不影响已计算的 total/items）。
  await invalidateFailedProjections(read.failures);

  // 5) 规范化碰撞计数：只在已核验且仍有效的候选集合内统计。
  const approvedIds = new Set(read.approved.keys());
  const normalizedCollision = countNormalizedCollisions(read.candidates, approvedIds, normalized);

  // 6) 搜索无结果留痕：默认只写聚合统计；仅在配置遥测密钥时写 HMAC 摘要（AB-06）。
  if (read.total === 0 && q.trim()) {
    const telemetry = buildNoResultTelemetry({
      q,
      brandId,
      equipmentId,
      categoryId,
      hasNormalized: Boolean(normalized),
    });
    try {
      await prisma.analyticsEvent.create({
        data: {
          eventType: "SEARCH_NO_RESULT",
          path: "/api/part-number/search",
          entityType: "PART_NUMBER_SEARCH",
          searchQuery: telemetry.searchQuery,
          resultCount: 0,
          metadata: telemetry.metadata,
        },
      });
    } catch {
      console.error("[search] record no-result failed", { code: "ANALYTICS_WRITE_FAILED" });
    }
  }

  const queryEcho = q && safeEcho(q) ? q : null;

  return jsonNoStore({
    items: read.items,
    total: read.total,
    page,
    pageSize,
    totalPages: read.totalPages,
    hasMore: read.hasMore,
    query: {
      // 候选兼容变更：未通过形态检查的原始输入不回显（原实现直接回显 q）
      q: queryEcho,
      qRedacted: queryEcho === null && Boolean(q),
      brandId,
      equipmentId,
      categoryId,
      normalized: queryEcho === null ? null : normalized,
      normalizedCollision,
      ambiguousNormalized: normalizedCollision > 1,
      policyVersion: "S1-01-POLICY-1.0",
    },
  });
}
