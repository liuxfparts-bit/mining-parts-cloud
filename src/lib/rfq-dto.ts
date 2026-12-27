/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / C 线
 * RFQ 出口的显式字段白名单与披露策略（不改变 G1–G5/G3b 与状态机）
 * ----------------------------------------------------------------------------
 * 依据：02-RFQ-SECURITY-DESIGN §2/§3、D05、D06。
 *  - 公共列表/详情只输出"采购需求自身"的合法字段，不整行序列化；
 *  - 联系人默认仅发布者本人与管理员可见（同企业非发布者不自动扩大）；
 *  - 明细图片/描述/附件不随匿名公共响应序列化，只经既有 /uploads ACL 单独下载；
 *  - 关联件号只作为采购方声明（partNumberStr）展示，不取数据库知识值做公共回退；
 *  - 所有私有响应 private,no-store。
 * ============================================================================
 */
import type { Prisma } from "@prisma/client";
import { preparePublicText } from "@/lib/public-text-policy";

export type RfqViewMode = "ADMIN" | "OWNER" | "MEMBER" | "SUPPLIER" | "PUBLIC";

/**
 * 视图分类（C02）。
 *
 * 关键区分：**"能读这条公共需求" ≠ "是发布方同企业成员"**。
 * 任何登录采购商都能读 REAL+PUBLIC 的公共需求，但只有
 *   - 发布者本人（OWNER），或
 *   - 与 rfq.companyID 相同的采购企业成员（MEMBER）
 * 才获得明细图片/描述等对象级视图；其它公开需求读取者一律 PUBLIC。
 * 供应商必须是被授权对象（matched/public）才是 SUPPLIER。
 */
export function resolveRfqViewMode(input: {
  role: string | null | undefined;
  isOwner: boolean;
  isCompanyMember: boolean;
  isMatchedSupplier: boolean;
}): RfqViewMode {
  if (input.role === "ADMIN") return "ADMIN";
  if (input.isOwner) return "OWNER";
  if (input.role === "BUYER" && input.isCompanyMember) return "MEMBER";
  if (input.role === "SUPPLIER" && input.isMatchedSupplier) return "SUPPLIER";
  return "PUBLIC";
}

/** 联系人（姓名/电话/邮箱/WhatsApp）披露：仅发布者本人与管理员。 */
export function canDiscloseContact(view: RfqViewMode): boolean {
  return view === "OWNER" || view === "ADMIN";
}

/** 明细图片与描述：匿名公共视图不序列化；有对象访问权的采购方/供应商/管理员可见。 */
export function canDiscloseItemDetail(view: RfqViewMode): boolean {
  return view !== "PUBLIC";
}

/** 报价与比价：发布者本人/管理员全见，供应商仅见自己的（由查询条件保证）。 */
export function canDiscloseAllQuotes(view: RfqViewMode): boolean {
  return view === "OWNER" || view === "ADMIN";
}

/**
 * 供应商侧对采购方联系人（姓名/电话）的披露开关。
 *
 * 依据 D05 与 02-RFQ-SECURITY-DESIGN §2：供应商默认不获取采购方联系人，
 * 一律走平台既有询价/报价/邀请通道。只有负责人另行批准"直联授权字段、对象、
 * 期限"后才可将本常量置为 true（并补充对应授权校验），不得由环境变量临时放宽。
 */
export const SUPPLIER_BUYER_CONTACT_DISCLOSURE_APPROVED = false;

export function supplierVisibleBuyerContact(input: {
  contactName?: string | null;
  contactPhone?: string | null;
}): { name: string | null; phone: string | null } {
  if (!SUPPLIER_BUYER_CONTACT_DISCLOSURE_APPROVED) return { name: null, phone: null };
  return { name: input.contactName ?? null, phone: input.contactPhone ?? null };
}

/* ==========================================================================
 * C04：正式经营 REAL 与历史 TEST/UNKNOWN 的边界
 * --------------------------------------------------------------------------
 * - 公共/经营出口一律 REAL + PUBLIC（PUBLIC_RFQ_WHERE）；
 * - 历史 TEST/UNKNOWN 不删除、不改写，保留原隔离与审计恢复能力：
 *   管理员与发布者本人仍可经既有 canUserReadRfq 读取（该文件为冻结规则，不在此修改）；
 * - 二者不混入同一枚举：公共列表/API 不得出现 TEST/UNKNOWN。
 * ========================================================================== */
export const RFQ_OPERATING_AUTHENTICITY = "REAL" as const;
export const RFQ_HISTORICAL_AUTHENTICITY = ["TEST", "UNKNOWN"] as const;

/** 公共经营出口的唯一枚举条件。 */
export const PUBLIC_RFQ_WHERE = {
  visibility: "PUBLIC",
  businessAuthenticity: RFQ_OPERATING_AUTHENTICITY,
} satisfies Prisma.RFQWhereInput;

export function isOperatingRfq(rfq: { businessAuthenticity?: string | null }): boolean {
  return rfq.businessAuthenticity === RFQ_OPERATING_AUTHENTICITY;
}

/** 历史数据仅用于审计/恢复，不得进入经营流程。 */
export function isHistoricalRfq(rfq: { businessAuthenticity?: string | null }): boolean {
  return (RFQ_HISTORICAL_AUTHENTICITY as readonly string[]).includes(rfq.businessAuthenticity ?? "");
}

/* ==========================================================================
 * C03：公共需求自由文本的安全处理
 * --------------------------------------------------------------------------
 * 采购方会在标题/名称/描述里直接写手机号、邮箱、微信、外链（"加我微信 xxx"）。
 * 这些文本一旦进入公共列表/详情，等于绕过"联系人默认不披露"。
 *
 * 处理原则：**只脱敏联系方式形态，保留采购信息**。
 *  - 件号类字段不套用手机号规则（11 位件号不能被误伤）；
 *  - 数量/单位/型号/品牌/交货地等正常内容原样保留；
 *  - 脱敏结果使用固定占位符，便于人工识别"此处原本有联系方式"。
 * ========================================================================== */
/**
 * 公共自由文本处置（C-F03）。
 *
 * 已迁移到 public-text-policy：复用 s1-projection 的敏感内容检测口径，
 * 区分"整段扣留（客户/合同编号、凭证标记、内部证据引用、绝对路径）"、
 * "替换占位（电话/邮箱/外链/IM）"与"原样保留（件号/型号/品牌/数量/预算）"。
 * 注意：检测不等于审核，公开审批仍由既有发布/审核流程决定。
 */
export { PUBLIC_TEXT_MAX } from "@/lib/public-text-policy";

export function sanitizePublicText(
  value: string | null | undefined,
  options: { redactPhoneDigits?: boolean; max?: number } = {}
): string | null {
  return preparePublicText(value, options);
}

/* ==========================================================================
 * C01：上传文件的真实归属与精确引用
 * --------------------------------------------------------------------------
 * 原实现用 `contains: url` 做子串匹配，并且把"公共 RFQ 可读"直接当成
 * "附件可下载"。两者都必须收紧：
 *  - 引用必须**逐项全等**（`a.jpg` 不得匹配 `a.jpg.bak` 或 `aa.jpg`）；
 *  - 附件下载必须有对象级访问权（发布者/同企业成员/被授权供应商/管理员），
 *    匿名与"只是能读公共需求"的其它采购方都不行。
 * ========================================================================== */
export interface RfqObjectAccessFacts {
  isAdmin: boolean;
  isOwner: boolean;
  isCompanyMember: boolean;
  isMatchedSupplier: boolean;
}

/** 询价图片/附件：对象级访问权。 */
export function canReadRfqAttachment(facts: RfqObjectAccessFacts): boolean {
  return facts.isAdmin || facts.isOwner || facts.isCompanyMember || facts.isMatchedSupplier;
}

/**
 * 报价附件（C-F01 / D11）：管理员、该报价所属供应商、询价发布者本人。
 *
 * 同企业非发布者成员**不**因企业归属自动取得报价附件权限——
 * 报价内容本身也不对该角色开放，附件授权必须与内容授权一致。
 */
export function canReadQuoteAttachment(facts: RfqObjectAccessFacts & { isQuoteSupplier: boolean }): boolean {
  return facts.isAdmin || facts.isQuoteSupplier || facts.isOwner;
}

/** 解析存储形态的 URL 列表（JSON 数组或历史逗号分隔）。 */
export function parseStoredUrlList(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is string => typeof item === "string").map((item) => item.trim());
    } catch {
      return [];
    }
  }
  return trimmed.split(",").map((item) => item.trim()).filter(Boolean);
}

/** 精确引用：存储列表中存在与 url 完全相同的条目。 */
export function uploadRefListed(raw: unknown, url: string): boolean {
  if (!url) return false;
  return parseStoredUrlList(raw).some((item) => item === url);
}

/* ==========================================================================
 * 上传地址白名单：只接受平台自身 /uploads/<scope>/<principal>/<file> 形态。
 * 任何绝对 URL、协议相对 URL、路径穿越、未知 scope 一律视为不可渲染。
 * ========================================================================== */
const UPLOAD_RE = /^\/uploads\/([A-Za-z0-9_-]+)\/((?:buyer|supplier|admin)-[1-9]\d*)\/([A-Za-z0-9._-]+)$/;

export function safeStoredUploadUrl(value: unknown, allowedScopes: readonly string[]): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  const match = UPLOAD_RE.exec(trimmed);
  if (!match) return null;
  const [, scope, , file] = match;
  if (!allowedScopes.includes(scope)) return null;
  if (file === "." || file === ".." || file.includes("..")) return null;
  return trimmed;
}

export function safeUploadList(value: unknown, allowedScopes: readonly string[]): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const safe = safeStoredUploadUrl(item, allowedScopes);
    if (safe && !out.includes(safe)) out.push(safe);
  }
  return out.slice(0, 10);
}

/* ==========================================================================
 * 公共询价列表（/rfqs 页面与 GET /api/rfq）
 * ========================================================================== */
export const RFQ_PUBLIC_LIST_SELECT = {
  id: true,
  rfqNo: true,
  title: true,
  status: true,
  purchaseType: true,
  createdAt: true,
  expiresAt: true,
  region: true,
  quantity: true,
  unit: true,
  partNumberStr: true,
  brandName: true,
  equipmentModel: true,
  productName: true,
  deliveryLocation: true,
  incoterm: true,
  visibility: true,
  businessAuthenticity: true,
  items: { select: { id: true } },
} satisfies Prisma.RFQSelect;

export interface PublicRfqListItem {
  id: number;
  rfqNo: string | null;
  title: string;
  status: string;
  purchaseType: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  region: string | null;
  quantity: number;
  unit: string | null;
  partNumberStr: string | null;
  brandName: string | null;
  equipmentModel: string | null;
  productName: string | null;
  deliveryLocation: string | null;
  incoterm: string | null;
  itemCount: number;
}

type PublicRfqListRow = {
  id: number;
  rfqNo: string | null;
  title: string;
  status: string;
  purchaseType: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  region: string | null;
  quantity: number;
  unit: string | null;
  partNumberStr: string | null;
  brandName: string | null;
  equipmentModel: string | null;
  productName: string | null;
  deliveryLocation: string | null;
  incoterm: string | null;
  items: { id: number }[];
};

/** 只从显式字段构造公共列表项，禁止整行展开；自由文本经 C03 脱敏。 */
export function toPublicRfqListItem(row: PublicRfqListRow): PublicRfqListItem {
  return {
    id: row.id,
    rfqNo: row.rfqNo ?? null,
    title: sanitizePublicText(row.title, { max: 200 }) ?? "",
    status: row.status,
    purchaseType: row.purchaseType ?? null,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt ?? null,
    region: row.region ?? null,
    quantity: row.quantity,
    unit: row.unit ?? null,
    partNumberStr: sanitizePublicText(row.partNumberStr, { redactPhoneDigits: false, max: 100 }),
    brandName: sanitizePublicText(row.brandName, { redactPhoneDigits: false, max: 100 }),
    equipmentModel: sanitizePublicText(row.equipmentModel, { redactPhoneDigits: false, max: 100 }),
    productName: sanitizePublicText(row.productName, { max: 200 }),
    deliveryLocation: sanitizePublicText(row.deliveryLocation, { max: 100 }),
    incoterm: row.incoterm ?? null,
    itemCount: Array.isArray(row.items) ? row.items.length : 0,
  };
}

/* ==========================================================================
 * 询价详情（SSR 页面）
 * ========================================================================== */
export const RFQ_DETAIL_ITEM_SELECT = {
  id: true,
  seq: true,
  brandName: true,
  equipmentModel: true,
  productName: true,
  partNumberStr: true,
  quantity: true,
  unit: true,
  description: true,
  images: true,
  partNumber: { select: { number: true, slug: true } },
} satisfies Prisma.RFQItemSelect;

export const RFQ_DETAIL_BASE_SELECT = {
  id: true,
  rfqNo: true,
  title: true,
  status: true,
  purchaseType: true,
  createdAt: true,
  expiresAt: true,
  deliveryLocation: true,
  incoterm: true,
  contactName: true,
  contactPhone: true,
  contactEmail: true,
  whatsapp: true,
  visibility: true,
  businessAuthenticity: true,
  userID: true,
  companyID: true,
  matchedSuppliers: true,
  quantity: true,
  unit: true,
  partNumberStr: true,
  brandName: true,
  equipmentModel: true,
  productName: true,
  items: { select: RFQ_DETAIL_ITEM_SELECT, orderBy: { seq: "asc" } },
} satisfies Prisma.RFQSelect;

export const RFQ_QUOTE_VIEW_SELECT = {
  id: true,
  versionNo: true,
  businessAuthenticity: true,
  supplierId: true,
  status: true,
  quotedCount: true,
  totalAmount: true,
  currency: true,
  unitPrice: true,
  remarks: true,
  stockStatus: true,
  warranty: true,
  paymentTerms: true,
  incoterm: true,
  attachments: true,
  items: {
    select: {
      id: true,
      rfqItemId: true,
      unitPrice: true,
      currency: true,
      leadTime: true,
      quality: true,
      remarks: true,
    },
    orderBy: { id: "asc" },
  },
  supplier: { select: { id: true, name: true, shortName: true, slug: true } },
} satisfies Prisma.QuoteSelect;

/** 明细图片：仅在允许披露的视图下、且地址通过白名单校验时返回。 */
export function parseRfqItemImages(raw: string | null, view: RfqViewMode): string[] {
  if (!canDiscloseItemDetail(view) || !raw) return [];
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw.split(",").map((s) => s.trim());
    }
  }
  if (!Array.isArray(parsed)) return [];
  return safeUploadList(parsed, ["rfq-image", "admin-image"]);
}

/** 报价附件：仅发布者/管理员/报价所属供应商可见，且必须是平台上传地址。 */
export function parseQuoteAttachments(raw: string | null): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  return safeUploadList(parsed, ["quote-attachment", "admin-image"]);
}
