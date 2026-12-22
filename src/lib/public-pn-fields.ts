import type { Prisma } from "@prisma/client";
import { PUBLIC_FITMENT_WHERE } from "@/lib/part-number";

/**
 * KPY-SEC-P0-02 —— 公共零件号搜索接口的**字段白名单 v2（收紧版）**。
 *
 * v1（KPY-SEC-P0-01）机制审查 PASS，但发布条件 CONDITIONAL。本轮按任务书第二阶段收紧：
 * 1) 自由文本字段 description / application / specification / material：
 *    内容无法证明可安全公开，且站内对本接口无业务依赖 → 暂不纳入公共响应；
 * 2) images：不能仅凭"协议/路径格式检查通过"认定具备公开权限（缺来源归属与授权核实能力）
 *    → 暂不纳入公共响应；
 * 3) 其余字段保持 v1 已验证口径不变。
 *
 * 设计原则（不是黑名单）：
 * - 只有本文件显式列出的字段才可能进入公共响应；
 * - 数据库新增列不会自动进入公共响应，必须在此显式登记并通过评审；
 * - 证据、来源、客户、内部标识、SEO、内部计数、原始描述、审计字段一律不登记。
 *
 * 与既有范式一致：设备页使用 src/lib/equipment-parts.ts 的 EQUIPMENT_PART_SELECT。
 */
export const PUBLIC_PN_SEARCH_SELECT = {
  id: true,
  number: true,
  slug: true,
  name: true,
  nameEn: true,
  category: true,
  categoryId: true,
  oldPartNumber: true,
  newPartNumber: true,
  alternativePartNumber: true,
  oemStatus: true,
  brandId: true,
  verificationStatus: true,
  publishStatus: true,
  supplierCount: true,
  brand: {
    select: { id: true, name: true, nameEn: true, slug: true },
  },
  equipmentRelations: {
    // 公开适配关系门槛不变：沿用 G5_FITMENT_WHERE
    where: PUBLIC_FITMENT_WHERE,
    select: {
      id: true,
      equipmentModelId: true,
      equipmentModel: {
        select: {
          id: true,
          slug: true,
          model: true,
          name: true,
          brandId: true,
          brand: { select: { id: true, name: true, nameEn: true } },
        },
      },
    },
  },
} satisfies Prisma.PartNumberSelect;

/** 顶层允许键（自检与测试用；必须与 SELECT 键集合一致） */
export const PUBLIC_PN_ALLOWED_KEYS = [
  "id",
  "number",
  "slug",
  "name",
  "nameEn",
  "category",
  "categoryId",
  "oldPartNumber",
  "newPartNumber",
  "alternativePartNumber",
  "oemStatus",
  "brandId",
  "verificationStatus",
  "publishStatus",
  "supplierCount",
  "brand",
  "equipmentRelations",
] as const;

/** 嵌套对象允许键 */
export const PUBLIC_PN_ALLOWED_NESTED_KEYS = {
  brand: ["id", "name", "nameEn", "slug"],
  equipmentRelations: ["id", "equipmentModelId", "equipmentModel"],
  equipmentModel: ["id", "slug", "model", "name", "brandId", "brand"],
  equipmentModelBrand: ["id", "name", "nameEn"],
} as const;

/**
 * 绝不允许出现在公共响应里的字段。仅用于自检断言，不参与查询。
 * v2 相较 v1 新增：description / application / specification / material / images。
 */
export const PUBLIC_PN_FORBIDDEN_FIELDS = [
  "sourceFiles",
  "evidenceSummary",
  "normalizedPartNumber",
  "numberOwnerType",
  "seoTitle",
  "seoDescription",
  "viewCount",
  "inquiryCount",
  "verified",
  "verifiedById",
  "lastVerifiedAt",
  "createdAt",
  "updatedAt",
  "drawing",
  "categoryRel",
  "products",
  "rfqs",
  "rfqItems",
  "favorites",
  // v2 收紧：自由文本与图片字段暂不公开
  "description",
  "application",
  "specification",
  "material",
  "images",
] as const;

const UNSAFE_SCHEME = /^\s*(javascript|vbscript|data|file)\s*:/i;
const DRIVE_PATH = /^[a-zA-Z]:[\\/]/;

/**
 * 图片字段安全检查（v2 **不在公共响应路径上**）。
 *
 * 保留原因：后续若具备图片归属/授权核实能力，恢复 images 输出时可复用。
 * 当前结论：仅凭协议与路径格式检查通过，不足以证明图片具备公开权限，
 * 因此 v2 直接将 images 排除在公共响应之外，而非"过滤后放行"。
 */
export function sanitizePublicImages(raw: unknown, max = 10): string | null {
  if (raw === null || raw === undefined) return null;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return null;
    try {
      parsed = JSON.parse(s);
    } catch {
      parsed = UNSAFE_SCHEME.test(s) || DRIVE_PATH.test(s) || s.includes("\\") || s.includes("..") ? [] : [s];
    }
  }
  if (!Array.isArray(parsed)) return null;
  const kept = parsed
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && v.length <= 512)
    .filter((v) => !UNSAFE_SCHEME.test(v) && !DRIVE_PATH.test(v) && !v.includes("\\") && !v.includes(".."))
    .slice(0, max);
  if (kept.length === 0) return null;
  return JSON.stringify(kept);
}

/** 把一条白名单查询结果整理成公共响应对象（唯一出口，避免漏字段） */
export function toPublicPnItem<T extends Record<string, any>>(row: T): T {
  const out: Record<string, any> = {};
  for (const key of PUBLIC_PN_ALLOWED_KEYS) {
    out[key] = row[key] ?? null;
  }
  if (Array.isArray(out.equipmentRelations)) {
    out.equipmentRelations = out.equipmentRelations.map((rel: any) => ({
      id: rel.id,
      equipmentModelId: rel.equipmentModelId,
      equipmentModel: rel.equipmentModel
        ? {
            id: rel.equipmentModel.id,
            slug: rel.equipmentModel.slug,
            model: rel.equipmentModel.model,
            name: rel.equipmentModel.name,
            brandId: rel.equipmentModel.brandId,
            brand: rel.equipmentModel.brand
              ? {
                  id: rel.equipmentModel.brand.id,
                  name: rel.equipmentModel.brand.name,
                  nameEn: rel.equipmentModel.brand.nameEn,
                }
              : null,
          }
        : null,
    }));
  }
  return out as T;
}
