/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / B 线
 * 受控机器匹配服务层（只读）
 * ----------------------------------------------------------------------------
 * 纪律（01 §B、D02、D04）：
 *  - 只读：不创建/更新任何业务表，**也不执行治理副写**（不复用会写失效状态的
 *    loadApprovedProjection）；投影失效只在内存中判定为 BLOCKED，由既有治理机制处理。
 *  - 与公开查询共用同一业务资格谓词（PUBLIC_PN_WHERE）与同一已核准值投影。
 *  - 依赖结构与事实校验复用 s1-approved-read（B03），与 A 线判定完全一致，
 *    不再维护第二套语义。
 *  - 只输出已核准值；不输出内部事实引用、路径、证据 ID 或扣留数量。
 *  - 精确命中优先；规范化命中永不升级为精确。
 *  - 候选上限 5；超出只标记 AMBIGUOUS/CANDIDATE_LIMIT。
 *  - 查询预算（B04）：时间预算 + 数据库查询次数预算，超限即失败，不降级为 UNKNOWN。
 * ============================================================================
 */
import type { Prisma } from "@prisma/client";
import { normalizePartNumber, PUBLIC_PN_WHERE } from "@/lib/part-number";
import { fingerprintSelect, sha256 } from "@/lib/s1-projection";
import {
  buildFactIndex,
  collectDependencyFactIds,
  evaluateProjectionApproval,
} from "@/lib/s1-approved-read";
import { parseDependencyList } from "@/lib/s1-dependency";
import { READ_TIME_BUDGET_MS, withApprovedRead } from "@/lib/s1-read-tx";
import {
  MATCH_MAX_CANDIDATES,
  MATCH_MAX_ROWS,
  buildMatchResponse,
  type ApprovedCandidate,
  type CandidateSlot,
  type MatchRequest,
  type MatchResponse,
  type RowEvidence,
} from "@/lib/knowledge-match-core";

export class MatchTimeoutError extends Error {
  constructor() {
    super("MATCH_BUDGET_EXCEEDED");
    this.name = "MatchTimeoutError";
  }
}

/** 查询次数超预算：与时间超预算同为技术失败（503），不得当作 UNKNOWN。 */
export class MatchQueryBudgetError extends MatchTimeoutError {
  constructor() {
    super();
    this.name = "MatchQueryBudgetError";
  }
}

/**
 * 单次请求允许的数据库查询次数上限。
 * 每行最多 3 次（精确/规范化/存在性）+ 3 次批量装载；留出余量后仍为硬上限。
 */
export const MATCH_MAX_DB_QUERIES = 4 * MATCH_MAX_ROWS + 40;

export interface MatchServiceOptions {
  datasetId: string;
  /** 公开场景；参与知识引用计算（B02） */
  scene?: string;
  refKey: string;
  /** 单次请求时间预算（毫秒），默认 10s */
  budgetMs?: number;
  now?: () => number;
}

const DEFAULT_SCENE = "pn_search";

function dependenciesDigest(deps: unknown): string {
  const parsed = parseDependencyList(deps);
  if (!parsed.ok) return "structure-invalid";
  const normalized = parsed.deps
    .map((d) => `${d.factId}@${d.version}`)
    .sort()
    .join("\u0001");
  return sha256(normalized);
}

function toApprovedCandidate(
  entityId: number,
  projection: { revision: number; sourceFingerprint: string; dependenciesJson: unknown; fieldsJson: unknown }
): ApprovedCandidate | null {
  const fields = projection.fieldsJson as any;
  if (!fields || typeof fields !== "object") return null;
  const number = typeof fields.number === "string" ? fields.number : "";
  const name = typeof fields.name === "string" ? fields.name : "";
  if (!number || !name) return null;
  const equipment = Array.isArray(fields.equipment)
    ? fields.equipment
        .map((e: any) => [e?.brandName, e?.model].filter(Boolean).join(" ").trim())
        .filter((s: string) => s.length > 0)
    : [];
  return {
    entityId,
    projectionRevision: projection.revision,
    sourceFingerprint: projection.sourceFingerprint,
    dependenciesDigest: dependenciesDigest(projection.dependenciesJson),
    values: {
      number,
      name,
      nameEn: typeof fields.nameEn === "string" ? fields.nameEn : null,
      brand: typeof fields.brandName === "string" && fields.brandName ? fields.brandName : null,
      equipment,
      verificationStatus: typeof fields.verificationStatus === "string" ? fields.verificationStatus : "UNKNOWN",
    },
  };
}

async function loadEvidence(
  tx: Prisma.TransactionClient,
  rows: MatchRequest["rows"],
  scene: string,
  run: <T>(fn: () => Promise<T>) => Promise<T>,
  isExpired: () => boolean
): Promise<Map<string, RowEvidence>> {
  const exactById = new Map<string, { id: number }[]>();
  const normalizedById = new Map<string, { id: number }[]>();
  const existsById = new Map<string, boolean>();

  for (const row of rows) {
    if (isExpired()) throw new MatchTimeoutError();
    const raw = row.raw_pn;
    if (!raw) {
      exactById.set(row.source_row_id, []);
      normalizedById.set(row.source_row_id, []);
      existsById.set(row.source_row_id, false);
      continue;
    }

    const exact = await run(() =>
      tx.partNumber.findMany({
        where: { ...PUBLIC_PN_WHERE, number: { equals: raw, mode: "insensitive" } },
        select: { id: true },
        take: MATCH_MAX_CANDIDATES + 1,
        orderBy: { id: "asc" },
      })
    );
    exactById.set(row.source_row_id, exact);

    if (exact.length > 0) {
      normalizedById.set(row.source_row_id, []);
      existsById.set(row.source_row_id, true);
      continue;
    }

    const normalized = normalizePartNumber(raw);
    const normalizedHits =
      normalized.length > 0
        ? await run(() =>
            tx.partNumber.findMany({
              where: { ...PUBLIC_PN_WHERE, normalizedPartNumber: { equals: normalized, mode: "insensitive" } },
              select: { id: true },
              take: MATCH_MAX_CANDIDATES + 1,
              orderBy: { id: "asc" },
            })
          )
        : [];
    normalizedById.set(row.source_row_id, normalizedHits);

    if (normalizedHits.length > 0) {
      existsById.set(row.source_row_id, true);
    } else {
      const existing = await run(() =>
        tx.partNumber.findFirst({
          where: {
            OR: [
              { number: { equals: raw, mode: "insensitive" } },
              ...(normalized ? [{ normalizedPartNumber: { equals: normalized, mode: "insensitive" as const } }] : []),
            ],
          },
          select: { id: true },
        })
      );
      existsById.set(row.source_row_id, Boolean(existing));
    }
  }

  const allIds = Array.from(
    new Set([...exactById.values(), ...normalizedById.values()].flat().map((hit) => hit.id))
  );

  const projections = allIds.length
    ? await run(() =>
        tx.s1PublicProjection.findMany({
          where: { scene, entityType: "PART_NUMBER", active: true, entityId: { in: allIds } },
          orderBy: { revision: "desc" },
          select: {
            id: true,
            entityId: true,
            revision: true,
            sourceFingerprint: true,
            dependenciesJson: true,
            fieldsJson: true,
          },
        })
      )
    : [];

  const latestByEntity = new Map<number, (typeof projections)[number]>();
  for (const p of projections) {
    if (!latestByEntity.has(p.entityId)) latestByEntity.set(p.entityId, p);
  }

  const fingerprintRows = allIds.length
    ? await run(() => tx.partNumber.findMany({ where: { id: { in: allIds } }, select: fingerprintSelect() }))
    : [];
  const fingerprintById = new Map(fingerprintRows.map((r) => [r.id, r]));

  const factIds = collectDependencyFactIds(projections.map((p) => p.dependenciesJson));
  const factRows = factIds.length
    ? await run(() =>
        tx.s1FactVersion.findMany({
          where: { factId: { in: factIds } },
          select: { factId: true, version: true, active: true, revokedAt: true, publicEligibilityStatus: true },
        })
      )
    : [];
  const factIndex = buildFactIndex(factRows);

  // 与 A 线共用同一判定（B03）：异常依赖结构 → 不可输出（不当作空依赖放行）。
  const resolveSlot = (entityId: number): CandidateSlot => {
    const projection = latestByEntity.get(entityId);
    if (!projection) return { entityId, approved: null };
    const verdict = evaluateProjectionApproval({
      projection,
      row: fingerprintById.get(entityId) ?? null,
      factIndex,
    });
    if (!verdict.approved) return { entityId, approved: null };
    return { entityId, approved: toApprovedCandidate(entityId, projection) };
  };

  const evidence = new Map<string, RowEvidence>();
  for (const row of rows) {
    const exactHits = exactById.get(row.source_row_id) || [];
    const normalizedHits = normalizedById.get(row.source_row_id) || [];
    evidence.set(row.source_row_id, {
      exact: exactHits.map((hit) => resolveSlot(hit.id)),
      exactOverflow: exactHits.length > MATCH_MAX_CANDIDATES,
      normalized: normalizedHits.map((hit) => resolveSlot(hit.id)),
      normalizedOverflow: normalizedHits.length > MATCH_MAX_CANDIDATES,
      existsButNotEligible:
        Boolean(existsById.get(row.source_row_id)) && exactHits.length === 0 && normalizedHits.length === 0,
    });
  }
  return evidence;
}

/**
 * 执行一次受控匹配（只读）。时间或查询次数超预算抛 MatchTimeoutError，由路由映射为 503。
 */
export async function runKnowledgeMatch(
  input: MatchRequest,
  options: MatchServiceOptions
): Promise<MatchResponse> {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const budgetMs = Math.min(options.budgetMs ?? READ_TIME_BUDGET_MS, READ_TIME_BUDGET_MS);
  const isExpired = () => now() - startedAt > budgetMs;

  let queries = 0;
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (isExpired()) throw new MatchTimeoutError();
    queries += 1;
    if (queries > MATCH_MAX_DB_QUERIES) throw new MatchQueryBudgetError();
    return fn();
  };

  const scene = options.scene ?? DEFAULT_SCENE;

  // AB-01：证据装载（精确/规范化/存在性/投影/指纹/事实）全部在同一快照内完成，
  // 因此不会出现"命中集合读完后、投影复核前"的并发窗口。
  // 本服务仍然零写：不在事务内、也不在事务外执行任何业务写或治理副写。
  const evidence = await withApprovedRead(
    async (tx) => loadEvidence(tx, input.rows, scene, run, isExpired),
    { budgetMs: budgetMs }
  );
  if (isExpired()) throw new MatchTimeoutError();

  return buildMatchResponse(
    input,
    evidence,
    { datasetId: options.datasetId, scene, refKey: options.refKey },
    new Date(startedAt).toISOString()
  );
}
