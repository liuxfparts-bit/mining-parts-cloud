import { PUBLIC_EQUIPMENT_PART_WHERE } from "@/lib/part-number";
import Link from "next/link";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import PartNumberCard from "@/components/PartNumberCard";
import SupplierCard from "@/components/SupplierCard";
import EquipmentImage from "@/components/EquipmentImage";
import RFQCard from "@/components/RFQCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PUBLIC_PRODUCT_WHERE_NESTED } from "@/lib/public-product";
import { PUBLIC_RFQ_WHERE } from "@/lib/rfq-dto";
import {
  ReadBudgetError,
  ReadOverloadedError,
  invalidateFailedProjections,
  readCandidateScopeInTx,
  withApprovedRead,
  type ScopeFailure,
} from "@/lib/s1-read-tx";
import { resolveEquipmentImageSrc } from "@/lib/public-media";
import {
  EQUIPMENT_PARTS_ORDER,
  EQUIPMENT_PARTS_PAGE_SIZE_DEFAULT,
  buildEquipmentPartRelationWhere,
  parseEquipmentPartsParams,
  planPage,
} from "@/lib/equipment-parts";

/** 单台设备允许核验的关联件号上限（与公开 API 一致）。 */
const EQUIPMENT_CANDIDATE_CAP = 2000;

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: { slug: string };
}): Promise<Metadata> {
  const eq = await prisma.equipment.findUnique({
    where: { slug: params.slug },
    include: { brand: true, _count: { select: { partNumberRelations: { where: PUBLIC_EQUIPMENT_PART_WHERE } } } },
  });
  if (!eq || eq.status !== "ACTIVE") return { title: "Equipment Not Found" };

  return {
    title: `${eq.brand.name} ${eq.model} ${eq.name} | Mining Parts Cloud`,
    description: `${eq._count.partNumberRelations} spare parts for ${eq.brand.name} ${eq.model} (${eq.equipmentType}). Find suppliers, prices and submit RFQs.`,
  };
}

export default async function EquipmentDetailPage({
  params,
  searchParams,
}: {
  params: { slug: string };
  searchParams?: Record<string, string | string[] | undefined>;
}) {
  // P2-C: 查询参数 -> 复用 P2-A 参数解析（page / pageSize / brandId / categoryId）
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams || {})) {
    if (typeof value === "string") sp.set(key, value);
  }
  const parsedParams = parseEquipmentPartsParams(sp);
  const query = parsedParams.ok
    ? parsedParams.query
    : { page: 1, pageSize: EQUIPMENT_PARTS_PAGE_SIZE_DEFAULT, brandId: null, categoryId: null };
  const invalidParam = !parsedParams.ok;

  const equipment = await prisma.equipment.findFirst({
    where: { slug: params.slug },
    include: { brand: true },
  });
  if (!equipment || equipment.status !== "ACTIVE") notFound();

  // 关系级查询：公开门槛 + 设备绑定 + 可选品牌/分类。
  // ROUND-10（AB-01/AB-02）：只复核"本设备命中的候选"，并在同一快照内完成
  // 计数、分页与展示；不再对全场景做 20000 条上限复核，也不再先 count 后过滤。
  const relationWhere = buildEquipmentPartRelationWhere(equipment.id, null, null);

  type EquipmentRead =
    | { overflow: true }
    | {
        overflow: false;
        total: number;
        plan: ReturnType<typeof planPage>;
        partNumbers: {
          id: number;
          number: string;
          slug: string;
          name: string;
          nameEn: string | null;
          category: string;
          categoryId: number | null;
          brandId: number | null;
          verificationStatus: string;
          publishStatus: string;
          brand: { id: number; name: string; nameEn: string | null; slug: string | null } | null;
          products: any[];
        }[];
        brandOptions: [number, string][];
        categoryOptions: [number, string][];
        failures: ScopeFailure[];
      };

  let read: EquipmentRead;
  try {
    read = await withApprovedRead<EquipmentRead>(async (tx) => {
      const relations = await tx.partNumberEquipment.findMany({
        where: relationWhere,
        select: { id: true, partNumberId: true, equipmentModelId: true },
        orderBy: EQUIPMENT_PARTS_ORDER,
        take: EQUIPMENT_CANDIDATE_CAP + 1,
      });
      if (relations.length > EQUIPMENT_CANDIDATE_CAP) return { overflow: true };

      const scope = await readCandidateScopeInTx(
        tx,
        "equipment",
        relations.map((row) => row.partNumberId)
      );

      // 存活集合 = 关系行 + 已核准投影 + 核准值可渲染；计数与输出共用。
      const surviving = relations
        .map((row) => {
          const projection = scope.approved.get(row.partNumberId);
          if (!projection) return null;
          const approved = projection.fieldsJson as any;
          if (!approved || typeof approved.number !== "string" || !approved.number) return null;
          if (typeof approved.name !== "string" || !approved.name) return null;
          return { row, approved };
        })
        .filter((v): v is { row: (typeof relations)[number]; approved: any } => v !== null);

      // 筛选选项：只从存活集推导（不再单独全表取样）。
      const brandMap = new Map<number, string>();
      const categoryMap = new Map<number, string>();
      for (const entry of surviving) {
        if (entry.approved.brandId !== null && entry.approved.brandName) {
          brandMap.set(entry.approved.brandId, entry.approved.brandName);
        }
        if (entry.approved.categoryId !== null && entry.approved.category) {
          categoryMap.set(entry.approved.categoryId, entry.approved.category);
        }
      }

      const filtered = surviving.filter((entry) => {
        if (query.brandId !== null && entry.approved.brandId !== query.brandId) return false;
        if (query.categoryId !== null && entry.approved.categoryId !== query.categoryId) return false;
        return true;
      });

      const total = filtered.length;
      const plan = planPage(total, query.page, query.pageSize);
      const pageRows = plan.take === 0 ? [] : filtered.slice(plan.skip, plan.skip + plan.take);
      const pageIds = pageRows.map((entry) => entry.row.partNumberId);

      const productRows = pageIds.length
        ? await tx.partNumber.findMany({
            where: { id: { in: pageIds } },
            select: {
              id: true,
              products: {
                where: PUBLIC_PRODUCT_WHERE_NESTED,
                select: {
                  id: true,
                  name: true,
                  price: true,
                  images: true,
                  supplierId: true,
                  supplier: { select: { id: true, slug: true, name: true, shortName: true, verifiedStatus: true, province: true } },
                },
              },
            },
          })
        : [];
      const productsById = new Map(productRows.map((row) => [row.id, row.products]));

      return {
        overflow: false,
        total,
        plan,
        partNumbers: pageRows.map((entry) => ({
          id: entry.row.partNumberId,
          number: entry.approved.number,
          slug: entry.approved.slug,
          name: entry.approved.name,
          nameEn: entry.approved.nameEn ?? null,
          category: entry.approved.category,
          categoryId: entry.approved.categoryId ?? null,
          brandId: entry.approved.brandId ?? null,
          verificationStatus: entry.approved.verificationStatus,
          publishStatus: entry.approved.publishStatus,
          brand: entry.approved.brandId
            ? {
                id: entry.approved.brandId,
                name: entry.approved.brandName,
                nameEn: entry.approved.brandNameEn ?? null,
                slug: entry.approved.brandSlug ?? null,
              }
            : null,
          products: productsById.get(entry.row.partNumberId) ?? [],
        })),
        brandOptions: Array.from(brandMap.entries()),
        categoryOptions: Array.from(categoryMap.entries()),
        failures: scope.failures,
      };
    });
  } catch (error) {
    if (error instanceof ReadBudgetError || error instanceof ReadOverloadedError) {
      throw new Error(`EQUIPMENT_READ_UNAVAILABLE:${error.code}`);
    }
    throw error;
  }

  // 治理失效在提交后执行，与读取结果分离。
  if (!read.overflow) await invalidateFailedProjections(read.failures);

  const { total, plan, partNumbers, brandOptions, categoryOptions } = read.overflow
    ? { total: 0, plan: planPage(0, 1, query.pageSize), partNumbers: [], brandOptions: [], categoryOptions: [] }
    : read;
  const equipmentOverflow = read.overflow;

  // 汇总供应商（基于当前页件号：READY PartNumber → PUBLISHED Product → verified supplier）
  const supplierMap = new Map<number, { name: string; slug: string; productCount: number; verified: boolean; province: string | null }>();
  for (const pn of partNumbers) {
    for (const prod of pn.products) {
      const s = prod.supplier;
      const existing = supplierMap.get(s.id);
      if (existing) existing.productCount++;
      else supplierMap.set(s.id, { name: s.shortName || s.name, slug: s.slug, productCount: 1, verified: s.verifiedStatus === "VERIFIED", province: s.province });
    }
  }
  const suppliers = Array.from(supplierMap.values()).sort((a, b) => b.productCount - a.productCount);

  const rfqs = await prisma.rFQ.findMany({
    where: PUBLIC_RFQ_WHERE,
    take: 3,
    orderBy: { createdAt: "desc" },
  });

  // 链接构造：切换筛选时回到第 1 页；切换页时保留筛选与页大小
  const hrefFor = (over: { brandId?: number | null; categoryId?: number | null; page?: number | null }) => {
    const next = new URLSearchParams();
    const brandId = over.brandId === undefined ? query.brandId : over.brandId;
    const categoryId = over.categoryId === undefined ? query.categoryId : over.categoryId;
    const page = over.page === undefined ? query.page : over.page;
    if (brandId !== null) next.set("brandId", String(brandId));
    if (categoryId !== null) next.set("categoryId", String(categoryId));
    if (page !== null && page > 1) next.set("page", String(page));
    if (query.pageSize !== EQUIPMENT_PARTS_PAGE_SIZE_DEFAULT) next.set("pageSize", String(query.pageSize));
    const qs = next.toString();
    return `/equipment/${equipment.slug}${qs ? `?${qs}` : ""}`;
  };

  const chipClass = (active: boolean) =>
    "px-3 py-1 rounded border text-xs " + (active ? "border-accent bg-accent/10 text-ink" : "border-line hover:bg-gray-50");

  return (
    <div className="container py-[42px]">
      {/* 面包屑 */}
      <div className="text-sm text-muted mb-6">
        <Link href="/" className="hover:text-accent">首页</Link> / <Link href="/equipment" className="hover:text-accent">找设备</Link> /{" "}
        <span className="text-ink">{equipment.brand.name} {equipment.model}</span>
      </div>

      {/* 设备介绍 */}
      <div className="bg-white border border-line rounded-lg p-8 mb-8">
        <div className="flex items-start gap-6 flex-wrap">
          <div className="w-40 h-40 bg-gradient-to-br from-[#35444c] to-[#17222a] rounded-lg flex items-center justify-center text-white font-bold text-center p-4 shrink-0 overflow-hidden relative">
            <EquipmentImage
              src={resolveEquipmentImageSrc(equipment.imageUrl)}
              alt={equipment.model}
              label={`${equipment.brand.name} ${equipment.model}`}
              className="absolute inset-0 w-full h-full object-cover"
            />
          </div>
          <div className="flex-1 min-w-[300px]">
            <h1 className="text-3xl font-bold mb-2">{equipment.name}</h1>
            <p className="text-muted mb-3">
              <Link href={`/brands/${equipment.brand.slug}`} className="hover:text-accent">{equipment.brand.name}</Link>
              {" · "}{equipment.brand.nameEn}
            </p>
            <div className="flex gap-2 flex-wrap mb-3">
              <Badge variant="secondary">{equipment.equipmentType}</Badge>
              {equipment.series && <Badge variant="outline">{equipment.series}</Badge>}
              {equipment.mineType && <Badge variant="outline">{equipment.mineType}</Badge>}
            </div>
            {equipment.description && <p className="text-muted">{equipment.description}</p>}
          </div>
        </div>

        {/* 设备参数表 */}
        <h3 className="text-lg font-bold mt-8 mb-4">设备参数</h3>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm border-t border-line pt-5">
          <div><span className="text-muted">制造商：</span>{equipment.manufacturer || equipment.brand.name}</div>
          <div><span className="text-muted">型号：</span>{equipment.model}</div>
          {equipment.series && <div><span className="text-muted">系列：</span>{equipment.series}</div>}
          {equipment.productionYear && <div><span className="text-muted">生产年份：</span>{equipment.productionYear}</div>}
          {equipment.mineType && <div><span className="text-muted">矿山类型：</span>{equipment.mineType}</div>}
          {equipment.application && <div><span className="text-muted">应用：</span>{equipment.application}</div>}
          <div><span className="text-muted">设备类型：</span>{equipment.equipmentType}</div>
        </div>
      </div>

      {/* 相关件号：总数来自数据库 count，列表按页取 */}
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <h2 className="text-2xl font-bold">相关件号（{total}）</h2>
        {total > 0 && <span className="text-xs text-muted">每页 {query.pageSize} 条 · 按件号升序</span>}
      </div>

      {invalidParam && (
        <div className="mb-4 rounded border border-line bg-white p-3 text-sm text-muted">
          分页或筛选参数无效，已按默认列表显示。
        </div>
      )}

      {equipmentOverflow && (
        <div className="mb-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          该设备关联件号超过单次可核验上限（{EQUIPMENT_CANDIDATE_CAP} 条），请通过品牌或分类筛选收窄范围。
        </div>
      )}

      {(brandOptions.length > 0 || categoryOptions.length > 0) && (
        <div className="mb-4 space-y-2">
          {brandOptions.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted shrink-0">品牌</span>
              <Link href={hrefFor({ brandId: null, page: null })} className={chipClass(query.brandId === null)}>全部</Link>
              {brandOptions.map(([id, name]) => (
                <Link key={id} href={hrefFor({ brandId: id, page: null })} className={chipClass(query.brandId === id)}>
                  {name}
                </Link>
              ))}
            </div>
          )}
          {categoryOptions.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted shrink-0">分类</span>
              <Link href={hrefFor({ categoryId: null, page: null })} className={chipClass(query.categoryId === null)}>全部</Link>
              {categoryOptions.map(([id, name]) => (
                <Link key={id} href={hrefFor({ categoryId: id, page: null })} className={chipClass(query.categoryId === id)}>
                  {name}
                </Link>
              ))}
            </div>
          )}
        </div>
      )}

      {total === 0 ? (
        <div className="rounded-lg border border-dashed border-line bg-white p-6 text-center text-sm text-muted mb-10">
          {query.brandId !== null || query.categoryId !== null
            ? "当前筛选条件下暂无公开关联件号。"
            : "该设备暂无已公开的关联件号。没有关联记录不代表设备不存在，仅表示当前数据库尚未建立适配关系。"}
        </div>
      ) : (
        <>
          {partNumbers.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line bg-white p-6 text-center text-sm text-muted mb-10">
              第 {query.page} 页超出范围，<Link href={hrefFor({ page: 1 })} className="text-accent hover:underline">返回第 1 页</Link>。
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-[14px] mb-6">
              {partNumbers.map((p) => {
                const prices = p.products.map((pr) => pr.price).filter((v): v is number => v !== null);
                return (
                  <PartNumberCard
                    key={p.id}
                    slug={p.slug}
                    partNumber={p.number}
                    name={p.name}
                    category={p.category}
                    brandName={p.brand?.name}
                    equipmentModel={equipment.model}
                    supplierCount={new Set(p.products.map((pr) => pr.supplierId)).size}
                    minPrice={prices.length > 0 ? Math.min(...prices) : null}
                    verificationStatus={p.verificationStatus}
                  />
                );
              })}
            </div>
          )}

          {plan.totalPages > 1 && (
            <div className="flex items-center justify-center gap-3 mb-10 text-sm">
              {query.page > 1 ? (
                <Link href={hrefFor({ page: query.page - 1 })} className="px-3 py-1.5 border rounded hover:bg-gray-50">上一页</Link>
              ) : (
                <span className="px-3 py-1.5 border rounded text-muted">上一页</span>
              )}
              <span className="text-muted">第 {query.page} / {plan.totalPages} 页</span>
              {plan.hasMore ? (
                <Link href={hrefFor({ page: query.page + 1 })} className="px-3 py-1.5 border rounded hover:bg-gray-50">下一页</Link>
              ) : (
                <span className="px-3 py-1.5 border rounded text-muted">下一页</span>
              )}
            </div>
          )}
        </>
      )}

      {/* 相关供应商（按当前页件号统计） */}
      {suppliers.length > 0 && (
        <>
          <h2 className="text-2xl font-bold mb-1">供应该设备配件的厂家（{suppliers.length}）</h2>
          <p className="text-xs text-muted mb-4">按当前页件号统计</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[14px] mb-10">
            {suppliers.map((s, i) => (
              <SupplierCard
                key={i}
                slug={s.slug}
                name={s.name}
                province={s.province}
                mainBusiness={`${s.productCount} 个相关产品`}
                verified={s.verified}
                productCount={s.productCount}
              />
            ))}
          </div>
        </>
      )}

      {/* 最新询价 */}
      {rfqs.length > 0 && (
        <>
          <h2 className="text-2xl font-bold mb-4">最新询价</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-[14px]">
            {rfqs.map((r) => (
              <RFQCard
                key={r.id}
                id={r.id}
                title={r.title}
                partNumberStr={r.partNumberStr || null}
                brandName={r.brandName}
                quantity={r.quantity}
                region={r.region}
                status={r.status}
                createdAt={r.createdAt}
              />
            ))}
          </div>
        </>
      )}

      {/* 询价按钮 */}
      <div className="mt-10 bg-accent/5 border border-accent/20 rounded-lg p-6 text-center">
        <h3 className="text-lg font-bold mb-2">找不到需要的配件？</h3>
        <p className="text-sm text-muted mb-4">发布询价，让供应商主动联系你</p>
        <Link href="/rfq/create">
          <Button size="lg" className="bg-accent text-ink hover:bg-[#d49215]">发布设备询价</Button>
        </Link>
      </div>
    </div>
  );
}
