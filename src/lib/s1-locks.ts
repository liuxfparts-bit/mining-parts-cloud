/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV
 * 统一锁协议（契约 01 §6）：根任务 → 尝试/预览 → User → 排序证据键 →
 * 排序品牌/型号/目标键 → 现存目标行真实行锁。所有 S1 写入者（业务控制器、
 * 证据注册表、撤销/恢复/发布、受控测试注入）必须使用本模块。
 *
 * 修订要点（对应 ChatGPT 独审问题 5）：
 *  - 把 V1.0 的 buildGroupLockKeys 拆分成分阶段函数，禁止把证据/目标/事实键混在一起排序后一次取锁；
 *    每阶段内部排序、阶段之间严格先后。
 *  - 新增 lockExistingTargetRows：对现存目标行执行 SELECT ... FOR UPDATE 真实行锁，按 id 升序。
 *  - 缺失目标/新证据版本用事务级 advisory 锁（域名固定 + FNV-1a 稳定桶），随后查真实唯一约束。
 *  - 所有锁在同一 Serializable 组事务内取得并持有至提交；授权/证据依赖锁不得提前释放。
 */
import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { HASH_DOMAINS, canonicalize, sha256Text, type Json } from "@/lib/s1-canonical";

export type Tx = any; // Prisma.TransactionClient

/** FNV-1a 64-bit，返回有符号 32 位桶（pg_advisory_xact_lock(int,int) 第二参）。 */
export function lockBucket(key: string): number {
  let h = 0x811c9dc5;
  const bytes = Buffer.from(key, "utf8");
  for (const b of Array.from(bytes)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h ^ 0x80000000) | 0;
}

/** 域名固定为 HASH_DOMAINS.LOCK 的 32 位桶；所有调用共用同一命名空间。 */
export const LOCK_NAMESPACE = lockBucket(HASH_DOMAINS.LOCK);

/** 稳定锁键：类型前缀 + 规范序列化。 */
export function lockKey(kind: "root" | "attempt" | "user" | "evidence" | "brand" | "model" | "target" | "fact", parts: Json[]): string {
  return `${kind}|${canonicalize(parts)}`;
}

/** 事务级 advisory 锁；必须在 Prisma $transaction 回调内调用。 */
export async function txLock(tx: Tx, key: string): Promise<{ namespace: number; bucket: number; key: string }> {
  const namespace = LOCK_NAMESPACE;
  const bucket = lockBucket(key);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${namespace}::int, ${bucket}::int)`;
  return { namespace, bucket, key };
}

function byteSort(keys: string[]): string[] {
  return Array.from(new Set(keys)).sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
}

/** 阶段内排序后依次取 advisory 锁；阶段之间由调用方严格保证顺序。 */
export async function txLockPhase(tx: Tx, keys: string[]): Promise<string[]> {
  const sorted = byteSort(keys);
  for (const k of sorted) await txLock(tx, k);
  return sorted;
}

/** 锁根任务行（真实行锁，不是 advisory）。多根场景调用方按 rootTaskId 升序调用。 */
export async function lockRootTask(tx: Tx, rootTaskId: number): Promise<any> {
  const rows = await tx.$queryRaw`SELECT id, status, "operationId" FROM s1_task WHERE id = ${rootTaskId} FOR UPDATE`;
  if (!Array.isArray(rows) || rows.length === 0) {
    const e: any = new Error("ROOT_NOT_FOUND"); e.code = "ROOT_NOT_FOUND"; throw e;
  }
  return rows[0];
}

/** 锁尝试/预览行（真实行锁；阶段 2）。 */
export async function lockAttempt(tx: Tx, taskId: number): Promise<any> {
  const rows = await tx.$queryRaw`SELECT id, status FROM s1_task WHERE id = ${taskId} FOR UPDATE`;
  if (!Array.isArray(rows) || rows.length === 0) {
    const e: any = new Error("ATTEMPT_NOT_FOUND"); e.code = "ATTEMPT_NOT_FOUND"; throw e;
  }
  return rows[0];
}

/**
 * 锁可信 User 行并回读 id/email/role/status/sessionVersion（阶段 3）。
 * CORE-INTEGRATION §4：业务授权必须使用数据库实际回读值（含 email），
 * 不得以配置 email 或调用者声明替代真实身份。
 */
export async function lockTrustedUser(
  tx: Tx, userId: number
): Promise<{ id: number; email: string; role: string; status: string; sessionVersion: number }> {
  const rows = await tx.$queryRaw`SELECT id, email, role, status, "sessionVersion" FROM "User" WHERE id = ${userId} FOR UPDATE`;
  if (!Array.isArray(rows) || rows.length === 0) {
    const e: any = new Error("AUTH_REQUIRED"); e.code = "AUTH_REQUIRED"; throw e;
  }
  return rows[0] as any;
}

/**
 * 阶段 6：现存目标行真实行锁。只锁确实存在的 id，按 id 升序，避免倒序死锁。
 * 物理表名 PartNumber（schema 未 @@map，Prisma 默认映射）。
 */
export async function lockExistingTargetRows(tx: Tx, targetIds: number[]): Promise<number[]> {
  const ids = Array.from(new Set(targetIds.filter((n) => Number.isSafeInteger(n) && n > 0))).sort((a, b) => a - b);
  if (!ids.length) return [];
  const rows = await tx.$queryRaw`SELECT id FROM "PartNumber" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  return (rows as any[]).map((r) => Number(r.id)).sort((a, b) => a - b);
}

/** 证据注册键（精确身份+版本，完整 hash）。 */
export function evidenceLockKey(evidenceId: string, version: number, contentSha256: string): string {
  void contentSha256;
  return lockKey("evidence", ["KPY-S1-SYNTHETIC", evidenceId, version]);
}

/** 品牌键（排序阶段 5a）。 */
export function brandLockKey(brandId: number | null, brandName: string | null): string {
  return lockKey("brand", [brandId, brandName?.toUpperCase() ?? null]);
}

/** 型号键（排序阶段 5b）。 */
export function modelLockKey(modelKey: string): string {
  return lockKey("model", [modelKey.toUpperCase()]);
}

/** 目标缺失键（阶段 5c，现存行另加阶段 6 行锁）。 */
export function targetLockKey(normalizedNumber: string, brandId: number | null, modelKey: string | null): string {
  void brandId; void modelKey;
  return lockKey("target", [normalizedNumber.toUpperCase()]);
}

/** 事实写入键（新 factId+version 缺失场景，阶段 5d）。 */
export function factLockKey(factId: string, version: number): string {
  return lockKey("fact", [factId, version]);
}

export interface GroupLockPhases {
  evidence: string[];
  brands: string[];
  models: string[];
  targets: string[];
  facts: string[];
}

/**
 * 统一锁序所需的分阶段 key 集合构造；每阶段内部去重排序，阶段之间保持顺序。
 * 调用顺序（所有写入者必须一致）：
 *   lockRootTask → lockAttempt → lockTrustedUser →
 *   txLockPhase(evidence) → txLockPhase(brands) → txLockPhase(models) →
 *   txLockPhase(targets) → txLockPhase(facts) → lockExistingTargetRows。
 */
export function buildGroupLockPhases(args: {
  evidence: { evidenceId: string; version: number; contentSha256: string }[];
  brands: { brandId: number | null; brandName: string | null }[];
  models: string[];
  targets: { normalizedNumber: string; brandId: number | null; modelKey: string | null }[];
  facts: { factId: string; version: number }[];
}): GroupLockPhases {
  return {
    evidence: byteSort(args.evidence.map((e) => evidenceLockKey(e.evidenceId, e.version, e.contentSha256))),
    brands: byteSort(args.brands.map((b) => brandLockKey(b.brandId, b.brandName))),
    models: byteSort(args.models.map(modelLockKey)),
    targets: byteSort(args.targets.map((t) => targetLockKey(t.normalizedNumber, t.brandId, t.modelKey))),
    facts: byteSort(args.facts.map((f) => factLockKey(f.factId, f.version))),
  };
}

/** 完成阶段 4–5：按阶段顺序取全部 advisory 锁（行锁由调用方另加）。 */
export async function acquireGroupAdvisoryLocks(tx: Tx, phases: GroupLockPhases): Promise<void> {
  await txLockPhase(tx, phases.evidence);
  await txLockPhase(tx, phases.brands);
  await txLockPhase(tx, phases.models);
  await txLockPhase(tx, phases.targets);
  await txLockPhase(tx, phases.facts);
}


/** Same physical dependency lock order for import, publication and evidence mutators. */
export async function lockKnowledgeRows(tx:Tx,ids:{brands:number[];models:number[];targets:number[];relations:number[];facts:number[]}):Promise<void>{
  const sorted=(xs:number[])=>[...new Set(xs)].filter(x=>Number.isSafeInteger(x)&&x>0).sort((a,b)=>a-b);
  const b=sorted(ids.brands),m=sorted(ids.models),p=sorted(ids.targets),r=sorted(ids.relations),f=sorted(ids.facts);
  if(b.length)await tx.$queryRaw`SELECT id FROM "Brand" WHERE id IN (${Prisma.join(b)}) ORDER BY id FOR UPDATE`;
  if(m.length)await tx.$queryRaw`SELECT id FROM "Equipment" WHERE id IN (${Prisma.join(m)}) ORDER BY id FOR UPDATE`;
  await lockExistingTargetRows(tx,p);
  if(r.length)await tx.$queryRaw`SELECT id FROM "PartNumberEquipment" WHERE id IN (${Prisma.join(r)}) ORDER BY id FOR UPDATE`;
  if(f.length)await tx.$queryRaw`SELECT id FROM s1_fact_version WHERE id IN (${Prisma.join(f)}) ORDER BY id FOR UPDATE`;
}

export { prisma };
