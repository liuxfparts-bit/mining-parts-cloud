/**
 * P1-A 零件号搜索：参数解析、分层查询条件、分页切片。
 * 纯函数、无 IO、无别名导入，便于独立编译与单测。
 * 公开门槛（PUBLIC_PN_WHERE / PUBLIC_FITMENT_WHERE）由调用方传入，本文件不重复定义策略。
 */

export interface PartNumberSearchParams {
  q: string;
  brandId: number | null;
  equipmentId: number | null;
  categoryId: number | null;
  page: number;
  pageSize: number;
}

export type ParseOutcome =
  | { ok: true; params: PartNumberSearchParams }
  | { ok: false; error: string };

export const SEARCH_PAGE_SIZE_DEFAULT = 20;
export const SEARCH_PAGE_SIZE_MAX = 100;

const BAD = Number.NaN;

function parsePositiveInt(raw: string | null): number | null {
  if (raw === null) return null;
  const s = raw.trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) return BAD;
  const n = Number(s);
  return n > 0 && n <= 2147483647 ? n : BAD;
}

export function parseSearchParams(sp: URLSearchParams): ParseOutcome {
  const q = (sp.get("q") || "").trim();

  const brandId = parsePositiveInt(sp.get("brandId"));
  const equipmentId = parsePositiveInt(sp.get("equipmentId"));
  const categoryId = parsePositiveInt(sp.get("categoryId"));
  if (Number.isNaN(brandId)) return { ok: false, error: "brandId 必须为正整数" };
  if (Number.isNaN(equipmentId)) return { ok: false, error: "equipmentId 必须为正整数" };
  if (Number.isNaN(categoryId)) return { ok: false, error: "categoryId 必须为正整数" };

  const pageRaw = parsePositiveInt(sp.get("page"));
  if (Number.isNaN(pageRaw)) return { ok: false, error: "page 必须为正整数" };
  const page = pageRaw ?? 1;

  const pageSizeRaw = parsePositiveInt(sp.get("pageSize"));
  if (Number.isNaN(pageSizeRaw)) return { ok: false, error: "pageSize 必须为正整数" };
  const pageSize = Math.min(SEARCH_PAGE_SIZE_MAX, pageSizeRaw ?? SEARCH_PAGE_SIZE_DEFAULT);

  return {
    ok: true,
    params: { q, brandId, equipmentId, categoryId, page, pageSize },
  };
}

/**
 * 分层条件：
 *   tier0 = 精确件号（number equals q）
 *   tier1 = 归一化件号精确（normalizedPartNumber equals normalized，排除 tier0）
 *   tier2 = 模糊（number/normalized/name/nameEn/品牌/设备型号/设备名包含，排除 tier0/1）
 * 无关键词时只返回一层（仅过滤条件）。
 * 三层互斥，配合 [{number asc},{id asc}] 排序即可保证稳定、不重复、不遗漏。
 */
export function buildTierWheres(
  baseWhere: Record<string, any>,
  q: string,
  normalized: string,
  fitmentWhere: Record<string, any>
): Record<string, any>[] {
  const base = baseWhere && typeof baseWhere === "object" ? baseWhere : {};
  if (!q) return [base];

  const exactNumber = { number: { equals: q, mode: "insensitive" } };
  const exactNormalized = normalized
    ? { normalizedPartNumber: { equals: normalized, mode: "insensitive" } }
    : null;

  const tiers: Record<string, any>[] = [{ ...base, ...exactNumber }];

  if (exactNormalized) {
    tiers.push({
      ...base,
      NOT: exactNumber,
      ...exactNormalized,
    });
  }

  const excludes: Record<string, any>[] = [exactNumber];
  if (exactNormalized) excludes.push(exactNormalized);

  const fitmentWithModel = (field: "model" | "name") => ({
    some: {
      AND: [fitmentWhere, { equipmentModel: { [field]: { contains: q, mode: "insensitive" } } }],
    },
  });

  const fuzzyOr: Record<string, any>[] = [
    { number: { contains: q, mode: "insensitive" } },
    ...(normalized ? [{ normalizedPartNumber: { contains: normalized, mode: "insensitive" } }] : []),
    { name: { contains: q, mode: "insensitive" } },
    { nameEn: { contains: q, mode: "insensitive" } },
    { brand: { name: { contains: q, mode: "insensitive" } } },
    { brand: { nameEn: { contains: q, mode: "insensitive" } } },
    { equipmentRelations: fitmentWithModel("model") },
    { equipmentRelations: fitmentWithModel("name") },
  ];

  tiers.push({ ...base, NOT: excludes, OR: fuzzyOr });
  return tiers;
}

export interface TierSlice {
  skip: number;
  take: number;
}

/** 按各层计数计算当前页在每一层应取的区间；跨层连续分页，不重复、不遗漏。 */
export function planSlices(counts: number[], page: number, pageSize: number): TierSlice[] {
  let skipRows = Math.max(0, (page - 1) * pageSize);
  let need = Math.max(0, pageSize);
  return counts.map((count) => {
    if (need <= 0) return { skip: 0, take: 0 };
    if (skipRows >= count) {
      skipRows -= count;
      return { skip: 0, take: 0 };
    }
    const take = Math.min(count - skipRows, need);
    const skip = skipRows;
    skipRows = 0;
    need -= take;
    return { skip, take };
  });
}
