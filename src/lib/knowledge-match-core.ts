/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / B 线
 * 受控机器匹配的纯逻辑层（无 IO、无数据库、无环境读取）
 * ----------------------------------------------------------------------------
 * 职责：
 *  1) 严格校验请求契约（1–100 行、字段白名单、长度/类型/控制字符、重复行 ID）；
 *  2) 依据"证据槽位"输出五态（EXACT / CANDIDATE / AMBIGUOUS / UNKNOWN / BLOCKED）；
 *  3) 只输出已核准值，候选上限 5，超出仅标记 AMBIGUOUS/CANDIDATE_LIMIT，不截断后当唯一；
 *  4) 生成不透明知识引用（域隔离 + 版本绑定），不对外暴露内部事实引用、路径或证据 ID。
 *
 * 该文件可被无副作用测试直接调用（不连接数据库）。
 * ============================================================================
 */
import { createHmac } from "crypto";

export const MATCH_CONTRACT_VERSION = "1.0";
export const MATCH_POLICY_VERSION = "S1-01-POLICY-1.0";
export const MATCH_MAX_ROWS = 100;
export const MATCH_MAX_RAW_PN = 200;
export const MATCH_MAX_HINT = 100;
export const MATCH_MAX_CANDIDATES = 5;

const ROW_ID_RE = /^[A-Za-z0-9._:-]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

const REQUEST_KEYS = new Set(["contract_version", "request_id", "rows"]);
const ROW_KEYS = new Set(["source_row_id", "raw_pn", "brand_hint", "model_hint"]);

export interface MatchRowInput {
  source_row_id: string;
  raw_pn: string | null;
  brand_hint: string | null;
  model_hint: string | null;
}

export interface MatchRequest {
  contract_version: string;
  request_id: string;
  rows: MatchRowInput[];
}

export type MatchValidation =
  | { ok: true; value: MatchRequest }
  | { ok: false; status: 400 | 422; code: string; message: string; field?: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bad(field: string, code: string, message: string, status: 400 | 422 = 422): MatchValidation {
  return { ok: false, status, code, message, field };
}

function readString(
  value: unknown,
  field: string,
  max: number,
  options: { allowEmpty: boolean }
): { ok: true; value: string | null } | { ok: false; result: MatchValidation } {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== "string") {
    return { ok: false, result: bad(field, "INVALID_FIELD_TYPE", `${field} 必须为字符串或 null`) };
  }
  const trimmed = value.trim();
  if (CONTROL_CHARS.test(trimmed)) {
    return { ok: false, result: bad(field, "CONTROL_CHARACTER", `${field} 含非法控制字符`) };
  }
  if (trimmed.length > max) {
    return { ok: false, result: bad(field, "FIELD_TOO_LONG", `${field} 超出长度上限`) };
  }
  if (!options.allowEmpty && trimmed.length === 0) {
    return { ok: false, result: bad(field, "EMPTY_FIELD", `${field} 不能为空`) };
  }
  return { ok: true, value: trimmed.length === 0 ? null : trimmed };
}

/** 严格校验请求体；任何未知字段一律拒绝（不静默忽略，避免调用方误以为已生效）。 */
export function validateMatchRequest(body: unknown): MatchValidation {
  if (!isPlainObject(body)) {
    return bad("body", "INVALID_BODY", "请求体必须为 JSON 对象", 400);
  }
  for (const key of Object.keys(body)) {
    if (!REQUEST_KEYS.has(key)) {
      return bad(key, "UNKNOWN_FIELD", "请求包含未定义字段");
    }
  }

  if (body.contract_version !== MATCH_CONTRACT_VERSION) {
    return bad("contract_version", "UNSUPPORTED_CONTRACT_VERSION", "不支持的契约版本");
  }

  if (typeof body.request_id !== "string") {
    return bad("request_id", "INVALID_REQUEST_ID", "request_id 必须为字符串");
  }
  const requestId = body.request_id.trim();
  if (requestId.length < 1 || requestId.length > 64 || !ROW_ID_RE.test(requestId)) {
    return bad("request_id", "INVALID_REQUEST_ID", "request_id 形态非法");
  }

  if (!Array.isArray(body.rows)) {
    return bad("rows", "INVALID_ROWS", "rows 必须为数组");
  }
  if (body.rows.length < 1 || body.rows.length > MATCH_MAX_ROWS) {
    return bad("rows", "ROW_COUNT_OUT_OF_RANGE", `rows 必须为 1–${MATCH_MAX_ROWS} 行`);
  }

  const rows: MatchRowInput[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < body.rows.length; i += 1) {
    const raw = body.rows[i];
    const prefix = `rows[${i}]`;
    if (!isPlainObject(raw)) {
      return bad(prefix, "INVALID_ROW", "每一行必须为对象");
    }
    for (const key of Object.keys(raw)) {
      if (!ROW_KEYS.has(key)) {
        return bad(`${prefix}.${key}`, "UNKNOWN_FIELD", "行包含未定义字段");
      }
    }

    if (typeof raw.source_row_id !== "string") {
      return bad(`${prefix}.source_row_id`, "INVALID_ROW_ID", "source_row_id 必须为字符串");
    }
    const rowId = raw.source_row_id.trim();
    if (rowId.length < 1 || rowId.length > 64 || !ROW_ID_RE.test(rowId)) {
      return bad(`${prefix}.source_row_id`, "INVALID_ROW_ID", "source_row_id 形态非法");
    }
    if (seen.has(rowId)) {
      return bad(`${prefix}.source_row_id`, "DUPLICATE_ROW_ID", "source_row_id 重复");
    }
    seen.add(rowId);

    const rawPn = readString(raw.raw_pn, `${prefix}.raw_pn`, MATCH_MAX_RAW_PN, { allowEmpty: true });
    if (!rawPn.ok) return rawPn.result;
    const brand = readString(raw.brand_hint, `${prefix}.brand_hint`, MATCH_MAX_HINT, { allowEmpty: true });
    if (!brand.ok) return brand.result;
    const model = readString(raw.model_hint, `${prefix}.model_hint`, MATCH_MAX_HINT, { allowEmpty: true });
    if (!model.ok) return model.result;

    rows.push({
      source_row_id: rowId,
      raw_pn: rawPn.value,
      brand_hint: brand.value,
      model_hint: model.value,
    });
  }

  return { ok: true, value: { contract_version: MATCH_CONTRACT_VERSION, request_id: requestId, rows } };
}

/* ==========================================================================
 * 证据槽位与五态判定
 * ========================================================================== */

export type MatchStatus = "MATCH_EXACT" | "MATCH_CANDIDATE" | "AMBIGUOUS" | "UNKNOWN" | "BLOCKED";

export interface ApprovedValues {
  number: string;
  name: string;
  nameEn: string | null;
  brand: string | null;
  equipment: string[];
  verificationStatus: string;
}

export interface ApprovedCandidate {
  entityId: number;
  projectionRevision: number;
  sourceFingerprint: string;
  dependenciesDigest: string;
  values: ApprovedValues;
}

/** approved=null 表示该记录存在但当前不可输出（未批准投影/指纹或依赖失效）。 */
export interface CandidateSlot {
  entityId: number;
  approved: ApprovedCandidate | null;
}

export interface RowEvidence {
  /** 原始号精确命中（最多 MATCH_MAX_CANDIDATES + 1 条用于探测溢出） */
  exact: CandidateSlot[];
  /** 精确命中条数是否超过候选上限 */
  exactOverflow: boolean;
  /** 规范化命中（仅当精确命中为空时使用） */
  normalized: CandidateSlot[];
  normalizedOverflow: boolean;
  /** 存在记录但不在公开资格集合内（或全部被扣留） */
  existsButNotEligible: boolean;
}

export interface MatchCandidateView {
  knowledge_ref: string;
  number: string;
  name: string;
  name_en: string | null;
  brand: string | null;
  equipment: string[];
  verification_status: string;
  projection_revision: number;
  knowledge_version_ref: string;
}

export interface MatchRowView {
  source_row_id: string;
  status: MatchStatus;
  matched: MatchCandidateView | null;
  candidates: MatchCandidateView[];
  match_method: string | null;
  reason_code: string | null;
  confirm_required: true;
}

export interface MatchResponse {
  contract_version: string;
  request_id: string;
  knowledge_dataset_id: string;
  /** 场景绑定：同一实体的版本引用在不同公开场景下不可互换（AB-03） */
  knowledge_scene: string;
  /** 引用作用域：本环境内有效，不宣称跨环境可关联（AB-03） */
  ref_scope: typeof MATCH_REF_SCOPE;
  policy_version: string;
  generated_at: string;
  rows: MatchRowView[];
}

export interface RefContext {
  datasetId: string;
  /** 公开场景（pn_search / pn_detail / equipment ...），必须参与引用计算 */
  scene: string;
  refKey: string;
}

function hmacRef(refKey: string, parts: (string | number)[]): string {
  return createHmac("sha256", refKey).update(parts.join("\u0000"), "utf8").digest("hex").slice(0, 32);
}

/**
 * 知识对象引用（AB-03 / D13）。
 *
 * **稳定身份**：只绑定数据域 + 实体身份。
 *  - 同一实体在同一数据域内，知识版本更新（revision / 来源指纹 / 依赖变化）
 *    时本引用**保持不变**，因此可作为"同一个知识对象"的长期标识；
 *  - 不含场景：同一实体在 pn_search / pn_detail 下得到同一对象引用；
 *  - 不含内部事实 ID、路径或证据引用。
 *
 * 数据域隔离：datasetId 参与计算，隔离域与生产域的引用不可互换。
 */
export function knowledgeRef(ctx: RefContext, candidate: ApprovedCandidate): string {
  return `kref_${hmacRef(ctx.refKey, ["pn", ctx.datasetId, candidate.entityId])}`;
}

/**
 * 知识版本引用（AB-03 / D13）。
 *
 * **版本快照**：绑定数据域 + 场景 + 实体 + 投影 revision + 来源指纹 + 依赖摘要。
 * 任一项变化（含换场景、来源内容变更、依赖版本变化）都会得到不同引用，
 * 因此"同一知识对象的同一版本"可稳定复现，且不能跨场景复用。
 */
export function knowledgeVersionRef(ctx: RefContext, candidate: ApprovedCandidate): string {
  return `kver_${hmacRef(ctx.refKey, [
    "pnv",
    ctx.datasetId,
    ctx.scene,
    candidate.entityId,
    candidate.projectionRevision,
    candidate.sourceFingerprint,
    candidate.dependenciesDigest,
  ])}`;
}

/**
 * 引用作用域（AB-03）。
 *
 * 实体 ID 由本地自增主键产生，**跨环境（隔离域 ↔ 生产域、不同实例）的
 * 稳定性与映射均未经证实**。因此引用只在本环境内有效，不宣称支持
 * 跨环境持久化关联；需要跨环境对齐时必须另行建立显式映射并单独验收。
 */
export const MATCH_REF_SCOPE = "ENVIRONMENT_LOCAL" as const;

function toCandidateView(ctx: RefContext, candidate: ApprovedCandidate): MatchCandidateView {
  return {
    knowledge_ref: knowledgeRef(ctx, candidate),
    number: candidate.values.number,
    name: candidate.values.name,
    name_en: candidate.values.nameEn,
    brand: candidate.values.brand,
    equipment: [...candidate.values.equipment],
    verification_status: candidate.values.verificationStatus,
    projection_revision: candidate.projectionRevision,
    knowledge_version_ref: knowledgeVersionRef(ctx, candidate),
  };
}

function normalizeHint(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "");
}

/** 品牌提示只能用于保守核对：未登记/不一致均不得自动采纳。 */
export function brandHintConflict(hint: string | null, brand: string | null): boolean {
  if (!hint) return false;
  if (!brand) return true;
  return normalizeHint(hint) !== normalizeHint(brand);
}

/** 型号提示只能用于核对：无可靠适配事实时不得据此升级为唯一匹配。 */
export function modelHintUnverified(hint: string | null, equipment: string[]): boolean {
  if (!hint) return false;
  const needle = normalizeHint(hint);
  return !equipment.some((entry) => normalizeHint(entry).includes(needle));
}

function baseRow(sourceRowId: string, status: MatchStatus, reason: string | null): MatchRowView {
  return {
    source_row_id: sourceRowId,
    status,
    matched: null,
    candidates: [],
    match_method: null,
    reason_code: reason,
    confirm_required: true,
  };
}

/**
 * D03 泛化披露码：被扣留（未批准/依赖失效/指纹变化）与不在公开资格集合内
 * 共用同一个原因码，不区分"不存在/被扣留/不合格"。
 * 调用方只能得到"当前不可披露"，得不到 ID、值或数量。
 */
export const BLOCKED_REASON = "UNAVAILABLE_BY_POLICY";

/**
 * 歧义原因码：**已证候选不完整**（原五态契约 AMBIGUOUS 的既定含义）。
 *
 * 当同一命中集合里既有可披露候选、又有不可披露候选时，"唯一性"无法证明，
 * 因此不能返回单一 matched。该码只说明"候选集合不完整"，不携带：
 *  - 被扣留记录的条数（不能反推 1 条还是 3 条）；
 *  - 被扣留记录的身份（entityId / 件号 / 值）；
 *  - 被扣留的具体原因（未批准投影 / 依赖失效 / 指纹变化 / 不合格）。
 */
export const CANDIDATE_SET_INCOMPLETE = "CANDIDATE_SET_INCOMPLETE";

function visibleCandidates(slots: readonly CandidateSlot[]): ApprovedCandidate[] {
  const out: ApprovedCandidate[] = [];
  for (const slot of slots) if (slot.approved) out.push(slot.approved);
  return out;
}

/**
 * 单行五态判定。调用方负责提供证据槽位；本函数不做任何查询或写入。
 *
 * 五态语义（D13 / 原契约，ROUND-11 收口后严格执行）：
 *  - **唯一性无法证明**（多候选、混合批准/扣留、候选集合不完整）一律不得
 *    返回单一 `matched`；只能返回 AMBIGUOUS + 允许披露的 `candidates`，
 *    由调用方人工确认，绝不自动采用；
 *  - 混合扣留（可见 1 条 + 不可见 N 条）→ AMBIGUOUS + `CANDIDATE_SET_INCOMPLETE`，
 *    不输出 `MULTIPLE_CANDIDATES` / `CANDIDATE_LIMIT`（二者会泄露"还有记录"），
 *    也不披露扣留数量、身份与具体原因；
 *  - 可见 0 条 → BLOCKED + 统一泛化码，不区分不存在/被扣留/不合格；
 *  - 可见 > 1 条 → AMBIGUOUS，仅当**全部候选可见**时才允许 `CANDIDATE_LIMIT`；
 *  - 规范化命中永不升级为精确；只有"可见且集合完整"的单条规范化命中
 *    才是 MATCH_CANDIDATE（仍需人工确认）。
 */
export function decideRow(input: MatchRowInput, evidence: RowEvidence, ctx: RefContext): MatchRowView {
  if (!input.raw_pn) {
    return baseRow(input.source_row_id, "UNKNOWN", "RAW_PN_MISSING");
  }

  if (evidence.exact.length > 0) {
    const approved = visibleCandidates(evidence.exact);
    const mixed = evidence.exact.length > approved.length;

    if (approved.length === 0) {
      return baseRow(input.source_row_id, "BLOCKED", BLOCKED_REASON);
    }

    if (approved.length > 1) {
      const limit = !mixed && (evidence.exactOverflow || approved.length > MATCH_MAX_CANDIDATES);
      return {
        ...baseRow(input.source_row_id, "AMBIGUOUS", limit ? "CANDIDATE_LIMIT" : "MULTIPLE_CANDIDATES"),
        candidates: approved.slice(0, MATCH_MAX_CANDIDATES).map((c) => toCandidateView(ctx, c)),
        match_method: "EXACT_NUMBER",
      };
    }

    const hit = approved[0];
    if (brandHintConflict(input.brand_hint, hit.values.brand)) {
      return {
        ...baseRow(input.source_row_id, "AMBIGUOUS", "BRAND_HINT_UNVERIFIED"),
        candidates: [toCandidateView(ctx, hit)],
        match_method: "EXACT_NUMBER",
      };
    }

    if (mixed) {
      // 存在不可披露的同号记录：唯一性无法证明。
      // 按原歧义语义处理——不返回单一 matched，只给允许披露的候选，
      // 且不披露扣留数量 / 身份 / 具体原因。
      return {
        ...baseRow(input.source_row_id, "AMBIGUOUS", CANDIDATE_SET_INCOMPLETE),
        candidates: [toCandidateView(ctx, hit)],
        match_method: "EXACT_NUMBER",
      };
    }

    return {
      ...baseRow(
        input.source_row_id,
        "MATCH_EXACT",
        modelHintUnverified(input.model_hint, hit.values.equipment) ? "MODEL_HINT_UNVERIFIED" : null
      ),
      matched: toCandidateView(ctx, hit),
      match_method: "EXACT_NUMBER",
    };
  }

  if (evidence.normalized.length > 0) {
    const approved = visibleCandidates(evidence.normalized);
    const mixed = evidence.normalized.length > approved.length;

    if (approved.length === 0) {
      return baseRow(input.source_row_id, "BLOCKED", BLOCKED_REASON);
    }

    if (approved.length > 1) {
      const limit = !mixed && (evidence.normalizedOverflow || approved.length > MATCH_MAX_CANDIDATES);
      return {
        ...baseRow(input.source_row_id, "AMBIGUOUS", limit ? "CANDIDATE_LIMIT" : "MULTIPLE_CANDIDATES"),
        candidates: approved.slice(0, MATCH_MAX_CANDIDATES).map((c) => toCandidateView(ctx, c)),
        match_method: "NORMALIZED_NUMBER",
      };
    }

    const hit = approved[0];
    if (brandHintConflict(input.brand_hint, hit.values.brand)) {
      return {
        ...baseRow(input.source_row_id, "AMBIGUOUS", "BRAND_HINT_UNVERIFIED"),
        candidates: [toCandidateView(ctx, hit)],
        match_method: "NORMALIZED_NUMBER",
      };
    }

    // 规范化匹配永不升级为精确；混合扣留时唯一性同样无法证明，
    // 因此不返回单一 matched，改按歧义语义只给允许披露的候选。
    if (mixed) {
      return {
        ...baseRow(input.source_row_id, "AMBIGUOUS", CANDIDATE_SET_INCOMPLETE),
        candidates: [toCandidateView(ctx, hit)],
        match_method: "NORMALIZED_NUMBER",
      };
    }

    return {
      ...baseRow(input.source_row_id, "MATCH_CANDIDATE", "NORMALIZED_CANDIDATE_NOT_CONFIRMED"),
      matched: toCandidateView(ctx, hit),
      match_method: "NORMALIZED_NUMBER",
    };
  }

  if (evidence.existsButNotEligible) {
    return baseRow(input.source_row_id, "BLOCKED", BLOCKED_REASON);
  }

  return baseRow(input.source_row_id, "UNKNOWN", "NO_RECORD");
}

/** 组装响应；行顺序与请求一致，不合并、不排序。 */
export function buildMatchResponse(
  input: MatchRequest,
  evidence: Map<string, RowEvidence>,
  ctx: RefContext,
  generatedAt: string
): MatchResponse {
  const empty: RowEvidence = {
    exact: [],
    exactOverflow: false,
    normalized: [],
    normalizedOverflow: false,
    existsButNotEligible: false,
  };
  return {
    contract_version: MATCH_CONTRACT_VERSION,
    request_id: input.request_id,
    knowledge_dataset_id: ctx.datasetId,
    knowledge_scene: ctx.scene,
    ref_scope: MATCH_REF_SCOPE,
    policy_version: MATCH_POLICY_VERSION,
    generated_at: generatedAt,
    rows: input.rows.map((row) => decideRow(row, evidence.get(row.source_row_id) ?? empty, ctx)),
  };
}
