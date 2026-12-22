/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-CORE-INTEGRATION
 * 可信合成任务控制器：核心状态机来自 ChatGPT 编写的 `s1-task-invariants.ts`（原字节接入），
 * 本文件只负责真实数据库事务、锁、持久 JSON 与受控业务写入适配。
 *
 * 禁止：另造计划/摘要/幂等/谱系/状态转换；直接 Prisma 创建测试投影；把纯逻辑测试当作 T01–T22。
 *
 * 本轮独审收口（逐项对应）：
 *  1. loadLineage 只按持久 contractJson 内部 rootTaskId/command.mode 过滤，不查询不存在的物理字段。
 *  2. finalizeAttempt / recoverAttempt 使用同一次锁内谱系读取得到的 Attempt 对象（同一引用）。
 *  3. 完成 PREVIEW_REMAINING：绑定根任务/head/epoch/完整原始输入/累计剩余组。
 *  4. claimExecution 传入锁内回读的真实批准状态，不传 AUTHORIZED 常量。
 *  5. APPLY 以本次实际完整输入构造命令身份；每组锁内完整 checkApproval。
 *  6. User 身份与证据状态一律使用数据库回读值，不用配置 email / 调用者 hash。
 *  7. 恢复公共发布规则的受控事务包装、精确事实撤销/投影失效/替代事实版本。
 *  8. 测试与运行器接线见 deterministic-tests.ts / B-STAGE-RUNNER。
 */
import { prisma as _prisma } from "@/lib/prisma";
const prisma: any = _prisma;
import { randomBytes } from "crypto";
import { factIntents, bindFactEvidence, bindRealFactEvidence, newFactId, assertSourceDeclaration, exactDependency, type FactIntent, type FactBinding } from "./s1-fact-contract";
import { frozenEvidence } from "./s1-evidence-authority";
import { normalizePartNumber } from "@/lib/part-number";
import { trustedConfigPath, rootOwnedPath, classifyReceipts, assertSupervisorProof } from "@/lib/s1-controller-guards";
import {
  canonicalize, sha256Text, CONTRACT_JSON_SCHEMA_VERSION,
  parseContractJson, parseControlJson, parsePlanJson,
  type ContractJson, type ControlJson, type PlanJson, type ContractPlanBinding,
} from "@/lib/s1-canonical";
import * as inv from "@/lib/s1-task-invariants";
import {
  lockRootTask, lockAttempt, lockTrustedUser,
  acquireGroupAdvisoryLocks, buildGroupLockPhases, lockExistingTargetRows, lockKnowledgeRows,
  type Tx,
} from "@/lib/s1-locks";
import {
  parseBatchJsonl, inputHashOf, precheck,
  type ParsedBatch, type PrecheckRow, type ApprovalInput, type ApprovalResult,
} from "@/lib/s1-knowledge";
import { approvePublicationTx } from "@/lib/s1-knowledge";
import { S1_POLICY_VERSION } from "@/lib/s1-projection";
import { openTrustedWriteGate } from "@/lib/s1-write-gate";
import { currentWebAdmin } from "@/lib/s1-web-admin";
import type { ControllerObserver } from "@/lib/s1-test-observer";
import {
  H, ISSUER, controlOf, controlJsonOf, attemptOf, payloadOf, planRowOf,
  readContract, readControl, readPlan, rootRowsOf, groupKeysOfRows,
  collectRowDependencies, evidenceStateOf, userStateOf, trustedIdentityOf,
} from "@/lib/s1-core-adapter";

export { parseBatchJsonl };

let TEST_OBSERVER: ControllerObserver | null = null;
export function setTestObserver(observer: ControllerObserver | null, token: string): void {
  if (token !== process.env.KPY_S1_OBSERVER_TOKEN || !process.env.KPY_S1_OBSERVED_ENTRY) reject("TEST_OBSERVER_INJECTION_DENIED");
  TEST_OBSERVER = observer;
}
async function observe(event: string, detail: Record<string, unknown>): Promise<void> {
  if (TEST_OBSERVER) await TEST_OBSERVER.emit(event, detail);
}

export const APPROVAL_TTL_MS = 30 * 60 * 1000;
export const ALLOWED_SCOPES = ["S1_SYNTHETIC", "S1_REAL"];
export const LEGACY_PARAMS = [
  "--actor", "--authorization-subject", "--authorization-baseline-version",
  "--expected-target-fingerprint", "--role", "--session-version", "--trusted-admin",
];

export interface TrustedAdminConfig { userId: number; email: string; }
export type AuthenticatedAdmin = TrustedAdminConfig & {
  id: number; role: string; status: string; sessionVersion: number;
};

/**
 * 固定可信配置目录（root/管理员属主、普通 worker 不可写）。
 * 只读取身份键；授权结论一律由锁内数据库回读值 + requireAdmin/checkApproval 得出。
 */
export function loadTrustedAdmin(): TrustedAdminConfig {
  // R02-FIX01: a normal admin web request supplies the identity key through the
  // web scope; authenticateTrustedAdmin() still re-reads the User row and still
  // runs inv.requireAdmin(), so no authorization check is skipped.
  const web = currentWebAdmin();
  if (web) {
    if (!Number.isSafeInteger(web.userId) || web.userId <= 0 || typeof web.email !== "string" || !web.email) {
      reject("AUTH_REQUIRED");
    }
    return { userId: web.userId, email: web.email };
  }
  const fs = require("node:fs") as typeof import("node:fs");
  const p = trustedConfigPath(String(process.env.KPY_S1_TRUSTED_CONFIG_DIR || ""));
  const raw = JSON.parse(fs.readFileSync(p, "utf8"));
  if (!raw || !Number.isSafeInteger(raw.userId) || typeof raw.email !== "string" || !raw.email) reject("AUTH_REQUIRED");
  return { userId: raw.userId, email: raw.email };
}

export async function authenticateTrustedAdmin(client: Tx = prisma): Promise<AuthenticatedAdmin> {
  const admin = loadTrustedAdmin();
  const user = await client.user.findUnique({
    where: { id: admin.userId },
    select: { id: true, email: true, role: true, status: true, sessionVersion: true },
  });
  if (!user) reject("AUTH_REQUIRED");
  const state = userStateOf(user as any);
  inv.requireAdmin(trustedIdentityOf(admin), state);
  return { ...admin, ...state };
}

export function rejectLegacyParams(params: Record<string, unknown>): void {
  for (const p of LEGACY_PARAMS) if (p in params || p.replace(/^--/, "") in params) reject("LEGACY_PARAM_REJECTED");
}
export function contractError(code: string): Error {
  const e: any = new Error(`CONTRACT_CHECK:${code}`); e.code = code; return e;
}
export function reasonOf(e: unknown): string {
  const any = e as any;
  if (any?.code) return String(any.code);
  if (any?.name === "InvariantError" && any?.message) return String(any.message);
  const m = String(any?.message || e || "");
  if (m.startsWith("CONTRACT_CHECK:")) return m.slice("CONTRACT_CHECK:".length);
  if (m.startsWith("EVIDENCE_CONTRACT:")) return m.slice("EVIDENCE_CONTRACT:".length);
  return "INTERNAL_ERROR";
}
function reject(code: string): never { throw contractError(code); }

/** T12: only a real APPLIED result from this transaction proves local creation. */
function newTargetConflictReason(targetId: number, priorOutcomes: readonly inv.Receipt[]): string {
  return Number.isSafeInteger(targetId) && targetId > 0 &&
    priorOutcomes.some(r => r.result === "APPLIED" && r.targetId === targetId)
    ? "GROUP_INTERNAL_CONFLICT" : "TARGET_VERSION_CHANGED";
}
/** A bare unique violation does not prove local creation, even if input numbers repeat. */
function unresolvedUniqueConflict(e: unknown): boolean {
  const x=e as any;
  const codes=[x?.code,x?.meta?.code,x?.cause?.code].map(String);
  return codes.some(c=>c==="P2002"||c==="23505") ||
    /unique constraint|duplicate key value violates unique constraint/i.test(String(x?.message||""));
}

export interface ReliableResult {
  action: string; status: string; taskId: number | null; rootTaskId: number | null;
  attemptId: number | null; replayed: boolean; conflict: string | null; fatal: string[];
  previewDigest: string | null; planDigest: string | null; approvalDigest: string | null;
  epoch: number | null; counts: Record<string, number> | null;
  rows: { rowId: string; result: string; reasonCode: string | null; targetId: number | null }[];
  reconciliation: Record<string, number> | null;
}
function emptyResult(action: string, status: string, conflict: string | null = null): ReliableResult {
  return {
    action, status, taskId: null, rootTaskId: null, attemptId: null, replayed: false,
    conflict, fatal: [], previewDigest: null, planDigest: null, approvalDigest: null,
    epoch: null, counts: null, rows: [], reconciliation: null,
  };
}
function countResults(rows: { result: string }[]): Record<string, number> {
  const c: Record<string, number> = { APPLIED: 0, UNCHANGED: 0, FAILED: 0, CONFLICT: 0, REVIEW_REQUIRED: 0, ROW_INVALID: 0, NOT_EXECUTED: 0, PENDING_EXECUTION: 0, INTERRUPTED: 0 };
  for (const r of rows) if (r.result in c) c[r.result] += 1;
  return c;
}
function flatRows(rows: any[]) {
  return rows.map((r) => ({ rowId: String(r.rowId), result: String(r.result), reasonCode: r.reasonCode ?? null, targetId: r.targetId ?? null }));
}
async function dbNow(tx: Tx): Promise<Date> {
  const clock = await tx.$queryRaw`SELECT clock_timestamp() AS ts`;
  const raw = (clock as any[])[0].ts;
  return raw instanceof Date ? raw : new Date(raw);
}
function identityOf(b: ContractPlanBinding): inv.RootIdentity {
  return { actorUserId: b.actorUserId, scope: b.scope, intent: b.intent, inputHash: b.inputHash };
}
function retryable(e: unknown): boolean {
  const code = String((e as any)?.code || "");
  const msg = String((e as any)?.message || "");
  return ["P2034", "40001", "40P01"].includes(code) ||
    /could not serialize|deadlock detected|write conflict/i.test(msg);
}

/**
 * 全谱系：只按持久 contractJson 过滤（command.mode === 'APPLY'、内部 rootTaskId === 根）。
 * S1Task 不存在 rootTaskId 物理列，禁止以其作为查询条件。
 * PREVIEW 回执与历史 NULL 契约行一律排除。
 */
async function loadLineage(tx: Tx, rootId: number): Promise<inv.Attempt[]> {
  const candidates = await tx.s1Task.findMany({
    where: { OR: [{ id: rootId }, { mode: "APPLY" }] },
    include: { rows: { orderBy: { rowId: "asc" } } },
    orderBy: { id: "asc" },
  });
  const out: inv.Attempt[] = [];
  for (const t of candidates as any[]) {
    let c: ContractJson;
    try { c = parseContractJson(t.contractJson); } catch { continue; }
    if (c.command.mode !== "APPLY") continue;
    const declaredRoot = c.rootTaskId;
    if (declaredRoot === null) {
      if (Number(t.id) !== rootId) continue;           // 其他根的首个尝试
    } else if (Number(declaredRoot) !== rootId) continue;
    if (c.command.kind !== c.planBinding.commandKind) continue;
    out.push(attemptOf(t, t.rows, c));
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}

interface RootState {
  row: any; contract: ContractJson; control: inv.RootControl;
  lineage: inv.Attempt[]; reconciliation: ReturnType<typeof inv.reconcileLineage>;
  rootRows: inv.RowIdentity[];
}

/** 根锁内读取根任务、控制、全谱系与对账；调用方必须已持有根行锁。 */
async function readRootState(tx: Tx, rootId: number, identity: inv.RootIdentity): Promise<RootState> {
  const row = await tx.s1Task.findUnique({ where: { id: rootId }, include: { rows: true } });
  if (!row) reject("ROOT_NOT_FOUND");
  const contract = readContract(row);
  const control = controlOf(readControl(row));
  const lineage = await loadLineage(tx, rootId);
  const rootRows = contract.rootRows as unknown as inv.RowIdentity[];
  const reconciliation = inv.reconcileLineage(identity, rootRows, control, lineage);
  return { row, contract, control, lineage, reconciliation, rootRows };
}

function assertSameRootRows(a: readonly inv.RowIdentity[], b: readonly inv.RowIdentity[]): void {
  if (a.length !== b.length) reject("INPUT_MISMATCH");
  const sa = [...a].sort((x, y) => x.ordinal - y.ordinal);
  const sb = [...b].sort((x, y) => x.ordinal - y.ordinal);
  for (let i = 0; i < sa.length; i += 1) {
    if (sa[i].rowId !== sb[i].rowId || sa[i].ordinal !== sb[i].ordinal ||
        sa[i].sourceRowHash !== sb[i].sourceRowHash ||
        inv.groupKey(sa[i].groupKey) !== inv.groupKey(sb[i].groupKey)) reject("INPUT_MISMATCH");
  }
}

/* --------------------------- PREVIEW --------------------------- */
export interface PreviewArgs {
  batch: ParsedBatch; inputDir: string; sourceTaskId?: number | null;
  rootTaskId?: number | null; remainingFromRoot?: number | null; opId: string;
}

export async function preview(args: PreviewArgs): Promise<ReliableResult> {
  const result = emptyResult("PREVIEW", "FAILED");
  const admin = await authenticateTrustedAdmin();
  const parsed = args.batch;
  if (parsed.fatal.length) { result.fatal = parsed.fatal; result.conflict = "INPUT_INVALID"; return result; }
  const manifest = parsed.manifest!;
  if (!ALLOWED_SCOPES.includes(manifest.scope)) { result.conflict = "INVALID_SCOPE"; return result; }
  if (manifest.intent !== "IMPORT") { result.conflict = "INVALID_INTENT"; return result; }

  const pre = await precheck(parsed);
  if (pre.fatal.length) { result.fatal = pre.fatal; result.conflict = "PRECHECK_FATAL"; return result; }

  const rootRows = rootRowsOf(parsed.rows);
  const allGroups = groupKeysOfRows(rootRows);
  const inputHash = inputHashOf(manifest, parsed.rows);
  const remainingRoot = args.remainingFromRoot ?? null;

  let binding: ContractPlanBinding;
  let selectedGroups: string[];
  let rootFingerprint: string | null = null;

  if (remainingRoot === null) {
    binding = {
      actorUserId: admin.userId, scope: manifest.scope, intent: manifest.intent,
      inputHash, commandKind: "IMPORT",
      policyVersion: S1_POLICY_VERSION, rootTaskId: null, sourceTaskId: null, rootEpoch: null,
      completedGroups: [], remainingGroups: allGroups, selectedGroups: allGroups,
    };
    selectedGroups = allGroups;
  } else {
    // PREVIEW_REMAINING：根锁内读取真实谱系，绑定 root/head/epoch/完整原始输入/累计剩余组。
    binding = await prisma.$transaction(async (tx: Tx) => {
      await lockRootTask(tx, remainingRoot);
      const rootRow = await tx.s1Task.findUnique({ where: { id: remainingRoot } });
      if (!rootRow) reject("ROOT_NOT_FOUND");
      if(rootRow.contractJson===null)reject("LEGACY_TASK_READ_ONLY");
      const rootContract = readContract(rootRow);
      const identity = identityOf(rootContract.planBinding);
      if (identity.actorUserId !== admin.userId) reject("AUTH_REQUIRED");
      if (identity.inputHash !== inputHash) reject("INPUT_MISMATCH");
      assertSameRootRows(rootContract.rootRows as unknown as inv.RowIdentity[], rootRows);
      const state = await readRootState(tx, remainingRoot, identity);
      if ((args.rootTaskId != null && args.rootTaskId !== remainingRoot) || (args.sourceTaskId != null && args.sourceTaskId !== state.control.headAttemptId)) reject("STALE_REMAINDER");
      const b: ContractPlanBinding = {
        actorUserId: identity.actorUserId, scope: identity.scope, intent: identity.intent,
        inputHash: identity.inputHash, commandKind: "PREVIEW_REMAINING",
        policyVersion: S1_POLICY_VERSION,
        rootTaskId: remainingRoot, sourceTaskId: state.control.headAttemptId, rootEpoch: state.control.epoch,
        completedGroups: state.reconciliation.completedGroups,
        remainingGroups: state.reconciliation.remainingGroups,
        selectedGroups: state.reconciliation.remainingGroups,
      };
      inv.assertRemaining(b, state.control, state.reconciliation);
      rootFingerprint = sha256Text(canonicalize({
        rootId: state.control.rootId, head: state.control.headAttemptId, epoch: state.control.epoch,
      }));
      return b;
    }, { isolationLevel: "Serializable" as any });
    selectedGroups = binding.selectedGroups;
  }

  const plannedRowIds = new Set(inv.selectedRows(rootRows, selectedGroups).map((r) => r.rowId));
  const plans: PlanJson[] = [];
  for (let i = 0; i < parsed.rows.length; i += 1) {
    const row = parsed.rows[i];
    if (!plannedRowIds.has(row.row_id)) continue;       // 只对本次选中组建立计划，ordinal 保持原始顺序
    const pr = pre.rows.find((x: PrecheckRow) => x.rowId === row.row_id)!;
    const { plan } = await planRowOf(row, pr, i, S1_POLICY_VERSION, manifest);
    plans.push(plan);
  }
  const planDigest = inv.planDigest(H, binding, rootRows, plans);
  const command: inv.Command = {
    ...identityOf(binding), kind: binding.commandKind, mode: "PREVIEW",
    rootTaskId: binding.rootTaskId, sourceTaskId: binding.sourceTaskId, previewTaskId: null,
    approvalDigest: null, groupKeys: binding.selectedGroups,
  };
  const contract: ContractJson = {
    schemaVersion: CONTRACT_JSON_SCHEMA_VERSION, planBinding: binding,
    rootRows: rootRows as any, planDigest, approval: null, approvalDigest: null,
    command, commandHash: inv.commandHash(H, command),
    rootTaskId: null, parentAttemptId: null, attemptEpoch: null, previewTaskId: null,
  };

  const task = await prisma.$transaction(async (tx: Tx) => {
    const existing=await tx.s1Task.findUnique({where:{actor_operationId:{actor:"USER:"+admin.userId,operationId:args.opId}}});
    if(existing&&existing.contractJson===null)reject("LEGACY_TASK_READ_ONLY");
    if(existing)reject("COMMAND_MISMATCH");
    if(binding.rootTaskId!==null){await lockRootTask(tx,binding.rootTaskId);const state=await readRootState(tx,binding.rootTaskId,identityOf(binding));inv.assertRemaining(binding,state.control,state.reconciliation);}
    const user=await lockTrustedUser(tx,admin.userId);inv.requireAdmin(trustedIdentityOf(admin),userStateOf(user));
    const created = await tx.s1Task.create({
      data: {
        operationId: args.opId, actor: `USER:${admin.userId}`, scope: binding.scope,
        intent: binding.intent, mode: "PREVIEW", inputHash: binding.inputHash,
        policyVersion: S1_POLICY_VERSION, status: "PREVIEWED", contractJson: contract as any,
      },
    });
    for (const p of plans) {
      await tx.s1TaskRow.create({
        data: { taskId: created.id, rowId: p.rowId, result: "REVIEW_REQUIRED", reasonCode: "PREVIEW_ONLY", targetId: null, planJson: p as any },
      });
    }
    return created;
  });
  result.status = "PREVIEWED"; result.taskId = Number(task.id);
  result.rootTaskId = binding.rootTaskId;
  result.planDigest = planDigest; result.previewDigest = planDigest;
  result.counts = countResults(plans.map((p) => ({ result: payloadOf(p).rowClass })));
  if (rootFingerprint) result.epoch = binding.rootEpoch;
  return result;
}

/** A referenced task must be an actual persisted PREVIEW, not an execution receipt. */
function assertPreviewReference(row: any, contract: ContractJson): void {
  if(row.mode!=="PREVIEW"||contract.command.mode!=="PREVIEW"||contract.previewTaskId!==null||contract.command.previewTaskId!==null)reject("PREVIEW_STALE");
}
function validPreviewId(id: unknown): id is number {return typeof id==="number"&&Number.isSafeInteger(id)&&id>0;}

/* --------------------------- AUTHORIZE --------------------------- */
export async function authorize(previewTaskId: number, confirmedDigest: string): Promise<ReliableResult> {
  const result = emptyResult("AUTHORIZE", "FAILED");
  const admin = await authenticateTrustedAdmin();
  if (!validPreviewId(previewTaskId)) reject("PREVIEW_NOT_FOUND");
  if (typeof confirmedDigest!=="string"||!/^[0-9a-f]{64}$/.test(confirmedDigest)) reject("PREVIEW_STALE");

  let approvalDigest = "";
  let digest = "";
  const locator=await prisma.s1Task.findUnique({where:{id:previewTaskId}});
  if(!locator)reject("PREVIEW_NOT_FOUND");
  const located=readContract(locator);assertPreviewReference(locator,located);
  const rootHint=located.planBinding.rootTaskId;
  await prisma.$transaction(async (tx: Tx) => {
    if(rootHint!==null)await lockRootTask(tx,rootHint);
    const previewTask = await lockAttempt(tx, previewTaskId);
    if (String(previewTask.status) !== "PREVIEWED") reject("PREVIEW_STALE");
    const row = await tx.s1Task.findUnique({ where: { id: previewTaskId }, include: { rows: true } });
    if (!row) reject("PREVIEW_NOT_FOUND");
    const contract = readContract(row);
    assertPreviewReference(row,contract);
    const rootRows = contract.rootRows as unknown as inv.RowIdentity[];
    const plans = (row.rows as any[]).map(readPlan);
    digest = inv.planDigest(H, contract.planBinding, rootRows, plans);
    if (digest !== contract.planDigest || digest !== confirmedDigest) reject("PREVIEW_STALE");

    if(contract.planBinding.rootTaskId!==rootHint)reject("PREVIEW_STALE");
    if (contract.planBinding.rootTaskId !== null) {
      const state = await readRootState(tx, contract.planBinding.rootTaskId, identityOf(contract.planBinding));
      inv.assertRemaining(contract.planBinding, state.control, state.reconciliation);
    }
    const user = await lockTrustedUser(tx, admin.userId);
    const state = userStateOf(user as any);
    const nowIso = (await dbNow(tx)).toISOString();
    const made = inv.makeApproval(
      H, contract.planBinding, previewTaskId, digest, confirmedDigest, contract.planBinding.selectedGroups,
      trustedIdentityOf(admin), state, nowIso,
    );
    approvalDigest = made.approvalDigest;
    const next: ContractJson = { ...contract, approval: made.approval as any, approvalDigest };
    const upd = await tx.s1Task.updateMany({
      where: { id: previewTaskId, status: "PREVIEWED" },
      data: { status: "AUTHORIZED", contractJson: next as any, authorizedAt: new Date() },
    });
    if (upd.count !== 1) reject("PREVIEW_STALE");
  }, { isolationLevel: "Serializable" as any });

  await observe("B0", { taskId: previewTaskId, planDigest: digest, approvalDigest, committed: true });
  result.status = "AUTHORIZED"; result.taskId = previewTaskId;
  result.planDigest = digest; result.approvalDigest = approvalDigest;
  return result;
}

/* --------------------------- APPLY --------------------------- */
export interface ApplyArgs { batch: ParsedBatch; opId: string; previewTaskId: number; }

/** T14: read the actual winner, never create or consume an approval here.
 * A single repeatable-read snapshot prevents mixing a RUNNING header with later receipts.
 * Current identity is rechecked before exposing the persisted operation.
 */
async function replayExistingOperation(admin: AuthenticatedAdmin, opId: string, command: inv.Command): Promise<ReliableResult | null> {
  return prisma.$transaction(async (tx: Tx) => {
    const user=await tx.user.findUnique({where:{id:admin.userId}});
    inv.requireAdmin(trustedIdentityOf(admin),user?userStateOf(user):null);
    const task=await tx.s1Task.findUnique({
      where:{actor_operationId:{actor:"USER:"+admin.userId,operationId:opId}},
      include:{rows:true},
    });
    if(!task)return null;
    let pc:ContractJson;
    try{pc=readContract(task);}catch{reject("LEGACY_TASK_READ_ONLY");}
    inv.replayDecision(H,{actorUserId:admin.userId,commandHash:pc.commandHash},command);
    if(task.mode!=="APPLY"||pc.command.mode!=="APPLY"||pc.rootTaskId===null||pc.attemptEpoch===null)reject("PREVIEW_STALE");
    const attempt=attemptOf(task,task.rows,pc);
    const ids=(pc.rootRows as unknown as inv.RowIdentity[]).filter(r=>pc.planBinding.selectedGroups.includes(inv.groupKey(r.groupKey))).map(r=>r.rowId);
    const {status: derivedStatus,...counts}=inv.summarize(attempt.receipts,ids);
    if(attempt.status!=="RUNNING"&&(counts.pending!==0||derivedStatus!==attempt.status))reject("LINEAGE_INVALID");
    const root=await tx.s1Task.findUnique({where:{id:pc.rootTaskId}});
    if(!root)reject("ROOT_NOT_FOUND");
    const rc=readContract(root),control=controlOf(readControl(root));
    const lineage=await loadLineage(tx,pc.rootTaskId);
    const rec=inv.reconcileLineage(identityOf(rc.planBinding),rc.rootRows as unknown as inv.RowIdentity[],control,lineage);
    const result=emptyResult("APPLY",String(task.status));
    result.taskId=attempt.id;result.attemptId=attempt.id;result.rootTaskId=pc.rootTaskId;result.epoch=pc.attemptEpoch;
    result.replayed=true;result.rows=flatRows(task.rows).sort((a,b)=>a.rowId.localeCompare(b.rowId));
    result.planDigest=pc.planDigest;result.approvalDigest=pc.approvalDigest;result.counts=counts;
    const s=rec.rootSummary;
    result.reconciliation={total:s.total,applied:s.applied,unchanged:s.unchanged,rejected:s.rejected,reviewRequired:s.reviewRequired,notExecuted:s.notExecuted};
    return result;
  },{isolationLevel:"RepeatableRead" as any});
}

/** T18: diagnose a failed claim only after its transaction exits.
 * This transaction never acquires execution authority or consumes an approval.
 */
async function recheckRemainingCompetition(admin: AuthenticatedAdmin, previewId: number, approved: ContractJson, digest: string): Promise<void> {
  const rootId=approved.planBinding.rootTaskId;
  if(rootId===null)return;
  await prisma.$transaction(async(tx:Tx)=>{
    await lockRootTask(tx,rootId);
    const state=await readRootState(tx,rootId,identityOf(approved.planBinding));
    const locked=await lockAttempt(tx,previewId);
    const fresh=await tx.s1Task.findUnique({where:{id:previewId},include:{rows:true}});
    if(!fresh)reject("PREVIEW_NOT_FOUND");
    const current=readContract(fresh);
    assertPreviewReference(fresh,current);
    const user=await lockTrustedUser(tx,admin.userId);
    inv.requireAdmin(trustedIdentityOf(admin),userStateOf(user));
    if(identityOf(state.contract.planBinding).actorUserId!==admin.userId||current.planBinding.actorUserId!==admin.userId)reject("APPROVAL_SUBJECT_MISMATCH");
    const plans=fresh.rows.map(readPlan);
    if(canonicalize(current as any)!==canonicalize(approved as any)||inv.planDigest(H,current.planBinding,current.rootRows as any,plans)!==digest)reject("PREVIEW_STALE");
    if(String(locked.status)==="CONSUMED")reject("APPROVAL_ALREADY_CONSUMED");
    if(String(locked.status)!=="AUTHORIZED")reject("APPROVAL_REQUIRED");
    inv.checkApproval(H,current.approval as any,current.approvalDigest!,current.planBinding,previewId,digest,trustedIdentityOf(admin),userStateOf(user),(await dbNow(tx)).toISOString(),S1_POLICY_VERSION);
    inv.assertRemaining(current.planBinding,state.control,state.reconciliation);
  },{isolationLevel:"Serializable" as any});
}

export async function apply(args: ApplyArgs): Promise<ReliableResult> {
  const result = emptyResult("APPLY", "FAILED");
  const admin = await authenticateTrustedAdmin();

  if (!validPreviewId(args.previewTaskId)) {result.conflict=args.previewTaskId==null?"APPROVAL_REQUIRED":"PREVIEW_NOT_FOUND";return result;}
  // 1) 先做可信认证，再构造「本次实际输入」的命令身份（不沿用旧请求字段）。
  const previewRow = await prisma.s1Task.findUnique({ where: { id: args.previewTaskId }, include: { rows: true } });
  if (!previewRow) { result.conflict = "PREVIEW_NOT_FOUND"; return result; }
  const pcontract = readContract(previewRow);
  try{assertPreviewReference(previewRow,pcontract);}catch(e){result.conflict=reasonOf(e);return result;}
  if (!pcontract.approval || !pcontract.approvalDigest) { result.conflict = "APPROVAL_REQUIRED"; return result; }
  if (pcontract.planBinding.actorUserId !== admin.userId) { result.conflict = "APPROVAL_SUBJECT_MISMATCH"; return result; }
  if (args.batch.fatal.length) { result.fatal = args.batch.fatal; result.conflict = "INPUT_INVALID"; return result; }

  const rootRows = pcontract.rootRows as unknown as inv.RowIdentity[];
  // 命令身份取自本次实际完整输入（不是历史请求字段），并逐一绑定来源行。
  const actualHash = inputHashOf(args.batch.manifest, args.batch.rows);

  let plans:PlanJson[],digest:string;
  try{plans=(previewRow.rows as any[]).map(readPlan).sort((a:PlanJson,b:PlanJson)=>a.ordinal-b.ordinal);digest=inv.planDigest(H,pcontract.planBinding,rootRows,plans);}catch{result.conflict="PREVIEW_STALE";return result;}
  if (digest !== pcontract.planDigest) { result.conflict = "PREVIEW_STALE"; return result; }
  if (pcontract.approval.planDigest !== digest) { result.conflict = "PREVIEW_STALE"; return result; }

  const command: inv.Command = {
    actorUserId: admin.userId, scope: pcontract.planBinding.scope,
    intent: pcontract.planBinding.intent, inputHash: actualHash,
    kind: pcontract.planBinding.commandKind, mode: "APPLY",
    rootTaskId: pcontract.planBinding.rootTaskId, sourceTaskId: pcontract.planBinding.sourceTaskId,
    previewTaskId: args.previewTaskId, approvalDigest: pcontract.approvalDigest,
    groupKeys: pcontract.planBinding.selectedGroups,
  };

  // 2) 同 actor+op 的真实持久命令优先回放；新命令仍须原批准消费。
  const prior=await replayExistingOperation(admin,args.opId,command);
  if(prior)return prior;

  // 新命令：必须与本次预览绑定的完整输入一致。
  if (actualHash !== pcontract.planBinding.inputHash) { result.conflict = "INPUT_MISMATCH"; return result; }
  assertSameRootRows(rootRows, rootRowsOf(args.batch.rows));

  const processId = process.pid;
  const processToken = String(process.env.KPY_S1_PROCESS_TOKEN || "") || randomBytes(32).toString("hex");
  let rootId = 0, attemptId = 0, epoch = 0;

  try {
    await prisma.$transaction(async (tx: Tx) => {
      const priorRootId = pcontract.planBinding.rootTaskId;
      let priorControl: inv.RootControl | null = null;
      let reconciliation: ReturnType<typeof inv.reconcileLineage> | null = null;
      let rootTasksRows: inv.RowIdentity[] = rootRows;

      if (priorRootId !== null) {
        await lockRootTask(tx, priorRootId);
        const state = await readRootState(tx, priorRootId, identityOf(pcontract.planBinding));
        priorControl = state.control;
        reconciliation = state.reconciliation;
        rootTasksRows = state.rootRows;
      }
      const lockedPreview = await lockAttempt(tx, args.previewTaskId);
      if(lockedPreview.status==="CONSUMED")reject("APPROVAL_ALREADY_CONSUMED");
      if(lockedPreview.status!=="AUTHORIZED")reject("APPROVAL_REQUIRED");
      const freshPreview = await tx.s1Task.findUnique({where:{id:args.previewTaskId},include:{rows:true}});
      if (!freshPreview) reject("PREVIEW_NOT_FOUND");
      const freshContract = readContract(freshPreview);
      assertPreviewReference(freshPreview,freshContract);
      const freshPlans = (freshPreview.rows as any[]).map(readPlan).sort((a:PlanJson,b:PlanJson)=>a.ordinal-b.ordinal);
      if (canonicalize(freshContract as any)!==canonicalize(pcontract as any) || canonicalize(freshPlans as any)!==canonicalize(plans as any) || inv.planDigest(H,freshContract.planBinding,freshContract.rootRows as any,freshPlans)!==digest) reject("PREVIEW_STALE");
      const user = await lockTrustedUser(tx, admin.userId);
      const nowIso = (await dbNow(tx)).toISOString();
      inv.checkApproval(
        H, freshContract.approval as any, freshContract.approvalDigest!, freshContract.planBinding, args.previewTaskId,
        digest, trustedIdentityOf(admin), userStateOf(user as any), nowIso, S1_POLICY_VERSION,
      );

      if(priorControl&&reconciliation)inv.assertRemaining(pcontract.planBinding,priorControl,reconciliation);
      const attempt = await tx.s1Task.create({
        data: {
          operationId: args.opId, actor: `USER:${admin.userId}`, scope: pcontract.planBinding.scope,
          intent: pcontract.planBinding.intent, mode: "APPLY", inputHash: pcontract.planBinding.inputHash,
          policyVersion: S1_POLICY_VERSION, status: "RUNNING",
          contractJson: {
            ...pcontract, approval: null, approvalDigest: null, command,
            commandHash: inv.commandHash(H, command), rootTaskId: priorRootId,
            parentAttemptId: priorControl?.headAttemptId ?? null, attemptEpoch: null,
            previewTaskId: args.previewTaskId,
          } as any,
        },
      });
      // 4) claimExecution 必须收到锁内回读的真实预览状态（AUTHORIZED/CONSUMED）。
      const transition = inv.claimExecution(
        pcontract.planBinding, rootTasksRows, Number(attempt.id), processId, processToken,
        priorControl, reconciliation, String(lockedPreview.status),
      );
      rootId = transition.control.rootId; attemptId = Number(attempt.id); epoch = transition.control.epoch;

      const attemptContract: ContractJson = {
        ...freshContract, command,
        commandHash: inv.commandHash(H, command), rootTaskId: rootId,
        parentAttemptId: priorControl?.headAttemptId ?? null, attemptEpoch: epoch, previewTaskId: args.previewTaskId,
      };
      await tx.s1Task.update({ where: { id: attemptId }, data: { contractJson: attemptContract as any } });

      // 预先为每个已批准行建立占位回执（PENDING_EXECUTION），禁止事后补写。
      const initial = transition.attempt.receipts;
      for (const r of initial) {
        await tx.s1TaskRow.create({
          data: {
            taskId: attemptId, rowId: r.rowId, result: r.result,
            reasonCode: r.reasonCode, targetId: null, planJson: plans.find((p) => p.rowId === r.rowId) as any,
          },
        });
      }

      if (priorRootId === null) {
        const controlJson = controlJsonOf(transition.control, {
          schemaVersion: CONTRACT_JSON_SCHEMA_VERSION, rootId, headAttemptId: attemptId, activeAttemptId: attemptId,
          epoch, fenceState: "ACTIVE", processId, processToken, consumedPreviewIds: [args.previewTaskId],
          terminalReason: null, terminationEvidenceHash: null, lastHeartbeatAt: null,
        });
        await tx.s1Task.update({ where: { id: rootId }, data: { controlJson: controlJson as any } });
      } else {
        const cur = readControl((await tx.s1Task.findUnique({ where: { id: rootId } }))!);
        await tx.s1Task.update({
          where: { id: rootId },
          data: {
            controlJson: controlJsonOf(transition.control, cur, {
              consumedPreviewIds: Array.from(new Set([...cur.consumedPreviewIds, args.previewTaskId])),
              terminalReason: null,
            }) as any,
          },
        });
      }
      const consume = await tx.s1Task.updateMany({
        where: { id: args.previewTaskId, status: "AUTHORIZED" },
        data: { status: "CONSUMED" },
      });
      if (consume.count !== 1) reject("APPROVAL_ALREADY_CONSUMED");
    }, { isolationLevel: "Serializable" as any });
  } catch (e) {
    const code = reasonOf(e);
    // The failed claim has exited its transaction. Only a real matching winner permits replay.
    if(code==="APPROVAL_ALREADY_CONSUMED"||code==="P2002"||code==="UNIQUE_CONFLICT"||retryable(e)){
      const winner=await replayExistingOperation(admin,args.opId,command);
      if(winner)return winner;
      if(retryable(e)&&pcontract.planBinding.rootTaskId!==null)await recheckRemainingCompetition(admin,args.previewTaskId,pcontract,digest);
    }
    throw e;
  }

  await observe("B5", { rootTaskId: rootId, attemptId, epoch, processToken, committed: true, groupsPlanned: plans.length });
  result.taskId = attemptId; result.rootTaskId = rootId; result.attemptId = attemptId; result.epoch = epoch;

  const byGroup = new Map<string, PlanJson[]>(); const order: string[] = [];
  for (const p of plans) { const g = inv.groupKey(p.groupKey); if (!byGroup.has(g)) { byGroup.set(g, []); order.push(g); } byGroup.get(g)!.push(p); }
  for (const list of Array.from(byGroup.values())) list.sort((a, b) => a.ordinal - b.ordinal);  // 原源行顺序执行

  const claim: inv.FenceClaim = { rootId, attemptId, epoch, processId, processToken };
  const rootIdentity = identityOf(pcontract.planBinding);
  let stopped = false; let fenceLost = false; let blockReason="FENCE_LOST"; let lastCommitted: string | null = null;

  for (let gi = 0; gi < order.length; gi += 1) {
    const g = order[gi]; const groupPlan = byGroup.get(g)!;
    if (stopped) {
      const marked = await markGroup(rootId, attemptId, epoch, claim, g, "NOT_EXECUTED", "PREVIOUS_CONTRACT_BLOCK", "NOT_EXECUTED");
      if (!marked) { fenceLost = true; break; }
      continue;
    }
    if (gi > 0 && lastCommitted) await observe("B1", { committedGroup: lastCommitted, nextGroup: g, committed: true, responseDelivered: false });

    const outcome = await runGroup({ admin, rootId, attemptId, epoch, claim, rootIdentity, rootPlanRows: rootRows, groupKey: g, groupPlan, pcontract, digest, previewTaskId: args.previewTaskId, batch: args.batch, processId, processToken, command });
    if (outcome.kind === "COMMITTED") { lastCommitted = g; await observe("B4", { group: g, committed: true, responseDelivered: false, attemptId, epoch }); continue; }
    if (outcome.kind === "FENCE_LOST" || outcome.kind === "BLOCKED") { fenceLost = true; blockReason=outcome.reason; break; }
    // FAILED：本组已明确回滚并落失败回执；是否继续由原因码决定。
    if (outcome.reason === "GROUP_INTERNAL_CONFLICT") continue;
    if (["AUTHORIZATION_REVOKED", "ROLE_NOT_ALLOWED", "AUTH_REQUIRED", "APPROVAL_EXPIRED", "APPROVAL_SUBJECT_MISMATCH", "TARGET_VERSION_CHANGED", "TARGET_CONFLICT_UNRESOLVED", "EVIDENCE_CHANGED", "EVIDENCE_SCOPE_DENIED", "PREVIEW_STALE", "POLICY_CHANGED", "INPUT_MISMATCH", "SOURCE_IDENTITY_CONFLICT", "FACT_SCOPE_NOT_CONFIRMED", "EVIDENCE_BYTES_CHANGED", "FENCE_LOST"].includes(outcome.reason)) stopped = true;
  }

  if (fenceLost) {
    result.status = "BLOCKED"; result.conflict = blockReason;
    result.rootTaskId = rootId; result.attemptId = attemptId; result.epoch = epoch;
    return result;
  }

  // 根锁内用同一次谱系读取对账并冻结（不刷新缓存、不拼接快照）。
  let finalSummary: ReturnType<typeof inv.summarize> | null = null;
  let rootSummary: ReturnType<typeof inv.reconcileLineage> | null = null;
  await prisma.$transaction(async (tx: Tx) => {
    await lockRootTask(tx, rootId);
    const rootRow = await tx.s1Task.findUnique({ where: { id: rootId } });
    const cur = readControl(rootRow);
    const control = controlOf(cur);
    if (control.epoch !== epoch || control.activeAttemptId !== attemptId) return;
    await lockAttempt(tx, attemptId);
    const lineage = await loadLineage(tx, rootId);
    const attempt = lineage.find((a) => a.id === attemptId);
    if (!attempt) reject("LINEAGE_INVALID");
    const rootRowsNow = readContract(rootRow).rootRows as unknown as inv.RowIdentity[];
    const fin = inv.finalizeAttempt(control, claim, attempt, rootRowsNow, rootIdentity, lineage);
    await tx.s1Task.update({ where: { id: attemptId }, data: { status: fin.attempt.status, completedAt: new Date() } });
    await tx.s1Task.update({
      where: { id: rootId },
      data: {
        controlJson: controlJsonOf(fin.control, cur, {
          terminalReason: fin.control.fenceState === "TERMINATED" ? "ROOT_COMPLETED" : null,
        }) as any,
      },
    });
    finalSummary = fin.attemptSummary;
    rootSummary = inv.reconcileLineage(rootIdentity, rootRowsNow, fin.control,
      lineage.map((a) => (a.id === attemptId ? fin.attempt : a)));
  }, { isolationLevel: "Serializable" as any });

  if (!finalSummary) { result.status = "BLOCKED"; result.conflict = "FENCE_LOST"; return result; }
  const persisted = await prisma.s1TaskRow.findMany({ where: { taskId: attemptId } });
  const rowsOut = flatRows(persisted).sort((a, b) => a.rowId.localeCompare(b.rowId));
  result.status = (finalSummary as any).status;
  result.counts = finalSummary as any;
  result.rows = rowsOut;
  result.planDigest = digest; result.approvalDigest = pcontract.approvalDigest;
  const rs: any = rootSummary;
  result.reconciliation = {
    total: rs.rootSummary.total, applied: rs.rootSummary.applied, unchanged: rs.rootSummary.unchanged,
    rejected: rs.rootSummary.rejected, reviewRequired: rs.rootSummary.reviewRequired,
    notExecuted: rs.rootSummary.notExecuted,
  };
  return result;
}

/**
 * 单组执行：根→尝试→User→证据→品牌/型号/目标→现存行锁，锁内再读依赖与批准。
 * 明确失败回滚后写失败回执；未知提交结果先以独立读事务确认，不盲目记 FAILED。
 */
async function runGroup(args: {
  admin: AuthenticatedAdmin; rootId: number; attemptId: number; epoch: number; claim: inv.FenceClaim;
  rootIdentity: inv.RootIdentity; rootPlanRows: inv.RowIdentity[]; groupKey: string; groupPlan: PlanJson[];
  pcontract: ContractJson; digest: string; previewTaskId: number; batch: ParsedBatch;
  processId: number; processToken: string; command: inv.Command;
}): Promise<{ kind: "COMMITTED" | "FAILED" | "FENCE_LOST" | "BLOCKED"; reason: string }> {
  const ids = args.groupPlan.map((p) => p.rowId);
  let lastReason = "INTERNAL_ERROR";
  for (let attemptNo = 0; attemptNo <= 2; attemptNo += 1) {
    try {
      await prisma.$transaction(async (tx: Tx) => {
        await lockRootTask(tx, args.rootId);
        const rootRow = await tx.s1Task.findUnique({ where: { id: args.rootId }, include: { rows: true } });
        const rootContract = readContract(rootRow);
        const controlJsonNow = readControl(rootRow);
        const control = controlOf(controlJsonNow);
        const claim: inv.FenceClaim = {
          rootId: args.rootId, attemptId: args.attemptId, epoch: args.epoch,
          processId: args.processId, processToken: args.processToken,
        };
        inv.assertFence(control, claim, "RUNNING");

        const lockedAttempt = await lockAttempt(tx, args.attemptId);
        if (String(lockedAttempt.status) !== "RUNNING") reject("FENCE_LOST");

        const lockedPreview = await lockAttempt(tx, args.previewTaskId);
        if (String(lockedPreview.status)!=="CONSUMED" || !controlJsonNow.consumedPreviewIds.includes(args.previewTaskId)) reject("APPROVAL_REQUIRED");
        const freshPreview=await tx.s1Task.findUnique({where:{id:args.previewTaskId},include:{rows:true}});
        if(!freshPreview)reject("PREVIEW_NOT_FOUND");
        const freshContract=readContract(freshPreview);
        assertPreviewReference(freshPreview,freshContract);
        const freshPlans=(freshPreview.rows as any[]).map(readPlan).sort((a:PlanJson,b:PlanJson)=>a.ordinal-b.ordinal);
        const currentDigest=inv.planDigest(H,freshContract.planBinding,freshContract.rootRows as any,freshPlans);
        if(canonicalize(freshContract as any)!==canonicalize(args.pcontract as any)||currentDigest!==args.digest)reject("PREVIEW_STALE");
        const actualAttempt=await tx.s1Task.findUnique({where:{id:args.attemptId},include:{rows:true}});
        const ac=readContract(actualAttempt);
        const actualPlans=(actualAttempt.rows as any[]).map(readPlan).sort((a:PlanJson,b:PlanJson)=>a.ordinal-b.ordinal);
        if(ac.commandHash!==inv.commandHash(H,args.command)||ac.rootTaskId!==args.rootId||ac.attemptEpoch!==args.epoch||ac.previewTaskId!==args.previewTaskId||ac.approvalDigest!==freshContract.approvalDigest||inv.planDigest(H,ac.planBinding,ac.rootRows as any,actualPlans)!==currentDigest||canonicalize(actualPlans as any)!==canonicalize(freshPlans as any)) reject("PREVIEW_STALE");
        const groupPlan=actualPlans.filter((p:PlanJson)=>inv.groupKey(p.groupKey)===args.groupKey);
        if(canonicalize(groupPlan as any)!==canonicalize(args.groupPlan as any))reject("PREVIEW_STALE");
        const user = await lockTrustedUser(tx, args.admin.userId);
        const state = userStateOf(user as any);

        // 输入与批准计划绑定（纯内存校验，不读依赖）。
        for (const p of groupPlan) {
          const src = args.batch.rows.find((x) => x.row_id === p.rowId);
          if (!src) reject("INPUT_MISMATCH");
          if (sha256Text(canonicalize(src as any)) !== p.sourceRowHash) reject("PREVIEW_STALE");
        }
        // 统一锁序：证据→品牌→型号→目标→事实 advisory，随后现存目标行真实行锁。
        const phases = buildGroupLockPhases({
          evidence: groupPlan.flatMap(p=>args.batch.rows.find(r=>r.row_id===p.rowId)!.evidence||[]).map(e=>({evidenceId:e.evidence_id,version:e.version,contentSha256:e.content_sha256})),
          brands: groupPlan.map((p) => ({ brandId: payloadOf(p).brandId, brandName: payloadOf(p).brandName })),
          models: groupPlan.flatMap((p) => payloadOf(p).modelKeys),
          targets: groupPlan.flatMap((p:PlanJson) => {
            const src=args.batch.rows.find(x=>x.row_id===p.rowId)!;
            const raw=String(src.raw_number||"").trim();
            return [raw,raw?normalizePartNumber(raw):""].filter(Boolean).map(normalizedNumber=>({normalizedNumber,brandId:null,modelKey:null}));
          }),
          facts: groupPlan.map(p=>({factId:"DECL:"+payloadOf(p).declarationKey,version:1})).concat(groupPlan.flatMap((p) => payloadOf(p).factVersionSet.map((f) => {
            const [id, ver] = f.split("@"); return { factId: id, version: Number((ver || "1").split(":")[0]) || 1 };
          }))),
        });
        await acquireGroupAdvisoryLocks(tx, phases);
        const targetIds = groupPlan
          .map((p) => Number((payloadOf(p).targetIdentity || "").replace(/^PN:/, "")))
          .filter((n) => Number.isSafeInteger(n) && n > 0);
        const snaps=groupPlan.map(p=>payloadOf(p).dependencies as any);
        const lockedTargets=[...new Set([...targetIds,...snaps.flatMap(x=>x.target.candidates.map((c:any)=>c.id))])].sort((a,b)=>a-b);
        await lockKnowledgeRows(tx,{brands:snaps.flatMap(x=>x.brand?[x.brand.id]:[]),models:snaps.flatMap(x=>[...x.models.map((m:any)=>m.id),...x.target.candidates.flatMap((c:any)=>c.relations.map((r:any)=>r.equipmentModelId))]),targets:lockedTargets,relations:snaps.flatMap(x=>x.target.candidates.flatMap((c:any)=>c.relations.map((r:any)=>r.id))),facts:snaps.flatMap(x=>x.facts.map((f:any)=>f.id))});

        // 锁内采集真实依赖快照（禁止先读后锁）。
        const depsByRow = new Map<string, any>();
        for (const p of groupPlan) {
          const pay = payloadOf(p);
          const src = args.batch.rows.find((x) => x.row_id === p.rowId)!;
          const deps = await collectRowDependencies(src, {
            rowId: p.rowId,
            groupId: p.groupKey.kind === "explicit" ? p.groupKey.id : null,
            rowClass: pay.rowClass as any, reasonCode: pay.reasonCode, targetId: pay.targetIdentity?.startsWith("PN:") ? Number(pay.targetIdentity.slice(3)) : null,
            brandId: pay.brandId, equipmentModelId: null,
            normalizedNumber: src.raw_number ? normalizePartNumber(src.raw_number) : null,
            groupBlocked: false, targetFingerprint: pay.targetFingerprint,
          }, freshContract.planBinding.policyVersion, args.batch.manifest!, tx);
          depsByRow.set(p.rowId, deps);
        }

        // 锁等待后重新取数据库 UTC 时钟并完整复核批准（User 会话版本/期限/policy）。
        const nowIso = (await dbNow(tx)).toISOString();
        inv.checkApproval(
          H, freshContract.approval as any, freshContract.approvalDigest!, freshContract.planBinding,
          args.previewTaskId, currentDigest, trustedIdentityOf(args.admin), state, nowIso, S1_POLICY_VERSION,
        );

        // 真实依赖快照与精确证据状态：全部来自锁内数据库读取。
        for (const p of groupPlan) {
          const pay = payloadOf(p);
          const deps = depsByRow.get(p.rowId)!;
          if(pay.rowClass!=="NEW"&&pay.rowClass!=="UNCHANGED")reject(pay.reasonCode||"GROUP_BLOCKED");
          const source=args.batch.rows.find(x=>x.row_id===p.rowId)!;
          const refs=source.evidence||[];
          const snap=deps.snapshot as any;
          assertSourceDeclaration(snap.declarations,p.sourceRowHash,args.batch.manifest!.content_sha256,pay.targetIdentity?.startsWith("PN:")?Number(pay.targetIdentity.slice(3)):null);
          const approvedIntents=pay.factPlan as unknown as FactIntent[];
          // F1: both scopes read the SAME locked-in registry state. Unregistered,
          // hash-mismatched, revoked or out-of-scope evidence is rejected here;
          // there is no REAL-only bypass and no positional fallback.
          const actual=[];
          for(const e of refs){
            const observed=await evidenceStateOf(e.evidence_id,e.version,e.content_sha256,tx);
            if(observed?.status==="VALID"&&observed.active)await currentFrozenEvidence(tx,e);
            actual.push(observed);
          }
          const bindings:FactBinding[] = pay.scope==="S1_REAL"
            ? bindRealFactEvidence(approvedIntents,refs,pay.evidenceStates as any,actual,pay.brandName,pay.scope)
            : bindFactEvidence(approvedIntents,refs,pay.evidenceStates as any,actual,pay.brandName,pay.scope);
          for(const e of refs)frozenEvidence({evidenceId:e.evidence_id,version:e.version,contentSha256:e.content_sha256},null);
          deps.factBindings=bindings;
          inv.assertDependencies(H,p.snapshotHash,deps.snapshot);
          if(pay.targetFieldsHash!==null&&deps.payload.targetFieldsHash!==pay.targetFieldsHash)reject("TARGET_VERSION_CHANGED");
          if(canonicalize(approvedIntents as any)!==canonicalize(snap.factPlan as any))reject("PREVIEW_STALE");
        }

        await observe("B2", {
          group: args.groupKey, locksAcquired: true, rechecked: true, committed: false,
          backendPid: (await tx.$queryRaw`SELECT pg_backend_pid() AS pid` as any[])[0]?.pid ?? null,
          lockedTargets,
        });

        const lineage = await loadLineage(tx, args.rootId);
        const attempt = lineage.find((a) => a.id === args.attemptId);
        if (!attempt) reject("LINEAGE_INVALID");
        if (attempt.status !== "RUNNING") reject("FENCE_LOST");

        const outcomes: inv.Receipt[] = [];
        for (let pi = 0; pi < groupPlan.length; pi += 1) {
          const p = groupPlan[pi];
          const outcome = await executeRow({ tx, plan: p, deps: depsByRow.get(p.rowId)!, batch: args.batch, admin: args.admin, priorOutcomes: outcomes });
          outcomes.push(outcome);
          const upd = await tx.s1TaskRow.updateMany({
            where: { taskId: args.attemptId, rowId: p.rowId, result: "PENDING_EXECUTION" },
            data: { result: outcome.result, reasonCode: outcome.reasonCode, targetId: outcome.targetId, completedAt: new Date() },
          });
          if (upd.count !== 1) reject("RECEIPT_SET_MISMATCH");
          if (pi === 0) {
            await observe("B3", {
              group: args.groupKey, firstRow: p.rowId, businessWritten: true,
              receiptTentative: true, committed: false,
            });
          }
        }
        // 全组成功回执在同一事务内校验（组原子性），失败抛错即整体回滚。
        inv.recordSuccess(control, claim, attempt, args.rootPlanRows, args.groupKey, outcomes);
      }, { isolationLevel: "Serializable" as any });
      return { kind: "COMMITTED", reason: "" };
    } catch (e) {
      lastReason = reasonOf(e);
      // 未知提交结果：先确认该组回执是否已真实提交，再决定重试或记失败。
      const confirmed = await probeGroupCommitted(args.rootId,args.attemptId,args.claim,args.groupPlan,args.batch);
      if (confirmed==="COMMITTED") return {kind:"COMMITTED",reason:""};
      if (confirmed!=="ROLLED_BACK") return {kind:"BLOCKED",reason:"UNKNOWN_COMMIT"};
      // Classification is relevant only after confirmed rollback. Never retry a proven internal conflict or an unproven uniqueness origin.
      if (lastReason !== "GROUP_INTERNAL_CONFLICT" && unresolvedUniqueConflict(e)) lastReason = "TARGET_CONFLICT_UNRESOLVED";
      if (lastReason !== "GROUP_INTERNAL_CONFLICT" && lastReason !== "TARGET_CONFLICT_UNRESOLVED" && retryable(e) && attemptNo < 2) continue;
      const marked = await markGroup(args.rootId, args.attemptId, args.epoch, args.claim, args.groupKey, "FAILED", lastReason, lastReason === "FENCE_LOST" ? "NOT_EXECUTED" : "FAILED");
      if (lastReason === "FENCE_LOST") return { kind: "FENCE_LOST", reason: lastReason };
      if (!marked) return { kind: "FENCE_LOST", reason: "FENCE_LOST" };
      return { kind: "FAILED", reason: lastReason };
    }
  }
  return { kind: "FAILED", reason: lastReason };
}

/** 真实业务写入（与冻结 FIX-02 原写入字段集合一致），不产生计划外副作用。 */
async function executeRow(args: {
  tx: Tx; plan: PlanJson; deps: any; batch: ParsedBatch; admin: AuthenticatedAdmin;
  priorOutcomes: readonly inv.Receipt[];
}): Promise<inv.Receipt> {
  const { tx, plan: p, batch, admin } = args;
  const pay = payloadOf(p);
  const src = batch.rows.find((x) => x.row_id === p.rowId);
  if (!src) reject("INPUT_MISMATCH");
  if (pay.rowClass === "UNCHANGED") {
    const targetId = Number((pay.targetIdentity || "").replace(/^PN:/, ""));
    if (!Number.isSafeInteger(targetId) || targetId <= 0) reject("TARGET_VERSION_CHANGED");
    // R02-FIX01-R1 / 第 1 项（存量件号兼容）：预检已判定"同号同品牌但无 active 事实"时
    // 带着该原因码进入计划（原因码已进 previewDigest 与批准计划），此处才允许在锁内
    // 以已批准事实意图 + 已注册证据补写事实；保留原记录 ID，不新建/不删除/不改字段。
    const adopt = pay.reasonCode === "EXISTING_NUMBER_SAME_BRAND_NO_FACT";
    const bindings = (args.deps?.factBindings as FactBinding[]) || [];
    if (!adopt) {
      // 目标行已加锁并完成字段快照复核，此处按原语义返回 UNCHANGED。
      return { rowId: p.rowId, result: "UNCHANGED", reasonCode: pay.reasonCode, targetId };
    }
    if (!bindings.length) reject("FACT_SCOPE_NOT_CONFIRMED");
    const target = await tx.partNumber.findUnique({
      where: { id: targetId },
      select: { id: true, number: true, brandId: true, verificationStatus: true, publishStatus: true },
    });
    if (!target) reject("TARGET_VERSION_CHANGED");
    if (String(target.number).trim().toUpperCase() !== String(src.raw_number).trim().toUpperCase()) reject("TARGET_VERSION_CHANGED");
    if (pay.brandId !== null && target.brandId !== pay.brandId) reject("TARGET_VERSION_CHANGED");
    // 只对"已经人工审核通过"的存量记录补事实；未审核记录不得借本路径取得事实/投影。
    if (String(target.verificationStatus) !== "VERIFIED" || String(target.publishStatus) !== "READY") {
      reject("ADOPT_TARGET_NOT_APPROVED");
    }
    // 幂等：锁内再看一次 active 事实，已有则退回原 UNCHANGED 语义，绝不重复写。
    const already = await tx.s1FactVersion.count({
      where: { subjectType: "PART_NUMBER", subjectRef: String(targetId), active: true },
    });
    if (already > 0) return { rowId: p.rowId, result: "UNCHANGED", reasonCode: "EXISTING_NUMBER_SAME_BRAND", targetId };
    for (const f of bindings) {
      const factId = newFactId(String(targetId), f.type, pay.scope, pay.sourceId, pay.sourceVersion, p.rowId);
      await tx.s1FactVersion.create({ data: {
        factId, version: 1, subjectType: "PART_NUMBER", subjectRef: String(targetId), brandId: pay.brandId, factType: f.type,
        valueJson: { ...(f.value as any), source_id: pay.sourceId, source_version: pay.sourceVersion, row_id: p.rowId },
        scope: pay.scope, evidenceRefs: f.refs as any, autoCheckStatus: "PASS", batchConfirmStatus: "CONFIRMED", exceptionReviewStatus: "NOT_REQUIRED", factVerificationStatus: "VERIFIED_TO_SCOPE", publicEligibilityStatus: "NOT_ELIGIBLE",
        actor: "USER:" + admin.userId, confirmedAt: await dbNow(tx), active: true,
        dependenciesJson: { declarationKey: pay.declarationKey, source_id: pay.sourceId, source_version: pay.sourceVersion, row_id: p.rowId, sourceRowHash: pay.sourceRowHash, sourceContentSha256: batch.manifest!.content_sha256, sourceLocatorHash: pay.sourceLocatorHash, brand: pay.brandName, models: f.models, factType: f.type, scope: pay.scope } as any,
      } });
    }
    return { rowId: p.rowId, result: "APPLIED", reasonCode: "ADOPTED_EXISTING_TARGET", targetId };
  }
  if (pay.rowClass !== "NEW") reject(pay.reasonCode || "GROUP_BLOCKED");

  const bindings=args.deps.factBindings as FactBinding[];
  if(!bindings?.length)reject("FACT_SCOPE_NOT_CONFIRMED");
  const brand = pay.brandId !== null ? await tx.brand.findUnique({ where: { id: pay.brandId }, select: { id: true, name: true } }) : null;
  const number = String(src.raw_number).trim();
  const clash = await tx.partNumber.findFirst({ where: { number: { equals: number, mode: "insensitive" } }, select: { id: true } });
  if (clash) reject(newTargetConflictReason(clash.id, args.priorOutcomes));
  const slugBase = number.toLowerCase().replace(/[^a-z0-9]+/g, "-") || `pn-${sha256Text(number).slice(0, 8)}`;
  let slug = slugBase;
  for (let i = 2; i < 50; i += 1) { const exists = await tx.partNumber.findUnique({ where: { slug }, select: { id: true } }); if (!exists) break; slug = `${slugBase}-${i}`; }

  const isReal = pay.scope === "S1_REAL";
  const meta = isReal ? ((src as any).real_meta || {}) : {};
  const marker = isReal ? "REAL-S1-CLEAN-START-01" : "SYNTHETIC-S1-01";
  const created = await tx.partNumber.create({
    data: {
      number, slug,
      name: String(src.name_cn || src.raw_name || (isReal ? "UNNAMED-REAL-PN" : "SYNTHETIC-PN")).trim(),
      nameEn: src.name_en ? String(src.name_en).trim() : null,
      category: meta.category || (isReal ? "其他" : "SYNTHETIC-CATEGORY"), brandId: pay.brandId,
      normalizedPartNumber: pay.targetIdentity?.replace(/^NUMBER:/, "") || normalizePartNumber(number),
      oemStatus: meta.oemStatus || "AFTERMARKET", numberOwnerType: meta.numberOwnerType || "UNCONFIRMED",
      // F1: input real_meta can never grant approval. Every reliable-task record
      // (REAL and SYNTHETIC) starts UNVERIFIED / HOLD; a separate authorised
      // administrative review is the only way to change these fields.
      verificationStatus: "UNVERIFIED",
      publishStatus: "HOLD", modelEvidence: meta.modelEvidence || (isReal ? "EXPLICIT" : "NOT_EXPLICIT"),
      confidence: meta.confidence || "MEDIUM",
      evidenceSummary: meta.evidenceSummary || marker,
      sourceFiles: meta.sourceFiles || JSON.stringify([marker, ...(src.evidence || []).map((e) => e.evidence_id)]),
    },
    select: { id: true },
  });
  for (const rel of src.relations || []) {
    if (!rel.model) continue;
    const eq = await tx.equipment.findFirst({ where: { model: rel.model, status: "ACTIVE", brandId:pay.brandId }, select: { id: true } });
    if (!eq) reject("UNKNOWN_MODEL_IN_TX");
    await tx.partNumberEquipment.create({
      data: {
        partNumberId: created.id, equipmentModelId: eq.id, evidenceStatus: "EXPLICIT",
        verificationStatus: isReal ? "UNVERIFIED" : "VERIFIED", evidenceSummary: marker,
        sourceReference: JSON.stringify(src.source_locator || {}),
      },
    });
  }
  for(const f of bindings){
    const factId=newFactId(String(created.id),f.type,pay.scope,pay.sourceId,pay.sourceVersion,p.rowId);
    await tx.s1FactVersion.create({data:{
      factId,version:1,subjectType:"PART_NUMBER",subjectRef:String(created.id),brandId:pay.brandId,factType:f.type,
      valueJson:{...(f.value as any),source_id:pay.sourceId,source_version:pay.sourceVersion,row_id:p.rowId},
      scope:pay.scope,evidenceRefs:f.refs as any,autoCheckStatus:"PASS",batchConfirmStatus:"CONFIRMED",exceptionReviewStatus:"NOT_REQUIRED",factVerificationStatus:"VERIFIED_TO_SCOPE",publicEligibilityStatus:"NOT_ELIGIBLE",
      actor:"USER:"+admin.userId,confirmedAt:await dbNow(tx),active:true,
      dependenciesJson:{declarationKey:pay.declarationKey,source_id:pay.sourceId,source_version:pay.sourceVersion,row_id:p.rowId,sourceRowHash:p.sourceRowHash,sourceContentSha256:batch.manifest!.content_sha256,sourceLocatorHash:pay.sourceLocatorHash,brand:pay.brandName,models:f.models,factType:f.type,scope:pay.scope} as any
    }});
  }
  return { rowId: p.rowId, result: "APPLIED", reasonCode: null, targetId: created.id };
}

/** 未知提交结果：独立读事务核对本组回执是否已全部终态（与业务写入同事务）。 */
async function probeGroupCommitted(rootId:number,attemptId:number,claim:inv.FenceClaim,plans:PlanJson[],batch:ParsedBatch):Promise<"COMMITTED"|"ROLLED_BACK"|"UNKNOWN"> {
  try {
    return await prisma.$transaction(async(tx:Tx)=>{
      await lockRootTask(tx,rootId);
      const root=await tx.s1Task.findUnique({where:{id:rootId}});
      inv.assertFence(controlOf(readControl(root)),claim,"RUNNING");
      const a=await lockAttempt(tx,attemptId);if(a.status!=="RUNNING")return "UNKNOWN";
      const rows=await tx.s1TaskRow.findMany({where:{taskId:attemptId,rowId:{in:plans.map(p=>p.rowId)}}});
      const observations=[];
      for(const r of rows){
        const p=plans.find(p=>p.rowId===r.rowId),source=batch.rows.find(x=>x.row_id===r.rowId);
        let targetValid=false;
        if(p&&source&&(r.result==="APPLIED"||r.result==="UNCHANGED")&&r.targetId!=null){
          const pn=await tx.partNumber.findUnique({where:{id:r.targetId},select:{id:true,number:true,brandId:true,normalizedPartNumber:true}});
          const pay=payloadOf(p);
          targetValid=!!pn&&pn.number.toUpperCase()===String(source.raw_number).trim().toUpperCase()&&pn.brandId===pay.brandId&&pn.normalizedPartNumber===normalizePartNumber(String(source.raw_number))&&(r.result!=="UNCHANGED"||pay.targetIdentity==="PN:"+pn.id);
          if(targetValid&&r.result==="APPLIED"){
            const intents=pay.factPlan as unknown as FactIntent[];
            const bindings=bindFactEvidence(intents,source.evidence||[],pay.evidenceStates as any,pay.evidenceStates as any,pay.brandName,pay.scope);
            const facts=await tx.s1FactVersion.findMany({where:{subjectType:"PART_NUMBER",subjectRef:String(pn.id),version:1}});
            const matching=facts.filter((f:any)=>f.dependenciesJson?.declarationKey===pay.declarationKey);
            const okFacts=matching.length===bindings.length&&bindings.every(b=>matching.some((f:any)=>f.factId===newFactId(String(pn.id),b.type,pay.scope,pay.sourceId,pay.sourceVersion,p.rowId)&&canonicalize(f.valueJson as any)===canonicalize({...(b.value as any),source_id:pay.sourceId,source_version:pay.sourceVersion,row_id:p.rowId})&&canonicalize(f.evidenceRefs as any)===canonicalize(b.refs as any)));
            const relations=await tx.partNumberEquipment.findMany({where:{partNumberId:pn.id},include:{equipmentModel:true}});
            const expected=(source.relations||[]).map(x=>x.model).filter(Boolean).sort();
            const actual=relations.map((x:any)=>x.equipmentModel.model).sort();
            targetValid=okFacts&&canonicalize(expected as any)===canonicalize(actual as any);
          }
        }
        observations.push({rowId:String(r.rowId),result:String(r.result),targetValid});
      }
      return classifyReceipts(plans.map(p=>p.rowId),observations);
    },{isolationLevel:"Serializable" as any});
  } catch {return "UNKNOWN";}
}

/** 失败/未执行记账：持根+尝试锁、复核完整 fence/RUNNING；失权返回 false（不写回执），其他错误不吞。 */
async function markGroup(
  rootId: number, attemptId: number, epoch: number, claim: inv.FenceClaim,
  groupKey: string, result: string, reason: string, kind: "FAILED" | "NOT_EXECUTED",
): Promise<boolean> {
  const groupRowIds = await groupRowIdsOf(rootId, attemptId, groupKey);
  if (!groupRowIds.length) reject("LINEAGE_INVALID");
  try {
    return await prisma.$transaction(async (tx: Tx) => {
      await lockRootTask(tx, rootId);
      const rootRow = await tx.s1Task.findUnique({ where: { id: rootId } });
      const control = controlOf(readControl(rootRow));
      inv.assertFence(control, claim, "RUNNING");
      const lockedAttempt = await lockAttempt(tx, attemptId);
      if (String(lockedAttempt.status) !== "RUNNING") return false;
      const lineage = await loadLineage(tx, rootId);
      const attempt = lineage.find((a) => a.id === attemptId);
      if (!attempt) return false;
      const rootRowsNow = readContract(rootRow).rootRows as unknown as inv.RowIdentity[];
      inv.recordFailure(control, claim, attempt, rootRowsNow, groupKey, reason, kind);
      const upd = await tx.s1TaskRow.updateMany({
        where: { taskId: attemptId, rowId: { in: groupRowIds }, result: "PENDING_EXECUTION" },
        data: { result, reasonCode: reason, targetId: null, completedAt: new Date() },
      });
      if (upd.count !== groupRowIds.length) reject("RECEIPT_SET_MISMATCH");
      return true;
    }, { isolationLevel: "Serializable" as any });
  } catch (e) {
    const code = reasonOf(e);
    if (["FENCE_LOST", "ROOT_NOT_FOUND", "ATTEMPT_NOT_FOUND", "PENDING_RECEIPTS_REMAIN"].includes(code)) return false;
    throw e;
  }
}

async function groupRowIdsOf(rootId: number, attemptId: number, groupKey: string): Promise<string[]> {
  const rows = await prisma.s1TaskRow.findMany({ where: { taskId: attemptId }, select: { rowId: true, planJson: true } });
  const out: string[] = [];
  for (const r of rows as any[]) {
    try { if (inv.groupKey(parsePlanJson(r.planJson).groupKey) === groupKey) out.push(String(r.rowId)); }
    catch { /* 校验失败由上层拒绝 */ }
  }
  return out.sort();
}

/* --------------------------- STATUS --------------------------- */
export async function status(opId: string): Promise<ReliableResult> {
  const result = emptyResult("STATUS", "NOT_FOUND");
  const admin = await authenticateTrustedAdmin();
  const task = await prisma.s1Task.findUnique({
    where: { actor_operationId: { actor: `USER:${admin.userId}`, operationId: opId } }, include: { rows: true },
  });
  if (!task) return result;
  let contract: ContractJson;
  try { contract = readContract(task); } catch { result.status = "LEGACY_READ_ONLY"; result.taskId = Number(task.id); return result; }
  const rootId = Number(contract.rootTaskId ?? task.id);
  const rootRow = await prisma.s1Task.findUnique({ where: { id: rootId } });
  if (rootRow?.controlJson) {
    const rootContract = readContract(rootRow);
    const rootRows = rootContract.rootRows as unknown as inv.RowIdentity[];
    const control = controlOf(readControl(rootRow));
    const lineage = await loadLineage(prisma, rootId);
    const rec = inv.reconcileLineage(identityOf(rootContract.planBinding), rootRows, control, lineage);
    result.reconciliation = {
      total: rec.rootSummary.total, applied: rec.rootSummary.applied, unchanged: rec.rootSummary.unchanged,
      rejected: rec.rootSummary.rejected, reviewRequired: rec.rootSummary.reviewRequired,
      notExecuted: rec.rootSummary.notExecuted,
    };
    result.epoch = control.epoch;
  }
  result.status = String(task.status); result.taskId = Number(task.id); result.rootTaskId = rootId;
  result.rows = flatRows(task.rows);
  result.planDigest = contract.planDigest; result.approvalDigest = contract.approvalDigest;
  return result;
}

/* --------------------------- RECOVER --------------------------- */
interface SupervisorCreation { spawnId: string; pidHost: number | null; pidInner: number; pidNamespace:string;startTicks:string;processToken: string; startedAt: string; argvHash: string; }
interface SupervisorAttestation extends SupervisorCreation {
  observer: string; abnormalExit: boolean; pidAbsent: boolean; barrierVerified: boolean;
  exitCode: number | null; signal: string | null; waitStatus: string | null;
  creationHash: string; evidenceHash: string; rootId:number;attemptId:number;epoch:number;committedGroup:string;dbBindingSha256:string;
}

function readRootOwnedJson(dir: string, file: string): { path: string; body: any; sha: string } {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  if(dir!=="/work/attest"||!/^(?:T19|AD)-[0-9]{8,20}-[0-9]{1,9}(?:\.creation|\.db-binding)?\.json$/.test(file))reject("TERMINATION_EVIDENCE_UNTRUSTED");
  for(const d of ["/","/work",dir])rootOwnedPath(d,true);
  const p=path.posix.join(dir,file);rootOwnedPath(p,false);
  const raw = fs.readFileSync(p, "utf8");
  return { path: p, body: JSON.parse(raw), sha: sha256Text(raw) };
}

/**
 * RECOVER：只接受可信监督器（root 属主目录、自身创建/终止记录、与 DB 栅栏绑定）的证明。
 * 普通调用者无法构造：文件属主与内容哈希由监督器产生，身份字段来自 DB control 行。
 */
export async function recover(rootId: number, terminationEvidencePath: string): Promise<ReliableResult> {
  const result = emptyResult("RECOVER", "BLOCKED");
  const admin = await authenticateTrustedAdmin();
  const dir = process.env.KPY_S1_SUPERVISOR_ATTEST_DIR;
  if (dir!=="/work/attest") { result.conflict = "TERMINATION_EVIDENCE_UNTRUSTED"; return result; }

  let attest: SupervisorAttestation;
  let verifiedBinding:any;
  try {
    const path = require("node:path") as typeof import("node:path");
    if(terminationEvidencePath!==path.posix.join(dir,path.posix.basename(terminationEvidencePath)))reject("TERMINATION_EVIDENCE_UNTRUSTED");
    const f = readRootOwnedJson(String(dir), path.posix.basename(terminationEvidencePath));
    attest = f.body as SupervisorAttestation;
    const creation = readRootOwnedJson(String(dir), `${String(attest.spawnId)}.creation.json`);
    const creationBody = creation.body as SupervisorCreation;
    const binding=readRootOwnedJson(dir,`${attest.spawnId}.db-binding.json`).body;
    verifiedBinding=binding.before;
    const fs=require("node:fs") as typeof import("node:fs");
    assertSupervisorProof(attest,creationBody,binding,fs.readlinkSync("/proc/self/ns/pid"),x=>sha256Text(canonicalize(x)));
    if(attest.rootId!==rootId)reject("TERMINATION_EVIDENCE_MISMATCH");
    if (creationBody.spawnId !== attest.spawnId || creationBody.pidHost !== attest.pidHost ||
        creationBody.pidInner !== attest.pidInner || creationBody.processToken !== attest.processToken) {
      result.conflict = "TERMINATION_EVIDENCE_UNTRUSTED"; return result;
    }
    if (sha256Text(canonicalize(creationBody as any)) !== attest.creationHash) {
      result.conflict = "TERMINATION_EVIDENCE_UNTRUSTED"; return result;
    }
    if (attest.observer !== "KPY-S1-RUNNER:WAITPID" || attest.abnormalExit !== true || attest.pidAbsent !== true ||
        attest.barrierVerified !== true || !Number.isSafeInteger(attest.pidInner) ||
        !/^[0-9a-f]{64}$/.test(String(attest.processToken))) {
      result.conflict = "TERMINATION_EVIDENCE_UNTRUSTED"; return result;
    }
  } catch {
    result.conflict = "TERMINATION_EVIDENCE_UNTRUSTED"; return result;
  }

  const proofOut: { value?: inv.VerifiedTermination } = {};
  try {
    await prisma.$transaction(async (tx: Tx) => {
      await lockRootTask(tx, rootId);
      const rootRow = await tx.s1Task.findUnique({ where: { id: rootId } });
      const cur = readControl(rootRow);
      const control = controlOf(cur);
      // 正常 RUNNING 且无活动执行体 → 不是可恢复对象；活动执行体必须与证明精确绑定。
      if (control.fenceState !== "ACTIVE" || control.activeAttemptId === null) reject("ROOT_NOT_RECOVERABLE");
      if (control.processId !== attest.pidInner || control.processToken !== attest.processToken) {
        reject("TERMINATION_EVIDENCE_MISMATCH");
      }
      const rootContract = readContract(rootRow);
      const rootRowsNow = rootContract.rootRows as unknown as inv.RowIdentity[];
      const identity = identityOf(rootContract.planBinding);
      if(identity.actorUserId!==admin.userId||attest.rootId!==rootId||attest.attemptId!==control.activeAttemptId||attest.epoch!==control.epoch)reject("TERMINATION_EVIDENCE_MISMATCH");
      await lockAttempt(tx,control.activeAttemptId);
      const user=await lockTrustedUser(tx,admin.userId);inv.requireAdmin(trustedIdentityOf(admin),userStateOf(user));
      const lineage = await loadLineage(tx, rootId);
      const attempt = lineage.find((a) => a.id === control.activeAttemptId);
      if (!attempt) reject("LINEAGE_INVALID");
      const groupIds=rootRowsNow.filter(r=>inv.groupKey(r.groupKey)===attest.committedGroup).map(r=>r.rowId);
      const attRows=verifiedBinding.rows as any[];
      if(!groupIds.length||attRows.length!==groupIds.length||!attRows.every(r=>groupIds.includes(r.rowId)))reject("TERMINATION_EVIDENCE_MISMATCH");
      for(const r of attRows){const actual=attempt.receipts.find(x=>x.rowId===r.rowId);if(!actual||actual.result!==r.result||actual.targetId!==r.targetId||!(await tx.partNumber.findUnique({where:{id:r.targetId},select:{id:true}})))reject("TERMINATION_EVIDENCE_MISMATCH");}
      const proof: inv.VerifiedTermination = {
        rootId: attest.rootId, attemptId: attest.attemptId, epoch: attest.epoch,
        processId: attest.pidInner, processToken: attest.processToken,
        abnormalExit: true, evidenceHash: attest.evidenceHash,
      };
      proofOut.value = proof;
      const rec = inv.recoverAttempt(control, attempt, proof, rootRowsNow, identity, lineage);
      await tx.s1Task.update({ where: { id: attempt.id }, data: { status: rec.attempt.status } });
      await tx.s1TaskRow.updateMany({
        where: { taskId: attempt.id, result: "PENDING_EXECUTION" },
        data: { result: "NOT_EXECUTED", reasonCode: "INTERRUPTED", completedAt: new Date() },
      });
      await tx.s1Task.update({
        where: { id: rootId },
        data: {
          controlJson: controlJsonOf(rec.control, cur, {
            terminationEvidenceHash: proof.evidenceHash, terminalReason: "SUPERVISOR_VERIFIED_TERMINATION",
          }) as any,
        },
      });
      result.epoch = rec.control.epoch;
    }, { isolationLevel: "Serializable" as any });
  } catch (e) {
    result.conflict = reasonOf(e);
    return result;
  }
  if (!proofOut.value) { result.conflict = "TERMINATION_EVIDENCE_UNTRUSTED"; return result; }
  result.status = "RECOVERED"; result.rootTaskId = rootId; result.attemptId = proofOut.value.attemptId;
  return result;
}


type FactRef={evidence_id:string;version:number;content_sha256:string;locator:string};
async function currentFrozenEvidence(tx:Tx,r:FactRef):Promise<inv.EvidenceState>{
 const scope=frozenEvidence({evidenceId:r.evidence_id,version:r.version,contentSha256:r.content_sha256},null);
 const state=await evidenceStateOf(r.evidence_id,r.version,r.content_sha256,tx);
 if(!state||state.evidenceId!==r.evidence_id||state.sourceVersion!==r.version||state.contentSha256!==r.content_sha256||state.issuer!==scope.issuer||state.sourceId!==scope.sourceId||state.locator!==scope.locator||r.locator!==scope.locator)reject("EVIDENCE_CHANGED");
 const expected={subjectTypes:[...scope.allowedSubjectTypes].sort(),brands:[...scope.allowedBrands].sort(),models:[...scope.allowedModels].sort(),factTypes:[...scope.allowedFactTypes].sort(),scopes:[...scope.allowedScopes].sort()};
 if(canonicalize(state.scope as any)!==canonicalize(expected as any))reject("EVIDENCE_SCOPE_DENIED");
 return state;
}
async function lockedSubjectContext(tx:Tx,ids:number[],extra:ControlledEvidenceIdentity[]=[]){
 const subjects=await tx.partNumber.findMany({where:{id:{in:ids}},include:{brand:true,equipmentRelations:{include:{equipmentModel:true}}},orderBy:{id:"asc"}});
 const facts=await tx.s1FactVersion.findMany({where:{subjectType:"PART_NUMBER",subjectRef:{in:ids.map(String)}},orderBy:{id:"asc"}});
 const evs=[...extra,...facts.flatMap((f:any)=>(Array.isArray(f.evidenceRefs)?f.evidenceRefs:[]).map((e:any)=>({evidenceId:e.evidence_id,version:e.version,contentSha256:e.content_sha256})))];
 const phases=buildGroupLockPhases({
   evidence:evs,
   brands:subjects.map((p:any)=>({brandId:p.brandId,brandName:p.brand?.name??null})),
   models:subjects.flatMap((p:any)=>p.equipmentRelations.map((r:any)=>r.equipmentModel.model)),
   targets:subjects.flatMap((p:any)=>[p.number,p.normalizedPartNumber].filter(Boolean).map((normalizedNumber:string)=>({normalizedNumber,brandId:null,modelKey:null}))),
   facts:facts.flatMap((f:any)=>[{factId:f.factId,version:f.version},{factId:f.factId,version:f.version+1}])
 });
 await acquireGroupAdvisoryLocks(tx,phases);
 await lockKnowledgeRows(tx,{brands:subjects.map((p:any)=>p.brandId).filter(Boolean),models:subjects.flatMap((p:any)=>p.equipmentRelations.map((r:any)=>r.equipmentModelId)),targets:ids,relations:subjects.flatMap((p:any)=>p.equipmentRelations.map((r:any)=>r.id)),facts:facts.map((f:any)=>f.id)});
 return await tx.s1FactVersion.findMany({where:{subjectType:"PART_NUMBER",subjectRef:{in:ids.map(String)}},orderBy:{id:"asc"}});
}
async function verifyStoredFact(tx:Tx,f:any,refs:FactRef[]){
 const d=f.dependenciesJson;
 if(!d||typeof d.brand!=="string"||!Array.isArray(d.models)||!d.models.length||d.factType!==f.factType||!d.declarationKey)reject("FACT_SCOPE_NOT_CONFIRMED");
 const current=[];for(const r of refs)current.push(await currentFrozenEvidence(tx,r));
 const b=bindFactEvidence([{type:f.factType,value:f.valueJson,models:d.models}],refs,current,current,d.brand,f.scope);
 return b[0].refs;
}

/* --------------------------- 公共发布（原规则事务包装） --------------------------- */
/**
 * 受控发布：可信身份 + 统一锁序 + 同一真实事务内运行原 `approvePublicationTx` 投影规则。
 * 禁止以直接 Prisma create 投影充当业务入口。
 */
export async function publishControlled(args: {
  operationId: string; partNumberIds: number[]; scenes?: any[];
}): Promise<ApprovalResult> {
  openTrustedWriteGate();
  const admin = await authenticateTrustedAdmin();
  if (!Array.isArray(args.partNumberIds) || args.partNumberIds.length === 0) reject("INVALID_TARGET_SET");
  const ids = Array.from(new Set(args.partNumberIds.map(Number)));
  if (!ids.every((n) => Number.isSafeInteger(n) && n > 0)) reject("INVALID_TARGET_SET");
  return prisma.$transaction(async (tx: Tx) => {
    const user = await lockTrustedUser(tx, admin.userId);
    inv.requireAdmin(trustedIdentityOf(admin),userStateOf(user));
    const facts=await lockedSubjectContext(tx,ids);
    // Do not use active unrelated facts to republish a revoked value. A later approved
    // replacement must supersede the inactive latest version before publication.
    const latest=new Map<string,any>();
    for(const f of facts){const prev=latest.get(f.factId);if(!prev||f.version>prev.version)latest.set(f.factId,f);}
    for(const f of latest.values()){
      if(!f.active)reject("FACT_REVOKED_PENDING_RESTORE");
      // F1: S1_REAL no longer bypasses stored-fact verification. Both scopes must
      // re-read the frozen, root-owned evidence authority and re-check its scope.
      await verifyStoredFact(tx,f,f.evidenceRefs);
    }
    return approvePublicationTx(tx, {
      operationId: args.operationId, actor: `USER:${admin.userId}`,
      partNumberIds: ids, scenes: args.scenes,
    }, { trustedUserId: admin.userId });
  }, { isolationLevel: "Serializable" as any });
}

/* --------------------------- 受控证据（撤销/恢复） --------------------------- */
export interface ControlledEvidenceIdentity { evidenceId: string; version: number; contentSha256: string; }

function evidenceRevokedReason(identity: ControlledEvidenceIdentity): string {
  return `EVIDENCE_REVOKED:${identity.evidenceId}@${identity.version}:${identity.contentSha256}`;
}

/** 精确匹配：只处理 evidenceRefs 中同时命中 id/version/content hash 的事实，禁止 contains/模糊。 */
async function selectFactsByEvidence(tx: Tx, identity: ControlledEvidenceIdentity, activeOnly: boolean): Promise<any[]> {
  const payload = JSON.stringify([{
    evidence_id: identity.evidenceId, version: identity.version, content_sha256: identity.contentSha256,
  }]);
  const rows = await tx.$queryRawUnsafe(
    `SELECT id, "factId", version, "subjectRef", "evidenceRefs" FROM s1_fact_version
      WHERE "subjectType"='PART_NUMBER' ${activeOnly ? "AND active = true" : ""}
        AND "evidenceRefs" @> $1::jsonb
      ORDER BY id`,
    payload,
  );
  return rows as any[];
}

/** 撤销：证据状态精确失效 + 依赖事实失效 + 相关公开投影失效（同一事务、统一锁序）。 */
export async function revokeEvidenceControlled(identity:ControlledEvidenceIdentity,reason:string):Promise<any>{
 const admin=await authenticateTrustedAdmin();
 const {registerEvidenceTx,readEvidenceStatus}=await import("@/lib/s1-evidence-registry");
 return prisma.$transaction(async(tx:Tx)=>{
  const user=await lockTrustedUser(tx,admin.userId);inv.requireAdmin(trustedIdentityOf(admin),userStateOf(user));
  const scope=frozenEvidence(identity,null);
  const seed=await selectFactsByEvidence(tx,identity,true);
  const ids=[...new Set(seed.map(f=>Number(f.subjectRef)))];
  await lockedSubjectContext(tx,ids,[identity]);
  const prior=await readEvidenceStatus(identity,ISSUER,tx);
  if(!prior||prior.value?.contentSha256!==identity.contentSha256)reject("EVIDENCE_IDENTITY_NOT_FOUND");
  const facts=await selectFactsByEvidence(tx,identity,true);
  if(canonicalize(seed.map(f=>f.id) as any)!==canonicalize(facts.map(f=>f.id) as any))reject("EVIDENCE_CHANGED");
  const nowIso=(await dbNow(tx)).toISOString();
  await registerEvidenceTx(tx,{trustedUserId:admin.userId,identity,issuer:ISSUER,scope,status:"REVOKED",reason,nowIso});
  const detail:string[]=[];
  for(const f of facts){
    await tx.s1FactVersion.update({where:{id:f.id},data:{active:false,revokedAt:new Date(nowIso),revokedReason:evidenceRevokedReason(identity),publicEligibilityStatus:"NOT_ELIGIBLE"}});
    detail.push(f.factId+"@"+f.version);
  }
  const projections=await tx.s1PublicProjection.findMany({where:{entityType:"PART_NUMBER",entityId:{in:ids},active:true},orderBy:{id:"asc"}});
  const affected=projections.filter((p:any)=>facts.some(f=>Number(f.subjectRef)===p.entityId&&exactDependency(p.dependenciesJson,f.factId,f.version))).map((p:any)=>p.id);
  let invalidated=0;
  if(affected.length)invalidated=(await tx.s1PublicProjection.updateMany({where:{id:{in:affected},active:true},data:{active:false,invalidatedAt:new Date(nowIso),invalidatedReason:evidenceRevokedReason(identity)}})).count;
  return {status:"REVOKED",affectedFacts:facts.length,invalidatedProjections:invalidated,detail};
 },{isolationLevel:"Serializable" as any});
}
export async function restoreEvidenceControlled(revoked:ControlledEvidenceIdentity,alternate:ControlledEvidenceIdentity,scope:any):Promise<any>{
 const admin=await authenticateTrustedAdmin();
 const {readEvidenceStatus}=await import("@/lib/s1-evidence-registry");
 if(revoked.evidenceId===alternate.evidenceId&&revoked.version===alternate.version)reject("ALTERNATE_EVIDENCE_INVALID");
 return prisma.$transaction(async(tx:Tx)=>{
  const user=await lockTrustedUser(tx,admin.userId);inv.requireAdmin(trustedIdentityOf(admin),userStateOf(user));
  frozenEvidence(revoked,null);const altScope=frozenEvidence(alternate,scope);
  const marker=evidenceRevokedReason(revoked);
  const where={subjectType:"PART_NUMBER",active:false,revokedReason:marker,supersededByVersion:null};
  const seed=await tx.s1FactVersion.findMany({where,orderBy:{id:"asc"}});
  const ids=[...new Set<number>(seed.map((f:any)=>Number(f.subjectRef)))];
  await lockedSubjectContext(tx,ids,[revoked,alternate]);
  const prior=await readEvidenceStatus(revoked,ISSUER,tx);
  if(!prior||prior.status!=="REVOKED"||prior.value?.contentSha256!==revoked.contentSha256)reject("EVIDENCE_CHANGED");
  const facts=await tx.s1FactVersion.findMany({where,orderBy:{id:"asc"}});
  if(canonicalize(seed.map((f:any)=>f.id) as any)!==canonicalize(facts.map((f:any)=>f.id) as any))reject("EVIDENCE_CHANGED");
  const detail:string[]=[];
  for(const f of facts){
   const prev=f.evidenceRefs as FactRef[];
   const refs=prev.filter(e=>!(e.evidence_id===revoked.evidenceId&&e.version===revoked.version&&e.content_sha256===revoked.contentSha256));
   if(refs.length===prev.length)reject("EVIDENCE_CHANGED");
   const replacement={evidence_id:alternate.evidenceId,version:alternate.version,content_sha256:alternate.contentSha256,locator:altScope.locator,classification:"SYNTHETIC"};
   if(!refs.some(e=>e.evidence_id===replacement.evidence_id&&e.version===replacement.version))refs.push(replacement);
   const validRefs=await verifyStoredFact(tx,f,refs);
   const pn=await tx.partNumber.findUnique({where:{id:Number(f.subjectRef)},include:{brand:true,equipmentRelations:{include:{equipmentModel:true}}}});
   if(!pn||pn.brand?.name!==f.dependenciesJson.brand)reject("TARGET_VERSION_CHANGED");
   const v=f.valueJson as any;
   if(f.factType==="PN_IDENTITY"&&(v.number!==pn.number||v.normalized!==pn.normalizedPartNumber||v.brand!==pn.brand?.name))reject("TARGET_VERSION_CHANGED");
   if(f.factType==="NAME"&&(String(v.nameCn||"SYNTHETIC-PN").trim()!==pn.name||(v.nameEn?String(v.nameEn).trim():null)!==pn.nameEn))reject("TARGET_VERSION_CHANGED");
   if(f.factType==="FITMENT"&&!f.dependenciesJson.models.every((m:string)=>pn.equipmentRelations.some((r:any)=>r.equipmentModel.model===m&&r.equipmentModel.status==="ACTIVE")))reject("TARGET_VERSION_CHANGED");
   const next=Number(f.version)+1;
   if(await tx.s1FactVersion.findFirst({where:{factId:f.factId,OR:[{active:true},{version:{gte:next}}]},select:{id:true}}))reject("FACT_VERSION_CONFLICT");
   await tx.s1FactVersion.create({data:{factId:f.factId,version:next,subjectType:"PART_NUMBER",subjectRef:f.subjectRef,brandId:f.brandId,factType:f.factType,valueJson:f.valueJson,scope:f.scope,evidenceRefs:validRefs,autoCheckStatus:"PASS",batchConfirmStatus:"CONFIRMED",exceptionReviewStatus:"NOT_REQUIRED",factVerificationStatus:"VERIFIED_TO_SCOPE",publicEligibilityStatus:"NOT_ELIGIBLE",actor:"USER:"+admin.userId,confirmedAt:await dbNow(tx),active:true,dependenciesJson:f.dependenciesJson}});
   await tx.s1FactVersion.update({where:{id:f.id},data:{supersededByVersion:next}});
   detail.push(f.factId+"@"+f.version+"->"+next);
  }
  return {status:detail.length?"RESTORED":"NO_MATCHING_FACT",affectedFacts:detail.length,invalidatedProjections:0,detail};
 },{isolationLevel:"Serializable" as any});
}
