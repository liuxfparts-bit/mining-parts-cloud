/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / AB-01 + AB-02
 * 统一可信知识读取适配（A 线公共查询 / B 线机器匹配共用）
 * ----------------------------------------------------------------------------
 * 为什么需要这一层：
 *  ROUND-09 之前，候选查询、公开资格、批准投影、来源指纹、事实依赖、计数与
 *  分页是**多次独立查询**。两次查询之间发生的并发撤销，会让"计数"与"输出"
 *  落在不同集合上：先算出 total=10，再逐行核验时少 2 行，响应就变成
 *  "total=10 但只给 8 条"，属于静默扣留。
 *
 * 本模块用现有 Prisma 交互式事务把上述读取放进**同一个快照**：
 *  - isolationLevel = RepeatableRead（PG 下为单一快照）；
 *  - 事务内**只读**，不做任何 update/insert/delete；
 *  - 治理失效（把投影置为 active=false）在**事务提交之后**单独执行，
 *    与读取结果分离：读取结果只由快照决定，不因副作用成败而改变。
 *
 * 并发语义（验收边界）：
 *  - 同一请求内：所有读看到同一快照，并发撤销要么整体可见、要么整体不可见；
 *  - 跨请求：一个请求提交的失效写不会回滚另一个请求已返回的结果；
 *    下一个请求会看到失效后的状态。这是可接受的最终一致边界。
 *
 * 资源边界：
 *  - 时间预算：单次读取事务超过 READ_TIME_BUDGET_MS 即失败（503），
 *    不降级为"部分结果"或 UNKNOWN；
 *  - 并发上限：同时进行的一致性读取不超过 MAX_CONCURRENT_READS，
 *    排队超过 READ_QUEUE_TIMEOUT_MS 直接失败（503），避免把数据库拖死；
 *  - 候选上限：由调用方按场景传入，超限是**明确拒绝**，不是静默截断。
 * ============================================================================
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { fingerprintSelect } from "@/lib/s1-projection";
import {
  buildFactIndex,
  collectDependencyFactIds,
  evaluateProjectionApproval,
} from "@/lib/s1-approved-read";
import { PUBLIC_PN_WHERE } from "@/lib/part-number";

/* ==========================================================================
 * 失败语义
 * ========================================================================== */

/** 读取时间预算超限：技术失败，调用方必须整体失败（503），不得返回部分结果。 */
export class ReadBudgetError extends Error {
  readonly code = "READ_TIME_BUDGET_EXCEEDED";
  constructor() {
    super("一致性读取超出时间预算");
    this.name = "ReadBudgetError";
  }
}

/** 并发读取排队超时：技术失败（503），不得降级为 UNKNOWN 或空结果。 */
export class ReadOverloadedError extends Error {
  readonly code = "READ_CONCURRENCY_LIMITED";
  constructor() {
    super("一致性读取并发已满，请稍后重试");
    this.name = "ReadOverloadedError";
  }
}

/* ==========================================================================
 * 事务与资源边界
 * ========================================================================== */

/**
 * 快照隔离级别。
 * PG 的 REPEATABLE READ 在同一事务内提供单一快照，且不会因并发提交而改变已读结果；
 * 这里只需要快照，不需要串行化（串行化会带来不必要的 40001 重试）。
 */
export const READ_ISOLATION = Prisma.TransactionIsolationLevel.RepeatableRead;

/** 单次读取事务的时间预算（毫秒）。 */
export const READ_TIME_BUDGET_MS = 4000;

/** 交互式事务自身超时（毫秒），必须大于时间预算，避免事务先被杀掉。 */
export const READ_TX_TIMEOUT_MS = 8000;

/** 同时进行的一致性读取上限（进程内）。多实例部署时需由网关另行限流。 */
export const MAX_CONCURRENT_READS = 8;

/** 并发排队最长等待（毫秒）。 */
export const READ_QUEUE_TIMEOUT_MS = 1500;

let activeReads = 0;
const readWaiters: (() => void)[] = [];

async function acquireReadSlot(): Promise<void> {
  if (activeReads < MAX_CONCURRENT_READS) {
    activeReads += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const grant = () => {
      clearTimeout(timer);
      activeReads += 1;
      resolve();
    };
    const timer = setTimeout(() => {
      const index = readWaiters.indexOf(grant);
      if (index >= 0) readWaiters.splice(index, 1);
      reject(new ReadOverloadedError());
    }, READ_QUEUE_TIMEOUT_MS);
    readWaiters.push(grant);
  });
}

function releaseReadSlot(): void {
  activeReads = Math.max(0, activeReads - 1);
  const next = readWaiters.shift();
  if (next) next();
}

/** 只读观测（供静态检查与运行诊断使用，不含任何业务数据）。 */
export function readRuntimeSnapshot(): { active: number; queued: number; max: number } {
  return { active: activeReads, queued: readWaiters.length, max: MAX_CONCURRENT_READS };
}

/**
 * 在单一快照内执行只读工作。
 *
 * 约束：
 *  - `fn` 内只允许读；任何写操作都属于违反本适配契约（治理失效必须在提交后做）；
 *  - 超预算抛 ReadBudgetError（事务回滚，读操作无副作用）；
 *  - 并发满抛 ReadOverloadedError。
 */
export async function withApprovedRead<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  options: { budgetMs?: number } = {}
): Promise<T> {
  const budgetMs = Math.max(1, Math.min(options.budgetMs ?? READ_TIME_BUDGET_MS, READ_TX_TIMEOUT_MS - 500));
  await acquireReadSlot();
  const startedAt = Date.now();
  try {
    return await prisma.$transaction(
      async (tx) => {
        const result = await fn(tx);
        if (Date.now() - startedAt > budgetMs) throw new ReadBudgetError();
        return result;
      },
      {
        isolationLevel: READ_ISOLATION,
        timeout: READ_TX_TIMEOUT_MS,
        maxWait: READ_QUEUE_TIMEOUT_MS,
      }
    );
  } finally {
    releaseReadSlot();
  }
}

/* ==========================================================================
 * 候选集合（AB-02：只核验"本次查询命中"的候选）
 * ========================================================================== */

export interface CandidateRow {
  id: number;
  normalizedPartNumber: string | null;
}

export interface CandidateCollection<T extends CandidateRow = CandidateRow> {
  rows: T[];
  /** 候选数超过上限：调用方必须明确拒绝，不得截断后当作完整结果。 */
  overflow: boolean;
}

/**
 * 按分层顺序收集候选，最多 cap 条。
 *
 * 取 `cap + 1` 作为探测位：一旦取满探测位即判定超限，
 * 因此"是否超限"不依赖额外 count，也不会把未核验记录算进结果。
 */
export async function collectCandidates<T extends CandidateRow>(
  tx: Prisma.TransactionClient,
  tiers: readonly Prisma.PartNumberWhereInput[],
  options: {
    cap: number;
    order: Prisma.PartNumberOrderByWithRelationInput[];
    select?: Prisma.PartNumberSelect;
  }
): Promise<CandidateCollection<T>> {
  const cap = Math.max(1, Math.floor(options.cap));
  const rows: T[] = [];

  for (const where of tiers) {
    const remaining = cap + 1 - rows.length;
    if (remaining <= 0) break;
    const batch = (await tx.partNumber.findMany({
      where,
      select: (options.select ?? { id: true, normalizedPartNumber: true }) as Prisma.PartNumberSelect,
      orderBy: options.order,
      take: remaining,
    })) as unknown as T[];
    rows.push(...batch);
    if (rows.length > cap) {
      return { rows: rows.slice(0, cap), overflow: true };
    }
    if (batch.length < remaining) {
      // 该层已取尽，继续下一层。
      continue;
    }
  }

  return { rows, overflow: false };
}

/* ==========================================================================
 * 候选范围复核（快照内只读）
 * ========================================================================== */

export interface CandidateProjection {
  id: number;
  entityId: number;
  revision: number;
  sourceFingerprint: string;
  dependenciesJson: unknown;
  fieldsJson: unknown;
}

export interface ScopeFailure {
  projectionId: number;
  reason: string;
}

export interface CandidateScopeRead {
  /** entityId → 仍可输出的投影（计数 / 分页 / 输出的唯一来源） */
  approved: Map<number, CandidateProjection>;
  /** 判定失败、待提交后治理失效的投影（不在事务内写） */
  failures: ScopeFailure[];
  /** 实际参与判定的 active 投影数 */
  checked: number;
}

/**
 * 在给定事务快照内复核候选投影。
 *
 * 与 ROUND-09 的差别：**不做任何写操作**。判定失败只记录到 failures，
 * 由调用方在事务提交后调用 invalidateFailedProjections 完成治理失效。
 */
export async function readCandidateScopeInTx(
  tx: Prisma.TransactionClient,
  scene: string,
  entityIds: readonly number[]
): Promise<CandidateScopeRead> {
  const unique = Array.from(
    new Set(entityIds.filter((id) => Number.isInteger(id) && id > 0 && id <= 2147483647))
  );
  if (unique.length === 0) {
    return { approved: new Map(), failures: [], checked: 0 };
  }

  const projections = await tx.s1PublicProjection.findMany({
    where: { scene, entityType: "PART_NUMBER", active: true, entityId: { in: unique } },
    orderBy: [{ entityId: "asc" }, { revision: "desc" }],
    select: {
      id: true,
      entityId: true,
      revision: true,
      sourceFingerprint: true,
      dependenciesJson: true,
      fieldsJson: true,
    },
  });

  // revision desc：每个实体只取最新一条有效投影。
  const latestByEntity = new Map<number, CandidateProjection>();
  for (const projection of projections) {
    if (!latestByEntity.has(projection.entityId)) latestByEntity.set(projection.entityId, projection);
  }

  const rows = await tx.partNumber.findMany({
    where: { id: { in: unique } },
    select: fingerprintSelect(),
  });
  const rowById = new Map(rows.map((row) => [row.id, row]));

  const factIds = collectDependencyFactIds(
    Array.from(latestByEntity.values()).map((projection) => projection.dependenciesJson)
  );
  const factRows = factIds.length
    ? await tx.s1FactVersion.findMany({
        where: { factId: { in: factIds } },
        select: { factId: true, version: true, active: true, revokedAt: true, publicEligibilityStatus: true },
      })
    : [];
  const factIndex = buildFactIndex(factRows);

  const approved = new Map<number, CandidateProjection>();
  const failures: ScopeFailure[] = [];

  for (const projection of latestByEntity.values()) {
    const verdict = evaluateProjectionApproval({
      projection,
      row: rowById.get(projection.entityId) ?? null,
      factIndex,
    });
    if (verdict.approved) {
      approved.set(projection.entityId, projection);
    } else {
      failures.push({ projectionId: projection.id, reason: verdict.reason });
    }
  }

  return { approved, failures, checked: latestByEntity.size };
}

/**
 * 治理失效（提交后执行，尽力而为）。
 *
 * 与读取结果分离：这里的成败不影响本次响应已经返回的内容。
 * 并发场景下同一投影可能已被其它请求失效，更新失败不应让读请求失败。
 */
export async function invalidateFailedProjections(failures: readonly ScopeFailure[]): Promise<number> {
  let applied = 0;
  for (const failure of failures) {
    try {
      await prisma.s1PublicProjection.updateMany({
        where: { id: failure.projectionId, active: true },
        data: { active: false, invalidatedReason: failure.reason, invalidatedAt: new Date() },
      });
      applied += 1;
    } catch {
      // 已被并发失效/删除：忽略，不回滚、不重试。
    }
  }
  return applied;
}

/* ==========================================================================
 * 场景级全量枚举（AB-02：sitemap 专用，不与精确搜索共用预算）
 * ========================================================================== */

/** sitemap 枚举的批大小与批次上限（与搜索候选上限完全独立）。 */
export const SITEMAP_BATCH_SIZE = 1000;
export const SITEMAP_MAX_BATCHES = 200;

export interface SitemapEntry {
  entityId: number;
  slug: string;
  updatedAt: Date;
}

export interface SitemapEnumeration {
  entries: SitemapEntry[];
  checked: number;
  batches: number;
  /** 达到批次上限：本次 sitemap 只包含已核验部分，未核验部分不输出（不伪造条目）。 */
  truncated: boolean;
  failures: ScopeFailure[];
}

/**
 * sitemap 全量枚举：按投影主键游标分批，每批独立快照复核。
 *
 * 输出条件是**两个谓词的合取**：
 *  1) 存在该场景的 active 投影，且投影通过核准判定（revision / 指纹 / 依赖）；
 *  2) 件号本身满足 PUBLIC_PN_WHERE（原公开资格：READY + VERIFIED|UNVERIFIED）。
 * 只满足其一都不入索引——投影有效不代表件号当前可公开，反之亦然。
 *
 * 为什么不用 requireSceneScope：
 *  - sitemap 的职责是"全量枚举"，用搜索的 20000 条预算会让大站点整体 503；
 *  - 但也不能无界读取：用独立批次上限（默认 200 × 1000 = 20 万条）控制资源；
 *  - 达到上限时**截断并标记**，只输出已核验条目，绝不输出未核验 slug。
 */
export async function enumerateSitemapEntries(scene: string): Promise<SitemapEnumeration> {
  const entries: SitemapEntry[] = [];
  const failures: ScopeFailure[] = [];
  let cursor = 0;
  let checked = 0;
  let batches = 0;
  let truncated = false;

  while (batches < SITEMAP_MAX_BATCHES) {
    const batch = await withApprovedRead(async (tx) => {
      const projections = await tx.s1PublicProjection.findMany({
        where: { scene, entityType: "PART_NUMBER", active: true, id: { gt: cursor } },
        orderBy: { id: "asc" },
        take: SITEMAP_BATCH_SIZE,
        select: { id: true, entityId: true },
      });
      if (projections.length === 0) {
        return { lastId: cursor, size: 0, scope: null as CandidateScopeRead | null, rows: [] as SitemapEntry[] };
      }
      const scope = await readCandidateScopeInTx(
        tx,
        scene,
        projections.map((p) => p.entityId)
      );
      const approvedIds = Array.from(scope.approved.keys());
      // 公开资格（PUBLIC_PN_WHERE）与有效批准投影必须**同时**满足：
      // 投影有效只证明"该版本值可披露"，不证明"该件号当前可公开索引"。
      // 缺这一步会把已下架/隐藏/驳回但投影仍 active 的件号写进 sitemap。
      const rows = approvedIds.length
        ? await tx.partNumber.findMany({
            where: { id: { in: approvedIds }, ...PUBLIC_PN_WHERE },
            select: { id: true, slug: true, updatedAt: true },
          })
        : [];
      return {
        lastId: projections[projections.length - 1].id,
        size: projections.length,
        scope,
        rows: rows.map((row) => ({ entityId: row.id, slug: row.slug, updatedAt: row.updatedAt })),
      };
    });

    if (batch.size === 0) break;
    batches += 1;
    checked += batch.size;
    cursor = batch.lastId;
    entries.push(...batch.rows);
    if (batch.scope) failures.push(...batch.scope.failures);
    if (batch.size < SITEMAP_BATCH_SIZE) break;
  }

  if (batches >= SITEMAP_MAX_BATCHES) truncated = true;

  return { entries, checked, batches, truncated, failures };
}
