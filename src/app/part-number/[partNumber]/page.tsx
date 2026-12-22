import Link from "next/link";
import { prisma } from "@/lib/db";
import { notFound, permanentRedirect } from "next/navigation";
import type { Prisma } from "@prisma/client";
import type { Metadata } from "next";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, HelpCircle, CalendarCheck } from "lucide-react";
import StatusBadge from "@/components/StatusBadge";
import PartNumberSupplierProcurement from "@/components/PartNumberSupplierProcurement";
import EquipmentImage from "@/components/EquipmentImage";
import ProductImage from "@/components/ProductImage";
import { resolvePublicMediaList } from "@/lib/public-media";
import { publicProductImageUrl, productImageAnnotation } from "@/lib/product-image";
import { statusLabel } from "@/lib/status-labels";
import { PUBLIC_PRODUCT_WHERE_NESTED } from "@/lib/public-product";
import { PUBLIC_PN_WHERE, PUBLIC_FITMENT_WHERE, isConfirmedPublicFitment, isPublicPartNumberStatus } from "@/lib/part-number";
import { toPublicFitmentEvidence } from "@/lib/public-fitment-evidence";
import { INTERCHANGEABILITY_LABEL } from "@/lib/relation-applications";
import { loadApprovedProjection, projectionRelationFilter } from "@/lib/s1-projection";
import {
  invalidateFailedProjections,
  readCandidateScopeInTx,
  withApprovedRead,
} from "@/lib/s1-read-tx";
import { planPage } from "@/lib/equipment-parts";
import { auth } from "@/lib/auth";
import { toggleFavorite } from "@/app/favorites/actions";
import { submitPartNumberCorrection } from "@/app/feedback/actions";
import { Star, AlertCircle } from "lucide-react";

export const dynamic = "force-dynamic";

// 关系类型保留行业缩写，并补充中文说明，避免只显示代码。
const CROSS_RELATION_LABEL: Record<string, string> = {
  SAME_PART: "相同件 SAME_PART",
  CROSS_REFERENCE: "交叉引用 CROSS_REFERENCE",
  POSSIBLE_MATCH: "候选匹配 POSSIBLE_MATCH",
  SUPERSEDES: "替代关系 SUPERSEDES",
};

const DATA_CONFIDENCE_LABEL: Record<string, string> = {
  HIGH: "高",
  MEDIUM: "中",
  LOW: "低",
};

// P2-D: 适配设备分页参数（正整数、有上限，非法值回退默认）
const EQ_PAGE_SIZE_DEFAULT = 10;
const EQ_PAGE_SIZE_MAX = 50;

// P3-P0-4: 备案审核模式判定（仅用于零件详情页的展示收敛，不是全站备案门禁）。
// 读取时机为请求渲染期，避免构建期常量固化导致运行环境切换失效。
function isIcpReviewMode(): boolean {
  return String(process.env.NEXT_PUBLIC_SITE_MODE || "").trim().toLowerCase() === "icp_review";
}

function parsePositive(raw: string | string[] | undefined, fallback: number, max: number): number {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d+$/.test(s)) return fallback;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

// ===== 名称显示 helper：避免 A · A 重复 =====
function displayPartName(name: string, nameEn: string | null): { primary: string; secondary: string | null } {
  const n = (name || "").trim();
  const e = (nameEn || "").trim();
  if (!e) return { primary: n, secondary: null };
  // case-insensitive + trim 比较，适合中英文混排
  if (n.toLowerCase() === e.toLowerCase()) return { primary: n, secondary: null };
  return { primary: n, secondary: e };
}

// ===== 日期格式化 =====
function formatDate(d: Date | null): string {
  if (!d) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// 非文件形式的图纸说明可以安全展示；疑似路径/URL 在未通过媒体校验时不展示。
function publicDrawingText(raw: string | null): string | null {
  const value = (raw || "").trim();
  if (!value) return null;
  if (value.startsWith("/") || /^https?:\/\//i.test(value)) return null;
  return value;
}

/**
 * Phase 1-D: exact HOLD part-number lookup for the neutral notice.
 * HOLD rows are not public: no name, brand, fitment, product, supplier or
 * evidence is selected. Marked test rows are never surfaced.
 */
async function findHoldPartNumber(raw: string) {
  if (raw.toUpperCase().startsWith("P1E-TEST-")) return null;
  return prisma.partNumber.findFirst({
    where: {
      publishStatus: "HOLD",
      verificationStatus: { not: "REJECTED" },
      NOT: { number: { startsWith: "P1E-TEST-" } },
      OR: [
        { slug: raw.toLowerCase() },
        { number: { equals: raw, mode: "insensitive" } },
      ],
    },
    select: { number: true, slug: true },
  });
}

function HoldPartNumberNotice({ number }: { number: string }) {
  return (
    <div className="container py-[42px]">
      <div className="max-w-[640px] mx-auto bg-white border border-line rounded-lg p-8 text-center">
        <div className="mx-auto mb-4 h-12 w-12 rounded-full bg-amber-50 text-amber-700 flex items-center justify-center">
          <HelpCircle className="h-7 w-7" />
        </div>
        <h1 className="text-xl font-bold mb-2">件号已收录，待核实</h1>
        <p className="font-mono text-lg font-bold mb-3 break-all">{number}</p>
        <p className="text-sm text-muted mb-4">
          该件号已进入平台知识库，但证据核验或公开条件尚未完成。为保护证据与供应商信息，当前不展示产品、企业、适配关系或技术资料。
        </p>
        <div className="text-xs text-muted mb-6">
          如需采购，可发布询价；如发现件号信息有误，可提交纠错反馈。
        </div>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Link href="/rfq/create" className="text-sm bg-slate-800 text-white rounded-lg px-4 py-2 hover:bg-slate-700">发布询价</Link>
          <Link href={`/part-number/request?number=${encodeURIComponent(number)}`} className="text-sm border rounded-lg px-4 py-2 hover:bg-gray-50">提报/补充该件号</Link>
          <Link href="/search" className="text-sm text-accent hover:underline">返回搜索</Link>
        </div>
      </div>
    </div>
  );
}

export async function generateMetadata({
  params,
}: {
  params: { partNumber: string };
}): Promise<Metadata> {
  // V2.2 WP2-01：slug 精确命中优先；未命中时按原始件号大小写不敏感兜底（保证大写件号可访问）
  const raw = params.partNumber;
  const bySlug = await prisma.partNumber.findFirst({
    where: { slug: raw.toLowerCase(), ...PUBLIC_PN_WHERE },
    include: {
      brand: true,
      equipmentRelations: { where: PUBLIC_FITMENT_WHERE, include: { equipmentModel: true } },
    },
  });
  const pn = bySlug ?? (await prisma.partNumber.findFirst({
    where: { number: { equals: raw, mode: "insensitive" }, ...PUBLIC_PN_WHERE },
    include: {
      brand: true,
      equipmentRelations: { where: PUBLIC_FITMENT_WHERE, include: { equipmentModel: true } },
    },
  }));
  if (!pn) {
    const hold = await findHoldPartNumber(raw);
    if (hold) {
      return {
        title: "件号已收录，待核实 | 矿配云",
        description: "该件号已收录，证据核验或公开条件尚未完成，暂不展示产品与企业信息。",
        robots: { index: false, follow: false },
      };
    }
    return {
      title: "件号未找到 | 矿配云",
      description: "该件号不存在或暂未公开。",
      robots: { index: false, follow: false },
    };
  }
  const equipModels = pn.equipmentRelations.map((r) => r.equipmentModel.model).join(" ");
  const brandName = pn.brand?.name || "";
  // KPY-V2-S1-01：SEO 标题/摘要只用"已核准值投影"，不读任意 seoTitle / seoDescription。
  const approval = await loadApprovedProjection("pn_detail", pn.id);
  if (!approval.approved) {
    return {
      title: "件号资料待核准 | 矿配云",
      description: "该件号的公开内容尚未获得场景级核准，暂不展示。",
      robots: { index: false, follow: false },
    };
  }
  const av = approval.approved;
  const approvedEquip = av.equipment.map((e) => e.model).join(" ");
  const approvedBrand = av.brandName || "";
  const title = `${av.number} ${av.name} | ${approvedBrand} ${approvedEquip} | 矿配云`.replace(/\s+/g, " ").trim();
  const description = `查询 ${approvedBrand} ${approvedEquip} 件号 ${av.number}（${av.name}）的适用设备与分类信息。`
    .replace(/\s+/g, " ")
    .trim();
  return { title, description };
}

// 详情页统一 include（V2.2 WP2-01 抽出，供 slug/number 两次查询共用）
const DETAIL_INCLUDE = {
  brand: true,
  products: {
    where: PUBLIC_PRODUCT_WHERE_NESTED,
    include: { supplier: true },
    orderBy: { price: "asc" },
  },
  _count: { select: { rfqs: true } },
} satisfies Prisma.PartNumberInclude;

export default async function PartNumberDetailPage({
  params,
  searchParams,
}: {
  params: { partNumber: string };
  searchParams?: Record<string, string | string[] | undefined>;
}) {
  // V2.2 WP2-01：slug 精确命中优先；未命中时按原始件号大小写不敏感兜底（保证大写件号可访问）
  const raw = params.partNumber;
  const bySlug = await prisma.partNumber.findFirst({
    where: { slug: raw.toLowerCase(), ...PUBLIC_PN_WHERE },
    include: DETAIL_INCLUDE,
  });
  const byNumber = bySlug ? null : await prisma.partNumber.findFirst({
    where: { number: { equals: raw, mode: "insensitive" }, ...PUBLIC_PN_WHERE },
    include: DETAIL_INCLUDE,
  });
  let pn = bySlug ?? byNumber;
  if (!pn) {
    const hold = await findHoldPartNumber(raw);
    if (hold) return <HoldPartNumberNotice number={hold.number} />;
    notFound();
  }
  // 规范 URL 收敛：非规范写法（大写/件号形式）跳转到 slug，保留分页与来源参数。
  if (pn.slug !== raw) {
    const keep = new URLSearchParams();
    for (const key of ["eqPage", "eqPageSize", "fromSearch"]) {
      const v = searchParams?.[key];
      if (typeof v === "string" && v) keep.set(key, v);
    }
    const qs = keep.toString();
    permanentRedirect(`/part-number/${pn.slug}${qs ? `?${qs}` : ""}`);
  }

  // 公开页面展示门槛：READY + (VERIFIED | UNVERIFIED)；UNVERIFIED 显示“待核实”。
  if (!isPublicPartNumberStatus(pn)) notFound();

  // KPY-V2-S1-01：详情场景的"已核准值投影"。未批准 / 来源内容变更 / 依赖证据被撤销 → 不再输出
  // （不输出旧批准快照，也不显示原始自由文本、原始 SEO、图片/图纸与最后验证元数据）。
  const approval = await loadApprovedProjection("pn_detail", pn.id);
  if (!approval.approved) notFound();
  const approvedValues = approval.approved;
  pn = Object.assign({}, pn, {
    number: approvedValues.number,
    slug: approvedValues.slug,
    name: approvedValues.name,
    nameEn: approvedValues.nameEn,
    category: approvedValues.category,
    categoryId: approvedValues.categoryId,
    oldPartNumber: approvedValues.oldPartNumber ?? null,
    newPartNumber: approvedValues.newPartNumber ?? null,
    alternativePartNumber: approvedValues.alternativePartNumber ?? null,
    oemStatus: approvedValues.oemStatus,
    verificationStatus: approvedValues.verificationStatus,
    publishStatus: approvedValues.publishStatus,
    brand: approvedValues.brandId
      ? { ...(pn.brand as any), name: approvedValues.brandName, nameEn: approvedValues.brandNameEn, slug: approvedValues.brandSlug }
      : null,
    description: null,
    application: null,
    specification: null,
    material: null,
    drawing: null,
    images: null,
    seoTitle: null,
    seoDescription: null,
    lastVerifiedAt: null,
    equipmentRelations: ((pn as any).equipmentRelations || []).filter((r: any) =>
      approvedValues.equipment.some((e) => e.equipmentModelId === r.equipmentModelId)
    ),
  }) as typeof pn;
  const approvedRelationIds = approvedValues.equipment.map((e) => e.relationId);

  const isVerifiedPartNumber = pn.verificationStatus === "VERIFIED";
  const verificationHelp = isVerifiedPartNumber
    ? "该件号主数据已经过矿配云核验。此状态不代表某一设备适配关系已通过审核，也不代表原厂授权、库存状态或供应商资质。"
    : "该件号主数据尚未完成技术核验，前台以“待核实”展示。此状态不代表某一设备适配关系已通过审核，也不代表原厂授权、库存状态或供应商资质。";

  const supplierCount = new Set(pn.products.map((p) => p.supplierId)).size;

  // V2.2 WP4-01/02：登录用户收藏状态（未登录仅展示收藏入口，点击后跳登录）
  const session = await auth();
  let favorited = false;
  if (session?.user) {
    const email = String((session.user as any).email || "").toLowerCase();
    const viewer = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (viewer) {
      favorited = Boolean(
        await prisma.favorite.findUnique({ where: { userId_partNumberId: { userId: viewer.id, partNumberId: pn.id } }, select: { id: true } })
      );
    }
  }
  const returnPath = `/part-number/${pn.slug}`;
  const feedbackOk = searchParams?.feedback === "ok";
  const feedbackError = typeof searchParams?.feedbackError === "string" ? searchParams.feedbackError : "";
  const favoriteError = typeof searchParams?.favoriteError === "string" ? searchParams.favoriteError : "";

  // P3-P0-4（方案 A）：备案审核模式下零件页只做知识展示，隐藏经营性交互入口。
  const icpReview = isIcpReviewMode();

  // P3-P0-3：资料完整性判断只基于库中真实已有字段，缺失时仅给提示，不推测、不生成任何技术参数。
  const publicImageUrls = resolvePublicMediaList(pn.images, "image");
  const publicDrawingUrls = resolvePublicMediaList(pn.drawing, "drawing");
  const drawingText = publicDrawingText(pn.drawing);
  const hasTechnicalDocs = Boolean(
    pn.description ||
    pn.application ||
    pn.specification ||
    pn.material ||
    drawingText ||
    publicImageUrls.length > 0 ||
    publicDrawingUrls.length > 0
  );

  const technicalFields: { label: string; value: string | null }[] = [
    { label: "描述", value: pn.description },
    { label: "应用", value: pn.application },
    { label: "规格", value: pn.specification },
    { label: "材质", value: pn.material },
  ];

  // ===== P2-D: 适配设备列表改为数据库分页（只含公开设备 + 公开适配关系）=====
  const eqPage = parsePositive(searchParams?.eqPage, 1, 100000);
  const eqPageSize = parsePositive(searchParams?.eqPageSize, EQ_PAGE_SIZE_DEFAULT, EQ_PAGE_SIZE_MAX);
  const eqWhere = { partNumberId: pn.id, ...PUBLIC_FITMENT_WHERE, id: { in: approvedRelationIds } };
  const eqTotal = await prisma.partNumberEquipment.count({ where: eqWhere });
  const eqPlan = planPage(eqTotal, eqPage, eqPageSize);
  const eqRows =
    eqTotal === 0
      ? []
      : await prisma.partNumberEquipment.findMany({
          where: eqWhere,
          include: { equipmentModel: true },
          orderBy: [{ equipmentModel: { model: "asc" } }, { id: "asc" }],
          skip: eqPlan.skip,
          take: eqPlan.take,
        });

  // V3.1: PartNumberEquipment 是适用设备的唯一正式来源
  const equipmentList = eqRows.filter(isConfirmedPublicFitment).map((r) => r.equipmentModel);

  const { primary: displayName, secondary: displayNameEn } = displayPartName(pn.name, pn.nameEn);

  // P2-1B-3: RFQ prefill uses reviewed Part Number master data.
  // Equipment is only prefilled from a VERIFIED PN -> Equipment relation（与分页无关，稳定取首条）
  const verifiedEquipmentRelation = await prisma.partNumberEquipment.findFirst({
    where: eqWhere,
    include: { equipmentModel: true },
    orderBy: [{ equipmentModel: { model: "asc" } }, { id: "asc" }],
  });

  const rfqParams = new URLSearchParams();
  rfqParams.set("partNumber", pn.number);
  if (pn.brand?.name) rfqParams.set("brandName", pn.brand.name);
  if (verifiedEquipmentRelation?.equipmentModel.model) {
    rfqParams.set("equipmentModel", verifiedEquipmentRelation.equipmentModel.model);
  }
  if (displayName) rfqParams.set("productName", displayName);

  const rfqCreateHref = `/rfq/create?${rfqParams.toString()}`;

  // 相关件号：优先同设备（PartNumberEquipment），其次同品牌+同分类；deterministic；排除自己和非 READY
  const relatedRelationRows = await prisma.partNumberEquipment.findMany({
    where: { partNumberId: pn.id, ...PUBLIC_FITMENT_WHERE },
    select: { equipmentModelId: true },
    orderBy: [{ equipmentModel: { model: "asc" } }, { id: "asc" }],
    take: 50,
  });
  const relatedEquipIds = relatedRelationRows.map((r) => r.equipmentModelId);
  const relatedPartRows = await prisma.partNumber.findMany({
    where: {
      id: { not: pn.id },
      ...PUBLIC_PN_WHERE,
      ...projectionRelationFilter("pn_detail"),
      OR: [
        ...(relatedEquipIds.length > 0
          ? [{ equipmentRelations: { some: { ...PUBLIC_FITMENT_WHERE, equipmentModelId: { in: relatedEquipIds } } } }]
          : []),
        { AND: [{ brandId: pn.brandId || -1 }, { category: pn.category }] },
      ],
    },
    take: 10,
    orderBy: { number: "asc" },
  });

  // V2.2 WP2-04/05：交叉引用展示（仅已验证关系；待核实/已驳回不对外展示）
  const crossRefsAll = await prisma.partNumberCrossReference.findMany({
    where: {
      verificationStatus: "VERIFIED",
      OR: [{ sourcePartNumberId: pn.id }, { targetPartNumberId: pn.id }],
    },
    include: {
      sourcePartNumber: { select: { id: true, number: true, slug: true, name: true } },
      targetPartNumber: { select: { id: true, number: true, slug: true, name: true } },
    },
    orderBy: { id: "asc" },
    take: 20,
  });
  // KPY-V2-S1-01：交叉引用的对端件号同样必须持有有效核准投影，否则整条不展示。
  //
  // ROUND-10（AB-01/AB-02）：相关件号与交叉引用对端都是知识出口，
  // 统一在同一快照内复核（含指纹与事实依赖），且展示值只取自核准投影；
  // 不再用"仅 active 即放行"的批量装载。
  const counterpartIds = Array.from(
    new Set(
      crossRefsAll.map((c) => (c.sourcePartNumberId === pn.id ? c.targetPartNumberId : c.sourcePartNumberId))
    )
  );
  const relatedIds = relatedPartRows.map((row) => row.id);

  const detailScope = await withApprovedRead((tx) =>
    readCandidateScopeInTx(tx, "pn_detail", [...relatedIds, ...counterpartIds])
  );
  await invalidateFailedProjections(detailScope.failures);

  const relatedParts = relatedPartRows
    .map((row) => {
      const projection = detailScope.approved.get(row.id);
      if (!projection) return null;
      const a = projection.fieldsJson as any;
      if (!a || typeof a.number !== "string" || !a.number || typeof a.slug !== "string" || !a.slug) return null;
      return { id: row.id, number: a.number, slug: a.slug, name: typeof a.name === "string" ? a.name : null };
    })
    .filter((v): v is { id: number; number: string; slug: string; name: string | null } => v !== null);

  const crossRefs = crossRefsAll.filter((c) =>
    detailScope.approved.has(c.sourcePartNumberId === pn.id ? c.targetPartNumberId : c.sourcePartNumberId)
  );

  // 审核通过后的适用条件保存在申请记录中；公开页只读取 APPROVED 且已绑定正式关系的记录。
  const [fitmentConditionRows, crossRefConditionRows] = await Promise.all([
    eqRows.length
      ? prisma.partNumberFitmentApplication.findMany({
          where: { canonicalFitmentId: { in: eqRows.map((r) => r.id) }, status: "APPROVED" },
          select: { canonicalFitmentId: true, applicableConditions: true, reviewedAt: true, revisionNumber: true },
          orderBy: [{ reviewedAt: "desc" }, { revisionNumber: "desc" }],
        })
      : Promise.resolve([]),
    crossRefs.length
      ? prisma.partNumberCrossReferenceApplication.findMany({
          where: { canonicalCrossReferenceId: { in: crossRefs.map((r) => r.id) }, status: "APPROVED" },
          select: { canonicalCrossReferenceId: true, applicableConditions: true, reviewedAt: true, revisionNumber: true },
          orderBy: [{ reviewedAt: "desc" }, { revisionNumber: "desc" }],
        })
      : Promise.resolve([]),
  ]);
  // 同一正式关系可能由多家供应商分别审核通过；公开页保留全部去重后的审核条件，避免隐藏任何限制。
  const fitmentConditions = new Map<number, string[]>();
  for (const row of fitmentConditionRows) {
    if (!row.canonicalFitmentId) continue;
    const text = String(row.applicableConditions || "").trim();
    if (!text) continue;
    const existing = fitmentConditions.get(row.canonicalFitmentId) || [];
    if (!existing.includes(text)) existing.push(text);
    fitmentConditions.set(row.canonicalFitmentId, existing);
  }
  const crossRefConditions = new Map<number, string[]>();
  for (const row of crossRefConditionRows) {
    if (!row.canonicalCrossReferenceId) continue;
    const text = String(row.applicableConditions || "").trim();
    if (!text) continue;
    const existing = crossRefConditions.get(row.canonicalCrossReferenceId) || [];
    if (!existing.includes(text)) existing.push(text);
    crossRefConditions.set(row.canonicalCrossReferenceId, existing);
  }

  // 适配设备分页链接（保留页大小）
  const eqHref = (page: number) => {
    const q = new URLSearchParams();
    if (page > 1) q.set("eqPage", String(page));
    if (eqPageSize !== EQ_PAGE_SIZE_DEFAULT) q.set("eqPageSize", String(eqPageSize));
    const s = q.toString();
    return `/part-number/${pn.slug}${s ? `?${s}` : ""}`;
  };

  // breadcrumb items（空 label 不渲染）
  const breadcrumbItems: { label: string; href?: string }[] = [
    { label: "首页", href: "/" },
    { label: "找件号", href: "/part-number" },
  ];
  if (pn.category) breadcrumbItems.push({ label: pn.category });
  breadcrumbItems.push({ label: pn.number });

  return (
    <div className="container py-4 md:py-6">
      {/* 面包屑：空 label 不渲染 separator */}
      <nav className="text-xs text-muted mb-3 flex flex-wrap items-center gap-1">
        {breadcrumbItems.map((item, i) => (
          <span key={i} className="flex min-w-0 max-w-full items-center gap-1">
            {i > 0 && <span className="text-line">/</span>}
            {item.href ? (
              <Link href={item.href} className="hover:text-accent">{item.label}</Link>
            ) : (
              <span className={i === breadcrumbItems.length - 1 ? "min-w-0 max-w-full break-all font-mono font-medium text-ink" : ""}>{item.label}</span>
            )}
          </span>
        ))}
      </nav>

      {/* 件号主信息 */}
      <div className="bg-white border border-line rounded-lg p-4 md:p-6 mb-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="font-mono text-2xl md:text-3xl font-bold text-accent break-all">{pn.number}</h1>
            <form action={async () => { "use server"; await toggleFavorite(pn.id, returnPath); }} className="mt-2">
              <button className={`inline-flex items-center gap-1 text-xs border rounded-lg px-3 py-1.5 ${favorited ? "border-amber-300 bg-amber-50 text-amber-700" : "border-line text-muted hover:bg-gray-50"}`}>
                <Star size={13} className={favorited ? "fill-amber-500 text-amber-500" : ""} />
                {favorited ? "已收藏（点击取消）" : "收藏该件号"}
              </button>
            </form>
            {favoriteError && <div className="mt-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">{favoriteError}</div>}
            <p className="min-w-0 break-words text-lg font-medium mt-1">
              {displayName}
              {displayNameEn && <span className="block break-words text-muted sm:ml-2 sm:inline">{displayNameEn}</span>}
            </p>
            {/* badges：必须 wrap，手机端不溢出 */}
            <div className="flex flex-wrap gap-2 mt-3">
              {pn.brand && (
                <Link href={`/brands/${pn.brand.slug}`}>
                  <Badge className="hover:bg-accent/10">{pn.brand.name}</Badge>
                </Link>
              )}
              {/* P3-P0-2：主信息徽标不随适配设备分页变化，只展示全量公开关联数量；设备明细统一在下方证据区按页展示 */}
              {eqTotal > 0 && <Badge variant="outline">适用设备 {eqTotal} 台</Badge>}
              {pn.category && <Badge variant="secondary">{pn.category}</Badge>}
              {isVerifiedPartNumber ? (
                <span className="inline-flex items-center gap-1 text-xs text-brandGreen" title={verificationHelp}>
                  <CheckCircle2 size={13} /> {statusLabel("publicPartNumberVerification", pn.verificationStatus)}
                </span>
              ) : (
                <StatusBadge domain="publicPartNumberVerification" value={pn.verificationStatus} />
              )}
            </div>
          </div>
          {/* P3P0-FIX-02：备案审核模式隐藏供应商/产品/询价统计卡，整体组件不渲染 */}
          {!icpReview && (
            <div className="flex shrink-0 gap-4 text-right md:flex-col md:gap-1">
              <div><div className="text-2xl font-bold text-accent">{supplierCount}</div><div className="text-xs text-muted">家供应商</div></div>
              <div><div className="text-2xl font-bold text-accent">{pn.products.length}</div><div className="text-xs text-muted">个产品</div></div>
              <div><div className="text-2xl font-bold text-accent">{pn._count.rfqs}</div><div className="text-xs text-muted">条询价</div></div>
            </div>
          )}
        </div>
      </div>

      {/* 基本信息区 */}
      <div className="bg-white border border-line rounded-lg p-4 md:p-6 mb-6">
        <h2 className="text-lg font-bold mb-1">件号身份核实</h2>
        <p className="text-xs text-muted mb-3">以下为件号主数据（编号、名称、品牌、分类）的核实状态，与设备适配证据分别审核。</p>
        <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-2 text-sm">
          <div className="flex min-w-0 justify-between gap-3 sm:block"><dt className="shrink-0 text-muted">件号</dt><dd className="min-w-0 break-all text-right font-mono font-medium text-ink sm:mt-0.5 sm:text-left">{pn.number}</dd></div>
          <div className="flex min-w-0 justify-between gap-3 sm:block"><dt className="shrink-0 text-muted">品牌</dt><dd className="min-w-0 break-words text-right sm:mt-0.5 sm:text-left">{pn.brand?.name || "-"}</dd></div>
          <div className="flex min-w-0 justify-between gap-3 sm:block"><dt className="shrink-0 text-muted">适用设备</dt><dd className="min-w-0 break-words text-right sm:mt-0.5 sm:text-left">{eqTotal > 0 ? `共 ${eqTotal} 台（明细见下方“设备适配证据”）` : "暂无公开关联设备"}</dd></div>
          <div className="flex min-w-0 justify-between gap-3 sm:block"><dt className="shrink-0 text-muted">分类</dt><dd className="min-w-0 break-words text-right sm:mt-0.5 sm:text-left">{pn.category || "-"}</dd></div>
          <div className="flex min-w-0 justify-between gap-3 sm:block">
            <dt className="flex shrink-0 items-center gap-1 text-muted">
              核验状态
              <span title={verificationHelp}>
                <HelpCircle size={12} className="text-muted cursor-help" />
              </span>
            </dt>
            <dd className="min-w-0 text-right sm:mt-0.5 sm:text-left"><StatusBadge domain="publicPartNumberVerification" value={pn.verificationStatus} /></dd>
          </div>
          <div className="flex min-w-0 justify-between gap-3 sm:block">
            <dt className="flex shrink-0 items-center gap-1 text-muted">最后验证<CalendarCheck size={12} className="text-muted" /></dt>
            <dd className="min-w-0 text-right sm:mt-0.5 sm:text-left">{pn.lastVerifiedAt ? formatDate(pn.lastVerifiedAt) : "-"}</dd>
          </div>
        </dl>
        {/* P3-P0-3：资料完整性提示，只陈述缺失，不补任何参数 */}
        {!hasTechnicalDocs && (
          <p className="text-xs text-muted mt-3">
            {isVerifiedPartNumber
              ? "部分技术资料尚未收录，请以已核实信息为准。"
              : "部分技术资料尚未收录；该件号当前为“待核实”，请以实物核对为准。"}
          </p>
        )}
      </div>

      <PartNumberSupplierProcurement
        partNumber={pn.number}
        partName={displayName}
        products={pn.products.map((product) => ({
          id: product.id,
          name: product.name,
          price: product.price,
          currency: product.currency,
          leadTime: product.leadTime,
          supplier: {
            id: product.supplier.id,
            slug: product.supplier.slug,
            name: product.supplier.name,
            verifiedStatus: product.supplier.verifiedStatus,
          },
        }))}
        genericInquiryHref={rfqCreateHref}
      />

      {/* P2-1B-2: PN 与设备关系可信度。关系存在不等于适配已经验证。 */}
      <div className="bg-white border border-line rounded-lg p-4 md:p-6 mb-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-lg font-bold">设备适配证据（{eqTotal}）</h2>
          <span className="text-xs text-muted">
            件号验证与设备适配关系分别审核{eqTotal > 0 ? ` · 每页 ${eqPageSize} 条` : ""}
          </span>
        </div>
        {eqTotal === 0 ? (
          <div className="rounded-md border border-dashed border-line p-4 text-sm text-muted">
            暂无已公开的适配设备关系。没有设备关系不代表该件号不存在，仅表示当前数据库尚未建立或尚未公开适配关系。
          </div>
        ) : (
          <>
            {equipmentList.length === 0 ? (
              <div className="rounded-md border border-dashed border-line p-4 text-sm text-muted">
                第 {eqPage} 页超出范围，<Link href={eqHref(1)} className="text-accent hover:underline">返回第 1 页</Link>。
              </div>
            ) : (
              <div className="space-y-3">
                {eqRows.map((relation) => {
                  const eq = relation.equipmentModel;
                  const publicEvidence = toPublicFitmentEvidence(relation);
                  const conditions = (fitmentConditions.get(relation.id) || []).join("\n");
                  return (
                    <div key={relation.id} className="rounded-lg border border-line p-4">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <Link href={`/equipment/${eq.slug}`} className="break-all font-semibold text-accent hover:underline">
                            {eq.model}
                          </Link>
                          <div className="text-sm text-muted mt-0.5">{eq.name}</div>
                        </div>
                        <StatusBadge domain="fitmentVerification" value={relation.verificationStatus} showRawValue />
                      </div>
                      {/* P3-P0-1：审核状态（verificationStatus）与型号证据等级（evidenceStatus）分开表述 */}
                      <dl className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2 mt-3 text-sm">
                        <div>
                          <dt className="text-muted">适配核验状态</dt>
                          <dd className="mt-0.5"><StatusBadge domain="fitmentVerification" value={relation.verificationStatus} showRawValue /></dd>
                        </div>
                        <div>
                          <dt className="text-muted">型号证据等级</dt>
                          <dd className="font-medium mt-0.5">{publicEvidence.evidenceLevelLabel}</dd>
                        </div>
                        {conditions && (
                          <div className="md:col-span-2">
                            <dt className="text-muted">审核适用条件 / 限制</dt>
                            <dd className="mt-0.5 whitespace-pre-wrap rounded border border-blue-100 bg-blue-50 p-2 text-xs text-blue-900">{conditions}</dd>
                          </div>
                        )}
                      </dl>
                    </div>
                  );
                })}
              </div>
            )}

            {eqPlan.totalPages > 1 && (
              <div className="flex items-center justify-center gap-3 mt-4 text-sm">
                {eqPage > 1 ? (
                  <Link href={eqHref(eqPage - 1)} className="px-3 py-1.5 border rounded hover:bg-gray-50">上一页</Link>
                ) : (
                  <span className="px-3 py-1.5 border rounded text-muted">上一页</span>
                )}
                <span className="text-muted">第 {eqPage} / {eqPlan.totalPages} 页</span>
                {eqPlan.hasMore ? (
                  <Link href={eqHref(eqPage + 1)} className="px-3 py-1.5 border rounded hover:bg-gray-50">下一页</Link>
                ) : (
                  <span className="px-3 py-1.5 border rounded text-muted">下一页</span>
                )}
              </div>
            )}
          </>
        )}
        <p className="text-xs text-muted mt-3">
          说明：本页仅展示已公开的设备与适配关系（设备启用 + 关系已验证）。“关联审核状态”表示该适配关系是否经过矿配云审核；“型号证据等级”表示支撑该关系的型号依据性质（明确 / 推断 / 无明确），两项独立判断，均不代表原厂授权、库存状态或供应商资质。
        </p>
      </div>

      {/* V2.2 WP2-04/05：交叉引用（仅已验证关系；只做知识展示，不构成可互换承诺） */}
      <div className="bg-white border border-line rounded-lg p-4 md:p-6 mb-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-lg font-bold">交叉引用关系（{crossRefs.length}）</h2>
          <span className="text-xs text-muted">仅展示已通过关系审核的引用关系</span>
        </div>
        {crossRefs.length === 0 ? (
          <div className="rounded-md border border-dashed border-line p-4 text-sm text-muted">
            暂无已通过关系审核的交叉引用关系。未核实或已驳回的候选匹配不会在本页展示。
          </div>
        ) : (
          <ul className="space-y-2 text-sm">
            {crossRefs.map((r) => {
              const other = r.sourcePartNumberId === pn.id ? r.targetPartNumber : r.sourcePartNumber;
              const direction = r.sourcePartNumberId === pn.id ? "本件号 → 关联件号" : "关联件号 → 本件号";
              const conditions = (crossRefConditions.get(r.id) || []).join("\n");
              return (
                <li key={r.id} className="rounded-md border border-line p-3">
                  <div className="min-w-0">
                    <span className="text-xs text-muted mr-2">{direction} · {CROSS_RELATION_LABEL[r.relationType] || r.relationType}</span>
                    <Link href={`/part-number/${other.slug}`} className="break-all font-mono font-medium text-accent hover:underline">
                      {other.number}
                    </Link>
                    <span className="text-muted ml-2">{other.name}</span>
                    <span className="mt-1 block text-xs text-muted sm:mt-0 sm:ml-2 sm:inline">
                      关系状态：已核验 · 证据可信度：{DATA_CONFIDENCE_LABEL[r.confidence] || r.confidence}
                    </span>
                    <div className="mt-2 text-xs">
                      <span className="text-muted">可互换级别：</span>
                      <span className="font-medium">{INTERCHANGEABILITY_LABEL[r.interchangeability] || r.interchangeability}</span>
                    </div>
                    {conditions && (
                      <div className="mt-2 whitespace-pre-wrap rounded border border-blue-100 bg-blue-50 p-2 text-xs text-blue-900">
                        <span className="font-medium">审核适用条件 / 限制：</span>{conditions}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-xs text-muted mt-3">
          说明：交叉引用表示两个件号在技术资料上存在对应关系。“可互换级别”以管理员审核结果为准：未标注或 NONE 不等于可互换；CONDITIONAL 必须同时满足适用条件；DIRECT 也只代表当前已核验资料支持直接替换，实际替换仍需以设备型号、批次和技术资料核对为准。
        </p>
      </div>

      {/* C2：件号技术资料只读展示。字段来自现有 PartNumber 公开记录，缺失时明确提示。 */}
      <div className="bg-white border border-line rounded-lg p-4 md:p-6 mb-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2 mb-1">
          <h2 className="text-lg font-bold">技术资料</h2>
          <span className="text-xs text-muted">仅展示已收录的公开字段</span>
        </div>
        <p className="text-xs text-muted mb-4">
          技术资料用于件号识别与核对；未收录的内容不作推断，实际适配与采购请以设备型号和技术资料为准。
        </p>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4 text-sm">
          {technicalFields.map((field) => (
            <div key={field.label} className="min-w-0">
              <dt className="text-muted mb-1">{field.label}</dt>
              <dd className="min-w-0 break-words">
                {field.value?.trim() ? (
                  <span className="whitespace-pre-wrap">{field.value}</span>
                ) : (
                  <span className="text-muted">资料尚未收录</span>
                )}
              </dd>
            </div>
          ))}
          <div className="min-w-0">
            <dt className="text-muted mb-1">图纸</dt>
            <dd className="min-w-0 break-words">
              {publicDrawingUrls.length > 0 ? (
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {publicDrawingUrls.map((url, index) => (
                    <a
                      key={url}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-accent hover:underline"
                    >
                      查看图纸{publicDrawingUrls.length > 1 ? ` ${index + 1}` : ""}
                    </a>
                  ))}
                </div>
              ) : drawingText ? (
                <span className="whitespace-pre-wrap">{drawingText}</span>
              ) : (
                <span className="text-muted">资料尚未收录</span>
              )}
            </dd>
          </div>
        </dl>
        <div className="mt-5">
          <h3 className="text-sm font-medium mb-2">图片</h3>
          {publicImageUrls.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {publicImageUrls.map((url, index) => (
                <div key={url} className="relative h-40 overflow-hidden rounded border border-line bg-gray-50">
                  <EquipmentImage
                    src={url}
                    alt={`${pn.number} 资料图片 ${index + 1}`}
                    label="件号资料图片"
                    className="absolute inset-0 w-full h-full object-cover"
                  />
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted">资料尚未收录</p>
          )}
        </div>
      </div>

      {/* 关联产品图片：只展示通过 G3 的公开产品记录；不冒充件号资料图/技术图纸。 */}
      {icpReview && pn.products.length > 0 && (
        <div className="bg-white border border-line rounded-lg p-4 md:p-6 mb-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-1">
            <h2 className="text-lg font-bold">关联产品图片</h2>
            <span className="text-xs text-muted">仅来自已公开的关联产品记录</span>
          </div>
          <p className="text-xs text-muted mb-4">
            图片用于识别关联产品，不代表件号单件实物，也不替代技术图纸。图片与件号是否准确对应，以供应商提供和技术核对为准。
          </p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {pn.products.map((prod) => {
              const imageSrc = publicProductImageUrl(prod.images, prod.supplierId);
              const annotation = productImageAnnotation(prod.id);
              return (
                <div key={prod.id} className="min-w-0">
                  <ProductImage
                    src={imageSrc}
                    alt={`${pn.number} 关联产品图片：${prod.name}`}
                    badge={imageSrc ? annotation.badge : undefined}
                    label="暂无产品图片"
                  />
                  <p className="mt-2 text-sm font-medium">{prod.name}</p>
                  <p className="mt-1 text-xs text-muted">
                    {imageSrc ? annotation.note : "关联产品已公开，但尚未上传可公开展示的产品图片；图片待供应商补充。"}
                  </p>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 采购入口统一在页面顶部“公开供货商与询价采购”模块提供。 */}

      {/* V2.2 WP3-05：件号纠错反馈（登录用户） */}
      <div id="correction" className="mt-8 bg-white border border-line rounded-lg p-4 md:p-5">
        <h2 className="text-lg font-bold mb-1 flex items-center gap-1.5"><AlertCircle size={16} className="text-amber-500" /> 发现信息有误？</h2>
        <p className="text-xs text-muted mb-3">可反馈件号名称、品牌、适配设备或资料来源问题。平台核实后修正，不会自动改动任何审核结论。</p>
        {feedbackOk && <div className="mb-3 text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded p-2">反馈已提交，感谢协助核实。</div>}
        {feedbackError && <div className="mb-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded p-2">{feedbackError}</div>}
        {session?.user ? (
          <form action={async (fd: FormData) => { "use server"; await submitPartNumberCorrection(pn.id, pn.number, returnPath, fd); }} className="space-y-2">
            <textarea name="message" required minLength={5} maxLength={500} rows={3} placeholder="请描述具体问题（5-500 字）" className="w-full border rounded px-3 py-2 text-sm" />
            <button className="text-sm bg-slate-800 text-white rounded-lg px-4 py-1.5 hover:bg-slate-700">提交纠错</button>
          </form>
        ) : (
          <Link href={`/login?next=${encodeURIComponent(returnPath)}`} className="text-sm text-accent hover:underline">登录后提交纠错</Link>
        )}
      </div>

      {/* 相关件号 */}
      {relatedParts.length > 0 && (
        <>
          <h2 className="text-lg font-bold mt-8 mb-3">相关件号</h2>
          <div className="flex flex-wrap gap-2">
            {relatedParts.map((rp) => (
              <Link key={rp.id} href={`/part-number/${rp.slug}`}
                className="max-w-full break-words bg-white border px-3 py-2 rounded text-sm hover:shadow">
                <span className="break-all font-mono">{rp.number}</span>
                {rp.name && <span className="text-muted font-sans ml-1.5">{rp.name}</span>}
              </Link>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
