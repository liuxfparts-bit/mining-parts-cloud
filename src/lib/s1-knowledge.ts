/**
 * ============================================================================
 * KPY-V2-S1-01 —— 合成知识导入 / 受控任务 / 幂等回执 / 公开投影
 * ----------------------------------------------------------------------------
 * 契约依据：S1-MINIMUM-DATA-CONTRACT §2–§4
 *  - 输入：严格 JSONL（批清单 + 源行），只接受 SYNTHETIC 合成来源；
 *  - 预检零业务写入：NEW / UNCHANGED / CONFLICT / REVIEW_REQUIRED / ROW_INVALID；
 *  - 整批越权、错列、重复 row_id、合同版本错误 → 整批 FATAL 拒绝；
 *  - 依赖组（group_id）内事务原子；失败回滚且不伪造成功；
 *  - operation_id（主体范围内唯一）+ 意图 + 输入指纹 → 重放返回原结果，不同输入/意图冲突；
 *  - 回执只记录源行 ID、目标 ID、版本与固定原因码，不含私证路径、原文或秘密。
 *  - 公开投影只在"测试管理员明确确认具体范围 + 敏感内容扫描通过"后生成。
 * 本模块只写入隔离库四组加法型存储及合成件号/关系，不修改既有业务表结构或 G 谓词。
 * ============================================================================
 */
import { prisma } from "@/lib/prisma";
import { assertLegacyWritesClosed } from "@/lib/s1-write-gate";
import { lockTrustedUser, lockExistingTargetRows } from "@/lib/s1-locks";
import { normalizePartNumber, PUBLIC_FITMENT_WHERE } from "@/lib/part-number";
import {
  S1_POLICY_VERSION,
  S1_SCENES,
  S1_NEVER_PUBLIC_FIELDS,
  buildSourceFingerprint,
  scanSensitiveValues,
  sha256,
  type ApprovedValues,
  type S1Scene,
} from "@/lib/s1-projection";

export const CONTRACT_VERSION = "S1.1";
export const TEST_ADMIN_ACTOR = "kpy-s1-test-admin";
export const ALLOWED_SCOPES = ["S1_SYNTHETIC", "S1_REAL"];

export type RowClass = "NEW" | "UNCHANGED" | "CONFLICT" | "REVIEW_REQUIRED" | "ROW_INVALID";

export interface EvidenceRef {
  evidence_id: string;
  version: number;
  content_sha256: string;
  locator: string;
  classification?: string;
}

export interface BatchRow {
  type: "row";
  row_id: string;
  group_id?: string | null;
  source_locator: { page?: number | string; table?: string; row?: number | string };
  raw_number: string | null;
  raw_name: string | null;
  raw_brand: string | null;
  raw_model: string | null;
  normalized_number?: string | null;
  name_cn?: string | null;
  name_en?: string | null;
  brand_ref?: string | null;
  model_ref?: string | null;
  relations?: {
    relation_type: string;
    model?: string | null;
    assembly_code?: string | null;
    position_no?: string | null;
    qty?: number | null;
    serial_scope?: string | null;
    edition_scope?: string | null;
  }[];
  verification?: { scope?: string; fact_types?: string[] };
  evidence?: EvidenceRef[];
}

export interface BatchManifest {
  type: "batch";
  contract_version: string;
  source_id: string;
  source_version: string;
  content_sha256: string;
  classification: string;
  source_kind: string;
  actor: string;
  scope: string;
  intent: string;
  policy_version: string;
  row_count: number;
}

export interface ParsedBatch {
  manifest: BatchManifest | null;
  rows: BatchRow[];
  fatal: string[];
}

/* ------------------------------ 解析 ------------------------------ */

export function parseBatchJsonl(text: string): ParsedBatch {
  const fatal: string[] = [];
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  let manifest: BatchManifest | null = null;
  const rows: BatchRow[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i += 1) { const line = lines[i];
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      fatal.push(`LINE_${i + 1}_NOT_JSON`);
      continue;
    }
    if (obj.type === "batch") {
      manifest = obj as BatchManifest;
      continue;
    }
    if (obj.type !== "row") {
      fatal.push(`LINE_${i + 1}_UNKNOWN_TYPE`);
      continue;
    }
    const row = obj as BatchRow;
    if (!row.row_id || typeof row.row_id !== "string") {
      fatal.push(`LINE_${i + 1}_MISSING_ROW_ID`);
      continue;
    }
    if (seen.has(row.row_id)) {
      fatal.push(`DUPLICATE_ROW_ID:${row.row_id}`);
      continue;
    }
    seen.add(row.row_id);
    rows.push(row);
  }

  if (!manifest) fatal.push("MISSING_MANIFEST");
  if (manifest) {
    if (manifest.contract_version !== CONTRACT_VERSION) fatal.push(`CONTRACT_VERSION_MISMATCH:${manifest.contract_version}`);
    if (!["SYNTHETIC", "REAL"].includes(manifest.source_kind)) fatal.push(`SOURCE_KIND_NOT_AUTHORIZED:${manifest.source_kind}`);
    if (!ALLOWED_SCOPES.includes(manifest.scope)) fatal.push(`SCOPE_NOT_AUTHORIZED:${manifest.scope}`);
    // F1 reverse test 3: source kind and scope must agree. A REAL batch may not
    // declare a SYNTHETIC scope (or vice versa) to bypass evidence authorization.
    if (manifest.source_kind === "REAL" && manifest.scope !== "S1_REAL") fatal.push("SOURCE_KIND_SCOPE_MISMATCH:REAL/S1_REAL");
    if (manifest.source_kind === "SYNTHETIC" && manifest.scope !== "S1_SYNTHETIC") fatal.push("SOURCE_KIND_SCOPE_MISMATCH:SYNTHETIC/S1_SYNTHETIC");
    if (manifest.row_count !== rows.length) fatal.push(`ROW_COUNT_MISMATCH:${manifest.row_count}/${rows.length}`);
    const body = JSON.stringify(rows);
    if (sha256(body) !== manifest.content_sha256) fatal.push("CONTENT_SHA256_MISMATCH");
  }
  return { manifest, rows, fatal };
}

export function inputHashOf(manifest: BatchManifest | null, rows: BatchRow[]): string {
  return sha256(JSON.stringify({ contract: CONTRACT_VERSION, manifest, rows: rows.map((r) => r.row_id) , body: rows }));
}

/** 可疑字符/输入形态检查（不自动纠正，只标记待核） */
function suspicious(input: string | null | undefined): string | null {
  if (!input) return null;
  if (/[\u0000-\u001f]/.test(input)) return "CONTROL_CHARACTER";
  if (/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/.test(input)) return "FULLWIDTH_CHARACTER";
  if (/(0O|O0|1l|I1|S5|5S)/.test(input) && /[A-Z]/.test(input)) return "AMBIGUOUS_GLYPH";
  return null;
}

/* ------------------------------ 预检 ------------------------------ */

export interface PrecheckRow {
  rowId: string;
  groupId: string | null;
  rowClass: RowClass;
  reasonCode: string | null;
  targetId: number | null;
  brandId: number | null;
  equipmentModelId: number | null;
  normalizedNumber: string | null;
  /** 依赖组是否整体有效（组内任一行非 NEW/UNCHANGED 则整组不写） */
  groupBlocked: boolean;
  /**
   * KPY-V2-S1-01-FIX-02 / F02：目标当前指纹（内存字段，非数据库列）。
   * 组内事务提交前复核目标版本：若与预检时不一致，整组停止且不覆盖既有事实。
   */
  targetFingerprint: string | null;
  /**
   * R02-FIX01-R1 / 第 1 项（存量件号兼容）：目标已存在同号同品牌，但该记录还没有
   * 任何 active S1 事实（历史人工录入 / 旧链路录入）。此时允许在受控任务内以已
   * 注册证据补写事实并保留原记录 ID，而不是只回执 UNCHANGED 后什么也不写。
   * 仍为 UNCHANGED 行类型：不新建记录、不删除、不覆盖既有字段。
   */
  adopt?: boolean;
}

export interface PrecheckResult {
  fatal: string[];
  rows: PrecheckRow[];
  counts: Record<RowClass, number>;
  previewDigest: string;
}

export async function precheck(batch: ParsedBatch): Promise<PrecheckResult> {
  const counts: Record<RowClass, number> = {
    NEW: 0, UNCHANGED: 0, CONFLICT: 0, REVIEW_REQUIRED: 0, ROW_INVALID: 0,
  };
  const rows: PrecheckRow[] = [];
  /** 批内同号登记：同号跨品牌不合并，只保留候选并标记冲突 */
  const seenNumbers = new Map<string, { rowId: string; brandId: number | null }>();

  for (const row of batch.rows) {
    const base: PrecheckRow = {
      rowId: row.row_id,
      groupId: row.group_id ?? null,
      rowClass: "ROW_INVALID",
      reasonCode: null,
      targetId: null,
      brandId: null,
      equipmentModelId: null,
      normalizedNumber: null,
      groupBlocked: false,
      targetFingerprint: null,
    };

    if (!row.raw_number || !row.raw_number.trim()) {
      rows.push({ ...base, reasonCode: "RAW_NUMBER_MISSING" });
      counts.ROW_INVALID += 1;
      continue;
    }
    const bad = suspicious(row.raw_number) || suspicious(row.raw_name);
    const normalized = normalizePartNumber(row.raw_number);
    base.normalizedNumber = normalized;

    if (bad === "CONTROL_CHARACTER") {
      rows.push({ ...base, reasonCode: bad });
      counts.ROW_INVALID += 1;
      continue;
    }

    // 品牌：只按显式 brand_ref 精确匹配，不自动创建品牌
    const brandName = (row.brand_ref || row.raw_brand || "").trim();
    const brand = brandName ? await prisma.brand.findFirst({ where: { name: brandName }, select: { id: true } }) : null;
    if (!brand) {
      rows.push({ ...base, rowClass: "REVIEW_REQUIRED", reasonCode: "UNKNOWN_BRAND" });
      counts.REVIEW_REQUIRED += 1;
      continue;
    }
    base.brandId = brand.id;

    // 型号：只按显式 model_ref 精确匹配，未知范围不核实
    const modelName = (row.model_ref || row.raw_model || "").trim();
    const equipment = modelName
      ? await prisma.equipment.findFirst({ where: { model: modelName, status: "ACTIVE" }, select: { id: true } })
      : null;
    if (modelName && !equipment) {
      rows.push({ ...base, rowClass: "REVIEW_REQUIRED", reasonCode: "UNKNOWN_MODEL" });
      counts.REVIEW_REQUIRED += 1;
      continue;
    }
    if (equipment) base.equipmentModelId = equipment.id;

    if (bad) {
      rows.push({ ...base, rowClass: "REVIEW_REQUIRED", reasonCode: `SUSPECT_CHARACTER_${bad}` });
      counts.REVIEW_REQUIRED += 1;
      continue;
    }

    // 同号跨品牌：现有唯一键 number 不支持跨品牌同号 → 记录冲突，保留两条源事实候选，不合并
    const numberKey = String(row.raw_number).trim().toUpperCase();
    const inBatch = seenNumbers.get(numberKey);
    if (inBatch && inBatch.brandId !== brand.id) {
      rows.push({ ...base, rowClass: "CONFLICT", reasonCode: "CROSS_BRAND_SAME_NUMBER_IN_BATCH", targetId: null });
      counts.CONFLICT += 1;
      continue;
    }
    if (!inBatch) seenNumbers.set(numberKey, { rowId: row.row_id, brandId: brand.id });

    const sameNumber = await prisma.partNumber.findFirst({
      where: { number: { equals: row.raw_number.trim(), mode: "insensitive" } },
      select: { id: true, number: true, brandId: true, normalizedPartNumber: true, name: true, slug: true, updatedAt: true },
    });
    if (sameNumber) {
      if (sameNumber.brandId !== brand.id) {
        rows.push({ ...base, rowClass: "CONFLICT", reasonCode: "CROSS_BRAND_SAME_NUMBER", targetId: sameNumber.id });
        counts.CONFLICT += 1;
        continue;
      }
      // F02：预检时锁定目标版本指纹（updatedAt ISO + number）；组事务提交前复核未被外部改动
      const targetFingerprint = `${sameNumber.id}|${sameNumber.updatedAt.toISOString()}|${sameNumber.number}`;
      // R1-1：只读判定该存量记录是否已持有 active S1 事实。无事实 → 允许受控补写（adopt），
      // 有事实 → 维持原 UNCHANGED 语义（幂等，不重复新增、不重复写事实）。
      const activeFactCount = await prisma.s1FactVersion.count({
        where: { subjectType: "PART_NUMBER", subjectRef: String(sameNumber.id), active: true },
      });
      const adopt = activeFactCount === 0;
      rows.push({
        ...base, rowClass: "UNCHANGED",
        reasonCode: adopt ? "EXISTING_NUMBER_SAME_BRAND_NO_FACT" : "EXISTING_NUMBER_SAME_BRAND",
        targetId: sameNumber.id, targetFingerprint, adopt,
      });
      counts.UNCHANGED += 1;
      continue;
    }

    rows.push({ ...base, rowClass: "NEW", reasonCode: null });
    counts.NEW += 1;
  }

  // 依赖组原子性：组内任一行不可写 → 整组阻断
  const groups = new Map<string, PrecheckRow[]>();
  for (const r of rows) {
    if (!r.groupId) continue;
    const list = groups.get(r.groupId) || [];
    list.push(r);
    groups.set(r.groupId, list);
  }
  Array.from(groups.values()).forEach((list) => {
    const blocked = list.some((r) => r.rowClass !== "NEW" && r.rowClass !== "UNCHANGED");
    if (blocked) list.forEach((r) => { r.groupBlocked = true; });
  });

  const previewDigest = sha256(
    JSON.stringify({
      contract: CONTRACT_VERSION,
      policy: S1_POLICY_VERSION,
      rows: rows.map((r) => [r.rowId, r.rowClass, r.reasonCode, r.targetId, r.groupBlocked]),
      counts,
    })
  );

  return { fatal: batch.fatal, rows, counts, previewDigest };
}

/* --------------------------- 任务与回执 --------------------------- */

export interface RunTaskInput {
  operationId: string;
  actor: string;
  intent: "IMPORT" | "APPROVE_PUBLICATION" | "REVOKE_EVIDENCE" | "RESTORE_EVIDENCE";
  batch: ParsedBatch;
  mode: "PREVIEW" | "APPLY";
  scope?: string;
  approvedRowIds?: string[];
  approvedPreviewDigest?: string;
  /**
   * KPY-V2-S1-01-FIX-01 最小修复：断点续跑来源 operationId。
   * 仅执行来源任务尚未成功提交的依赖组；不改写来源任务已有回执，不新增表/字段/唯一键。
   */
  resumeFromOperationId?: string;
  /**
   * KPY-V2-S1-01-FIX-02 / F01：当前操作主体的业务授权绑定（合成测试主体 email）。
   * 复用现有 User.status / User.sessionVersion，不新增表或字段；仅在每组事务提交前复核。
   * 未指定时沿用历史行为（固定测试管理员），保持既有验收不变。
   */
  authorizationSubject?: string;
  /**
   * FIX-02 / F01：授权基线会话版本（在 PREVIEW 绑定时记录）。
   * APPLY 组提交前复核当前 User.sessionVersion 是否仍等于该基线；
   * 未提供时回退为 APPLY 启动时从库读取的当前值（保持历史行为）。
   */
  authorizationBaselineVersion?: number;
  /**
   * FIX-02 / F02：PREVIEW 绑定的目标版本指纹（id|updatedAt|number）。
   * 组事务提交前用它复核实际目标版本，避免 APPLY 期内 precheck 重算吸收外部变更。
   * 未提供时回退为本次 precheck 锁定的 r.targetFingerprint（保持历史行为）。
   */
  expectedTargetFingerprint?: string;
}

export interface RunTaskResult {
  taskId: number | null;
  status: string;
  replayed: boolean;
  conflict: string | null;
  fatal: string[];
  counts: Record<RowClass, number> | null;
  previewDigest: string | null;
  rows: { rowId: string; result: string; reasonCode: string | null; targetId: number | null }[];
  reconciliation: Record<string, number> | null;
}

function reasonOf(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  // FIX-02：契约组提交前复核的明确原因码（业务授权 / 版本 / 证据 / 预览）
  // Prisma 交互事务可能包装错误，因此优先读取自定义 code 属性，再回退 message 文本。
  const code = (e as any)?.code;
  if (typeof code === "string" && /^[A-Z_]+$/.test(code)) return code;
  const contract = msg.match(/CONTRACT_CHECK:([A-Z_]+)/);
  if (contract) return contract[1];
  if (/Unique constraint/i.test(msg)) return "UNIQUE_CONSTRAINT";
  return "TX_ERROR";
}

/** 抛出带固定原因码的契约拒绝错误（跨 Prisma 事务包装仍可识别）。 */
function rejectGroup(code: string): never {
  const e: any = new Error(`CONTRACT_CHECK:${code}`);
  e.code = code;
  throw e;
}

export async function runTask(input: RunTaskInput): Promise<RunTaskResult> {
  /*
   * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV（ChatGPT 独审问题 2）：
   * 关闭全部旧写入绕过路径。旧 runTask 的 APPLY 分支可不经新契约
   * （PREVIEW/AUTHORIZE/APPLY + 根栅栏 + 精确证据）直接写 PN/关系/事实，属于绕过。
   * 本入口现在只允许 PREVIEW（只读、历史审计）；任何 APPLY 一律 LEGACY_TASK_READ_ONLY，
   * 零业务写入。历史任务只读，不因兼容参数获得执行权。
   * 新契约唯一合法执行入口：scripts/s1-01/reliable-task.ts。
   */
  if (input.mode === "APPLY") {
    return {
      taskId: null, status: "REJECTED", replayed: false,
      conflict: "LEGACY_TASK_READ_ONLY", fatal: [], counts: null,
      previewDigest: null, rows: [], reconciliation: null,
    };
  }
  const inputHash = inputHashOf(input.batch.manifest, input.batch.rows);

  /*
   * KPY-V2-S1-01-FIX-01 最小修复：断点续跑。
   * 只读取来源任务的已成功回执来判定哪些依赖组已完成；不修改来源任务的任何回执，
   * 不新增表、核心字段或唯一键，也不改变未提供 resumeFromOperationId 时的默认行为。
   */
  let resumeSkipKeys: Set<string> | null = null;
  if (input.resumeFromOperationId) {
    if (input.resumeFromOperationId === input.operationId) {
      return {
        taskId: null, status: "FAILED", replayed: false, conflict: "RESUME_SAME_OPERATION_ID",
        fatal: [], counts: null, previewDigest: null, rows: [], reconciliation: null,
      };
    }
    const prior = await prisma.s1Task.findUnique({
      where: { actor_operationId: { actor: input.actor, operationId: input.resumeFromOperationId } },
      include: { rows: true },
    });
    if (!prior) {
      return {
        taskId: null, status: "FAILED", replayed: false, conflict: "RESUME_SOURCE_NOT_FOUND",
        fatal: [], counts: null, previewDigest: null, rows: [], reconciliation: null,
      };
    }
    /*
     * KPY-V2-S1-01-FIX-02 / F03：来源任务仍在运行时不得续跑，
     * 否则两个执行体并发处理同一批未完成组，违反幂等与组回执完整性。
     * 该检查先于意图/输入指纹比对：运行中状态优先拒绝，避免以不一致输入掩盖并发风险。
     */
    if (prior.status === "RUNNING" || !prior.completedAt) {
      return {
        taskId: prior.id, status: "REJECTED", replayed: false, conflict: "RESUME_SOURCE_STILL_RUNNING",
        fatal: [], counts: null, previewDigest: prior.previewDigest, rows: [], reconciliation: null,
      };
    }
    if (prior.intent !== input.intent || prior.inputHash !== inputHash) {
      return {
        taskId: prior.id, status: "CONFLICT", replayed: false,
        conflict: prior.intent !== input.intent ? "INTENT_MISMATCH" : "INPUT_MISMATCH",
        fatal: [], counts: null, previewDigest: prior.previewDigest, rows: [], reconciliation: null,
      };
    }
    const completed = new Set(
      prior.rows.filter((r) => r.result === "APPLIED" || r.result === "UNCHANGED").map((r) => r.rowId)
    );
    resumeSkipKeys = new Set<string>();
    for (const r of input.batch.rows) {
      const key = r.group_id ? r.group_id : `single:${r.row_id}`;
      if (completed.has(r.row_id)) resumeSkipKeys.add(key);
    }
  }

  /*
   * KPY-V2-S1-01-FIX-02 / F03：
   * 修复 FIX-01 中“续跑跳过当前 operation_id 幂等查询”的缺口。
   * 续跑任务本身也以 (actor, operation_id) 唯一键为幂等边界；响应丢失后的重复提交、
   * 重复/并发恢复必须命中同一条任务并回放其真实回执，而不是重复执行未完成组。
   */
  const existing = await prisma.s1Task.findUnique({
    where: { actor_operationId: { actor: input.actor, operationId: input.operationId } },
    include: { rows: { orderBy: { rowId: "asc" } } },
  });
  if (existing) {
    if (existing.intent !== input.intent || existing.inputHash !== inputHash) {
      return {
        taskId: existing.id,
        status: "CONFLICT",
        replayed: false,
        conflict: existing.intent !== input.intent ? "INTENT_MISMATCH" : "INPUT_MISMATCH",
        fatal: [],
        counts: null,
        previewDigest: existing.previewDigest,
        rows: existing.rows.map((r) => ({ rowId: r.rowId, result: r.result, reasonCode: r.reasonCode, targetId: r.targetId })),
        reconciliation: null,
      };
    }
    const rows = existing.rows.map((r) => ({ rowId: r.rowId, result: r.result, reasonCode: r.reasonCode, targetId: r.targetId }));
    return {
      taskId: existing.id,
      status: existing.status,
      replayed: true,
      conflict: null,
      fatal: [],
      counts: countResults(rows),
      previewDigest: existing.previewDigest,
      rows,
      reconciliation: reconcile(rows),
    };
  }

  const pre = await precheck(input.batch);
  if (pre.fatal.length > 0) {
    return {
      taskId: null, status: "FAILED", replayed: false, conflict: null,
      fatal: pre.fatal, counts: null, previewDigest: null, rows: [], reconciliation: null,
    };
  }

  if (input.mode === "PREVIEW") {
    const task = await prisma.$transaction(async (tx) => {
      const t = await tx.s1Task.create({
        data: {
          operationId: input.operationId,
          actor: input.actor,
          scope: input.scope || input.batch.manifest?.scope || "S1_SYNTHETIC",
          intent: "PREVIEW",
          mode: "PREVIEW",
          inputHash,
          policyVersion: S1_POLICY_VERSION,
          previewDigest: pre.previewDigest,
          status: "PREVIEWED",
        },
      });
      await tx.s1TaskRow.createMany({
        data: pre.rows.map((r) => ({
          taskId: t.id, rowId: r.rowId, groupId: r.groupId, result: r.rowClass,
          targetId: r.targetId, reasonCode: r.reasonCode, completedAt: new Date(),
        })),
      });
      return t;
    });
    return {
      taskId: task.id, status: "PREVIEWED", replayed: false, conflict: null, fatal: [],
      counts: pre.counts, previewDigest: pre.previewDigest,
      rows: pre.rows.map((r) => ({ rowId: r.rowId, result: r.rowClass, reasonCode: r.reasonCode, targetId: r.targetId })),
      reconciliation: reconcile(pre.rows.map((r) => ({ rowId: r.rowId, result: r.rowClass }))),
    };
  }

  // APPLY：授权必须绑定当前预览摘要（旧预览 / 降权 → 停止）
  // FIX-02 / F03：续跑任务的输入批次与来源相同，但来源已完成组已落库，
  // 重新 precheck 的摘要必然变化；因此续跑以“当前预检 + 组提交前 F01/F02 复核”为准，
  // 不再复用来源批次的摘要（否则合法续跑会被误判为陈旧预览）。
  if (input.intent === "IMPORT" && !input.resumeFromOperationId) {
    if (!input.approvedPreviewDigest || input.approvedPreviewDigest !== pre.previewDigest) {
      return {
        taskId: null, status: "FAILED", replayed: false, conflict: "PREVIEW_DIGEST_STALE_OR_MISSING",
        fatal: [], counts: pre.counts, previewDigest: pre.previewDigest, rows: [], reconciliation: null,
      };
    }
  }

  try {
    /*
     * FIX-02 / F01：读取当前操作主体的业务授权基线（合成测试主体 email）。
     * 复用既有 User.status / User.sessionVersion，不新增表、字段或唯一键。
     * 未指定 authorizationSubject 时保持历史行为（固定测试管理员授权）。
     */
    let authBaseline: { status: string; sessionVersion: number } | null = null;
    if (input.authorizationSubject) {
      const subject = await prisma.user.findUnique({
        where: { email: input.authorizationSubject },
        select: { status: true, sessionVersion: true },
      });
      authBaseline = subject
        ? { status: subject.status, sessionVersion: subject.sessionVersion }
        : { status: "MISSING", sessionVersion: -1 };
      // 若调用方显式给出 PREVIEW 绑定的授权基线版本，则以它为复核基准，
      // 避免 APPLY 启动与组提交之间基线漂移导致漏检。
      if (typeof input.authorizationBaselineVersion === "number") {
        authBaseline.sessionVersion = input.authorizationBaselineVersion;
      }
    }

    // 任务头（独立事务），组内写入在各自事务中提交，回执与写入同事务
    const t = await prisma.s1Task.create({
      data: {
        operationId: input.operationId,
        actor: input.actor,
        scope: input.scope || input.batch.manifest?.scope || "S1_SYNTHETIC",
        intent: input.intent,
        mode: "APPLY",
        inputHash,
        policyVersion: S1_POLICY_VERSION,
        previewDigest: pre.previewDigest,
        status: "RUNNING",
        authorizedAt: new Date(),
      },
    });

    type RowResult = { rowId: string; result: string; reasonCode: string | null; targetId: number | null };
    const rowResults: RowResult[] = [];

    // 依赖组：组内事务原子；组失败只回滚本组，其他组不受影响
    const groupOrder: string[] = [];
    const byGroup = new Map<string, PrecheckRow[]>();
    for (const r of pre.rows) {
      const key = r.groupId || `single:${r.rowId}`;
      if (!byGroup.has(key)) { byGroup.set(key, []); groupOrder.push(key); }
      byGroup.get(key)!.push(r);
    }

    for (const key of groupOrder) {
      // 断点续跑：来源任务已成功提交的组不再重复执行
      if (resumeSkipKeys && resumeSkipKeys.has(key)) continue;
      const groupRows = byGroup.get(key)!;
      const blocked = groupRows.some((r) => r.groupBlocked) || groupRows.some((r) => r.rowClass !== "NEW" && r.rowClass !== "UNCHANGED");
      if (blocked) {
        for (const r of groupRows) {
          rowResults.push({
            rowId: r.rowId,
            result: r.rowClass === "NEW" ? "NOT_EXECUTED" : r.rowClass,
            reasonCode: r.reasonCode || "GROUP_BLOCKED",
            targetId: r.targetId,
          });
        }
        await prisma.s1TaskRow.createMany({
          data: groupRows.map((r) => ({
            taskId: t.id, rowId: r.rowId, groupId: key.startsWith("single:") ? null : key,
            result: r.rowClass === "NEW" ? "NOT_EXECUTED" : r.rowClass,
            reasonCode: r.reasonCode || "GROUP_BLOCKED",
            targetId: r.targetId, completedAt: new Date(),
          })),
        });
        continue;
      }

      try {
        const applied = await prisma.$transaction(async (inner) => {
          /*
           * FIX-02 / F01：每组提交前复核当前操作主体的业务授权。
           * 这是业务层授权（User.status / sessionVersion），不是数据库写权限、不是私证读取；
           * 执行中被禁用或会话版本升级 → 主动停止本组，抛出的原因码由 reasonOf 透出为明确回执。
           */
          if (authBaseline && input.authorizationSubject) {
            const now = await inner.user.findUnique({
              where: { email: input.authorizationSubject },
              select: { status: true, sessionVersion: true },
            });
            if (!now || now.status !== authBaseline.status || now.sessionVersion !== authBaseline.sessionVersion) {
              rejectGroup("AUTHORIZATION_REVOKED");
            }
          }

          /*
           * FIX-02 / F02：每组提交前复核实际目标版本与必要证据。
           *  UNCHANGED 行：比对预检锁定的 targetFingerprint（id|updatedAt|number），
           *                变化说明目标在执行期间被改写 → 不按旧预览继续、不覆盖既有核心事实。
           *  NEW 行：复核其必需证据引用仍 active、无撤销标记；
           *          证据在执行期间被撤销 → 受影响组停止，明确原因，不静默落库。
           * 同时复核当前预览授权：approvedPreviewDigest 仍等于本次 pre 摘要。
           */
          if (input.intent === "IMPORT") {
            if (!input.resumeFromOperationId && (!input.approvedPreviewDigest || input.approvedPreviewDigest !== pre.previewDigest)) {
              rejectGroup("PREVIEW_AUTHORIZATION_STALE");
            }
            for (const r of groupRows) {
              if (r.rowClass === "UNCHANGED" && r.targetFingerprint && r.targetId) {
                const cur = await inner.partNumber.findUnique({
                  where: { id: r.targetId },
                  select: { id: true, number: true, updatedAt: true },
                });
                const fp = cur ? `${cur.id}|${cur.updatedAt.toISOString()}|${cur.number}` : "MISSING";
                const expected = input.expectedTargetFingerprint || r.targetFingerprint;
                if (fp !== expected) rejectGroup("TARGET_VERSION_CHANGED");
              }
              const row = input.batch.rows.find((x) => x.row_id === r.rowId)!;
              for (const ev of row.evidence || []) {
                // 证据有效性按“是否仍有 active 事实引用该证据”判断：
                //  revokeEvidence 使依赖事实 active=false 且 revokedReason 带证据 ID；
                //  restoreWithAlternateEvidence 生成引用替代证据的 active 新版本，历史撤销版本保留。
                //  只有“无 active 引用且存在撤销标记”才判定证据在当前预览下已变化。
                /*
                 * IMPL-REV（独审问题 4）：禁止 string_contains/contains 模糊匹配与 active 事实推断。
                 * 旧 runTask 的 APPLY 已整体拒绝（LEGACY_TASK_READ_ONLY），本段仅服务于历史只读路径；
                 * 为确保即使被继承调用也不做模糊证据判断，改为元素级精确比对。
                 */
                const exactRef = {
                  evidence_id: String(ev.evidence_id), version: Number(ev.version),
                  content_sha256: String(ev.content_sha256),
                };
                const candidates = await inner.s1FactVersion.findMany({
                  where: { subjectType: "PART_NUMBER" },
                  select: { active: true, evidenceRefs: true, revokedReason: true },
                });
                const hasExact = candidates.some((f: any) =>
                  Array.isArray(f.evidenceRefs) && f.evidenceRefs.some((x: any) =>
                    x && x.evidence_id === exactRef.evidence_id && Number(x.version) === exactRef.version &&
                    x.content_sha256 === exactRef.content_sha256));
                if (hasExact) continue;
                const exactReason = `EVIDENCE_REVOKED:${exactRef.evidence_id}@${exactRef.version}:${exactRef.content_sha256}`;
                if (candidates.some((f: any) => f.active === false && f.revokedReason === exactReason)) {
                  rejectGroup("EVIDENCE_CHANGED");
                }
              }
            }
          }

          const done: RowResult[] = [];
          for (const r of groupRows) {
            const row = input.batch.rows.find((x) => x.row_id === r.rowId)!;
            if (r.rowClass === "UNCHANGED") {
              done.push({ rowId: r.rowId, result: "UNCHANGED", reasonCode: r.reasonCode, targetId: r.targetId });
              continue;
            }
            // NEW：合成件号 + 关系 + 事实版本，与行回执同一事务
            const brand = await inner.brand.findUnique({ where: { id: r.brandId! }, select: { id: true, name: true } });
            const slugBase = String(row.raw_number).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
            let slug = slugBase;
            for (let i = 2; i < 20; i++) {
              const clash = await inner.partNumber.findUnique({ where: { slug }, select: { id: true } });
              if (!clash) break;
              slug = `${slugBase}-${i}`;
            }
            const created = await inner.partNumber.create({
              data: {
                number: String(row.raw_number).trim(),
                slug,
                name: (row.name_cn || row.raw_name || "SYNTHETIC-PN").trim(),
                nameEn: row.name_en ? String(row.name_en).trim() : null,
                category: "SYNTHETIC-CATEGORY",
                brandId: r.brandId,
                normalizedPartNumber: r.normalizedNumber,
                oemStatus: "AFTERMARKET",
                numberOwnerType: "UNCONFIRMED",
                verificationStatus: "UNVERIFIED",
                publishStatus: "READY",
                modelEvidence: "NOT_EXPLICIT",
                confidence: "MEDIUM",
                evidenceSummary: "SYNTHETIC-S1-01",
                sourceFiles: JSON.stringify(["SYNTHETIC-S1-01", ...(row.evidence || []).map((e) => e.evidence_id)]),
              },
              select: { id: true },
            });

            for (const rel of row.relations || []) {
              if (!rel.model) continue;
              const eq = await inner.equipment.findFirst({ where: { model: rel.model, status: "ACTIVE" }, select: { id: true } });
              if (!eq) throw new Error("UNKNOWN_MODEL_IN_TX");
              await inner.partNumberEquipment.create({
                data: {
                  partNumberId: created.id,
                  equipmentModelId: eq.id,
                  evidenceStatus: "EXPLICIT",
                  verificationStatus: "VERIFIED",
                  evidenceSummary: "SYNTHETIC-S1-01",
                  sourceReference: JSON.stringify(row.source_locator),
                },
              });
            }

            const facts: { factType: string; value: unknown }[] = [
              { factType: "PN_IDENTITY", value: { number: String(row.raw_number).trim(), brand: brand?.name ?? null, normalized: r.normalizedNumber } },
              { factType: "NAME", value: { nameCn: row.name_cn ?? row.raw_name ?? null, nameEn: row.name_en ?? null } },
            ];
            if ((row.relations || []).length > 0) facts.push({ factType: "FITMENT", value: { relations: row.relations } });

            for (const f of facts) {
              await inner.s1FactVersion.create({
                data: {
                  factId: `SYN-FACT-${row.row_id}-${f.factType}`,
                  version: 1,
                  subjectType: "PART_NUMBER",
                  subjectRef: String(created.id),
                  brandId: r.brandId,
                  factType: f.factType,
                  valueJson: f.value as any,
                  scope: row.verification?.scope || "SCOPE-SYN-1",
                  evidenceRefs: (row.evidence || []) as any,
                  autoCheckStatus: "PASS",
                  batchConfirmStatus: "CONFIRMED",
                  exceptionReviewStatus: "NOT_REQUIRED",
                  factVerificationStatus: "VERIFIED_TO_SCOPE",
                  publicEligibilityStatus: "NOT_ELIGIBLE",
                  actor: TEST_ADMIN_ACTOR,
                  confirmedAt: new Date(),
                  active: true,
                  dependenciesJson: { source_id: input.batch.manifest?.source_id, source_version: input.batch.manifest?.source_version },
                },
              });
            }

            done.push({ rowId: r.rowId, result: "APPLIED", reasonCode: null, targetId: created.id });
          }

          for (const a of done) {
            await inner.s1TaskRow.create({
              data: {
                taskId: t.id, rowId: a.rowId, groupId: key.startsWith("single:") ? null : key,
                result: a.result, targetId: a.targetId, targetRevision: a.targetId ? 1 : null,
                reasonCode: a.reasonCode, completedAt: new Date(),
              },
            });
          }
          return done;
        });
        rowResults.push(...applied);
      } catch (e) {
        // 组事务失败：该组无部分成功；失败回执单独记录（不伪造成功）
        for (const r of groupRows) {
          rowResults.push({ rowId: r.rowId, result: "FAILED", reasonCode: reasonOf(e), targetId: null });
        }
        await prisma.s1TaskRow.createMany({
          data: groupRows.map((r) => ({
            taskId: t.id, rowId: r.rowId, groupId: key.startsWith("single:") ? null : key,
            result: "FAILED", reasonCode: reasonOf(e), completedAt: new Date(),
          })),
        });
      }
    }

    const hasRejected = rowResults.some((r) => r.result === "FAILED" || r.result === "CONFLICT" || r.result === "REVIEW_REQUIRED" || r.result === "ROW_INVALID");
    const hasApplied = rowResults.some((r) => r.result === "APPLIED");
    const status = hasApplied && hasRejected ? "PARTIAL" : hasRejected ? "FAILED" : "COMPLETED";
    const task = await prisma.s1Task.update({ where: { id: t.id }, data: { status, completedAt: new Date() } });

    const rows = await prisma.s1TaskRow.findMany({ where: { taskId: task.id }, orderBy: { rowId: "asc" } });
    const flat = rows.map((r) => ({ rowId: r.rowId, result: r.result, reasonCode: r.reasonCode, targetId: r.targetId }));
    return {
      taskId: task.id, status: task.status, replayed: false, conflict: null, fatal: [],
      counts: countResults(flat), previewDigest: pre.previewDigest, rows: flat, reconciliation: reconcile(flat),
    };
  } catch (e) {
    return {
      taskId: null, status: "FAILED", replayed: false, conflict: null,
      fatal: [reasonOf(e)], counts: pre.counts, previewDigest: pre.previewDigest, rows: [], reconciliation: null,
    };
  }
}

function countResults(rows: { result: string }[]): Record<RowClass, number> {
  const c: Record<RowClass, number> = { NEW: 0, UNCHANGED: 0, CONFLICT: 0, REVIEW_REQUIRED: 0, ROW_INVALID: 0 };
  for (const r of rows) {
    if (r.result === "APPLIED") c.NEW += 1;
    else if (r.result in c) (c as any)[r.result] += 1;
  }
  return c;
}

/** 回执对账：总行数 = 已应用 + 无变化 + 拒绝 + 待核 + 未执行（互斥） */
function reconcile(rows: { rowId: string; result: string }[]): Record<string, number> {
  const out = { total: rows.length, applied: 0, unchanged: 0, rejected: 0, reviewRequired: 0, notExecuted: 0 };
  for (const r of rows) {
    if (r.result === "APPLIED") out.applied += 1;
    else if (r.result === "UNCHANGED") out.unchanged += 1;
    else if (r.result === "CONFLICT" || r.result === "ROW_INVALID" || r.result === "FAILED") out.rejected += 1;
    else if (r.result === "REVIEW_REQUIRED") out.reviewRequired += 1;
    else out.notExecuted += 1;
  }
  return out;
}

/* ------------------------- 公开批准与投影 ------------------------- */

export interface ApprovalInput {
  operationId: string;
  actor: string;
  partNumberIds: number[];
  scenes?: S1Scene[];
}

export interface ApprovalResult {
  status: string;
  taskId: number | null;
  replayed: boolean;
  conflict: string | null;
  approved: { partNumberId: number; scenes: S1Scene[]; projectionIds: number[] }[];
  blocked: { partNumberId: number; reasonCode: string; hits: { code: string; path: string }[] }[];
}

/**
 * 旧公开发布入口：不属于新可靠任务契约，未获可信入口打开写闸门时一律拒绝。
 * 原投影规则已抽出为 `approvePublicationTx`（同一文件、同一实现），
 * 只允许由可信控制器 `publishControlled` 在统一锁序与同一真实事务内调用。
 */
export async function approvePublication(input: ApprovalInput): Promise<ApprovalResult> {
  void input;
  assertLegacyWritesClosed();
  const e: any = new Error("CONTRACT_CHECK:LEGACY_TASK_READ_ONLY (approvePublication); use reliable-task publish");
  e.code = "LEGACY_TASK_READ_ONLY";
  throw e;
}

/**
 * 原公共发布规则的唯一实现（事务化）：
 *  - 只对合成记录生效（sourceFiles 标记 SYNTHETIC-S1-01、且存在 active PART_NUMBER 事实）；
 *  - 先在候选核准值上扫描敏感内容；命中 → public_eligibility=BLOCKED，不生成任何投影；
 *  - 通过后生成逐场景投影，字段级绑定来源指纹与事实依赖版本；
 *  - 调用方必须已通过可信身份认证并持有 target 行锁（统一锁序）。
 */
export async function approvePublicationTx(
  clientRaw: any,
  input: ApprovalInput,
  ctx: { trustedUserId: number },
): Promise<ApprovalResult> {
  const prisma: any = clientRaw;
  await lockTrustedUser(prisma, ctx.trustedUserId);
  const guard = await prisma.$queryRaw`SELECT id, role, status FROM "User" WHERE id = ${ctx.trustedUserId} FOR UPDATE`;
  const gu: any = (guard as any[])[0];
  if (!gu || gu.role !== "ADMIN" || gu.status !== "ACTIVE") {
    const e: any = new Error("CONTRACT_CHECK:ROLE_NOT_ALLOWED"); e.code = "ROLE_NOT_ALLOWED"; throw e;
  }
  const scenes = input.scenes && input.scenes.length ? input.scenes : ([...S1_SCENES] as S1Scene[]);
  const wanted = [...input.partNumberIds].sort((a, b) => a - b);
  const inputHash = sha256(JSON.stringify({ ids: wanted, scenes }));
  // 统一锁序（阶段 6）：现存目标行按 id 升序真实 FOR UPDATE，随后在同一事务内读取依赖。
  await lockExistingTargetRows(prisma, wanted);

  const existing = await prisma.s1Task.findUnique({
    where: { actor_operationId: { actor: input.actor, operationId: input.operationId } },
    include: { rows: true },
  });
  if (existing) {
    if (existing.inputHash !== inputHash) {
      return { status: "CONFLICT", taskId: existing.id, replayed: false, conflict: "INPUT_MISMATCH", approved: [], blocked: [] };
    }
    return {
      status: existing.status,
      taskId: existing.id,
      replayed: true,
      conflict: null,
      approved: existing.rows.filter((r: any) => r.result === "APPROVED").map((r: any) => ({
        partNumberId: r.targetId!, scenes, projectionIds: [],
      })),
      blocked: existing.rows.filter((r: any) => r.result !== "APPROVED").map((r: any) => ({
        partNumberId: r.targetId ?? -1, reasonCode: r.reasonCode || "UNKNOWN", hits: [],
      })),
    };
  }

  const out: ApprovalResult = { status: "RUNNING", taskId: null, replayed: false, conflict: null, approved: [], blocked: [] };

  const task = await prisma.s1Task.create({
    data: {
      operationId: input.operationId, actor: input.actor, scope: "S1_SYNTHETIC",
      intent: "APPROVE_PUBLICATION", mode: "APPLY", inputHash,
      policyVersion: S1_POLICY_VERSION, status: "RUNNING", authorizedAt: new Date(),
    },
  });
  out.taskId = task.id;

  for (const id of wanted) {
    const pn = await prisma.partNumber.findUnique({
      where: { id },
      select: {
        id: true, number: true, slug: true, name: true, nameEn: true, category: true, categoryId: true,
        oemStatus: true, brandId: true, verificationStatus: true, publishStatus: true, supplierCount: true,
        oldPartNumber: true, newPartNumber: true, alternativePartNumber: true, sourceFiles: true,
        brand: { select: { id: true, name: true, nameEn: true, slug: true } },
        // R02-FIX01: use the same G5 public fitment gate as fingerprintSelect(),
        // otherwise an UNVERIFIED fitment would enter the approved source
        // fingerprint and every freshly created projection would immediately be
        // invalidated as SOURCE_CONTENT_CHANGED when the public page re-checks it.
        equipmentRelations: { where: PUBLIC_FITMENT_WHERE, select: { id: true, equipmentModelId: true, equipmentModel: { select: { id: true, slug: true, model: true, name: true, brand: { select: { id: true, name: true, nameEn: true } } } } } },
      },
    });
    // KPY-V2-S1-TASK-CONTRACT-01-IMPL-B：显式 subjectType 隔离，证据注册记录不计入 PN 事实资格。
    const syntheticFacts = pn
      ? await prisma.s1FactVersion.count({
          where: { subjectRef: String(pn.id), subjectType: "PART_NUMBER", active: true, scope: "S1_SYNTHETIC" },
        })
      : 0;
    const realFacts = pn
      ? await prisma.s1FactVersion.count({
          where: { subjectRef: String(pn.id), subjectType: "PART_NUMBER", active: true, scope: "S1_REAL" },
        })
      : 0;
    const eligibleBySource = String(pn?.sourceFiles || "").includes("SYNTHETIC-S1-01") || realFacts > 0;
    if (!pn || !eligibleBySource || syntheticFacts + realFacts === 0) {
      out.blocked.push({ partNumberId: id, reasonCode: "NOT_APPROVABLE_RECORD", hits: [] });
      await prisma.s1TaskRow.create({ data: { taskId: task.id, rowId: `PN-${id}`, result: "BLOCKED", targetId: id, reasonCode: "NOT_APPROVABLE_RECORD", completedAt: new Date() } });
      continue;
    }

    const approved: ApprovedValues = {
      number: pn.number,
      slug: pn.slug,
      name: pn.name,
      nameEn: pn.nameEn,
      category: pn.category,
      categoryId: pn.categoryId,
      oemStatus: pn.oemStatus,
      brandId: pn.brandId,
      brandName: pn.brand?.name ?? null,
      brandNameEn: pn.brand?.nameEn ?? null,
      brandSlug: pn.brand?.slug ?? null,
      verificationStatus: pn.verificationStatus,
      publishStatus: pn.publishStatus,
      oldPartNumber: pn.oldPartNumber,
      newPartNumber: pn.newPartNumber,
      alternativePartNumber: pn.alternativePartNumber,
      supplierCount: pn.supplierCount,
      equipment: pn.equipmentRelations.map((r: any) => ({
        relationId: r.id,
        equipmentModelId: r.equipmentModelId,
        slug: r.equipmentModel.slug,
        model: r.equipmentModel.model,
        name: r.equipmentModel.name,
        brandId: r.equipmentModel.brand.id,
        brandName: r.equipmentModel.brand.name,
        brandNameEn: r.equipmentModel.brand.nameEn,
      })),
      text: {},
      media: [],
    };
    (approved as any).id = pn.id;

    // 敏感内容扫描（辅助发现 → 阻断并记录固定原因码，不自动放行）
    const hits = scanSensitiveValues(approved);
    // 字段名自检：任何永不可公开字段被误纳入 → 视为策略错误
    for (const key of Object.keys(approved)) {
      if ((S1_NEVER_PUBLIC_FIELDS as readonly string[]).includes(key)) {
        hits.push({ code: "POLICY_FORBIDDEN_FIELD", path: key });
      }
    }
    if (hits.length > 0) {
      await prisma.s1FactVersion.updateMany({
        where: { subjectRef: String(pn.id), subjectType: "PART_NUMBER" },
        data: { publicEligibilityStatus: "BLOCKED" },
      });
      out.blocked.push({ partNumberId: pn.id, reasonCode: "SENSITIVE_CONTENT_BLOCKED", hits });
      await prisma.s1TaskRow.create({
        data: { taskId: task.id, rowId: `PN-${pn.id}`, result: "BLOCKED", targetId: pn.id, reasonCode: "SENSITIVE_CONTENT_BLOCKED", completedAt: new Date() },
      });
      continue;
    }

    const sourceFingerprint = buildSourceFingerprint({
      number: pn.number, slug: pn.slug, name: pn.name, nameEn: pn.nameEn, category: pn.category,
      categoryId: pn.categoryId, oemStatus: pn.oemStatus, verificationStatus: pn.verificationStatus,
      publishStatus: pn.publishStatus, brandName: pn.brand?.name ?? null, brandSlug: pn.brand?.slug ?? null,
      equipment: pn.equipmentRelations.map((r: any) => ({
        equipmentModelId: r.equipmentModelId, model: r.equipmentModel.model,
        name: r.equipmentModel.name, brandName: r.equipmentModel.brand.name,
      })),
    });

    const facts = await prisma.s1FactVersion.findMany({
      where: { subjectType: "PART_NUMBER", subjectRef: String(pn.id), active: true },
      select: { factId: true, version: true, publicEligibilityStatus: true },
    });
    await prisma.s1FactVersion.updateMany({
      where: { subjectType: "PART_NUMBER", subjectRef: String(pn.id), active: true },
      data: { publicEligibilityStatus: "ELIGIBLE_BY_RULE" },
    });
    const dependencies = facts.map((f: any) => ({ factId: f.factId, version: f.version }));

    const projectionIds: number[] = [];
    for (const scene of scenes) {
      const last = await prisma.s1PublicProjection.findFirst({
        where: { scene, entityType: "PART_NUMBER", entityId: pn.id },
        orderBy: { revision: "desc" },
        select: { revision: true },
      });
      // 旧投影先失效，避免同一场景新旧两个 active 并存
      await prisma.s1PublicProjection.updateMany({
        where: { scene, entityType: "PART_NUMBER", entityId: pn.id, active: true },
        data: { active: false, invalidatedReason: "SUPERSEDED_BY_NEW_APPROVAL", invalidatedAt: new Date() },
      });
      const created = await prisma.s1PublicProjection.create({
        data: {
          scene,
          entityType: "PART_NUMBER",
          entityId: pn.id,
          revision: (last?.revision ?? 0) + 1,
          fieldsJson: approved as any,
          dependenciesJson: dependencies as any,
          sourceFingerprint,
          policyVersion: S1_POLICY_VERSION,
          actor: input.actor,
          active: true,
        },
      });
      projectionIds.push(created.id);
    }

    out.approved.push({ partNumberId: pn.id, scenes, projectionIds });
    await prisma.s1TaskRow.create({
      data: { taskId: task.id, rowId: `PN-${pn.id}`, result: "APPROVED", targetId: pn.id, targetRevision: 1, completedAt: new Date() },
    });
  }

  const status = out.approved.length > 0 && out.blocked.length > 0 ? "PARTIAL" : out.blocked.length > 0 ? "FAILED" : "COMPLETED";
  await prisma.s1Task.update({ where: { id: task.id }, data: { status, completedAt: new Date() } });
  out.status = status;
  return out;
}

/* --------------------------- 证据撤销/恢复 --------------------------- */

export interface EvidenceActionResult {
  status: string;
  affectedFacts: number;
  invalidatedProjections: number;
  detail: string[];
}

/** 撤销一条证据：旧入口已彻底关闭；唯一合法撤销入口为 reliable-evidence.ts revoke。 */
export async function revokeEvidence(evidenceId: string, reason: string): Promise<EvidenceActionResult> {
  /*
   * IMPL-REV（独审问题 2/4）：历史撤销入口彻底关闭——不仅拒绝旧参数，
   * 而是不再保留任何旧写入或模糊（contains/active 推断）查询路径，避免死代码被误用。
   * 唯一合法撤销入口为 reliable-evidence.ts revoke（精确 identity + 受控管理员 + 统一锁序）。
   * 本函数无论写闸门状态如何，一律拒绝执行。
   */
  void reason;
  const e: any = new Error(`CONTRACT_CHECK:LEGACY_TASK_READ_ONLY (revokeEvidence ${evidenceId}); use reliable-evidence.ts revoke`);
  e.code = "LEGACY_TASK_READ_ONLY";
  throw e;
}

/** 明确确认有效替代证据后恢复受影响事实：旧入口已彻底关闭；唯一合法恢复入口为 reliable-evidence.ts restore。 */
export async function restoreWithAlternateEvidence(
  evidenceId: string,
  alternate: EvidenceRef,
  actor: string
): Promise<EvidenceActionResult> {
  /*
   * IMPL-REV（独审问题 2/4）：历史恢复入口彻底关闭——不仅拒绝旧参数，
   * 而是删除全部旧写入与 revokedReason contains 模糊查询，避免死代码被误用或被静态审阅判为残留恢复路径。
   * 唯一合法恢复入口为 reliable-evidence.ts restore（精确身份 + 精确 locator + 受控管理员 + 统一锁序）。
   * 本函数无论写闸门状态如何，一律拒绝执行；不重新激活原证据、不自动重发投影。
   */
  void alternate;
  void actor;
  const e: any = new Error(`CONTRACT_CHECK:LEGACY_TASK_READ_ONLY (restoreWithAlternateEvidence ${evidenceId}); use reliable-evidence.ts restore`);
  e.code = "LEGACY_TASK_READ_ONLY";
  throw e;
}

