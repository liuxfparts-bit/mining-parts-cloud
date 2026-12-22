/**
 * ============================================================
 * P2-A 设备 ↔ 零件 公共查询层
 * ------------------------------------------------------------
 * 唯一真相：
 *  - 关系数据源 = PartNumberEquipment（非 legacy equipmentId）
 *  - 公开门槛 = PUBLIC_FITMENT_WHERE（关系 VERIFIED + 设备 ACTIVE）
 *               + PUBLIC_PN_WHERE（件号 VERIFIED + READY）
 *  - 排序确定性：partNumber.number asc, relation.id asc
 * 不新增表，不复制零件号搜索架构（分词/相关度仍由 P1-A 负责）。
 * ============================================================
 */
import type { Prisma } from "@prisma/client";
import { PUBLIC_FITMENT_WHERE, PUBLIC_PN_WHERE } from "./part-number";
import { projectionRelationFilter } from "./s1-projection";

export const EQUIPMENT_PARTS_PAGE_SIZE_DEFAULT = 20;
export const EQUIPMENT_PARTS_PAGE_SIZE_MAX = 100;

/** 关系行确定性排序（沿用页面既有 orderBy 语义，追加 id 作次级键） */
export const EQUIPMENT_PARTS_ORDER: Prisma.PartNumberEquipmentOrderByWithRelationInput[] = [
  { partNumber: { number: "asc" } },
  { id: "asc" },
];

/** 对外可见的零件字段（不含证据摘要、来源文件等审核内部字段） */
export const EQUIPMENT_PART_SELECT = {
  id: true,
  number: true,
  slug: true,
  name: true,
  nameEn: true,
  category: true,
  categoryId: true,
  brandId: true,
  verificationStatus: true,
  publishStatus: true,
  brand: { select: { id: true, name: true, nameEn: true } },
} satisfies Prisma.PartNumberSelect;

export interface EquipmentPartsQuery {
  page: number;
  pageSize: number;
  brandId: number | null;
  categoryId: number | null;
}

export type EquipmentPartsOutcome =
  | { ok: true; query: EquipmentPartsQuery }
  | { ok: false; error: string };

function parseOptionalInt(
  raw: string | null,
  name: string,
  max?: number
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: `${name} must be a positive integer` };
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) return { ok: false, error: `${name} must be >= 1` };
  if (max !== undefined && n > max) return { ok: false, error: `${name} must be <= ${max}` };
  return { ok: true, value: n };
}

export function parseEquipmentPartsParams(searchParams: URLSearchParams): EquipmentPartsOutcome {
  const page = parseOptionalInt(searchParams.get("page"), "page");
  if (!page.ok) return page;
  const pageSize = parseOptionalInt(searchParams.get("pageSize"), "pageSize", EQUIPMENT_PARTS_PAGE_SIZE_MAX);
  if (!pageSize.ok) return pageSize;
  const brandId = parseOptionalInt(searchParams.get("brandId"), "brandId");
  if (!brandId.ok) return brandId;
  const categoryId = parseOptionalInt(searchParams.get("categoryId"), "categoryId");
  if (!categoryId.ok) return categoryId;

  return {
    ok: true,
    query: {
      page: page.value === null ? 1 : page.value,
      pageSize: pageSize.value === null ? EQUIPMENT_PARTS_PAGE_SIZE_DEFAULT : pageSize.value,
      brandId: brandId.value,
      categoryId: categoryId.value,
    },
  };
}

/**
 * 组装关系表查询条件：
 *  - equipmentModelId 绑定具体设备（slug 已在调用方解析为 id 且校验 ACTIVE）
 *  - 公开门槛与 P1-A 完全一致，额外可选 brandId / categoryId 收紧
 */
export function buildEquipmentPartRelationWhere(
  equipmentModelId: number,
  brandId: number | null,
  categoryId: number | null
): Prisma.PartNumberEquipmentWhereInput {
  // KPY-V2-S1-01：业务资格谓词不变；追加"设备场景已核准值投影"前置条件，
  // 计数与列出一并受约束，未授权/已撤销的值不进入结果集。
  const partNumberWhere: Prisma.PartNumberWhereInput = { ...PUBLIC_PN_WHERE, ...projectionRelationFilter("equipment") };
  if (brandId !== null) partNumberWhere.brandId = brandId;
  if (categoryId !== null) partNumberWhere.categoryId = categoryId;

  return {
    ...PUBLIC_FITMENT_WHERE,
    equipmentModelId,
    partNumber: partNumberWhere,
  } as Prisma.PartNumberEquipmentWhereInput;
}

export interface PagePlan {
  skip: number;
  take: number;
  totalPages: number;
  hasMore: boolean;
}

export function planPage(total: number, page: number, pageSize: number): PagePlan {
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
  return {
    skip: (page - 1) * pageSize,
    take: pageSize,
    totalPages,
    hasMore: totalPages > 0 && page < totalPages,
  };
}
