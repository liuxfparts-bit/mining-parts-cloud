/**
 * ============================================================================
 * KPY-V2-S1-01 合成隔离首切片 —— 公共安全输出策略（已核准值投影）
 * ----------------------------------------------------------------------------
 * 原则（S1-PUBLIC-SAFETY-CONTRACT §1/§2）：
 *  1) 公开出口不直接输出数据库文本，只输出「逐场景、逐字段、逐实体、带版本」核准过的值；
 *  2) 每个投影绑定来源内容指纹与事实依赖，任一变化 → 投影失效并停止输出旧批准快照；
 *  3) 核心身份未核准 → 扣留整条记录（不是输出假值，也不是靠全量屏蔽取得"零命中"）；
 *  4) 本模块只读取 S1 四组加法型存储，不修改任何既有业务表或 G 谓词。
 *
 * 本文件是隔离切片策略，不是生产公共授权。
 * ============================================================================
 */
import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { PUBLIC_FITMENT_WHERE } from "@/lib/part-number";
import type { Prisma } from "@prisma/client";

export const S1_POLICY_VERSION = "S1-01-POLICY-1.0";

/** 公开场景（逐场景核准，不共用同一白名单） */
export const S1_SCENES = ["pn_search", "search_ssr", "pn_detail", "equipment", "sitemap"] as const;
export type S1Scene = (typeof S1_SCENES)[number];

/**
 * 场景字段上限（继承 P0-03 的 17 顶层键与 EQUIPMENT_PART_SELECT 的既有字段口径）。
 * 只有此处登记过的字段才可能被输出；未登记字段不因数据库存在而公开。
 */
export const S1_SCENE_FIELDS: Record<S1Scene, string[]> = {
  pn_search: [
    "id", "number", "slug", "name", "nameEn", "category", "categoryId",
    "oldPartNumber", "newPartNumber", "alternativePartNumber", "oemStatus",
    "brandId", "verificationStatus", "publishStatus", "supplierCount", "brand", "equipmentRelations",
  ],
  search_ssr: [
    "id", "number", "slug", "name", "nameEn", "category", "categoryId",
    "verificationStatus", "publishStatus", "brand", "equipmentRelations",
  ],
  pn_detail: [
    "id", "number", "slug", "name", "nameEn", "category", "categoryId",
    "oldPartNumber", "newPartNumber", "alternativePartNumber", "oemStatus",
    "brandId", "verificationStatus", "publishStatus", "brand", "equipmentRelations",
  ],
  equipment: [
    "id", "number", "slug", "name", "nameEn", "category", "categoryId",
    "brandId", "verificationStatus", "publishStatus", "brand",
  ],
  sitemap: ["slug", "updatedAt"],
};

/** 首切片默认不公开的自由文本/媒体字段（与 P0-03 v2 口径一致） */
export const S1_NEVER_PUBLIC_FIELDS = [
  "description", "application", "specification", "material", "drawing", "images",
  "sourceFiles", "evidenceSummary", "sourceReference", "originalDescriptionCn",
  "originalDescriptionEn", "internalNote", "evidenceStatus",
  "numberOwnerType", "seoTitle", "seoDescription",
  "viewCount", "inquiryCount", "verified", "verifiedById", "lastVerifiedAt",
] as const;

export interface ApprovedEquipment {
  relationId: number;
  equipmentModelId: number;
  slug: string;
  model: string;
  name: string;
  brandId: number;
  brandName: string;
  brandNameEn: string | null;
}

export interface ApprovedValues {
  number: string;
  slug: string;
  name: string;
  nameEn: string | null;
  category: string;
  categoryId: number | null;
  oemStatus: string;
  brandId: number | null;
  brandName: string | null;
  brandNameEn: string | null;
  brandSlug: string | null;
  verificationStatus: string;
  publishStatus: string;
  oldPartNumber?: string | null;
  newPartNumber?: string | null;
  alternativePartNumber?: string | null;
  supplierCount?: number;
  equipment: ApprovedEquipment[];
  /** 已核准的技术文本（首切片默认为空对象：自由文本不公开） */
  text: Record<string, string>;
  /** 已核准的公共媒体（首切片为空：不公开任意 URL/路径） */
  media: string[];
}

export function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** 来源内容指纹：任一位变化都会改变指纹，从而使既有投影失效 */
export function buildSourceFingerprint(input: {
  number: string;
  slug: string;
  name: string;
  nameEn: string | null;
  category: string;
  categoryId: number | null;
  oemStatus: string;
  verificationStatus: string;
  publishStatus: string;
  brandName: string | null;
  brandSlug: string | null;
  equipment: { equipmentModelId: number; model: string; name: string; brandName: string }[];
}): string {
  const equipment = [...input.equipment]
    .map((e) => [e.equipmentModelId, e.model, e.name, e.brandName].join("\u0001"))
    .sort()
    .join("\u0002");
  const canonical = [
    "v1",
    input.number,
    input.slug,
    input.name,
    input.nameEn ?? "",
    input.category,
    String(input.categoryId ?? ""),
    input.oemStatus,
    input.verificationStatus,
    input.publishStatus,
    input.brandName ?? "",
    input.brandSlug ?? "",
    equipment,
  ].join("\u0000");
  return sha256(canonical);
}

/** 从数据库行（含 brand / equipmentRelations）计算来源指纹 */
export function fingerprintOfRow(row: any): string {
  const relations = Array.isArray(row.equipmentRelations) ? row.equipmentRelations : [];
  return buildSourceFingerprint({
    number: row.number ?? "",
    slug: row.slug ?? "",
    name: row.name ?? "",
    nameEn: row.nameEn ?? null,
    category: row.category ?? "",
    categoryId: row.categoryId ?? null,
    oemStatus: row.oemStatus ?? "",
    verificationStatus: row.verificationStatus ?? "",
    publishStatus: row.publishStatus ?? "",
    brandName: row.brand?.name ?? null,
    brandSlug: row.brand?.slug ?? null,
    equipment: relations
      .filter((r: any) => r?.equipmentModel)
      .map((r: any) => ({
        equipmentModelId: r.equipmentModelId,
        model: r.equipmentModel.model ?? "",
        name: r.equipmentModel.name ?? "",
        brandName: r.equipmentModel.brand?.name ?? "",
      })),
  });
}

/** 指纹所需的最小字段选择（含 G5 公开适配关系） */
export function fingerprintSelect(): Prisma.PartNumberSelect {
  return {
    id: true,
    number: true,
    slug: true,
    name: true,
    nameEn: true,
    category: true,
    categoryId: true,
    oemStatus: true,
    verificationStatus: true,
    publishStatus: true,
    brandId: true,
    brand: { select: { id: true, name: true, nameEn: true, slug: true } },
    equipmentRelations: {
      where: PUBLIC_FITMENT_WHERE,
      select: {
        id: true,
        equipmentModelId: true,
        equipmentModel: {
          select: { id: true, slug: true, model: true, name: true, brandId: true, brand: { select: { id: true, name: true, nameEn: true } } },
        },
      },
    },
  } as Prisma.PartNumberSelect;
}

export interface ProjectionStatus {
  /** 可公开输出的已核准值；null 表示该实体在本场景被扣留 */
  approved: ApprovedValues | null;
  reason: string | null;
  projectionId: number | null;
  revision: number | null;
}

const WITHHELD = (reason: string): ProjectionStatus => ({
  approved: null,
  reason,
  projectionId: null,
  revision: null,
});

/**
 * 依赖复核：投影绑定的每条事实版本必须仍 active、未撤销、且仍具备公开资格。
 * 撤销证据后 → 投影失效，历史事实版本保留（不删除）。
 */
export async function dependenciesValid(deps: unknown): Promise<{ ok: boolean; reason: string | null }> {
  const list = Array.isArray(deps) ? (deps as any[]) : [];
  if (list.length === 0) return { ok: true, reason: null };
  const factIds = list.map((d) => String(d.factId));
  const rows = await prisma.s1FactVersion.findMany({
    where: { factId: { in: factIds } },
    select: { factId: true, version: true, active: true, revokedAt: true, publicEligibilityStatus: true },
  });
  for (const dep of list) {
    const hit = rows.find((r) => r.factId === dep.factId && r.version === dep.version);
    if (!hit) return { ok: false, reason: "DEPENDENCY_MISSING" };
    if (!hit.active || hit.revokedAt) return { ok: false, reason: "DEPENDENCY_REVOKED" };
    if (hit.publicEligibilityStatus !== "ELIGIBLE_BY_RULE") return { ok: false, reason: "DEPENDENCY_NOT_ELIGIBLE" };
  }
  return { ok: true, reason: null };
}

async function invalidate(projectionId: number, reason: string) {
  await prisma.s1PublicProjection.update({
    where: { id: projectionId },
    data: { active: false, invalidatedReason: reason, invalidatedAt: new Date() },
  });
}

/**
 * 单实体投影装载（详情页 / 任务回读 / 定义性断言用）：
 * 逐项复核来源指纹与事实依赖，任一不符 → 立即失效并返回扣留。
 */
export async function loadApprovedProjection(scene: S1Scene, entityId: number): Promise<ProjectionStatus> {
  const projection = await prisma.s1PublicProjection.findFirst({
    where: { scene, entityType: "PART_NUMBER", entityId, active: true },
    orderBy: { revision: "desc" },
  });
  if (!projection) return WITHHELD("NO_APPROVED_PROJECTION");

  const deps = await dependenciesValid(projection.dependenciesJson);
  if (!deps.ok) {
    await invalidate(projection.id, deps.reason || "DEPENDENCY_INVALID");
    return WITHHELD(deps.reason || "DEPENDENCY_INVALID");
  }

  const row = await prisma.partNumber.findUnique({
    where: { id: entityId },
    select: fingerprintSelect(),
  });
  if (!row) {
    await invalidate(projection.id, "SOURCE_MISSING");
    return WITHHELD("SOURCE_MISSING");
  }
  if (fingerprintOfRow(row) !== projection.sourceFingerprint) {
    await invalidate(projection.id, "SOURCE_CONTENT_CHANGED");
    return WITHHELD("SOURCE_CONTENT_CHANGED");
  }
  return {
    approved: projection.fieldsJson as unknown as ApprovedValues,
    reason: null,
    projectionId: projection.id,
    revision: projection.revision,
  };
}

/**
 * 场景级重校验：在计数与分页之前执行，使"安全集合"在数据库层面可表达、可复现。
 * 只有通过本函数复核的投影才保持 active，因此后续 count/findMany 用关系过滤即可与输出集合一致，
 * 不会出现"先分页再隐藏"导致的漏页或计数泄漏。
 *
 * 说明（限制）：首切片按场景最多复核 500 条投影，属受控规模验证，不承诺规模化性能。
 */
export async function revalidateScene(scene: S1Scene, limit = 500): Promise<{ checked: number; invalidated: number }> {
  const projections = await prisma.s1PublicProjection.findMany({
    where: { scene, entityType: "PART_NUMBER", active: true },
    orderBy: { id: "asc" },
    take: limit,
    select: { id: true, entityId: true, sourceFingerprint: true, dependenciesJson: true },
  });
  if (projections.length === 0) return { checked: 0, invalidated: 0 };

  const ids = Array.from(new Set(projections.map((p) => p.entityId)));
  const rows = await prisma.partNumber.findMany({
    where: { id: { in: ids } },
    select: fingerprintSelect(),
  });
  const byId = new Map(rows.map((r) => [r.id, r]));

  const allFacts = projections.flatMap((p) => (Array.isArray(p.dependenciesJson) ? (p.dependenciesJson as any[]) : []));
  const factRows = allFacts.length
    ? await prisma.s1FactVersion.findMany({
        where: { factId: { in: Array.from(new Set(allFacts.map((f) => String(f.factId)))) } },
        select: { factId: true, version: true, active: true, revokedAt: true, publicEligibilityStatus: true },
      })
    : [];

  let invalidated = 0;
  for (const p of projections) {
    const deps = Array.isArray(p.dependenciesJson) ? (p.dependenciesJson as any[]) : [];
    let reason: string | null = null;
    for (const dep of deps) {
      const hit = factRows.find((f) => f.factId === dep.factId && f.version === dep.version);
      if (!hit) { reason = "DEPENDENCY_MISSING"; break; }
      if (!hit.active || hit.revokedAt) { reason = "DEPENDENCY_REVOKED"; break; }
      if (hit.publicEligibilityStatus !== "ELIGIBLE_BY_RULE") { reason = "DEPENDENCY_NOT_ELIGIBLE"; break; }
    }
    if (!reason) {
      const row = byId.get(p.entityId);
      if (!row) reason = "SOURCE_MISSING";
      else if (fingerprintOfRow(row) !== p.sourceFingerprint) reason = "SOURCE_CONTENT_CHANGED";
    }
    if (reason) {
      await invalidate(p.id, reason);
      invalidated += 1;
    }
  }
  return { checked: projections.length, invalidated };
}

/** Prisma 关系过滤：仅返回仍有 active 投影（即本场景可公开）的件号 */
export function projectionRelationFilter(scene: S1Scene): Prisma.PartNumberWhereInput {
  return {
    s1PublicProjections: { some: { scene, entityType: "PART_NUMBER", active: true } },
  } as Prisma.PartNumberWhereInput;
}

/** 批量装载某场景下的已核准值（配合重校验后的关系过滤使用） */
export async function loadApprovedMap(scene: S1Scene, entityIds: number[]): Promise<Map<number, ApprovedValues>> {
  if (entityIds.length === 0) return new Map();
  const rows = await prisma.s1PublicProjection.findMany({
    where: { scene, entityType: "PART_NUMBER", entityId: { in: entityIds }, active: true },
    orderBy: { revision: "desc" },
  });
  const map = new Map<number, ApprovedValues>();
  for (const r of rows) {
    if (map.has(r.entityId)) continue; // revision desc：只取最新
    map.set(r.entityId, r.fieldsJson as unknown as ApprovedValues);
  }
  return map;
}

/* ==========================================================================
 * 敏感内容扫描（辅助发现，不自动判定事实，也不自动授予公开授权）
 * 命中即阻断该记录公开并记录固定原因码，属"明确处理结果"。
 * ========================================================================== */
const SENSITIVE_PATTERNS: { code: string; re: RegExp }[] = [
  { code: "CUSTOMER_OR_CONTRACT_ID", re: /\b(C-0\d{2}|C-FREE-0\d|CONTRACT[-_ ]?\d{3,}|PO[-_ ]?\d{4,})\b/i },
  { code: "PHONE_NUMBER", re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { code: "PRICE_OR_CURRENCY", re: /(¥|￥|\bUSD\b|\bCNY\b|\bRMB\b)/i },
  { code: "ABSOLUTE_PATH", re: /([A-Za-z]:\\|\/mnt\/|\/uploads\/|\/opt\/|\\\\[A-Za-z0-9._-]+\\)/ },
  { code: "EXTERNAL_URL", re: /https?:\/\//i },
  { code: "SECRET_MARKER", re: /(AUTH_SECRET|password\s*=|BEGIN [A-Z ]*PRIVATE KEY|DATABASE_URL)/i },
  { code: "INTERNAL_EVIDENCE_REF", re: /(sourceFiles|evidenceSummary|sourceReference|internalNote|evidenceStatus)/i },
  { code: "CONTACT_OR_EMAIL", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
];

export function scanSensitiveValues(values: unknown): { code: string; path: string }[] {
  const hits: { code: string; path: string }[] = [];
  const walk = (node: unknown, path: string) => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      for (const p of SENSITIVE_PATTERNS) {
        if (p.re.test(node)) hits.push({ code: p.code, path });
      }
      return;
    }
    if (typeof node === "number" || typeof node === "boolean") return;
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(values, "");
  return hits;
}

/** 已核准值 → 搜索 API / SSR 输出对象（只从核准值构造，不从 Prisma 行拷贝） */
export function toPublicSearchItem(a: ApprovedValues, extra?: { supplierCount?: number }) {
  return {
    id: (a as any).id ?? null,
    number: a.number,
    slug: a.slug,
    name: a.name,
    nameEn: a.nameEn,
    category: a.category,
    categoryId: a.categoryId,
    oldPartNumber: a.oldPartNumber ?? null,
    newPartNumber: a.newPartNumber ?? null,
    alternativePartNumber: a.alternativePartNumber ?? null,
    oemStatus: a.oemStatus,
    brandId: a.brandId,
    verificationStatus: a.verificationStatus,
    publishStatus: a.publishStatus,
    supplierCount: extra?.supplierCount ?? a.supplierCount ?? 0,
    brand: a.brandId
      ? { id: a.brandId, name: a.brandName, nameEn: a.brandNameEn, slug: a.brandSlug }
      : null,
    equipmentRelations: a.equipment.map((e) => ({
      id: e.relationId,
      equipmentModelId: e.equipmentModelId,
      equipmentModel: {
        id: e.equipmentModelId,
        slug: e.slug,
        model: e.model,
        name: e.name,
        brandId: e.brandId,
        brand: { id: e.brandId, name: e.brandName, nameEn: e.brandNameEn },
      },
    })),
  };
}


