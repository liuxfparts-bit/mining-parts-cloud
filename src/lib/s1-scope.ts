/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / A 线（ROUND-10 收口）
 * 公共知识场景的安全集合复核
 * ----------------------------------------------------------------------------
 * ROUND-10 起，所有复核都走 s1-read-tx 的统一一致性读取：
 *  - 候选查询、投影、来源行、事实依赖在**同一快照**内读取；
 *  - 事务内只读，治理失效在提交后单独执行；
 *  - 时间预算与并发上限统一由 s1-read-tx 管理。
 *
 * 两种粒度，用途不同：
 *  1) validateCandidateScope / readCandidateScope：只复核"本次查询命中的候选"，
 *     代价与命中数成正比，与场景总量无关（搜索、设备、SSR 使用）。
 *  2) validateSceneScope / requireSceneScope：场景级全范围复核（游标分批），
 *     仅用于必须覆盖整个场景、且规模受控的场合。
 *     sitemap 的全量枚举改用 enumerateSitemapEntries（独立批次预算），
 *     不与普通精确搜索共用预算。
 * ============================================================================
 */
import { prisma } from "@/lib/prisma";
import { fingerprintSelect, type S1Scene } from "@/lib/s1-projection";
import {
  buildFactIndex,
  collectDependencyFactIds,
  evaluateProjectionApproval,
} from "@/lib/s1-approved-read";
import {
  invalidateFailedProjections,
  readCandidateScopeInTx,
  withApprovedRead,
  type CandidateProjection,
  type ScopeFailure,
} from "@/lib/s1-read-tx";

export type { CandidateProjection, ScopeFailure };

/** 单批读取条数：与既有 revalidateScene 的默认批大小保持一致。 */
export const SCOPE_BATCH_SIZE = 500;

/** 场景级复核的单请求安全预算（投影条数）。 */
export const SCOPE_MAX_PROJECTIONS = 20000;

export interface SceneScopeResult {
  scene: S1Scene;
  total: number;
  checked: number;
  invalidated: number;
  complete: boolean;
  budgetExceeded: boolean;
  budget: number;
  batches: number;
}

export interface CandidateScopeResult {
  scene: S1Scene;
  /** 请求复核的候选实体数（去重后） */
  requested: number;
  /** 实际存在的 active 投影数 */
  checked: number;
  /** 判定失败并已失效的条数 */
  invalidated: number;
  /** entityId → 仍可输出的投影（计数/分页/输出的唯一来源） */
  approved: Map<number, CandidateProjection>;
  /** 判定失败的原因（供调用方在提交后统一处理） */
  failures: ScopeFailure[];
}

interface ScopeOptions {
  batchSize?: number;
  maxProjections?: number;
}

/**
 * 候选范围内复核（A01/A02）。
 *
 * 候选读取与投影复核在**同一事务快照**内完成，因此不会出现
 * "读完候选后、核验前"的并发窗口。治理失效在提交后尽力执行。
 */
export async function validateCandidateScope(
  scene: S1Scene,
  entityIds: readonly number[]
): Promise<CandidateScopeResult> {
  const read = await withApprovedRead(async (tx) => readCandidateScopeInTx(tx, scene, entityIds));
  const invalidated = await invalidateFailedProjections(read.failures);
  return {
    scene,
    requested: new Set(entityIds).size,
    checked: read.checked,
    invalidated,
    approved: read.approved,
    failures: read.failures,
  };
}

/**
 * 场景级全范围复核（游标分批）。
 *
 * 抛出异常时表示复核本身不可完成（数据库不可用等），调用方必须整体失败，
 * 不得回退到"只查当前页"或"沿用旧计数"。
 */
export async function validateSceneScope(
  scene: S1Scene,
  options: ScopeOptions = {}
): Promise<SceneScopeResult> {
  const batchSize = options.batchSize ?? SCOPE_BATCH_SIZE;
  const budget = options.maxProjections ?? SCOPE_MAX_PROJECTIONS;

  const baseWhere = { scene, entityType: "PART_NUMBER", active: true } as const;

  const [aggregate, total] = await Promise.all([
    prisma.s1PublicProjection.aggregate({ where: baseWhere, _max: { id: true } }),
    prisma.s1PublicProjection.count({ where: baseWhere }),
  ]);
  const maxId = aggregate._max.id ?? 0;

  if (total > budget) {
    return {
      scene,
      total,
      checked: 0,
      invalidated: 0,
      complete: false,
      budgetExceeded: true,
      budget,
      batches: 0,
    };
  }

  let cursor = 0;
  let checked = 0;
  let batches = 0;
  const failures: ScopeFailure[] = [];

  while (cursor < maxId) {
    const batch = await withApprovedRead(async (tx) => {
      const projections = await tx.s1PublicProjection.findMany({
        where: { ...baseWhere, id: { gt: cursor } },
        orderBy: { id: "asc" },
        take: batchSize,
        select: { id: true, entityId: true, sourceFingerprint: true, dependenciesJson: true },
      });
      if (projections.length === 0) {
        return { lastId: cursor, size: 0, failures: [] as ScopeFailure[] };
      }

      const entityIds = Array.from(new Set(projections.map((p) => p.entityId)));
      const [rows, factRows] = await Promise.all([
        tx.partNumber.findMany({ where: { id: { in: entityIds } }, select: fingerprintSelect() }),
        (async () => {
          const factIds = collectDependencyFactIds(projections.map((p) => p.dependenciesJson));
          if (factIds.length === 0) return [];
          return tx.s1FactVersion.findMany({
            where: { factId: { in: factIds } },
            select: { factId: true, version: true, active: true, revokedAt: true, publicEligibilityStatus: true },
          });
        })(),
      ]);

      const byId = new Map(rows.map((r) => [r.id, r]));
      const factIndex = buildFactIndex(factRows);
      const batchFailures: ScopeFailure[] = [];

      for (const projection of projections) {
        const verdict = evaluateProjectionApproval({
          projection,
          row: byId.get(projection.entityId) ?? null,
          factIndex,
        });
        if (!verdict.approved) batchFailures.push({ projectionId: projection.id, reason: verdict.reason });
      }

      return {
        lastId: projections[projections.length - 1].id,
        size: projections.length,
        failures: batchFailures,
      };
    });

    if (batch.size === 0) break;
    batches += 1;
    cursor = batch.lastId;
    checked += batch.size;
    failures.push(...batch.failures);
    if (batch.size < batchSize) break;
  }

  const invalidated = await invalidateFailedProjections(failures);

  return {
    scene,
    total,
    checked,
    invalidated,
    complete: checked >= total,
    budgetExceeded: false,
    budget,
    batches,
  };
}

/** 场景复核失败的固定错误码（对外只暴露码，不暴露内部计数）。 */
export class SceneScopeError extends Error {
  readonly code: "SAFETY_BUDGET_EXCEEDED" | "SCOPE_INCOMPLETE";
  constructor(code: "SAFETY_BUDGET_EXCEEDED" | "SCOPE_INCOMPLETE", message: string) {
    super(message);
    this.name = "SceneScopeError";
    this.code = code;
  }
}

/**
 * 页面/路由使用的强制版本：复核未完成或超预算时抛错，调用方必须整体失败。
 * 禁止降级为"只查当前页"或"沿用旧计数"。
 *
 * 注意：sitemap 不使用本函数（见 s1-read-tx.enumerateSitemapEntries）。
 */
export async function requireSceneScope(
  scene: S1Scene,
  options: ScopeOptions = {}
): Promise<SceneScopeResult> {
  const result = await validateSceneScope(scene, options);
  if (result.budgetExceeded) {
    throw new SceneScopeError("SAFETY_BUDGET_EXCEEDED", "场景投影数超出安全预算");
  }
  if (!result.complete) {
    throw new SceneScopeError("SCOPE_INCOMPLETE", "场景投影范围未能完成全范围复核");
  }
  return result;
}
