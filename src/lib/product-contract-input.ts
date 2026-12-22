import { isOwnedUploadUrl } from "@/lib/upload-policy";
import {
  SELECTABLE_PRODUCT_CONDITIONS,
  SOURCE_EVIDENCE_SCOPE,
  SUPPLY_NATURE_VALUES,
  parseSourceEvidence,
  type SourceEvidenceItem,
} from "@/lib/supply-contract";

/**
 * KPY-OPS-04A：供应商提交产品时的契约字段校验（创建、编辑、重新提交共用）。
 * 供货性质与产品状态没有默认值，必须由供应商明确选择；
 * “来源待确认”与“待确认”不能当作有效的新契约取值提交审核。
 */
export type ContractSelection =
  | { ok: true; provided: true; supplyNature: string; productCondition: string }
  | { ok: true; provided: false }
  | { ok: false; message: string };

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseContractSelection(body: Record<string, unknown>): ContractSelection {
  const nature = text(body.supplyNature);
  const condition = text(body.productCondition);
  if (!nature && !condition) return { ok: true, provided: false };
  if (!nature) return { ok: false, message: "请选择供货性质" };
  if (!condition) return { ok: false, message: "请选择产品状态" };
  if (!SUPPLY_NATURE_VALUES.includes(nature as (typeof SUPPLY_NATURE_VALUES)[number])) {
    return { ok: false, message: "供货性质取值无效" };
  }
  if (!SELECTABLE_PRODUCT_CONDITIONS.includes(condition as (typeof SELECTABLE_PRODUCT_CONDITIONS)[number])) {
    return { ok: false, message: "产品状态取值无效" };
  }
  return { ok: true, provided: true, supplyNature: nature, productCondition: condition };
}

export type EvidenceParse =
  | { ok: true; items: SourceEvidenceItem[] }
  | { ok: false; message: string };

const MAX_EVIDENCE_FILES = 6;

/** 来源证据清单：每个文件必须属于当前供应商、且必须是私有证据用途下刚上传的文件。 */
export function parseEvidenceItems(body: Record<string, unknown>, principal: string): EvidenceParse {
  const raw = body.sourceEvidence;
  if (raw === undefined) return { ok: true, items: [] };
  let list: unknown[] = [];
  if (typeof raw === "string") {
    if (!raw.trim()) return { ok: true, items: [] };
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      return { ok: false, message: "来源证据格式无效" };
    }
  } else if (Array.isArray(raw)) {
    list = raw;
  } else if (raw === null) {
    return { ok: true, items: [] };
  }
  if (list.length > MAX_EVIDENCE_FILES) return { ok: false, message: `来源证据最多 ${MAX_EVIDENCE_FILES} 个文件` };
  const items: SourceEvidenceItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") return { ok: false, message: "来源证据格式无效" };
    const item = entry as Record<string, unknown>;
    const url = text(item.url);
    if (!url) continue;
    if (!isOwnedUploadUrl(url, SOURCE_EVIDENCE_SCOPE, principal)) {
      return { ok: false, message: "来源证据文件不属于当前供应商或用途无效" };
    }
    items.push({
      url,
      name: text(item.name).slice(0, 120) || url.split("/").pop() || "证据文件",
      size: Number(item.size) || 0,
      mime: text(item.mime).slice(0, 100),
      uploadedAt: text(item.uploadedAt) || new Date(0).toISOString(),
    });
  }
  return { ok: true, items };
}

/** 读取产品当前已保存的证据清单中仍有效的条目（不重新校验归属，仅用于比较与展示）。 */
export function currentEvidenceItems(value: unknown): SourceEvidenceItem[] {
  return parseSourceEvidence(value).map((item) => ({
    url: item.url,
    name: item.name,
    size: Number(item.size) || 0,
    mime: item.mime,
    uploadedAt: item.uploadedAt,
  }));
}
