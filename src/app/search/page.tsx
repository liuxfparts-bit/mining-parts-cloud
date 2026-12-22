import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { Search, Package, Wrench, Building2, Tag, Send } from "lucide-react";
import { PUBLIC_PRODUCT_WHERE_NESTED, PUBLIC_SUPPLIER_WHERE } from "@/lib/public-product";
import { SearchAnalytics } from "@/components/AnalyticsTracker";
import { normalizePartNumber, PUBLIC_PN_WHERE, PUBLIC_FITMENT_WHERE, PUBLIC_EQUIPMENT_PART_WHERE } from "@/lib/part-number";
import { buildTierWheres } from "@/lib/part-number-search";
import { projectionRelationFilter } from "@/lib/s1-projection";
import {
  collectCandidates,
  invalidateFailedProjections,
  readCandidateScopeInTx,
  withApprovedRead,
  type ScopeFailure,
} from "@/lib/s1-read-tx";
import { SEARCH_CANDIDATE_CAP, buildNoResultTelemetry, countNormalizedCollisions } from "@/lib/s1-search-window";
import { auth } from "@/lib/auth";
import { submitSearchFeedback } from "@/app/feedback/actions";
import StatusBadge from "@/components/StatusBadge";
import ProductImage from "@/components/ProductImage";
import { publicProductImageUrl, productImageAnnotation } from "@/lib/product-image";

export const dynamic = "force-dynamic";

export default async function SearchPage({
  searchParams,
}: {
  searchParams: { q?: string; feedback?: string; feedbackError?: string };
}) {
  const q = searchParams.q?.trim() || "";
  const session = await auth();
  const feedbackOk = searchParams.feedback === "ok";
  const feedbackError = typeof searchParams.feedbackError === "string" ? searchParams.feedbackError : "";

  if (!q) {
    return (
      <div className="container py-[42px]">
        <h1 className="text-2xl font-bold mb-4 flex items-center gap-2">
          <Search className="h-6 w-6 text-accent" /> 搜索
        </h1>
        <p className="text-muted">请输入搜索关键词</p>
      </div>
    );
  }

  const normalized = normalizePartNumber(q);

  // KPY-V2-S1-01：SSR 与 API 共享同一安全策略（不允许 SSR 直查 DB 绕过核准投影）。
  // ROUND-10（AB-01/AB-02）：不再对全场景做预算复核（大站点会整体失败），
  // 改为只复核本次命中的候选，并在同一快照内完成计数与展示。

  // Exact part-number searches normally open the part page. When a G3 public
  // product exists, keep the user on the search result instead: the result row
  // carries the product thumbnail, category, supplier count and starting price.
  const exactPartSelect = {
    slug: true,
    products: { where: PUBLIC_PRODUCT_WHERE_NESTED, select: { id: true }, take: 1 },
  } as const;

  // Only public records may be used for exact redirects.
  let exactPart = await prisma.partNumber.findFirst({
    where: {
      ...PUBLIC_PN_WHERE,
      ...projectionRelationFilter("pn_detail"),
      number: { equals: q, mode: "insensitive" },
    },
    select: exactPartSelect,
  });
  if (!exactPart && normalized) {
    const normalizedMatches = await prisma.partNumber.findMany({
      where: {
        ...PUBLIC_PN_WHERE,
        ...projectionRelationFilter("pn_detail"),
        normalizedPartNumber: { equals: normalized, mode: "insensitive" },
      },
      select: exactPartSelect,
      take: 2,
    });
    // normalizedPartNumber is not unique: ambiguous matches stay in the list.
    if (normalizedMatches.length === 1) exactPart = normalizedMatches[0];
  }
  if (exactPart && exactPart.products.length === 0) {
    redirect(`/part-number/${exactPart.slug}?fromSearch=${encodeURIComponent(q)}`);
  }

  // Phase 1-D: exact HOLD match gets the neutral notice. Only exact input; a
  // normalized collision never auto-merges or auto-redirects.
  if (!q.toUpperCase().startsWith("P1E-TEST-")) {
    const hold = await prisma.partNumber.findFirst({
      where: {
        publishStatus: "HOLD",
        verificationStatus: { not: "REJECTED" },
        NOT: { number: { startsWith: "P1E-TEST-" } },
        number: { equals: q, mode: "insensitive" },
      },
      select: { slug: true },
    });
    if (hold) redirect(`/part-number/${hold.slug}?fromSearch=${encodeURIComponent(q)}`);
  }

  const partTiers = buildTierWheres({ ...PUBLIC_PN_WHERE, ...projectionRelationFilter("search_ssr") }, q, normalized, PUBLIC_FITMENT_WHERE);
  const DISPLAY_LIMIT = 15;

  type SearchRead = {
    pnTotal: number;
    truncated: boolean;
    normalizedCollision: number;
    failures: ScopeFailure[];
    partNumbers: {
      id: number;
      number: string;
      slug: string;
      name: string;
      category: string;
      verificationStatus: string;
      publishStatus: string;
      brand: { name: string | null } | null;
      equipmentRelations: { equipmentModel: { model: string } }[];
      products: any[];
    }[];
  };

  let pnRead: SearchRead = {
    pnTotal: 0,
    truncated: false,
    normalizedCollision: 0,
    failures: [],
    partNumbers: [],
  };
  let searchUnavailable = false;
  try {
    pnRead = await withApprovedRead<SearchRead>(async (tx) => {
      const collection = await collectCandidates(tx, partTiers, {
        cap: SEARCH_CANDIDATE_CAP,
        order: [{ number: "asc" }, { id: "asc" }],
      });
      const scope = await readCandidateScopeInTx(
        tx,
        "search_ssr",
        collection.rows.map((row) => row.id)
      );

      const renderable = collection.rows
        .map((row) => {
          const projection = scope.approved.get(row.id);
          if (!projection) return null;
          const a = projection.fieldsJson as any;
          if (!a || typeof a.number !== "string" || !a.number) return null;
          if (typeof a.name !== "string" || !a.name) return null;
          if (!Array.isArray(a.equipment)) return null;
          return { id: row.id, approved: a };
        })
        .filter((v): v is { id: number; approved: any } => v !== null);

      const shown = renderable.slice(0, DISPLAY_LIMIT);
      const shownIds = shown.map((entry) => entry.id);
      const productRows = shownIds.length
        ? await tx.partNumber.findMany({
            where: { id: { in: shownIds } },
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
                  supplier: { select: { slug: true } },
                },
              },
            },
          })
        : [];
      const productsById = new Map(productRows.map((row) => [row.id, row.products]));

      return {
        pnTotal: renderable.length,
        truncated: collection.overflow,
        normalizedCollision: countNormalizedCollisions(
          collection.rows,
          new Set(scope.approved.keys()),
          normalized
        ),
        failures: scope.failures,
        partNumbers: shown.map((entry) => ({
          id: entry.id,
          number: entry.approved.number,
          slug: entry.approved.slug,
          name: entry.approved.name,
          category: entry.approved.category,
          verificationStatus: entry.approved.verificationStatus,
          publishStatus: entry.approved.publishStatus,
          brand: entry.approved.brandId ? { name: entry.approved.brandName } : null,
          equipmentRelations: (entry.approved.equipment as any[]).map((e) => ({ equipmentModel: { model: e.model } })),
          products: productsById.get(entry.id) ?? [],
        })),
      };
    });
    // 治理失效与读取结果分离：提交后执行，不影响已计算的总数与展示。
    await invalidateFailedProjections(pnRead.failures);
  } catch {
    // 技术失败不输出部分结果，也不把失败伪装成"零命中"。
    searchUnavailable = true;
  }

  const { pnTotal, truncated, normalizedCollision, partNumbers } = pnRead;

  const equipmentWhere = {
    status: "ACTIVE" as const,
    OR: [
      { model: { contains: q } },
      { name: { contains: q } },
      { equipmentType: { contains: q } },
      { brand: { name: { contains: q } } },
    ],
  };
  const brandWhere = { status: "ACTIVE" as const, OR: [{ name: { contains: q } }, { nameEn: { contains: q } }] };
  const supplierWhere = {
    ...PUBLIC_SUPPLIER_WHERE,
    OR: [
      { name: { contains: q } },
      { shortName: { contains: q } },
      { mainBusiness: { contains: q } },
    ],
  };

  const [equipmentTotal, equipment, brandTotal, brands, supplierTotal, suppliers] = await Promise.all([
    prisma.equipment.count({ where: equipmentWhere }),
    prisma.equipment.findMany({
      where: equipmentWhere,
      include: {
        brand: true,
        _count: {
          select: {
            partNumberRelations: {
              where: { ...PUBLIC_EQUIPMENT_PART_WHERE, partNumber: { ...PUBLIC_PN_WHERE, ...projectionRelationFilter("equipment") } },
            },
          },
        },
      },
      take: 10,
    }),
    prisma.brand.count({ where: brandWhere }),
    prisma.brand.findMany({ where: brandWhere, take: 5 }),
    prisma.supplier.count({ where: supplierWhere }),
    prisma.supplier.findMany({ where: supplierWhere, take: 10 }),
  ]);

  const total = pnTotal + equipmentTotal + brandTotal + supplierTotal;

  // V2.2 第二批 WP3-04：页面搜索无结果留痕（复用 AnalyticsEvent，不新建表）
  if (total === 0 && !searchUnavailable) {
    const telemetry = buildNoResultTelemetry({
      q,
      brandId: null,
      equipmentId: null,
      categoryId: null,
      hasNormalized: Boolean(normalized),
    });
    try {
      await prisma.analyticsEvent.create({
        data: {
          eventType: "SEARCH_NO_RESULT",
          path: "/search",
          entityType: "PART_NUMBER_SEARCH",
          searchQuery: telemetry.searchQuery,
          resultCount: 0,
          metadata: telemetry.metadata,
        },
      });
    } catch {
      console.error("[search-page] record no-result failed", { code: "ANALYTICS_WRITE_FAILED" });
    }
  }

  return (
    <>
      <SearchAnalytics query={q} resultCount={total} />
    <div className="container py-[42px]">
      <h1 className="text-2xl font-bold mb-2 flex items-center gap-2">
        <Search className="h-6 w-6 text-accent" />
        搜索：<span className="text-accent">"{q}"</span>
      </h1>
      <p className="text-muted mb-2">共 {total} 条结果</p>
      {searchUnavailable && (
        <div className="mb-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          知识查询当前繁忙，未返回部分结果。请稍后重试，或收窄关键词。
        </div>
      )}
      {truncated && (
        <div className="mb-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          件号命中超过单次可核验上限（{SEARCH_CANDIDATE_CAP} 条），件号统计仅覆盖已核验部分。请收窄关键词以获得完整结果。
        </div>
      )}
      <p className="text-xs text-muted mb-2">
        件号 {pnTotal} · 设备 {equipmentTotal} · 品牌 {brandTotal} · 供应商 {supplierTotal}
      </p>
      {normalizedCollision > 1 && (
        <div className="mb-6 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          检测到 {normalizedCollision} 个公开件号归一化后相同。以下仅展示匹配结果，不自动合并、不推断等效件号。
        </div>
      )}

      {partNumbers.length > 0 && (
        <section className="mb-8">
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
            <h2 className="text-xl font-bold flex items-center gap-2">
              <Tag className="h-5 w-5 text-accent" /> 件号（{pnTotal}，展示 {partNumbers.length}）
            </h2>
            {pnTotal > partNumbers.length && (
              <Link href={`/part-number?q=${encodeURIComponent(q)}`} className="text-sm text-accent hover:underline">
                查看全部 {pnTotal} 个件号 →
              </Link>
            )}
          </div>
          <div className="bg-white border border-line rounded-lg overflow-hidden">
            {partNumbers.map((p) => {
              const firstProduct = p.products[0];
              const imageSrc = firstProduct
                ? publicProductImageUrl(firstProduct.images, firstProduct.supplierId)
                : null;
              const imageAnnotation = firstProduct ? productImageAnnotation(firstProduct.id) : null;
              const supplierCount = new Set(p.products.map((product) => product.supplierId)).size;
              const prices = p.products
                .map((product) => product.price)
                .filter((price): price is number => typeof price === "number" && Number.isFinite(price) && price >= 0);
              const startingPrice = prices.length > 0 ? Math.min(...prices) : null;
              const inquiryParams = new URLSearchParams();
              inquiryParams.set("partNumber", p.number);
              if (p.name) inquiryParams.set("productName", p.name);
              if (p.brand?.name) inquiryParams.set("brandName", p.brand.name);
              if (p.equipmentRelations[0]?.equipmentModel.model) {
                inquiryParams.set("equipmentModel", p.equipmentRelations[0].equipmentModel.model);
              }
              if (firstProduct) {
                inquiryParams.set("supplier", firstProduct.supplier.slug);
                inquiryParams.set("product", String(firstProduct.id));
                inquiryParams.set("source", "search-part-number");
              }
              const inquiryHref = `/rfq/create?${inquiryParams.toString()}`;

              return (
                <div key={p.id} className="flex items-start justify-between gap-4 p-4 border-b border-line last:border-0">
                  <ProductImage
                    src={imageSrc}
                    alt={`${p.number} 关联产品图片`}
                    badge={imageSrc ? imageAnnotation?.badge : undefined}
                    label="暂无产品图片"
                    className="h-20 w-20 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={`/part-number/${p.slug}`} className="font-mono font-bold text-accent hover:underline">
                        {p.number}
                      </Link>
                      <StatusBadge domain="publicPartNumberVerification" value={p.verificationStatus} />
                      <StatusBadge domain="partNumberPublish" value={p.publishStatus} />
                    </div>
                    <p className="text-sm text-muted">
                      {p.name} {p.equipmentRelations.length > 0 && `· ${p.brand?.name} ${p.equipmentRelations.map((r) => r.equipmentModel.model).join(" / ")}`}
                    </p>
                    <p className="mt-1 text-xs text-muted">
                      {p.category || "未分类"} · {supplierCount > 0 ? `${supplierCount} 家公开供应商` : "暂无公开供应产品"}
                      {firstProduct && ` · ${firstProduct.name}`}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="text-sm font-bold text-brandGreen">
                      {startingPrice !== null ? `¥${startingPrice.toLocaleString()} 起` : "暂无报价"}
                    </div>
                    <div className="mt-2 flex flex-col items-end gap-1.5">
                      <Link href={`/part-number/${p.slug}`} className="text-sm text-accent hover:underline">
                        查看件号资料
                      </Link>
                      <Link
                        href={inquiryHref}
                        className="inline-flex items-center gap-1 rounded bg-accent px-3 py-1.5 text-sm font-medium text-ink hover:bg-[#d49215]"
                      >
                        <Send size={13} /> 询价找货
                      </Link>
                      {firstProduct && (
                        <span className="text-[11px] text-muted">定向至 1 家公开供货商</span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {equipment.length > 0 && (
        <section className="mb-8">
          <h2 className="text-xl font-bold mb-3 flex items-center gap-2">
            <Wrench className="h-5 w-5 text-accent" /> 设备（{equipmentTotal}，展示 {equipment.length}）
          </h2>
          <div className="bg-white border border-line rounded-lg overflow-hidden">
            {equipment.map((e) => (
              <div key={e.id} className="flex items-center justify-between p-4 border-b border-line last:border-0">
                <div>
                  <Link href={`/equipment/${e.slug}`} className="font-bold hover:text-accent">
                    {e.brand.name} {e.model}
                  </Link>
                  <p className="text-sm text-muted">{e.equipmentType} · {e._count.partNumberRelations} 个件号</p>
                </div>
                <Link href={`/equipment/${e.slug}`} className="text-sm text-accent hover:underline ml-4">查看 →</Link>
              </div>
            ))}
          </div>
        </section>
      )}

      {brands.length > 0 && (
        <section className="mb-8">
          <h2 className="text-xl font-bold mb-3 flex items-center gap-2">
            <Package className="h-5 w-5 text-accent" /> 品牌（{brandTotal}，展示 {brands.length}）
          </h2>
          <div className="flex gap-2 flex-wrap">
            {brands.map((b) => (
              <Link key={b.id} href={`/brands/${b.slug}`} className="bg-white border border-line px-4 py-2 rounded-lg hover:shadow-md">
                {b.name}
              </Link>
            ))}
          </div>
        </section>
      )}

      {suppliers.length > 0 && (
        <section className="mb-8">
          <h2 className="text-xl font-bold mb-3 flex items-center gap-2">
            <Building2 className="h-5 w-5 text-accent" /> 供应商（{supplierTotal}，展示 {suppliers.length}）
          </h2>
          <div className="bg-white border border-line rounded-lg overflow-hidden">
            {suppliers.map((s) => (
              <div key={s.id} className="flex items-center justify-between p-4 border-b border-line last:border-0">
                <div>
                  <Link href={`/suppliers/${s.slug}`} className="font-bold hover:text-accent">
                    {s.shortName || s.name}
                  </Link>
                  <p className="text-sm text-muted">{s.province || ""} · {s.mainBusiness.slice(0, 40)}</p>
                </div>
                <Link href={`/suppliers/${s.slug}`} className="text-sm text-accent hover:underline ml-4">查看 →</Link>
              </div>
            ))}
          </div>
        </section>
      )}

      {total === 0 && (
        <div className="bg-white border border-line rounded-lg p-6 md:p-8 text-center">
          <p className="text-muted mb-2">未找到相关结果</p>
          <p className="text-xs text-muted mb-4">件号：<span className="break-all font-mono">{q || "（空）"}</span></p>
          <div className="flex flex-wrap items-center justify-center gap-3 mb-6">
            <Link href={`/part-number/request?number=${encodeURIComponent(q)}`} className="text-accent hover:underline text-sm">提报该件号 →</Link>
            <Link href={`/rfq/create?partNumber=${encodeURIComponent(q)}`} className="text-accent hover:underline text-sm">按此件号发布找货询价 →</Link>
          </div>
          {feedbackOk && <div className="mb-3 text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded p-2">反馈已提交，感谢协助完善件号库。</div>}
          {feedbackError && <div className="mb-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded p-2">{feedbackError}</div>}
          {session ? (
            <form action={submitSearchFeedback} className="max-w-md mx-auto space-y-2 text-left">
              <input type="hidden" name="q" value={q} />
              <textarea name="message" required minLength={2} maxLength={500} rows={3} placeholder="您要找的是什么件号或设备配件？（2-500 字）" className="w-full border rounded px-3 py-2 text-sm" />
              <button className="text-sm bg-slate-800 text-white rounded-lg px-4 py-1.5 hover:bg-slate-700">提交反馈</button>
            </form>
          ) : (
            <Link href={`/login?next=${encodeURIComponent(`/search?q=${q}`)}`} className="text-sm text-accent hover:underline">登录后提交反馈</Link>
          )}
        </div>
      )}
    </div>
    </>
  );
}
