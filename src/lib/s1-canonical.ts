/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-B
 * 规范 JSON v1（契约 01 §5.1）与严格 JSONB 结构校验（§3）。
 *
 * - 对象键按 UTF-8 字节序排序；数组按契约语义排序（本模块保留传入顺序，调用方负责语义排序）；
 * - 明确 null 与缺失不同；整数必须在安全范围；拒绝 NaN/Infinity/重复键；
 * - 字符串原样保留（不为匹配纠正原号）；编码 UTF-8；SHA256 全 64 位；
 * - 哈希带域分隔符与 schemaVersion，避免跨用途碰撞。
 *
 * 本文件只做序列化/校验，不访问数据库、不做业务判断。
 */
import { createHash } from "crypto";

export const CANONICAL_SCHEMA = "KPY-S1-CTRL-1";
export const CONTRACT_JSON_SCHEMA_VERSION = "KPY-S1-CTRL-1";

export const HASH_DOMAINS = {
  INPUT: "KPY-S1-v1/INPUT",
  COMMAND: "KPY-S1-v1/COMMAND",
  PLAN: "KPY-S1-v1/PLAN",
  APPROVAL: "KPY-S1-v1/APPROVAL",
  ROOT: "KPY-S1-v1/ROOT-IDENTITY",
  EVIDENCE: "KPY-S1-v1/EVIDENCE",
  FACT: "KPY-S1-v1/FACT-ID",
  LOCK: "KPY-S1-v1/LOCK",
  ATTEST: "KPY-S1-v1/TERMINATION-ATTEST",
} as const;

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export class CanonicalError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message || code);
    this.name = "CanonicalError";
  }
}

/** UTF-8 字节序比较（不是 JS 默认 UTF-16 code unit 序）。 */
function utf8Compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * 递归规范序列化。抛 CanonicalError 而非静默接受：
 * - undefined / function / symbol / bigint → UNSUPPORTED_TYPE
 * - NaN / Infinity / 非安全整数 → INVALID_NUMBER
 * - Date 对象必须先由调用方转 ISO 字符串 → UNSUPPORTED_TYPE
 */
export function canonicalize(value: Json): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "string") return JSON.stringify(value as string);
  if (t === "boolean") return (value as boolean) ? "true" : "false";
  if (t === "number") {
    const n = value as number;
    if (!Number.isFinite(n)) throw new CanonicalError("INVALID_NUMBER", "NaN/Infinity not allowed");
    if (!Number.isSafeInteger(n) && !/^-?\d+\.\d+$/.test(String(n))) {
      throw new CanonicalError("INVALID_NUMBER", "number out of safe representation");
    }
    return JSON.stringify(n);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (t === "object") {
    if (value instanceof Date) throw new CanonicalError("UNSUPPORTED_TYPE", "Date must be ISO string");
    const obj = value as { [k: string]: Json };
    const keys = Object.keys(obj);
    for (const k of keys) {
      if (obj[k] === undefined) throw new CanonicalError("MISSING_VS_NULL", `key ${k} is undefined`);
    }
    keys.sort(utf8Compare);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
  }
  throw new CanonicalError("UNSUPPORTED_TYPE", typeof value);
}

/** 带域分隔符与 schemaVersion 的 SHA256（全 64 位小写十六进制）。 */
export function canonicalHash(domain: string, schemaVersion: string, value: Json): string {
  const payload = `${domain}\u001f${schemaVersion}\u001f${canonicalize(value)}`;
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/** 已规范字符串的 SHA256（用于逐行/逐字段哈希，不做二次序列化）。 */
export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/* ---------------- 统一规范摘要构造函数（契约 01 §5.1/§5.2） ----------------
 * 唯一权威构造入口；PREVIEW / AUTHORIZE / APPLY 必须共用本组函数。
 * 设计要点（修复 V1.0 正常批准失败的根因）：
 *  - 摘要输入只含"批准时冻结的不变字段"；
 *  - 排除 planDigest/approvalDigest/previewDigest 等摘要自身；
 *  - 排除 authorizedXxx/approvedAt/expiresAt/mode/status/controlJson 等后续生成的可变控制字段；
 *  - orderedPlanRows 直接来自持久 planJson（严格绑定持久计划），并以规范字符串表达，
 *    保证 PREVIEW 内存行与 AUTHORIZE/APPLY 回读行的哈希逐字节一致。
 */
export interface PlanSummaryArgs {
  commandKind: string;
  actorUserId: number;
  scope: string;
  intent: string;
  inputHash: string;
  policyVersion: string;
  rootTaskId: number | null;
  sourceTaskId: number | null;
  rootInputIdentity: string;
  plannedRowSetHash: string;
  groupKeys: string[];
  /** 每行 planJson 的规范字符串；顺序即源行首次出现顺序（由调用方冻结）。 */
  orderedPlanRows: string[];
  remainingSetHash: string;
}

/** 计划摘要的规范对象（不变字段集合；不含任何摘要自身与可变控制字段）。 */
export function planSummaryOf(a: PlanSummaryArgs): JsonObject {
  return {
    schemaVersion: CONTRACT_JSON_SCHEMA_VERSION,
    commandKind: a.commandKind,
    actorUserId: a.actorUserId,
    scope: a.scope,
    intent: a.intent,
    inputHash: a.inputHash,
    policyVersion: a.policyVersion,
    rootTaskId: a.rootTaskId,
    sourceTaskId: a.sourceTaskId,
    rootInputIdentity: a.rootInputIdentity,
    plannedRowSetHash: a.plannedRowSetHash,
    groupKeys: a.groupKeys,
    orderedPlanRows: a.orderedPlanRows,
    remainingSetHash: a.remainingSetHash,
  };
}

/*
 * CORE-INTEGRATION §1：摘要（planDigest/approvalDigest/commandHash）统一由
 * `src/lib/s1-task-invariants.ts` 的纯逻辑核心构造，本模块只提供 canonicalHash codec。
 * 原有 buildPlanDigest/buildApprovalDigest/buildCommandHash 已删除，防止各入口另算一套摘要。
 */

export function sha256Bytes(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

const HEX64 = /^[0-9a-f]{64}$/;
export function isHash64(v: unknown): v is string {
  return typeof v === "string" && HEX64.test(v);
}
export function requireHash64(v: unknown, code: string): string {
  if (!isHash64(v)) throw new CanonicalError(code, "expected 64-char lowercase sha256");
  return v;
}

/**
 * 严格 JSON 解析：拒绝重复键（Object/Array 内均检查）、NaN/Infinity、非法控制字符。
 * JSON.parse 会静默接受重复键，本函数用轻量递归下降解析器替代。
 */
export function parseJsonStrict(text: string): Json {
  let i = 0;
  const n = text.length;
  const fail = (code: string): never => { throw new CanonicalError(code, `at offset ${i}`); };
  const ws = () => { while (i < n && (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t")) i += 1; };
  const value = (): Json => {
    ws();
    if (i >= n) fail("UNEXPECTED_END");
    const c = text[i];
    if (c === "{") return object();
    if (c === "[") return array();
    if (c === '"') return string();
    if (c === "t") { literal("true"); return true; }
    if (c === "f") { literal("false"); return false; }
    if (c === "n") { literal("null"); return null; }
    if (c === "-" || (c >= "0" && c <= "9")) return number();
    return fail("INVALID_JSON");
  };
  const literal = (s: string) => {
    if (text.slice(i, i + s.length) !== s) fail("INVALID_LITERAL");
    i += s.length;
  };
  const string = (): string => {
    if (text[i] !== '"') fail("EXPECTED_STRING");
    i += 1;
    let out = "";
    while (i < n) {
      const ch = text[i];
      if (ch === '"') { i += 1; return out; }
      if (ch === "\\") {
        i += 1;
        if (i >= n) fail("UNEXPECTED_END");
        const e = text[i];
        if (e === '"' || e === "\\" || e === "/") { out += e; i += 1; }
        else if (e === "b") { out += "\b"; i += 1; }
        else if (e === "f") { out += "\f"; i += 1; }
        else if (e === "n") { out += "\n"; i += 1; }
        else if (e === "r") { out += "\r"; i += 1; }
        else if (e === "t") { out += "\t"; i += 1; }
        else if (e === "u") {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("INVALID_UNICODE_ESCAPE");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else fail("INVALID_ESCAPE");
      } else {
        const code = ch.charCodeAt(0);
        if (code < 0x20) fail("CONTROL_CHARACTER");
        out += ch; i += 1;
      }
    }
    return fail("UNTERMINATED_STRING");
  };
  const number = (): number => {
    const m = text.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (!m) fail("INVALID_NUMBER");
    i += m![0].length;
    const v = Number(m![0]);
    if (!Number.isFinite(v)) fail("INVALID_NUMBER");
    return v;
  };
  const array = (): Json[] => {
    i += 1; const out: Json[] = [];
    ws();
    if (text[i] === "]") { i += 1; return out; }
    while (i < n) {
      out.push(value()); ws();
      if (text[i] === ",") { i += 1; continue; }
      if (text[i] === "]") { i += 1; return out; }
      fail("EXPECTED_ARRAY_SEPARATOR");
    }
    return fail("UNTERMINATED_ARRAY");
  };
  const object = (): { [k: string]: Json } => {
    i += 1; const out: { [k: string]: Json } = {};
    const seen = new Set<string>();
    ws();
    if (text[i] === "}") { i += 1; return out; }
    while (i < n) {
      ws();
      const k = string();
      if (seen.has(k)) fail("DUPLICATE_KEY");
      seen.add(k);
      ws();
      if (text[i] !== ":") fail("EXPECTED_COLON");
      i += 1;
      out[k] = value();
      ws();
      if (text[i] === ",") { i += 1; continue; }
      if (text[i] === "}") { i += 1; return out; }
      fail("EXPECTED_OBJECT_SEPARATOR");
    }
    return fail("UNTERMINATED_OBJECT");
  };
  const result = value();
  ws();
  if (i !== n) fail("TRAILING_CONTENT");
  return result;
}

/* ------------------------- 严格结构校验（§3） ------------------------- */

export type JsonObject = { [k: string]: Json };

const KEYS = {
  // CORE-INTEGRATION §1 固定映射：只使用既有三列，不新增物理字段。
  contract: [
    "schemaVersion", "planBinding", "rootRows", "planDigest", "approval", "approvalDigest",
    "command", "commandHash",
    // APPLY 尝试附加（PREVIEW 为 null；command.rootTaskId 初次保持 null，不因分配真实根 ID 而改变）
    "rootTaskId", "parentAttemptId", "attemptEpoch", "previewTaskId",
  ],
  control: [
    "schemaVersion", "rootId", "headAttemptId", "activeAttemptId", "epoch", "fenceState",
    "processId", "processToken", "consumedPreviewIds", "terminalReason",
    "terminationEvidenceHash", "lastHeartbeatAt",
  ],
  plan: [
    // 核心 PlanRow 固定结构：payload 保留原批准计划全部字段，不含自身 hash。
    "schemaVersion", "rowId", "ordinal", "groupKey", "sourceRowHash", "snapshotHash", "payload",
  ],
} as const;

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}
function isStr(v: unknown): v is string {
  return typeof v === "string";
}
function isStrArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isStr);
}
function isIso(v: unknown): v is string {
  return isStr(v) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v);
}
function checkKeys(obj: JsonObject, allowed: readonly string[], code: string): void {
  const set = new Set<string>(allowed);
  for (const k of Object.keys(obj)) if (!set.has(k)) throw new CanonicalError(code, `unknown key ${k}`);
  for (const k of allowed) if (!(k in obj)) throw new CanonicalError(code, `missing key ${k}`);
}
/** null 合法但值字段类型错误同样拒绝；未知键/缺字段即拒绝。 */
function typeCheck(obj: JsonObject, code: string, checks: Record<string, (v: unknown) => boolean>): void {
  for (const [k, fn] of Object.entries(checks)) {
    if (!fn(obj[k])) throw new CanonicalError(code, `bad type ${k}`);
  }
}

export interface ContractPlanBinding {
  actorUserId: number;
  scope: string;
  intent: string;
  inputHash: string;
  commandKind: "IMPORT" | "PREVIEW_REMAINING";
  policyVersion: string;
  rootTaskId: number | null;
  sourceTaskId: number | null;
  rootEpoch: number | null;
  completedGroups: string[];
  remainingGroups: string[];
  selectedGroups: string[];
}

export interface ContractRootRow {
  rowId: string;
  ordinal: number;
  groupKey: { kind: "explicit" | "single"; id: string };
  sourceRowHash: string;
}

export interface ContractApproval {
  actorUserId: number;
  scope: string;
  intent: string;
  inputHash: string;
  previewTaskId: number;
  planDigest: string;
  policyVersion: string;
  selectedGroups: string[];
  approvedByUserId: number;
  role: "ADMIN";
  status: "ACTIVE";
  sessionVersion: number;
  approvedAt: string;
  expiresAt: string;
}

export interface ContractCommand {
  kind: string;
  mode: string;
  actorUserId: number;
  scope: string;
  intent: string;
  inputHash: string;
  rootTaskId: number | null;
  sourceTaskId: number | null;
  previewTaskId: number | null;
  approvalDigest: string | null;
  groupKeys: string[];
}

/**
 * CORE-INTEGRATION §1：contractJson 持久化 planBinding/rootRows/planDigest/approval/approvalDigest/
 * command/commandHash；APPLY 尝试另有 rootTaskId/parentAttemptId/attemptEpoch/previewTaskId。
 * 初次请求 command.rootTaskId=null，不因分配真实根 ID 而改变（申请身份与分配身份分离）。
 */
export interface ContractJson {
  schemaVersion: string;
  planBinding: ContractPlanBinding;
  rootRows: ContractRootRow[];
  planDigest: string;
  approval: ContractApproval | null;
  approvalDigest: string | null;
  command: ContractCommand;
  commandHash: string;
  rootTaskId: number | null;
  parentAttemptId: number | null;
  attemptEpoch: number | null;
  previewTaskId: number | null;
}

function exactObject(v: unknown, allowed: readonly string[], code: string): JsonObject {
  if (!isObject(v)) throw new CanonicalError(code, "not an object");
  checkKeys(v, allowed, code);
  return v;
}

function assertGroupKeyShape(v: unknown, code: string): true {
  const o = exactObject(v, ["kind", "id"], code);
  typeCheck(o, code, { kind: (x) => x === "explicit" || x === "single", id: (x) => isStr(x) && (x as string).length > 0 });
  return true;
}

function assertPlanBinding(v: unknown): true {
  const code = "CONTRACT_JSON_PLAN_BINDING";
  const o = exactObject(v, [
    "actorUserId", "scope", "intent", "inputHash", "commandKind", "policyVersion",
    "rootTaskId", "sourceTaskId", "rootEpoch", "completedGroups", "remainingGroups", "selectedGroups",
  ], code);
  typeCheck(o, code, {
    actorUserId: isInt, scope: isStr, intent: isStr, inputHash: isHash64,
    commandKind: (x) => x === "IMPORT" || x === "PREVIEW_REMAINING",
    policyVersion: isStr,
    rootTaskId: (x) => x === null || isInt(x),
    sourceTaskId: (x) => x === null || isInt(x),
    rootEpoch: (x) => x === null || (isInt(x) && (x as number) >= 0),
    completedGroups: isStrArray, remainingGroups: isStrArray, selectedGroups: isStrArray,
  });
  return true;
}

function assertRootRow(v: unknown): boolean {
  const code = "CONTRACT_JSON_ROOT_ROW";
  const o = exactObject(v, ["rowId", "ordinal", "groupKey", "sourceRowHash"], code);
  typeCheck(o, code, {
    rowId: (x) => isStr(x) && (x as string).length > 0,
    ordinal: (x) => isInt(x) && (x as number) >= 0,
    groupKey: (x) => assertGroupKeyShape(x, code),
    sourceRowHash: isHash64,
  });
  return true;
}

function assertApproval(v: unknown): true {
  const code = "CONTRACT_JSON_APPROVAL";
  const o = exactObject(v, [
    "actorUserId", "scope", "intent", "inputHash", "previewTaskId", "planDigest", "policyVersion",
    "selectedGroups", "approvedByUserId", "role", "status", "sessionVersion", "approvedAt", "expiresAt",
  ], code);
  typeCheck(o, code, {
    actorUserId: isInt, scope: isStr, intent: isStr, inputHash: isHash64,
    previewTaskId: isInt, planDigest: isHash64, policyVersion: isStr, selectedGroups: isStrArray,
    approvedByUserId: isInt, role: (x) => x === "ADMIN", status: (x) => x === "ACTIVE",
    sessionVersion: (x) => isInt(x) && (x as number) >= 0,
    approvedAt: isIso, expiresAt: isIso,
  });
  return true;
}

function assertCommand(v: unknown): true {
  const code = "CONTRACT_JSON_COMMAND";
  const o = exactObject(v, [
    "kind", "mode", "actorUserId", "scope", "intent", "inputHash",
    "rootTaskId", "sourceTaskId", "previewTaskId", "approvalDigest", "groupKeys",
  ], code);
  typeCheck(o, code, {
    kind: isStr, mode: isStr, actorUserId: isInt, scope: isStr, intent: isStr, inputHash: isHash64,
    rootTaskId: (x) => x === null || isInt(x),
    sourceTaskId: (x) => x === null || isInt(x),
    previewTaskId: (x) => x === null || isInt(x),
    approvalDigest: (x) => x === null || isHash64(x),
    groupKeys: isStrArray,
  });
  return true;
}

export function parseContractJson(v: unknown): ContractJson {
  if (!isObject(v)) throw new CanonicalError("CONTRACT_JSON_TYPE");
  checkKeys(v, KEYS.contract, "CONTRACT_JSON_KEYS");
  typeCheck(v, "CONTRACT_JSON_FIELDS", {
    schemaVersion: (x) => x === CONTRACT_JSON_SCHEMA_VERSION,
    planDigest: isHash64,
    approvalDigest: (x) => x === null || isHash64(x),
    commandHash: isHash64,
    rootTaskId: (x) => x === null || isInt(x),
    parentAttemptId: (x) => x === null || isInt(x),
    attemptEpoch: (x) => x === null || (isInt(x) && (x as number) >= 0),
    previewTaskId: (x) => x === null || isInt(x),
    planBinding: assertPlanBinding,
    approval: (x) => x === null || assertApproval(x),
    command: assertCommand,
    rootRows: (x) => Array.isArray(x) && x.length > 0 && x.every(assertRootRow),
  });
  return v as unknown as ContractJson;
}

/**
 * CORE-INTEGRATION §1：RootControl 与既有字段映射。
 * rootId=根 Task.id；processId/processToken 对应当前活动执行体身份；
 * 只有事务转换更新；尝试行状态由实际 Task.status 提供，每个尝试记录自身 epoch。
 */
export interface ControlJson {
  schemaVersion: string;
  rootId: number;
  headAttemptId: number;
  activeAttemptId: number | null;
  epoch: number;
  fenceState: "IDLE" | "ACTIVE" | "TERMINATED";
  processId: number | null;
  processToken: string | null;
  consumedPreviewIds: number[];
  terminalReason: string | null;
  terminationEvidenceHash: string | null;
  lastHeartbeatAt: string | null;
}

export function parseControlJson(v: unknown): ControlJson {
  if (!isObject(v)) throw new CanonicalError("CONTROL_JSON_TYPE");
  checkKeys(v, KEYS.control, "CONTROL_JSON_KEYS");
  typeCheck(v, "CONTROL_JSON_FIELDS", {
    schemaVersion: (x) => x === CONTRACT_JSON_SCHEMA_VERSION,
    rootId: (x) => isInt(x) && (x as number) > 0,
    headAttemptId: (x) => isInt(x) && (x as number) > 0,
    activeAttemptId: (x) => x === null || isInt(x),
    epoch: (x) => isInt(x) && (x as number) >= 0,
    fenceState: (x) => x === "IDLE" || x === "ACTIVE" || x === "TERMINATED",
    processId: (x) => x === null || isInt(x),
    processToken: (x) => x === null || (isStr(x) && (x as string).length > 0),
    consumedPreviewIds: (x) => Array.isArray(x) && x.every(isInt),
    terminalReason: (x) => x === null || isStr(x),
    terminationEvidenceHash: (x) => x === null || isHash64(x),
    lastHeartbeatAt: (x) => x === null || isIso(x),
  });
  return v as unknown as ControlJson;
}

/**
 * CORE-INTEGRATION §1：planJson 只含核心 PlanRow 固定字段。
 * payload 保留原批准计划全部字段（真实依赖快照、精确证据使用明细、业务动作及拒绝原因），
 * 不包含自己的 hash；禁止把后来生成的 targetId 或回执状态塞进批准计划。
 */
export interface PlanJson {
  schemaVersion: string;
  rowId: string;
  ordinal: number;
  groupKey: { kind: "explicit" | "single"; id: string };
  sourceRowHash: string;
  snapshotHash: string;
  payload: JsonObject;
}

export function parsePlanJson(v: unknown): PlanJson {
  if (!isObject(v)) throw new CanonicalError("PLAN_JSON_TYPE");
  checkKeys(v, KEYS.plan, "PLAN_JSON_KEYS");
  typeCheck(v, "PLAN_JSON_FIELDS", {
    schemaVersion: (x) => x === CONTRACT_JSON_SCHEMA_VERSION,
    rowId: (x) => isStr(x) && (x as string).length > 0,
    ordinal: (x) => isInt(x) && (x as number) >= 0,
    groupKey: (x) => assertGroupKeyShape(x, "PLAN_JSON_GROUP_KEY"),
    sourceRowHash: isHash64,
    snapshotHash: isHash64,
    payload: (x) => isObject(x),
  });
  return v as unknown as PlanJson;
}

/** 从未知来源安全校验 JSONB 列；NULL 交给调用方按“历史行只读”处理。 */
export function validateJsonColumn(kind: "contract" | "control" | "plan", v: unknown): unknown {
  if (kind === "contract") return parseContractJson(v);
  if (kind === "control") return parseControlJson(v);
  return parsePlanJson(v);
}
