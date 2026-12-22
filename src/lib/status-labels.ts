/**
 * 全站状态显示映射（仅用于 UI 展示，不改变数据库状态、筛选值或权限）。
 *
 * 设计约束：
 * 1. 按业务对象分别映射。同一个 VERIFIED / PENDING 在件号、产品、企业、适配关系中的中文含义不同。
 * 2. 映射函数只负责“原始状态值 -> 中文标签 + 颜色”；筛选、跳转、数据库查询必须继续使用原始状态值。
 * 3. 未知状态不得回退为“已审核/已发布”等业务结论，必须显示“未知状态”，并保留原始值供诊断。
 */

export type StatusDomain =
  | "partNumberVerification"
  | "publicPartNumberVerification"
  | "partNumberPublish"
  | "partNumberConfidence"
  | "productStatus"
  | "productVerification"
  | "supplierVerification"
  | "buyerVerification"
  | "fitmentVerification"
  | "fitmentEvidence"
  | "crossReferenceVerification"
  | "partNumberRequestStatus"
  | "userStatus"
  | "notificationType"
  | "feedbackEventType"
  | "rfqStatus"
  | "quoteStatus"
  | "invitationStatus";

type StatusTone = "green" | "amber" | "red" | "gray" | "blue" | "purple";

type StatusMeta = {
  label: string;
  tone: StatusTone;
  /** 是否命中了明确的业务状态映射。 */
  known: boolean;
  /** 原始状态值；未知状态展示时用于诊断。 */
  raw: string;
};

type StatusMap = Record<string, { label: string; tone: StatusTone }>;

const MAPS: Record<StatusDomain, StatusMap> = {
  // 件号：Verification / Publish / Confidence 是三个独立维度，不能混用。
  partNumberVerification: {
    VERIFIED: { label: "已核验", tone: "green" },
    UNVERIFIED: { label: "未核验", tone: "gray" },
    PENDING: { label: "待审核", tone: "amber" },
    CANDIDATE: { label: "待核实", tone: "amber" },
    CONFLICT: { label: "冲突", tone: "red" },
    REJECTED: { label: "已驳回", tone: "red" },
  },
  // 前台公开件号专用：UNVERIFIED + READY 必须显示“待核实”，不能显示“未核验/已核验”。
  publicPartNumberVerification: {
    VERIFIED: { label: "已核验", tone: "green" },
    UNVERIFIED: { label: "待核实", tone: "amber" },
    PENDING: { label: "待核实", tone: "amber" },
    CANDIDATE: { label: "待核实", tone: "amber" },
    CONFLICT: { label: "冲突", tone: "red" },
    REJECTED: { label: "已驳回", tone: "red" },
  },
  partNumberPublish: {
    READY: { label: "可公开", tone: "green" },
    HOLD: { label: "暂不公开", tone: "amber" },
    HIDDEN: { label: "已隐藏", tone: "gray" },
  },
  partNumberConfidence: {
    HIGH: { label: "高", tone: "green" },
    MEDIUM: { label: "中", tone: "amber" },
    LOW: { label: "低", tone: "red" },
  },

  // 产品发布状态与产品核验状态分开显示。
  productStatus: {
    PUBLISHED: { label: "已发布", tone: "green" },
    PENDING: { label: "审核中", tone: "amber" },
    APPROVED: { label: "审核通过待发布", tone: "blue" },
    ACTIVE: { label: "历史启用状态", tone: "gray" },
    INACTIVE: { label: "停用", tone: "gray" },
    DRAFT: { label: "草稿", tone: "gray" },
    REJECTED: { label: "已驳回", tone: "red" },
    OFFLINE: { label: "已下架", tone: "gray" },
  },
  productVerification: {
    VERIFIED: { label: "已核验", tone: "green" },
    PENDING: { label: "待审核", tone: "amber" },
    UNVERIFIED: { label: "未核验", tone: "gray" },
    REJECTED: { label: "已驳回", tone: "red" },
  },

  // 企业认证：VERIFIED 表示“已认证”，不是件号/产品语境下的“已核验”。
  supplierVerification: {
    VERIFIED: { label: "已认证", tone: "green" },
    PENDING: { label: "待审核", tone: "amber" },
    REJECTED: { label: "已驳回", tone: "red" },
    DISABLED: { label: "已禁用", tone: "gray" },
  },

  // 采购企业认证：比供应商认证多一个“未提交”，语义独立。
  buyerVerification: {
    UNSUBMITTED: { label: "未提交", tone: "gray" },
    PENDING: { label: "待审核", tone: "amber" },
    VERIFIED: { label: "已认证", tone: "green" },
    REJECTED: { label: "已驳回", tone: "red" },
  },

  // 设备适配关系：独立审核，不与件号主数据状态混用。
  fitmentVerification: {
    VERIFIED: { label: "已核验", tone: "green" },
    UNVERIFIED: { label: "未核验", tone: "gray" },
    PENDING: { label: "待审核", tone: "amber" },
    CANDIDATE: { label: "待核实", tone: "amber" },
    CONFLICT: { label: "冲突", tone: "red" },
    REJECTED: { label: "已驳回", tone: "red" },
  },
  fitmentEvidence: {
    EXPLICIT: { label: "明确", tone: "green" },
    INFERRED: { label: "推断", tone: "amber" },
    NOT_EXPLICIT: { label: "无明确", tone: "gray" },
  },

  crossReferenceVerification: {
    CANDIDATE: { label: "待核实", tone: "amber" },
    VERIFIED: { label: "已核验", tone: "green" },
    REJECTED: { label: "已驳回", tone: "red" },
  },

  // 供应商提交的新件号申请，属于申请审核流程，不等同于件号核验状态。
  partNumberRequestStatus: {
    PENDING: { label: "待审核", tone: "amber" },
    APPROVED: { label: "已通过", tone: "green" },
    REJECTED: { label: "已驳回", tone: "red" },
  },

  userStatus: {
    ACTIVE: { label: "正常", tone: "green" },
    DISABLED: { label: "已禁用", tone: "red" },
    INACTIVE: { label: "已停用", tone: "gray" },
  },

  // 通知类型：保留原始 type 值作为 title，展示时使用中文类型名。
  notificationType: {
    SYSTEM: { label: "系统通知", tone: "gray" },
    REVIEW_RESULT: { label: "审核结果", tone: "blue" },
    RFQ_INVITATION: { label: "询价邀请", tone: "blue" },
    INVITATION_QUOTED: { label: "邀请已报价", tone: "green" },
    INVITATION_REJECTED: { label: "邀请已拒绝", tone: "red" },
    BUYER_VERIFY: { label: "采购企业认证", tone: "blue" },
  },

  feedbackEventType: {
    PN_CORRECTION: { label: "件号纠错", tone: "amber" },
    SEARCH_FEEDBACK: { label: "搜索无结果反馈", tone: "blue" },
  },

  // 询价状态：供应商端、采购端、管理员端使用同一业务状态词；视角差异放到操作提示里表达。
  rfqStatus: {
    COLLECTING: { label: "征集中", tone: "green" },
    QUOTED: { label: "已报价", tone: "blue" },
    SELECTED: { label: "已选定", tone: "blue" },
    CLOSED: { label: "已关闭", tone: "gray" },
    EXPIRED: { label: "已过期", tone: "red" },
    REJECTED: { label: "已驳回", tone: "red" },
  },

  // 报价状态：ACCEPTED / REJECTED 表示采购商对报价的处理结果，供应商与采购商使用同一状态词。
  quoteStatus: {
    PENDING: { label: "待处理", tone: "amber" },
    ACCEPTED: { label: "已接受", tone: "green" },
    REJECTED: { label: "未中选", tone: "gray" },
    WITHDRAWN: { label: "已撤回", tone: "red" },
  },

  invitationStatus: {
    PENDING_VIEW: { label: "待查看", tone: "amber" },
    VIEWED: { label: "已查看", tone: "blue" },
    PENDING: { label: "待响应", tone: "amber" },
    ACCEPTED: { label: "已接受", tone: "blue" },
    REJECTED: { label: "已拒绝", tone: "red" },
    QUOTED: { label: "已报价", tone: "green" },
    EXPIRED: { label: "已过期", tone: "gray" },
    CANCELLED: { label: "已取消", tone: "gray" },
  },
};

const TONE_CLASS: Record<StatusTone, string> = {
  green: "bg-green-100 text-green-700 border-green-200",
  amber: "bg-amber-100 text-amber-800 border-amber-200",
  red: "bg-red-100 text-red-700 border-red-200",
  gray: "bg-gray-100 text-gray-600 border-gray-200",
  blue: "bg-blue-100 text-blue-700 border-blue-200",
  purple: "bg-purple-100 text-purple-700 border-purple-200",
};

function rawText(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = String(value).trim();
  return s;
}

/**
 * 返回状态展示元数据。未知状态返回“未知状态（原始值：xxx）”，绝不静默套用业务结论。
 */
export function statusMeta(domain: StatusDomain, value: unknown): StatusMeta {
  const raw = rawText(value);
  const hit = raw ? MAPS[domain][raw] : undefined;
  if (hit) return { ...hit, known: true, raw };
  return {
    label: raw ? `未知状态（原始值：${raw}）` : "未知状态（原始值：空）",
    tone: "red",
    known: false,
    raw,
  };
}

export function statusLabel(domain: StatusDomain, value: unknown): string {
  return statusMeta(domain, value).label;
}

export function statusToneClass(domain: StatusDomain, value: unknown): string {
  const meta = statusMeta(domain, value);
  return TONE_CLASS[meta.tone];
}

export function statusTitle(domain: StatusDomain, value: unknown): string {
  const meta = statusMeta(domain, value);
  return meta.known && meta.raw ? `${meta.label}（原始值：${meta.raw}）` : meta.label;
}

export function isKnownStatus(domain: StatusDomain, value: unknown): boolean {
  return statusMeta(domain, value).known;
}
