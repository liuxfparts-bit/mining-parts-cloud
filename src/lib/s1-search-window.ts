/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / A01 + A02 + A03
 * 搜索请求的"候选窗口"规划与遥测最小化（纯函数、无 IO）
 * ----------------------------------------------------------------------------
 * A01 一致性视图：核验、计数、分页、输出必须来自**同一个**候选集合。
 *   本模块只负责在内存中切分已核验的候选序列，不重复查询数据库，
 *   因此 count / slice / output 不可能落在不同集合上。
 *
 * A02 规模化：只核验"本次查询实际命中的候选"，而不是整个场景。
 *   - 精确件号查询的候选通常为 0–3 条，即使场景有数十万投影也照常返回；
 *   - 候选集合超过安全上限时**明确拒绝**（不再返回伪总数），
 *     而不是把全场景预算调大后继续猜。
 *
 * A03 遥测最小化：无结果留痕只保存不可逆摘要与长度分桶，
 *   不保存原始查询串（原始串可能包含件号、客户线索或误贴的凭证）。
 * ============================================================================
 */
import { createHmac } from "crypto";

/**
 * 单次搜索允许核验的候选条数上限。
 * 取值依据：最大页深（pageSize ≤ 100）与深分页可用性之间的平衡；
 * 超过上限说明查询过于宽泛，应引导用户收窄条件，而不是放宽安全边界。
 */
export const SEARCH_CANDIDATE_CAP = 2000;

export interface CandidateWindow {
  skip: number;
  take: number;
  /** 该页完全落在结果集之后（返回空页，而不是伪结果或 503） */
  beyond: boolean;
}

/**
 * 计算当前页在**已核验候选序列**中的窗口。
 *
 * 传入 total（核验后的候选总数）而不是拒绝深页码：
 *  - total ≤ 候选上限，因此 skip ≥ total 时必然为空页；
 *  - take 同时受 pageSize / 剩余条数 / 剩余上限三者约束，永不越界；
 *  - 这样"计数 / 分页 / 输出"始终落在同一集合内，深页码也不会得到伪总数。
 */
export function planCandidateWindow(
  page: number,
  pageSize: number,
  total: number,
  cap: number = SEARCH_CANDIDATE_CAP
): CandidateWindow {
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safeSize = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : 20;
  const safeTotal = Number.isInteger(total) && total > 0 ? total : 0;
  const skip = (safePage - 1) * safeSize;
  if (skip >= safeTotal) return { skip, take: 0, beyond: true };
  const take = Math.min(safeSize, safeTotal - skip, Math.max(0, cap - skip));
  return { skip, take, beyond: take === 0 };
}

/**
 * 只保留"核验后仍有有效投影"的候选，保持原有顺序（分层 + 件号排序）。
 * 并发撤销/失效的候选在此被剔除，因此计数与输出共享同一集合。
 */
export function filterSurvivingCandidates(ids: readonly number[], approved: ReadonlySet<number>): number[] {
  return ids.filter((id) => approved.has(id));
}

export function sliceCandidates(ids: readonly number[], skip: number, take: number): number[] {
  if (take <= 0) return [];
  return ids.slice(skip, skip + take);
}

/** 同 sliceCandidates，但保留条目对象（已核准值 + 实体 ID）。 */
export function sliceItems<T>(items: readonly T[], skip: number, take: number): T[] {
  if (take <= 0) return [];
  return items.slice(skip, skip + take);
}

/** 规范化碰撞计数：只在已核验且仍有效的候选集合内统计。 */
export function countNormalizedCollisions(
  candidates: readonly { id: number; normalizedPartNumber: string | null }[],
  approved: ReadonlySet<number>,
  normalized: string
): number {
  if (!normalized) return 0;
  const needle = normalized.toLowerCase();
  let count = 0;
  for (const candidate of candidates) {
    if (!approved.has(candidate.id)) continue;
    if ((candidate.normalizedPartNumber ?? "").toLowerCase() === needle) count += 1;
  }
  return count;
}

/* ==========================================================================
 * A03 / AB-06：无结果留痕的最小化载荷
 * --------------------------------------------------------------------------
 * 修正两处语义：
 *  1) 普通 SHA-256 只是"摘要"，**不等于匿名化**：低频输入的摘要可被字典反查。
 *     因此默认**不保存任何摘要**，只保留聚合统计（长度分桶 + 过滤条件 ID）。
 *  2) 确需跨事件关联时，必须使用**带密钥**的摘要（HMAC-SHA256，密钥来自
 *     KPY_TELEMETRY_HMAC_KEY，不落库、不入日志），并显式标注摘要方案。
 *     未配置密钥 → 不生成摘要（digestScheme=NONE），而不是退化为裸 SHA-256。
 * ========================================================================== */

/** 摘要方案标识：只有 HMAC 或 NONE，没有"裸 SHA-256"这一档。 */
export type DigestScheme = "HMAC_SHA256_TRUNCATED" | "NONE";

export interface NoResultTelemetry {
  /** 仅当配置了遥测密钥时写入 `hmac:<16hex>`；否则为 null（不保存任何可关联摘要）。 */
  searchQuery: string | null;
  metadata: {
    queryDigest: string | null;
    digestScheme: DigestScheme;
    queryLengthBucket: string;
    brandId: number | null;
    equipmentId: number | null;
    categoryId: number | null;
    hasNormalized: boolean;
  };
}

/** 遥测密钥最小长度：过短密钥等同于无密钥。 */
export const TELEMETRY_KEY_MIN_LENGTH = 16;

function telemetryKey(): string | null {
  const key = process.env.KPY_TELEMETRY_HMAC_KEY ?? "";
  return key.length >= TELEMETRY_KEY_MIN_LENGTH ? key : null;
}

const LENGTH_BUCKETS: { max: number; label: string }[] = [
  { max: 8, label: "1-8" },
  { max: 16, label: "9-16" },
  { max: 32, label: "17-32" },
  { max: 64, label: "33-64" },
  { max: 128, label: "65-128" },
  { max: Number.MAX_SAFE_INTEGER, label: "129+" },
];

export function lengthBucket(length: number): string {
  const bucket = LENGTH_BUCKETS.find((b) => length <= b.max);
  return bucket ? bucket.label : "129+";
}

/**
 * 构造无结果事件载荷。
 *
 * - 默认只保留聚合统计：长度分桶 + 过滤条件内部 ID + 是否有归一化形态；
 * - 只有配置了 KPY_TELEMETRY_HMAC_KEY 时才生成 HMAC 摘要，用于同一输入的
 *   跨事件关联（仍不保存原文，也不声称"匿名化"）；
 * - 未配置密钥时不生成摘要，避免用裸 SHA-256 冒充匿名化。
 */
export function buildNoResultTelemetry(input: {
  q: string;
  brandId: number | null;
  equipmentId: number | null;
  categoryId: number | null;
  hasNormalized: boolean;
}): NoResultTelemetry {
  const trimmed = input.q.trim();
  const key = telemetryKey();
  const digest = key
    ? createHmac("sha256", key).update(trimmed, "utf8").digest("hex").slice(0, 16)
    : null;
  return {
    searchQuery: digest ? `hmac:${digest}` : null,
    metadata: {
      queryDigest: digest,
      digestScheme: digest ? "HMAC_SHA256_TRUNCATED" : "NONE",
      queryLengthBucket: lengthBucket(trimmed.length),
      brandId: input.brandId,
      equipmentId: input.equipmentId,
      categoryId: input.categoryId,
      hasNormalized: input.hasNormalized,
    },
  };
}
