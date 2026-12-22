import type { Prisma } from "@prisma/client";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  Building2,
  CheckCircle2,
  Globe,
  Grid2X2,
  List,
  MapPin,
  PackageSearch,
  Search,
  Send,
  ShieldCheck,
  X,
} from "lucide-react";
import Pagination from "@/components/Pagination";
import SupplierCatalogFilters, {
  type SupplierFacetGroup,
  type SupplierFacetOption,
} from "@/components/SupplierCatalogFilters";
import SupplierFilterSheet from "@/components/SupplierFilterSheet";
import SupplierProductCard from "@/components/SupplierProductCard";
import { PUBLIC_FITMENT_WHERE } from "@/lib/part-number";
import { PUBLIC_PRODUCT_WHERE, PUBLIC_SUPPLIER_WHERE } from "@/lib/public-product";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 20;
const SORT_KEYS = ["newest", "price_asc", "price_desc", "name_asc"] as const;
type SortKey = (typeof SORT_KEYS)[number];

const SORT_LABELS: Record<SortKey, string> = {
  newest: "最新收录",
  price_asc: "价格由低到高",
  price_desc: "价格由高到低",
  name_asc: "产品名称",
};

const LEVEL_LABEL: Record<string, { label: string; className: string }> = {
  GOLD: { label: "金牌供应商", className: "border-amber-200 bg-amber-50 text-amber-700" },
  SILVER: { label: "银牌供应商", className: "border-slate-200 bg-slate-50 text-slate-600" },
  BRONZE: { label: "铜牌供应商", className: "border-orange-200 bg-orange-50 text-orange-700" },
  FREE: { label: "免费会员", className: "border-slate-200 bg-slate-50 text-slate-500" },
};

const PN_STATUS_LABEL: Record<string, string> = {
  VERIFIED: "件号已核验",
  UNVERIFIED: "件号待核实",
};

type FilterValues = {
  q: string;
  category: string;
  brand: string;
  equipmentType: string;
  pnStatus: string;
  sort: SortKey;
  view: "grid" | "list";
  page: number;
};

function cleanParam(value: string | undefined, max = 100) {
  return String(value || "").trim().slice(0, max);
}

function intParam(value: string | undefined) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

function buildFacetGroup(
  key: SupplierFacetGroup["key"],
  label: string,
  counts: Map<string, { label: string; count: number }>
): SupplierFacetGroup | null {
  const options: SupplierFacetOption[] = Array.from(counts.entries())
    .filter(([value]) => Boolean(value))
    .map(([value, item]) => ({ value, label: item.label, count: item.count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN"));
  // Current data has only one public product. Do not render a facet whose
  // options are all single-valued or empty: it would be an empty filter UI.
  return options.length >= 2 ? { key, label, options } : null;
}

export default async function SupplierDetailPage({
  params,
  searchParams,
}: {
  params: { slug: string };
  searchParams: {
    q?: string;
    category?: string;
    brand?: string;
    equipmentType?: string;
    pnStatus?: string;
    sort?: string;
    view?: string;
    page?: string;
  };
}) {
  const supplier = await prisma.supplier.findFirst({
    where: { slug: params.slug, ...PUBLIC_SUPPLIER_WHERE },
    select: {
      id: true,
      slug: true,
      name: true,
      nameEn: true,
      shortName: true,
      province: true,
      city: true,
      address: true,
      website: true,
      mainBusiness: true,
      mainBrands: true,
      mainEquipment: true,
      description: true,
      verifiedStatus: true,
      memberLevel: true,
    },
  });
  if (!supplier) notFound();

  const q = cleanParam(searchParams.q, 100);
  const category = cleanParam(searchParams.category, 80);
  const brand = String(intParam(searchParams.brand) || "");
  const equipmentType = cleanParam(searchParams.equipmentType, 60);
  const rawPnStatus = cleanParam(searchParams.pnStatus, 20);
  const pnStatus = rawPnStatus === "VERIFIED" || rawPnStatus === "UNVERIFIED" ? rawPnStatus : "";
  const sort: SortKey = SORT_KEYS.includes(searchParams.sort as SortKey)
    ? (searchParams.sort as SortKey)
    : "newest";
  const view: "grid" | "list" = searchParams.view === "list" ? "list" : "grid";

  const baseWhere: Prisma.ProductWhereInput = {
    supplierId: supplier.id,
    ...PUBLIC_PRODUCT_WHERE,
  };

  const filterAnd: Prisma.ProductWhereInput[] = [];
  if (q) {
    filterAnd.push({
      OR: [
        { name: { contains: q, mode: "insensitive" } },
        { nameEn: { contains: q, mode: "insensitive" } },
        { partNumber: { number: { contains: q, mode: "insensitive" } } },
        { partNumber: { name: { contains: q, mode: "insensitive" } } },
        { partNumber: { brand: { name: { contains: q, mode: "insensitive" } } } },
      ],
    });
  }
  if (category) {
    filterAnd.push({ partNumber: { category } });
  }
  if (brand) {
    filterAnd.push({ partNumber: { brandId: Number.parseInt(brand, 10) } });
  }
  if (equipmentType) {
    filterAnd.push({
      partNumber: {
        equipmentRelations: {
          some: {
            ...PUBLIC_FITMENT_WHERE,
            equipmentModel: { status: "ACTIVE", equipmentType },
          },
        },
      },
    });
  }
  if (pnStatus) {
    filterAnd.push({ partNumber: { verificationStatus: pnStatus } });
  }

  const filteredWhere: Prisma.ProductWhereInput = {
    ...baseWhere,
    ...(filterAnd.length ? { AND: filterAnd } : {}),
  };

  const orderBy: Prisma.ProductOrderByWithRelationInput[] =
    sort === "price_asc"
      ? [{ price: { sort: "asc", nulls: "last" } }, { id: "desc" }]
      : sort === "price_desc"
        ? [{ price: { sort: "desc", nulls: "last" } }, { id: "desc" }]
        : sort === "name_asc"
          ? [{ name: "asc" }, { id: "desc" }]
          : [{ createdAt: "desc" }, { id: "desc" }];

  const [publicProductTotal, filteredTotal, facetRows] = await Promise.all([
    prisma.product.count({ where: baseWhere }),
    prisma.product.count({ where: filteredWhere }),
    prisma.product.findMany({
      where: baseWhere,
      select: {
        partNumber: {
          select: {
            category: true,
            verificationStatus: true,
            brandId: true,
            brand: { select: { name: true } },
            equipmentRelations: {
              where: PUBLIC_FITMENT_WHERE,
              select: { equipmentModel: { select: { equipmentType: true } } },
            },
          },
        },
      },
    }),
  ]);

  const totalPages = Math.max(1, Math.ceil(filteredTotal / PAGE_SIZE));
  const requestedPage = intParam(searchParams.page) || 1;
  const page = Math.min(Math.max(requestedPage, 1), totalPages);
  const skip = (page - 1) * PAGE_SIZE;

  const products = await prisma.product.findMany({
    where: filteredWhere,
    include: {
      partNumber: {
        include: {
          brand: { select: { id: true, name: true } },
          equipmentRelations: {
            where: PUBLIC_FITMENT_WHERE,
            include: {
              equipmentModel: {
                select: { model: true, name: true, equipmentType: true },
              },
            },
            orderBy: { id: "asc" },
          },
        },
      },
    },
    orderBy,
    skip,
    take: PAGE_SIZE,
  });

  const categoryCounts = new Map<string, { label: string; count: number }>();
  const brandCounts = new Map<string, { label: string; count: number }>();
  const equipmentCounts = new Map<string, { label: string; count: number }>();
  const pnStatusCounts = new Map<string, { label: string; count: number }>();

  for (const row of facetRows) {
    if (row.partNumber.category) {
      const current = categoryCounts.get(row.partNumber.category);
      categoryCounts.set(row.partNumber.category, {
        label: row.partNumber.category,
        count: (current?.count || 0) + 1,
      });
    }
    if (row.partNumber.brandId && row.partNumber.brand?.name) {
      const key = String(row.partNumber.brandId);
      const current = brandCounts.get(key);
      brandCounts.set(key, {
        label: row.partNumber.brand.name,
        count: (current?.count || 0) + 1,
      });
    }
    for (const relation of row.partNumber.equipmentRelations) {
      const key = relation.equipmentModel.equipmentType;
      if (!key) continue;
      const current = equipmentCounts.get(key);
      equipmentCounts.set(key, { label: key, count: (current?.count || 0) + 1 });
    }
    const status = row.partNumber.verificationStatus;
    if (status) {
      const current = pnStatusCounts.get(status);
      pnStatusCounts.set(status, {
        label: PN_STATUS_LABEL[status] || status,
        count: (current?.count || 0) + 1,
      });
    }
  }

  const facets = [
    buildFacetGroup("category", "配件分类", categoryCounts),
    buildFacetGroup("brand", "品牌", brandCounts),
    buildFacetGroup("equipmentType", "设备类型", equipmentCounts),
    buildFacetGroup("pnStatus", "件号核验", pnStatusCounts),
  ].filter((group): group is SupplierFacetGroup => Boolean(group));

  const basePath = `/suppliers/${supplier.slug}`;
  const values: FilterValues = {
    q,
    category,
    brand,
    equipmentType,
    pnStatus,
    sort,
    view,
    page,
  };

  const makeHref = (overrides: Partial<Record<keyof FilterValues, string | number>> = {}) => {
    const sp = new URLSearchParams();
    const next = { ...values, ...overrides };
    if (String(next.q || "")) sp.set("q", String(next.q));
    if (String(next.category || "")) sp.set("category", String(next.category));
    if (String(next.brand || "")) sp.set("brand", String(next.brand));
    if (String(next.equipmentType || "")) sp.set("equipmentType", String(next.equipmentType));
    if (String(next.pnStatus || "")) sp.set("pnStatus", String(next.pnStatus));
    if (String(next.sort || "newest") !== "newest") sp.set("sort", String(next.sort));
    if (String(next.view || "grid") !== "grid") sp.set("view", String(next.view));
    if (Number(next.page || 1) > 1) sp.set("page", String(next.page));
    const query = sp.toString();
    return query ? `${basePath}?${query}` : basePath;
  };

  const resetFiltersHref = makeHref({
    category: "",
    brand: "",
    equipmentType: "",
    pnStatus: "",
    page: 1,
  });
  const clearAllHref = makeHref({
    q: "",
    category: "",
    brand: "",
    equipmentType: "",
    pnStatus: "",
    page: 1,
  });
  const clearSearchHref = makeHref({ q: "", page: 1 });
  const supplierInquiryHref = `/rfq/create?${new URLSearchParams({
    supplier: supplier.slug,
    source: "supplier-page",
  }).toString()}`;
  const missingProductInquiryHref = `/rfq/create?${new URLSearchParams({
    supplier: supplier.slug,
    source: "supplier-missing-product",
  }).toString()}`;

  const appliedFilters: { key: string; label: string; href: string }[] = [];
  if (q) appliedFilters.push({ key: "q", label: `搜索：${q}`, href: clearSearchHref });
  if (category) {
    appliedFilters.push({
      key: "category",
      label: `分类：${category}`,
      href: makeHref({ category: "", page: 1 }),
    });
  }
  if (brand) {
    const brandLabel = facets.find((group) => group.key === "brand")?.options.find((option) => option.value === brand)?.label;
    appliedFilters.push({
      key: "brand",
      label: `品牌：${brandLabel || `#${brand}`}`,
      href: makeHref({ brand: "", page: 1 }),
    });
  }
  if (equipmentType) {
    appliedFilters.push({
      key: "equipmentType",
      label: `设备类型：${equipmentType}`,
      href: makeHref({ equipmentType: "", page: 1 }),
    });
  }
  if (pnStatus) {
    appliedFilters.push({
      key: "pnStatus",
      label: `件号状态：${PN_STATUS_LABEL[pnStatus] || pnStatus}`,
      href: makeHref({ pnStatus: "", page: 1 }),
    });
  }
  const activeFilterCount = appliedFilters.length;

  const level = LEVEL_LABEL[supplier.memberLevel] || LEVEL_LABEL.FREE;
  const locationText = [supplier.province, supplier.city, supplier.address].filter(Boolean).join(" · ");

  return (
    <div className="container pt-6 pb-28 md:py-[42px]">
      {/* 企业身份与能力区 */}
      <section className="mb-5 rounded-2xl border border-line bg-white p-5 shadow-sm md:mb-6 md:p-8">
        <div className="flex flex-col gap-5 md:flex-row md:items-start">
          <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl bg-[#eef1f3] text-2xl font-bold text-slate-700">
            {(supplier.shortName || supplier.name).slice(0, 1)}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-bold leading-tight text-ink md:text-3xl">{supplier.name}</h1>
              {supplier.verifiedStatus === "VERIFIED" && (
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700"
                  title="平台已完成该企业主体资料核验"
                >
                  <ShieldCheck size={14} /> 企业资质已核验
                </span>
              )}
              <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${level.className}`}>
                平台会员 · {level.label}
              </span>
            </div>
            {supplier.nameEn && <p className="mt-1 text-sm text-muted">{supplier.nameEn}</p>}

            <p className="mt-2 max-w-3xl text-xs leading-5 text-slate-500">
              “企业资质已核验”指平台完成企业主体资料核验；“平台会员”为企业账户等级。两者均不代表原厂授权、正品认证或产品质量保证。
            </p>

            <div className="mt-4 grid grid-cols-1 gap-x-6 gap-y-2 text-sm text-slate-600 md:grid-cols-2">
              {locationText && (
                <p className="flex items-start gap-1.5">
                  <MapPin className="mt-1 h-3.5 w-3.5 shrink-0" /> <span>{locationText}</span>
                </p>
              )}
              {supplier.website && (
                <p className="flex items-start gap-1.5">
                  <Globe className="mt-1 h-3.5 w-3.5 shrink-0" /> <span className="break-all">{supplier.website}</span>
                </p>
              )}
            </div>

            <div className="mt-5 flex flex-wrap gap-3">
              <Link
                href={supplierInquiryHref}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-ink hover:bg-[#d49215]"
              >
                <Send size={15} /> 向该供应商询价
              </Link>
              <Link
                href={missingProductInquiryHref}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-white px-4 py-2.5 text-sm text-slate-600 hover:bg-slate-50"
              >
                <PackageSearch size={15} /> 按件号找货
              </Link>
            </div>
          </div>
        </div>

        <div className="mt-6 grid grid-cols-1 gap-4 border-t border-line pt-5 text-sm md:grid-cols-3">
          <div className="rounded-xl bg-slate-50 p-4">
            <p className="flex items-center gap-1.5 text-xs text-slate-500">
              <Building2 size={14} /> 公开供货产品
            </p>
            <p className="mt-1 text-2xl font-bold text-ink">{publicProductTotal}</p>
            <p className="mt-1 text-[11px] text-slate-400">仅统计已通过平台公开资格审核的产品</p>
          </div>
          <div className="rounded-xl bg-slate-50 p-4">
            <p className="text-xs text-slate-500">主营业务</p>
            <p className="mt-1 line-clamp-3 text-sm leading-6 text-slate-700">{supplier.mainBusiness || "暂未填写"}</p>
          </div>
          <div className="rounded-xl bg-slate-50 p-4">
            <p className="text-xs text-slate-500">主营品牌 / 设备</p>
            <p className="mt-1 line-clamp-3 text-sm leading-6 text-slate-700">
              {[supplier.mainBrands, supplier.mainEquipment].filter(Boolean).join(" · ") || "暂未填写"}
            </p>
          </div>
        </div>

        {supplier.description && (
          <p className="mt-5 border-t border-line pt-5 text-sm leading-6 text-slate-600">{supplier.description}</p>
        )}
      </section>

      {/* 店内搜索 */}
      <section className="mb-5 rounded-xl border border-line bg-white p-3 shadow-sm md:p-4">
        <form action={basePath} method="get" className="flex flex-col gap-2 sm:flex-row">
          <input type="hidden" name="category" value={category} />
          <input type="hidden" name="brand" value={brand} />
          <input type="hidden" name="equipmentType" value={equipmentType} />
          <input type="hidden" name="pnStatus" value={pnStatus} />
          <input type="hidden" name="sort" value={sort} />
          <input type="hidden" name="view" value={view} />
          <label className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              name="q"
              defaultValue={q}
              maxLength={100}
              placeholder="搜索件号、产品名称或真实品牌，例如 501056"
              className="h-11 w-full rounded-lg border border-line bg-white pl-9 pr-9 text-sm outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
            />
            {q && (
              <Link
                href={clearSearchHref}
                aria-label="清除搜索"
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X size={16} />
              </Link>
            )}
          </label>
          <button
            type="submit"
            className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg bg-slate-800 px-5 text-sm font-medium text-white hover:bg-slate-700"
          >
            <Search size={15} /> 店内搜索
          </button>
        </form>
        <p className="mt-2 px-1 text-[11px] text-slate-400">仅搜索当前供应商满足公开规则的商品，不检索全站知识库或未审核记录。</p>
      </section>

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        {/* 桌面端左侧筛选 */}
        {facets.length > 0 && (
          <aside className="hidden lg:block lg:w-64 lg:shrink-0">
            <div className="sticky top-24 rounded-xl border border-line bg-white p-4 shadow-sm">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-bold text-slate-700">筛选</h2>
                {activeFilterCount > 0 && (
                  <span className="rounded-full bg-accent/20 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                    {activeFilterCount} 项
                  </span>
                )}
              </div>
              <SupplierCatalogFilters
                action={basePath}
                formId="supplier-filter-desktop"
                facets={facets}
                values={values}
                resetHref={resetFiltersHref}
              />
            </div>
          </aside>
        )}

        <section className="min-w-0 flex-1">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-slate-600">
              {activeFilterCount > 0 ? (
                <>
                  筛选结果 <b className="text-ink">{filteredTotal}</b> 个
                </>
              ) : (
                <>
                  共 <b className="text-ink">{filteredTotal}</b> 个公开商品
                </>
              )}
            </p>

            <div className="flex flex-wrap items-center gap-2">
              {facets.length > 0 && (
                <SupplierFilterSheet activeCount={activeFilterCount}>
                  <SupplierCatalogFilters
                    action={basePath}
                    formId="supplier-filter-mobile"
                    facets={facets}
                    values={values}
                    resetHref={resetFiltersHref}
                  />
                </SupplierFilterSheet>
              )}

              <form action={basePath} method="get" className="flex items-center gap-1.5">
                <input type="hidden" name="q" value={q} />
                <input type="hidden" name="category" value={category} />
                <input type="hidden" name="brand" value={brand} />
                <input type="hidden" name="equipmentType" value={equipmentType} />
                <input type="hidden" name="pnStatus" value={pnStatus} />
                <input type="hidden" name="view" value={view} />
                <select
                  name="sort"
                  defaultValue={sort}
                  aria-label="排序"
                  className="h-9 rounded-lg border border-line bg-white px-2 text-sm text-slate-600"
                >
                  {SORT_KEYS.map((key) => (
                    <option key={key} value={key}>
                      {SORT_LABELS[key]}
                    </option>
                  ))}
                </select>
                <button type="submit" className="h-9 rounded-lg border border-line bg-white px-2.5 text-xs text-slate-600 hover:bg-slate-50">
                  排序
                </button>
              </form>

              <div className="inline-flex rounded-lg border border-line bg-white p-0.5" aria-label="视图切换">
                <Link
                  href={makeHref({ view: "grid", page: 1 })}
                  aria-label="网格视图"
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-md ${view === "grid" ? "bg-slate-800 text-white" : "text-slate-500 hover:bg-slate-50"}`}
                >
                  <Grid2X2 size={15} />
                </Link>
                <Link
                  href={makeHref({ view: "list", page: 1 })}
                  aria-label="列表视图"
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-md ${view === "list" ? "bg-slate-800 text-white" : "text-slate-500 hover:bg-slate-50"}`}
                >
                  <List size={15} />
                </Link>
              </div>
            </div>
          </div>

          {appliedFilters.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-400">已应用</span>
              {appliedFilters.map((filter) => (
                <Link
                  key={filter.key}
                  href={filter.href}
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs text-blue-700 hover:bg-blue-100"
                  title="移除此筛选"
                >
                  <span className="truncate">{filter.label}</span>
                  <X size={12} className="shrink-0" />
                </Link>
              ))}
              <Link href={resetFiltersHref} className="text-xs text-slate-500 underline decoration-slate-300 underline-offset-2 hover:text-slate-700">
                清除全部筛选
              </Link>
            </div>
          )}

          {products.length === 0 ? (
            <div className="rounded-xl border border-line bg-white p-8 text-center md:p-12">
              <PackageSearch className="mx-auto mb-3 text-slate-300" size={42} />
              <p className="text-lg font-semibold text-ink">没有找到匹配的公开商品</p>
              <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-slate-500">
                当前目录只展示该供应商满足平台公开规则的真实产品。可以调整关键词或清除筛选，也可以按件号向该供应商发起定向询价。
              </p>
              <div className="mt-5 flex flex-col justify-center gap-2 sm:flex-row">
                <Link
                  href={clearAllHref}
                  className="inline-flex items-center justify-center rounded-lg border border-line bg-white px-4 py-2 text-sm text-slate-600 hover:bg-slate-50"
                >
                  清除筛选
                </Link>
                <Link
                  href={missingProductInquiryHref}
                  className="inline-flex items-center justify-center gap-1 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-ink hover:bg-[#d49215]"
                >
                  没找到商品，按件号询价 <Send size={14} />
                </Link>
              </div>
            </div>
          ) : (
            <div className={view === "grid" ? "grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3" : "space-y-3"}>
              {products.map((product) => (
                <SupplierProductCard
                  key={product.id}
                  product={product}
                  supplierSlug={supplier.slug}
                  view={view}
                />
              ))}
            </div>
          )}

          {totalPages > 1 && (
            <div className="mt-5 rounded-xl border border-line bg-white p-3">
              <Pagination
                page={page}
                totalPages={totalPages}
                total={filteredTotal}
                pageSize={PAGE_SIZE}
                pageSizes={[PAGE_SIZE]}
                makeHref={(targetPage) => makeHref({ page: targetPage })}
                label="个公开商品"
              />
            </div>
          )}

          <div className="mt-5 rounded-xl border border-dashed border-line bg-white p-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-semibold text-slate-700">目录里没有需要的件号？</p>
                <p className="mt-1 text-xs leading-5 text-slate-500">
                  按件号向该供应商询价，询价内容只发送给当前供应商；未登录时会先提示登录或完成采购企业认证。
                </p>
              </div>
              <Link
                href={missingProductInquiryHref}
                className="inline-flex shrink-0 items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm text-slate-700 hover:bg-slate-50"
              >
                <Send size={14} /> 按件号询价
              </Link>
            </div>
          </div>

          <p className="mt-5 flex items-start gap-1.5 text-[11px] leading-5 text-slate-400">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            本页仅展示已通过现有公开资格规则的供应商商品。产品图片可能为关联总成或参考图，是否与件号单件实物一致，以供应商补充和技术核对为准。
          </p>
        </section>
      </div>
    </div>
  );
}
