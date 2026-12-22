/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / C-F03
 * 公共需求自由文本的安全处理策略
 * ----------------------------------------------------------------------------
 * 原则（明确边界，避免把"正则"当成"审核"）：
 *  1) 本模块只做**检测与处置**，不构成公开审批。是否公开仍由既有发布/审核
 *     流程决定（review-guards.ts 的人工核实要求、RFQ 发布与可见性设置）。
 *     因此返回值显式带 `basis: "DETECTION_ONLY"`，不得被解读为"已审核通过"。
 *  2) 复用既有检测机制：直接使用 s1-projection 的 SENSITIVE_PATTERNS /
 *     scanSensitiveValues（同一套敏感内容识别口径），不另建第二套规则。
 *  3) 处置分三档，而不是一律脱敏：
 *     - 扣留整段（withhold）：凭证标记、内部证据引用、绝对路径
 *       —— 出现即说明该文本本不该进入公共面，局部替换会留下误导性残句；
 *     - 替换占位（redact）：手机号/邮箱/外链/IM 号、客户/合同/采购单编号
 *       —— 只移除标识本身，采购内容与标题完整性保留（避免功能退化）；
 *     - 原样保留（allow）：件号、型号、品牌、数量、单位、交货地、预算/目标价
 *       —— 采购方主动公开的正常采购信息，不能因"含货币符号"就整段扣留。
 *  4) 件号类字段不套用手机号规则（11 位件号不能被误伤）。
 * ============================================================================
 */
import { scanSensitiveValues } from "@/lib/s1-projection";

/** 处置依据标识：仅检测，不等于审核。 */
export type PublicTextBasis = "DETECTION_ONLY";
export const PUBLIC_TEXT_BASIS: PublicTextBasis = "DETECTION_ONLY";

/**
 * 命中即整段扣留的敏感码（内部信息类）。
 * 出现凭证标记、内部证据引用或绝对路径，说明这段文本本不该进入公共面，
 * 局部替换会留下误导性残句，因此整段不公开。
 */
export const PUBLIC_TEXT_WITHHOLD_CODES = [
  "SECRET_MARKER",
  "INTERNAL_EVIDENCE_REF",
  "ABSOLUTE_PATH",
] as const;

/**
 * 命中即替换占位的敏感码。
 * - 联系方式（电话/邮箱/外链/IM）：替换后采购内容仍可读；
 * - 客户/合同/采购单编号：只替换编号本身，保留标题与需求的完整性
 *   （整段扣留会让正常询价标题变空，属功能退化）。
 */
export const PUBLIC_TEXT_REDACT_CODES = [
  "PHONE_NUMBER",
  "CONTACT_OR_EMAIL",
  "EXTERNAL_URL",
  "CUSTOMER_OR_CONTRACT_ID",
] as const;

/**
 * 明确允许原样保留的码。
 * PRICE_OR_CURRENCY 属采购方主动公开的预算/目标价，是正常采购信息，不扣留。
 */
export const PUBLIC_TEXT_ALLOW_CODES = ["PRICE_OR_CURRENCY"] as const;

export const PUBLIC_TEXT_MAX = 500;

const RE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const RE_URL = /(?:https?:\/\/|www\.)[^\s<>"'）】]+/gi;
const RE_PHONE_CN = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const RE_PHONE_INTL = /(?<!\d)\+\d[\d\s().-]{7,}\d(?!\d)/g;
const RE_IM_HANDLE = /(微信|wechat|whatsapp|telegram|skype|qq)\s*[:：]?\s*[A-Za-z0-9_.-]{4,}/gi;
/** 与 s1-projection 的 CUSTOMER_OR_CONTRACT_ID 同一口径（此处只做替换，不扣留整段）。 */
const RE_CUSTOMER_OR_CONTRACT_ID = /\b(C-0\d{2}|C-FREE-0\d|CONTRACT[-_ ]?\d{3,}|PO[-_ ]?\d{4,})\b/gi;

export interface PublicTextDecision {
  /** 可公开的值；null 表示整段扣留或原本为空。 */
  value: string | null;
  /** 是否整段扣留（标识类/内部类命中）。 */
  withheld: boolean;
  withheldCodes: string[];
  redactedCodes: string[];
  /** 处置依据：检测，不是审核。 */
  basis: PublicTextBasis;
}

/**
 * 对一段公共自由文本做检测与处置。
 *
 * @param value 原始文本
 * @param options.redactPhoneDigits=false 用于件号/型号等字段（避免 11 位件号被当手机号）
 */
export function decidePublicText(
  value: string | null | undefined,
  options: { redactPhoneDigits?: boolean; max?: number } = {}
): PublicTextDecision {
  if (typeof value !== "string") {
    return { value: null, withheld: false, withheldCodes: [], redactedCodes: [], basis: PUBLIC_TEXT_BASIS };
  }
  const max = options.max ?? PUBLIC_TEXT_MAX;
  const redactPhone = options.redactPhoneDigits !== false;
  let out = value.slice(0, max);

  const hits = scanSensitiveValues(out);
  const codes = Array.from(new Set(hits.map((hit) => hit.code)));

  const withheldCodes = codes.filter((code) =>
    (PUBLIC_TEXT_WITHHOLD_CODES as readonly string[]).includes(code)
  );
  if (withheldCodes.length > 0) {
    // 标识/内部信息：整段不公开（脱敏后仍可反推，属"不适宜公开"）。
    return {
      value: null,
      withheld: true,
      withheldCodes,
      redactedCodes: [],
      basis: PUBLIC_TEXT_BASIS,
    };
  }

  const redactedCodes = codes.filter((code) =>
    (PUBLIC_TEXT_REDACT_CODES as readonly string[]).includes(code)
  );

  out = out.replace(RE_EMAIL, "[邮箱已隐藏]");
  out = out.replace(RE_URL, "[链接已隐藏]");
  out = out.replace(RE_IM_HANDLE, "[联系方式已隐藏]");
  out = out.replace(RE_CUSTOMER_OR_CONTRACT_ID, "[编号已隐藏]");
  if (redactPhone) {
    out = out.replace(RE_PHONE_CN, "[电话已隐藏]");
    out = out.replace(RE_PHONE_INTL, "[电话已隐藏]");
  }
  out = out.trim();

  return {
    value: out.length > 0 ? out : null,
    withheld: false,
    withheldCodes: [],
    redactedCodes,
    basis: PUBLIC_TEXT_BASIS,
  };
}

/** 便捷封装：只要可公开的值。 */
export function preparePublicText(
  value: string | null | undefined,
  options: { redactPhoneDigits?: boolean; max?: number } = {}
): string | null {
  return decidePublicText(value, options).value;
}
