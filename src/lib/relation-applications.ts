import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";

export const ACTIVE_RELATION_APPLICATION_STATUSES = ["PENDING", "NEEDS_INFO"] as const;
export const REVIEWABLE_RELATION_APPLICATION_STATUSES = ["PENDING", "NEEDS_INFO"] as const;

export type RelationStatus =
  | "PENDING"
  | "NEEDS_INFO"
  | "APPROVED"
  | "REJECTED"
  | "WITHDRAWN";
export type Interchangeability = "NONE" | "CONDITIONAL" | "DIRECT";

export type EvidenceFile = {
  url: string;
  name: string;
  size: number;
  type: string;
};

export type ReviewHistoryEvent = {
  at: string;
  actor: "SUPPLIER" | "ADMIN" | "SYSTEM";
  action: string;
  from?: string | null;
  to?: string | null;
  reason?: string | null;
  byId?: number | null;
  canonicalId?: number | null;
  revisionNumber?: number | null;
};

export const RELATION_STATUS_LABEL: Record<string, string> = {
  PENDING: "待审核",
  NEEDS_INFO: "待补充",
  APPROVED: "已通过",
  REJECTED: "已驳回",
  WITHDRAWN: "已撤回",
};

export type SupplierRelationStatusCounts = {
  total: number;
  pending: number;
  needsInfo: number;
  approved: number;
  rejected: number;
  withdrawn: number;
};

export type SupplierRelationStatusItem = {
  kind: "fitment" | "cross-reference";
  id: number;
  title: string;
  subtitle: string;
  reason: string;
  editHref: string;
  publicHref: string | null;
  reviewedAt: string | null;
  updatedAt: string;
};

export type SupplierRelationStatusOverview = {
  counts: SupplierRelationStatusCounts;
  needsInfo: SupplierRelationStatusItem[];
  latestApproved: SupplierRelationStatusItem | null;
  latestRejected: SupplierRelationStatusItem | null;
};

function latestReviewedAt(items: SupplierRelationStatusItem[]) {
  return [...items].sort((a, b) => {
    const bTime = b.reviewedAt ? Date.parse(b.reviewedAt) : 0;
    const aTime = a.reviewedAt ? Date.parse(a.reviewedAt) : 0;
    return bTime - aTime;
  })[0] || null;
}

/**
 * Supplier-scoped read model for the workspace status panel and list filters.
 * Counts and the highlighted items come from the same database snapshot so a
 * refresh cannot leave the dashboard and the filtered list out of sync.
 */
export async function getSupplierRelationStatusOverview(supplierId: number): Promise<SupplierRelationStatusOverview> {
  const [fitmentGroups, crossRefGroups, fitmentNeedsInfo, crossRefNeedsInfo, fitmentApproved, crossRefApproved, fitmentRejected, crossRefRejected] =
    await Promise.all([
      prisma.partNumberFitmentApplication.groupBy({
        by: ["status"],
        where: { supplierId },
        _count: { _all: true },
      }),
      prisma.partNumberCrossReferenceApplication.groupBy({
        by: ["status"],
        where: { supplierId },
        _count: { _all: true },
      }),
      prisma.partNumberFitmentApplication.findMany({
        where: { supplierId, status: "NEEDS_INFO" },
        select: {
          id: true,
          reviewReason: true,
          updatedAt: true,
          partNumber: { select: { number: true, name: true, slug: true } },
          equipmentModel: { select: { model: true, name: true, brand: { select: { name: true } } } },
          equipmentNameSnapshot: true,
        },
        orderBy: { updatedAt: "desc" },
        take: 4,
      }),
      prisma.partNumberCrossReferenceApplication.findMany({
        where: { supplierId, status: "NEEDS_INFO" },
        select: {
          id: true,
          reviewReason: true,
          updatedAt: true,
          relationType: true,
          sourcePartNumber: { select: { number: true, name: true, slug: true } },
          targetPartNumber: { select: { number: true, name: true } },
        },
        orderBy: { updatedAt: "desc" },
        take: 4,
      }),
      prisma.partNumberFitmentApplication.findFirst({
        where: { supplierId, status: "APPROVED" },
        select: {
          id: true,
          reviewReason: true,
          reviewedAt: true,
          updatedAt: true,
          partNumber: { select: { number: true, name: true, slug: true } },
          equipmentModel: { select: { model: true, name: true, brand: { select: { name: true } } } },
          equipmentNameSnapshot: true,
        },
        orderBy: [{ reviewedAt: "desc" }, { updatedAt: "desc" }],
      }),
      prisma.partNumberCrossReferenceApplication.findFirst({
        where: { supplierId, status: "APPROVED" },
        select: {
          id: true,
          reviewReason: true,
          reviewedAt: true,
          updatedAt: true,
          relationType: true,
          sourcePartNumber: { select: { number: true, name: true, slug: true } },
          targetPartNumber: { select: { number: true, name: true } },
        },
        orderBy: [{ reviewedAt: "desc" }, { updatedAt: "desc" }],
      }),
      prisma.partNumberFitmentApplication.findFirst({
        where: { supplierId, status: "REJECTED" },
        select: {
          id: true,
          reviewReason: true,
          reviewedAt: true,
          updatedAt: true,
          partNumber: { select: { number: true, name: true, slug: true } },
          equipmentModel: { select: { model: true, name: true, brand: { select: { name: true } } } },
          equipmentNameSnapshot: true,
        },
        orderBy: [{ reviewedAt: "desc" }, { updatedAt: "desc" }],
      }),
      prisma.partNumberCrossReferenceApplication.findFirst({
        where: { supplierId, status: "REJECTED" },
        select: {
          id: true,
          reviewReason: true,
          reviewedAt: true,
          updatedAt: true,
          relationType: true,
          sourcePartNumber: { select: { number: true, name: true, slug: true } },
          targetPartNumber: { select: { number: true, name: true } },
        },
        orderBy: [{ reviewedAt: "desc" }, { updatedAt: "desc" }],
      }),
    ]);

  const counts: SupplierRelationStatusCounts = {
    total: 0,
    pending: 0,
    needsInfo: 0,
    approved: 0,
    rejected: 0,
    withdrawn: 0,
  };
  for (const group of [...fitmentGroups, ...crossRefGroups]) {
    const count = group._count._all;
    counts.total += count;
    if (group.status === "PENDING") counts.pending += count;
    else if (group.status === "NEEDS_INFO") counts.needsInfo += count;
    else if (group.status === "APPROVED") counts.approved += count;
    else if (group.status === "REJECTED") counts.rejected += count;
    else if (group.status === "WITHDRAWN") counts.withdrawn += count;
  }

  const needsInfo: SupplierRelationStatusItem[] = [
    ...fitmentNeedsInfo.map((app) => ({
      kind: "fitment" as const,
      id: app.id,
      title: `${app.partNumber.number} · ${app.partNumber.name}`,
      subtitle: `设备：${app.equipmentModel ? `${app.equipmentModel.brand?.name || ""} / ${app.equipmentModel.model} · ${app.equipmentModel.name}` : app.equipmentNameSnapshot || "-"}`,
      reason: app.reviewReason || "管理员未填写补充说明，请打开申请查看审核轨迹。",
      editHref: `/supplier/relation-applications/${app.id}/edit`,
      publicHref: null,
      reviewedAt: null,
      updatedAt: app.updatedAt.toISOString(),
    })),
    ...crossRefNeedsInfo.map((app) => ({
      kind: "cross-reference" as const,
      id: app.id,
      title: `${app.sourcePartNumber.number} → ${app.targetPartNumber.number}`,
      subtitle: `替代件关系：${app.relationType}`,
      reason: app.reviewReason || "管理员未填写补充说明，请打开申请查看审核轨迹。",
      editHref: `/supplier/relation-applications/${app.id}/edit`,
      publicHref: null,
      reviewedAt: null,
      updatedAt: app.updatedAt.toISOString(),
    })),
  ]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 3);

  const approvedItems: SupplierRelationStatusItem[] = [
    ...(fitmentApproved
      ? [{
          kind: "fitment" as const,
          id: fitmentApproved.id,
          title: `${fitmentApproved.partNumber.number} · ${fitmentApproved.partNumber.name}`,
          subtitle: `设备：${fitmentApproved.equipmentModel ? `${fitmentApproved.equipmentModel.brand?.name || ""} / ${fitmentApproved.equipmentModel.model} · ${fitmentApproved.equipmentModel.name}` : fitmentApproved.equipmentNameSnapshot || "-"}`,
          reason: fitmentApproved.reviewReason || "管理员审核通过，未填写审核说明。",
          editHref: `/supplier/relation-applications/${fitmentApproved.id}/edit`,
          publicHref: `/part-number/${fitmentApproved.partNumber.slug}`,
          reviewedAt: fitmentApproved.reviewedAt?.toISOString() || null,
          updatedAt: fitmentApproved.updatedAt.toISOString(),
        }]
      : []),
    ...(crossRefApproved
      ? [{
          kind: "cross-reference" as const,
          id: crossRefApproved.id,
          title: `${crossRefApproved.sourcePartNumber.number} → ${crossRefApproved.targetPartNumber.number}`,
          subtitle: `替代件关系：${crossRefApproved.relationType}`,
          reason: crossRefApproved.reviewReason || "管理员审核通过，未填写审核说明。",
          editHref: `/supplier/relation-applications/${crossRefApproved.id}/edit`,
          publicHref: `/part-number/${crossRefApproved.sourcePartNumber.slug}`,
          reviewedAt: crossRefApproved.reviewedAt?.toISOString() || null,
          updatedAt: crossRefApproved.updatedAt.toISOString(),
        }]
      : []),
  ];

  const rejectedItems: SupplierRelationStatusItem[] = [
    ...(fitmentRejected
      ? [{
          kind: "fitment" as const,
          id: fitmentRejected.id,
          title: `${fitmentRejected.partNumber.number} · ${fitmentRejected.partNumber.name}`,
          subtitle: `设备：${fitmentRejected.equipmentModel ? `${fitmentRejected.equipmentModel.brand?.name || ""} / ${fitmentRejected.equipmentModel.model} · ${fitmentRejected.equipmentModel.name}` : fitmentRejected.equipmentNameSnapshot || "-"}`,
          reason: fitmentRejected.reviewReason || "管理员未填写驳回原因。",
          editHref: `/supplier/relation-applications/${fitmentRejected.id}/edit`,
          publicHref: null,
          reviewedAt: fitmentRejected.reviewedAt?.toISOString() || null,
          updatedAt: fitmentRejected.updatedAt.toISOString(),
        }]
      : []),
    ...(crossRefRejected
      ? [{
          kind: "cross-reference" as const,
          id: crossRefRejected.id,
          title: `${crossRefRejected.sourcePartNumber.number} → ${crossRefRejected.targetPartNumber.number}`,
          subtitle: `替代件关系：${crossRefRejected.relationType}`,
          reason: crossRefRejected.reviewReason || "管理员未填写驳回原因。",
          editHref: `/supplier/relation-applications/${crossRefRejected.id}/edit`,
          publicHref: null,
          reviewedAt: crossRefRejected.reviewedAt?.toISOString() || null,
          updatedAt: crossRefRejected.updatedAt.toISOString(),
        }]
      : []),
  ];

  return {
    counts,
    needsInfo,
    latestApproved: latestReviewedAt(approvedItems),
    latestRejected: latestReviewedAt(rejectedItems),
  };
}

export type RelationReviewCounts = {
  pending: number;
  needsInfo: number;
  fitmentPending: number;
  crossReferencePending: number;
  fitmentNeedsInfo: number;
  crossReferenceNeedsInfo: number;
};

export async function getRelationReviewCounts(): Promise<RelationReviewCounts> {
  const [fitmentPending, crossReferencePending, fitmentNeedsInfo, crossReferenceNeedsInfo] = await prisma.$transaction([
    prisma.partNumberFitmentApplication.count({ where: { status: "PENDING" } }),
    prisma.partNumberCrossReferenceApplication.count({ where: { status: "PENDING" } }),
    prisma.partNumberFitmentApplication.count({ where: { status: "NEEDS_INFO" } }),
    prisma.partNumberCrossReferenceApplication.count({ where: { status: "NEEDS_INFO" } }),
  ]);
  return {
    pending: fitmentPending + crossReferencePending,
    needsInfo: fitmentNeedsInfo + crossReferenceNeedsInfo,
    fitmentPending,
    crossReferencePending,
    fitmentNeedsInfo,
    crossReferenceNeedsInfo,
  };
}

export const INTERCHANGEABILITY_LABEL: Record<string, string> = {
  NONE: "仅对应关系，不可直接互换",
  CONDITIONAL: "有条件替代",
  DIRECT: "可直接互换",
};

export function isActiveRelationApplication(status: string | null | undefined): boolean {
  return status === "PENDING" || status === "NEEDS_INFO";
}

export function normalizeCrossReferencePair(
  sourcePartNumberId: number,
  targetPartNumberId: number,
  relationType: string
): { sourcePartNumberId: number; targetPartNumberId: number } {
  if (sourcePartNumberId === targetPartNumberId) {
    throw new Error("主件号与对照件号不能相同");
  }
  if (relationType !== "SUPERSEDES" && sourcePartNumberId > targetPartNumberId) {
    return { sourcePartNumberId: targetPartNumberId, targetPartNumberId: sourcePartNumberId };
  }
  return { sourcePartNumberId, targetPartNumberId };
}

export function fitmentRelationKey(partNumberId: number, equipmentModelId: number | null, equipmentRequestId?: number | null): string {
  if (equipmentModelId) return `${partNumberId}:equipment:${equipmentModelId}`;
  if (equipmentRequestId) return `${partNumberId}:request:${equipmentRequestId}`;
  throw new Error("设备适配申请必须指定设备型号或设备新增申请");
}

export function fitmentDedupeKey(supplierId: number, relationKey: string): string {
  return `${supplierId}:${relationKey}`;
}

export function crossReferenceRelationKey(
  sourcePartNumberId: number,
  targetPartNumberId: number,
  relationType: string
): string {
  return `${sourcePartNumberId}:${targetPartNumberId}:${relationType}`;
}

export function crossReferenceDedupeKey(supplierId: number, relationKey: string): string {
  return `${supplierId}:${relationKey}`;
}

export function readReviewHistory(value: Prisma.JsonValue | null | undefined): ReviewHistoryEvent[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is ReviewHistoryEvent => {
      if (!v || typeof v !== "object" || Array.isArray(v)) return false;
      const obj = v as Record<string, unknown>;
      return typeof obj.at === "string" && typeof obj.action === "string";
    });
  }
  if (typeof value === "string" && value.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as ReviewHistoryEvent[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function appendReviewHistory(
  value: Prisma.JsonValue | null | undefined,
  event: ReviewHistoryEvent
): Prisma.InputJsonValue {
  return [...readReviewHistory(value), event] as Prisma.InputJsonValue;
}

export function parseEvidenceFiles(raw: FormDataEntryValue | null, supplierId: number): EvidenceFile[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("证据附件元数据格式无效");
  }
  if (!Array.isArray(parsed)) throw new Error("证据附件元数据格式无效");
  if (parsed.length > 5) throw new Error("证据附件最多 5 个");

  const principal = `supplier-${supplierId}`;
  const prefix = `/uploads/relation-evidence/${principal}/`;
  const files: EvidenceFile[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("证据附件元数据格式无效");
    const obj = item as Record<string, unknown>;
    const url = typeof obj.url === "string" ? obj.url : "";
    const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 200) : "";
    const size = typeof obj.size === "number" && Number.isFinite(obj.size) ? Math.floor(obj.size) : 0;
    const type = typeof obj.type === "string" ? obj.type.slice(0, 100) : "";
    if (!url || !url.startsWith(prefix)) {
      throw new Error("证据附件来源无效，请通过申请页重新上传");
    }
    if (!name || size <= 0 || size > 10 * 1024 * 1024) throw new Error("证据附件元数据不完整");
    files.push({ url, name, size, type });
  }
  return files;
}

export function parseInterchangeability(raw: FormDataEntryValue | null): Interchangeability {
  const value = String(raw || "").trim().toUpperCase();
  if (value === "NONE" || value === "CONDITIONAL" || value === "DIRECT") return value;
  throw new Error("无效的可互换级别");
}

export function parseEvidenceLevel(raw: FormDataEntryValue | null): "EXPLICIT" | "INFERRED" | "NOT_EXPLICIT" {
  const value = String(raw || "").trim().toUpperCase();
  if (value === "EXPLICIT" || value === "INFERRED" || value === "NOT_EXPLICIT") return value;
  throw new Error("无效的型号证据等级");
}

export function cleanText(raw: FormDataEntryValue | null, label: string, min = 0, max = 4000): string | null {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (min > 0 && value.length < min) throw new Error(`${label}至少 ${min} 个字符`);
  if (value.length > max) throw new Error(`${label}不能超过 ${max} 个字符`);
  return value || null;
}

export function requireText(raw: FormDataEntryValue | null, label: string, min = 2, max = 4000): string {
  const value = cleanText(raw, label, min, max);
  if (!value) throw new Error(`${label}必填`);
  return value;
}

async function assertSelectablePartNumber(id: number) {
  const pn = await prisma.partNumber.findFirst({
    where: {
      id,
      verificationStatus: { not: "REJECTED" },
      publishStatus: { not: "HIDDEN" },
      NOT: { number: { startsWith: "P1E-TEST-" } },
    },
    select: { id: true, number: true, name: true },
  });
  if (!pn) throw new Error("件号不存在或当前不可申请关系");
  return pn;
}

export type FitmentApplicationInput = {
  partNumberId: number;
  equipmentModelId: number | null;
  equipmentRequestId?: number | null;
  equipmentNameSnapshot?: string | null;
  evidenceStatus: "EXPLICIT" | "INFERRED" | "NOT_EXPLICIT";
  evidenceSummary: string;
  sourceReference: string;
  evidenceFiles: EvidenceFile[];
  applicableConditions: string | null;
};

export async function createFitmentApplication(
  supplierId: number,
  userId: number,
  input: FitmentApplicationInput
) {
  const pn = await assertSelectablePartNumber(input.partNumberId);
  if (!input.equipmentModelId) throw new Error("当前仅支持选择已有设备型号；新设备型号请先提交设备新增申请");
  const equipment = await prisma.equipment.findUnique({
    where: { id: input.equipmentModelId },
    select: { id: true, model: true, name: true, status: true, brand: { select: { name: true } } },
  });
  if (!equipment || equipment.status !== "ACTIVE") throw new Error("设备型号不存在或未启用");

  const relationKey = fitmentRelationKey(input.partNumberId, equipment.id);
  const dedupeKey = fitmentDedupeKey(supplierId, relationKey);
  const active = await prisma.partNumberFitmentApplication.findFirst({
    where: { dedupeKey, status: { in: ["PENDING", "NEEDS_INFO"] } },
    select: { id: true, status: true },
  });
  if (active) throw new Error(active.status === "NEEDS_INFO" ? "该关系已有待补充申请，请先补充材料或撤回" : "该关系已有待审核申请，请勿重复提交");
  const approved = await prisma.partNumberFitmentApplication.findFirst({
    where: { dedupeKey, status: "APPROVED" },
    orderBy: { revisionNumber: "desc" },
    select: { id: true, revisionNumber: true },
  });

  try {
    return await prisma.partNumberFitmentApplication.create({
      data: {
        partNumberId: pn.id,
        supplierId,
        submittedById: userId,
        equipmentModelId: equipment.id,
        equipmentNameSnapshot: input.equipmentNameSnapshot || `${equipment.brand?.name || ""} / ${equipment.model}`.trim(),
        evidenceStatus: input.evidenceStatus,
        evidenceSummary: input.evidenceSummary,
        sourceReference: input.sourceReference,
        evidenceFiles: input.evidenceFiles.length ? (input.evidenceFiles as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        applicableConditions: input.applicableConditions,
        status: "PENDING",
        reviewHistory: [{ at: new Date().toISOString(), actor: "SUPPLIER", action: "SUBMITTED", to: "PENDING", byId: userId }] as Prisma.InputJsonValue,
        supersedesApplicationId: approved?.id ?? null,
        revisionNumber: approved ? approved.revisionNumber + 1 : 1,
        relationKey,
        dedupeKey,
      },
      select: { id: true, revisionNumber: true },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new Error("该关系已有待审核申请，请勿重复提交");
    }
    throw error;
  }
}

export type CrossReferenceApplicationInput = {
  sourcePartNumberId: number;
  targetPartNumberId: number;
  relationType: "SAME_PART" | "CROSS_REFERENCE" | "POSSIBLE_MATCH" | "SUPERSEDES";
  confidence: "HIGH" | "MEDIUM" | "LOW";
  evidenceSummary: string;
  sourceReference: string;
  evidenceFiles: EvidenceFile[];
  applicableConditions: string | null;
  requestedInterchangeability: "NONE" | "CONDITIONAL";
};

export async function createCrossReferenceApplication(
  supplierId: number,
  userId: number,
  input: CrossReferenceApplicationInput
) {
  const normalized = normalizeCrossReferencePair(input.sourcePartNumberId, input.targetPartNumberId, input.relationType);
  await assertSelectablePartNumber(normalized.sourcePartNumberId);
  await assertSelectablePartNumber(normalized.targetPartNumberId);
  if (input.requestedInterchangeability === "CONDITIONAL" && !input.applicableConditions) {
    throw new Error("申报“有条件替代”时必须填写适用条件/限制说明");
  }

  const relationKey = crossReferenceRelationKey(normalized.sourcePartNumberId, normalized.targetPartNumberId, input.relationType);
  const dedupeKey = crossReferenceDedupeKey(supplierId, relationKey);
  const active = await prisma.partNumberCrossReferenceApplication.findFirst({
    where: { dedupeKey, status: { in: ["PENDING", "NEEDS_INFO"] } },
    select: { id: true, status: true },
  });
  if (active) throw new Error(active.status === "NEEDS_INFO" ? "该关系已有待补充申请，请先补充材料或撤回" : "该关系已有待审核申请，请勿重复提交");
  const approved = await prisma.partNumberCrossReferenceApplication.findFirst({
    where: { dedupeKey, status: "APPROVED" },
    orderBy: { revisionNumber: "desc" },
    select: { id: true, revisionNumber: true },
  });

  try {
    return await prisma.partNumberCrossReferenceApplication.create({
      data: {
        sourcePartNumberId: normalized.sourcePartNumberId,
        targetPartNumberId: normalized.targetPartNumberId,
        relationType: input.relationType,
        supplierId,
        submittedById: userId,
        confidence: input.confidence,
        evidenceSummary: input.evidenceSummary,
        sourceReference: input.sourceReference,
        evidenceFiles: input.evidenceFiles.length ? (input.evidenceFiles as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        applicableConditions: input.applicableConditions,
        requestedInterchangeability: input.requestedInterchangeability,
        status: "PENDING",
        reviewHistory: [{ at: new Date().toISOString(), actor: "SUPPLIER", action: "SUBMITTED", to: "PENDING", byId: userId }] as Prisma.InputJsonValue,
        supersedesApplicationId: approved?.id ?? null,
        revisionNumber: approved ? approved.revisionNumber + 1 : 1,
        relationKey,
        dedupeKey,
      },
      select: { id: true, revisionNumber: true },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new Error("该关系已有待审核申请，请勿重复提交");
    }
    throw error;
  }
}

async function loadOwnedFitmentApplication(id: number, supplierId: number) {
  const app = await prisma.partNumberFitmentApplication.findFirst({ where: { id, supplierId } });
  if (!app) throw new Error("关系申请不存在或不属于当前供应商");
  return app;
}

async function loadOwnedCrossReferenceApplication(id: number, supplierId: number) {
  const app = await prisma.partNumberCrossReferenceApplication.findFirst({ where: { id, supplierId } });
  if (!app) throw new Error("关系申请不存在或不属于当前供应商");
  return app;
}

export async function resubmitFitmentApplication(
  id: number,
  supplierId: number,
  userId: number,
  input: FitmentApplicationInput
) {
  const current = await loadOwnedFitmentApplication(id, supplierId);
  if (current.status !== "NEEDS_INFO") throw new Error("只有“待补充”申请可以原位补充；已通过申请请提交修订");
  if (!input.equipmentModelId || input.equipmentModelId !== current.equipmentModelId) throw new Error("补充材料不能更换设备型号，请撤回后重新申请");
  const updated = await prisma.partNumberFitmentApplication.updateMany({
    where: { id, supplierId, status: "NEEDS_INFO", updatedAt: current.updatedAt },
    data: {
      evidenceStatus: input.evidenceStatus,
      evidenceSummary: input.evidenceSummary,
      sourceReference: input.sourceReference,
      evidenceFiles: input.evidenceFiles.length ? (input.evidenceFiles as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
      applicableConditions: input.applicableConditions,
      status: "PENDING",
      reviewReason: null,
      reviewedById: null,
      reviewedAt: null,
      resubmissionCount: { increment: 1 },
      reviewHistory: appendReviewHistory(current.reviewHistory, {
        at: new Date().toISOString(), actor: "SUPPLIER", action: "RESUBMITTED", from: "NEEDS_INFO", to: "PENDING", byId: userId,
      }),
    },
  });
  if (updated.count !== 1) throw new Error("申请已被其他操作更新，请刷新后重试");
}

export async function resubmitCrossReferenceApplication(
  id: number,
  supplierId: number,
  userId: number,
  input: CrossReferenceApplicationInput
) {
  const current = await loadOwnedCrossReferenceApplication(id, supplierId);
  if (current.status !== "NEEDS_INFO") throw new Error("只有“待补充”申请可以原位补充；已通过申请请提交修订");
  const normalized = normalizeCrossReferencePair(input.sourcePartNumberId, input.targetPartNumberId, input.relationType);
  if (
    normalized.sourcePartNumberId !== current.sourcePartNumberId ||
    normalized.targetPartNumberId !== current.targetPartNumberId ||
    input.relationType !== current.relationType
  ) throw new Error("补充材料不能更换件号或关系类型，请撤回后重新申请");
  if (input.requestedInterchangeability === "CONDITIONAL" && !input.applicableConditions) {
    throw new Error("申报“有条件替代”时必须填写适用条件/限制说明");
  }
  const updated = await prisma.partNumberCrossReferenceApplication.updateMany({
    where: { id, supplierId, status: "NEEDS_INFO", updatedAt: current.updatedAt },
    data: {
      confidence: input.confidence,
      evidenceSummary: input.evidenceSummary,
      sourceReference: input.sourceReference,
      evidenceFiles: input.evidenceFiles.length ? (input.evidenceFiles as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
      applicableConditions: input.applicableConditions,
      requestedInterchangeability: input.requestedInterchangeability,
      status: "PENDING",
      reviewReason: null,
      reviewedById: null,
      reviewedAt: null,
      resubmissionCount: { increment: 1 },
      reviewHistory: appendReviewHistory(current.reviewHistory, {
        at: new Date().toISOString(), actor: "SUPPLIER", action: "RESUBMITTED", from: "NEEDS_INFO", to: "PENDING", byId: userId,
      }),
    },
  });
  if (updated.count !== 1) throw new Error("申请已被其他操作更新，请刷新后重试");
}

export async function withdrawFitmentApplication(id: number, supplierId: number, userId: number) {
  const current = await loadOwnedFitmentApplication(id, supplierId);
  if (!isActiveRelationApplication(current.status)) throw new Error("只有待审核/待补充申请可以撤回");
  const updated = await prisma.partNumberFitmentApplication.updateMany({
    where: { id, supplierId, status: { in: ["PENDING", "NEEDS_INFO"] }, updatedAt: current.updatedAt },
    data: {
      status: "WITHDRAWN",
      reviewReason: "供应商主动撤回",
      reviewedById: null,
      reviewedAt: null,
      reviewHistory: appendReviewHistory(current.reviewHistory, {
        at: new Date().toISOString(), actor: "SUPPLIER", action: "WITHDRAWN", from: current.status, to: "WITHDRAWN", byId: userId,
      }),
    },
  });
  if (updated.count !== 1) throw new Error("申请已被其他操作更新，请刷新后重试");
}

export async function withdrawCrossReferenceApplication(id: number, supplierId: number, userId: number) {
  const current = await loadOwnedCrossReferenceApplication(id, supplierId);
  if (!isActiveRelationApplication(current.status)) throw new Error("只有待审核/待补充申请可以撤回");
  const updated = await prisma.partNumberCrossReferenceApplication.updateMany({
    where: { id, supplierId, status: { in: ["PENDING", "NEEDS_INFO"] }, updatedAt: current.updatedAt },
    data: {
      status: "WITHDRAWN",
      reviewReason: "供应商主动撤回",
      reviewedById: null,
      reviewedAt: null,
      reviewHistory: appendReviewHistory(current.reviewHistory, {
        at: new Date().toISOString(), actor: "SUPPLIER", action: "WITHDRAWN", from: current.status, to: "WITHDRAWN", byId: userId,
      }),
    },
  });
  if (updated.count !== 1) throw new Error("申请已被其他操作更新，请刷新后重试");
}

export type ReviewAction = "NEEDS_INFO" | "REJECTED" | "APPROVED";

const GENERIC_APPROVAL_REASONS = new Set([
  "同意", "通过", "同意通过", "可以", "可通过", "没问题", "已核对", "核实无误", "确认", "ok", "okay",
]);

function validateReviewReason(reason: string, action: ReviewAction) {
  if (reason.length < 2 || reason.length > 2000) throw new Error("审核说明必填，长度需在 2-2000 字符之间");
  if (action !== "APPROVED") return;
  if (reason.length < 8) throw new Error("审核通过必须写明实际核对依据，审核说明至少 8 字");
  const normalized = reason.replace(/[\s\u3000，。、；;,.!?！？:：\"'“”‘’【】()（）]/g, "").toLowerCase();
  if (GENERIC_APPROVAL_REASONS.has(normalized) || normalized.length < 4) {
    throw new Error("审核通过不能只写“同意/通过”，请写明核对到的来源、件号、页码/图号或适用条件");
  }
}

export type FitmentReviewInput = {
  action: ReviewAction;
  reason: string;
  evidenceStatus?: "EXPLICIT" | "INFERRED" | "NOT_EXPLICIT";
  applicableConditions?: string | null;
};

export async function reviewFitmentApplication(id: number, adminId: number, input: FitmentReviewInput) {
  const reason = input.reason.trim();
  validateReviewReason(reason, input.action);

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "PartNumberFitmentApplication" WHERE id = ${id} FOR UPDATE`;
    const app = await tx.partNumberFitmentApplication.findUnique({ where: { id } });
    if (!app) throw new Error("设备适配申请不存在");
    if (!REVIEWABLE_RELATION_APPLICATION_STATUSES.includes(app.status as any)) {
      throw new Error(`申请当前状态为 ${app.status}，不能重复审核`);
    }

    const at = new Date();
    if (input.action !== "APPROVED") {
      await tx.partNumberFitmentApplication.update({
        where: { id },
        data: {
          status: input.action,
          reviewReason: reason,
          reviewedById: adminId,
          reviewedAt: at,
          reviewHistory: appendReviewHistory(app.reviewHistory, {
            at: at.toISOString(), actor: "ADMIN", action: input.action, from: app.status, to: input.action, reason, byId: adminId, revisionNumber: app.revisionNumber,
          }),
        },
      });
      return { status: input.action, canonicalFitmentId: null };
    }

    if (!app.equipmentModelId) throw new Error("设备适配申请缺少正式设备型号，不能写入正式关系");
    const equipment = await tx.equipment.findUnique({ where: { id: app.equipmentModelId }, select: { id: true, model: true, status: true } });
    if (!equipment || equipment.status !== "ACTIVE") throw new Error("设备型号不存在或未启用");
    if (!String(app.evidenceSummary || "").trim() || !String(app.sourceReference || "").trim()) {
      throw new Error("通过审核前必须补齐证据摘要与来源引用");
    }

    const evidenceStatus = input.evidenceStatus || app.evidenceStatus;
    const conditions = input.applicableConditions !== undefined ? input.applicableConditions : app.applicableConditions;
    const existing = await tx.partNumberEquipment.findUnique({
      where: { partNumberId_equipmentModelId: { partNumberId: app.partNumberId, equipmentModelId: app.equipmentModelId } },
    });
    const canonical = existing
      ? await tx.partNumberEquipment.update({
          where: { id: existing.id },
          data: {
            verificationStatus: "VERIFIED",
            evidenceStatus,
            evidenceSummary: app.evidenceSummary,
            sourceReference: app.sourceReference,
          },
        })
      : await tx.partNumberEquipment.create({
          data: {
            partNumberId: app.partNumberId,
            equipmentModelId: app.equipmentModelId,
            verificationStatus: "VERIFIED",
            evidenceStatus,
            evidenceSummary: app.evidenceSummary,
            sourceReference: app.sourceReference,
          },
        });

    await tx.partNumberFitmentApplication.update({
      where: { id },
      data: {
        status: "APPROVED",
        reviewReason: reason,
        reviewedById: adminId,
        reviewedAt: at,
        applicableConditions: conditions,
        canonicalFitmentId: canonical.id,
        reviewHistory: appendReviewHistory(app.reviewHistory, {
          at: at.toISOString(), actor: "ADMIN", action: "APPROVED", from: app.status, to: "APPROVED", reason, byId: adminId, canonicalId: canonical.id, revisionNumber: app.revisionNumber,
        }),
      },
    });
    await tx.partNumberAuditLog.create({
      data: {
        partNumberId: app.partNumberId,
        action: "FITMENT_APPLICATION_APPROVED",
        oldVerification: null,
        newVerification: "VERIFIED",
        reason: `关系申请 #${app.id} 审核通过；设备 ${equipment.model}；适用条件：${conditions || "-"}；${reason}`,
        changedById: adminId,
      },
    });

    return { status: "APPROVED", canonicalFitmentId: canonical.id };
  });
}

export type CrossReferenceReviewInput = {
  action: ReviewAction;
  reason: string;
  confidence?: "HIGH" | "MEDIUM" | "LOW";
  interchangeability?: Interchangeability;
  applicableConditions?: string | null;
};

export async function reviewCrossReferenceApplication(id: number, adminId: number, input: CrossReferenceReviewInput) {
  const reason = input.reason.trim();
  validateReviewReason(reason, input.action);

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "PartNumberCrossReferenceApplication" WHERE id = ${id} FOR UPDATE`;
    const app = await tx.partNumberCrossReferenceApplication.findUnique({ where: { id } });
    if (!app) throw new Error("交叉引用申请不存在");
    if (!REVIEWABLE_RELATION_APPLICATION_STATUSES.includes(app.status as any)) {
      throw new Error(`申请当前状态为 ${app.status}，不能重复审核`);
    }

    const at = new Date();
    if (input.action !== "APPROVED") {
      await tx.partNumberCrossReferenceApplication.update({
        where: { id },
        data: {
          status: input.action,
          reviewReason: reason,
          reviewedById: adminId,
          reviewedAt: at,
          reviewHistory: appendReviewHistory(app.reviewHistory, {
            at: at.toISOString(), actor: "ADMIN", action: input.action, from: app.status, to: input.action, reason, byId: adminId, revisionNumber: app.revisionNumber,
          }),
        },
      });
      return { status: input.action, canonicalCrossReferenceId: null };
    }

    if (!String(app.evidenceSummary || "").trim() || !String(app.sourceReference || "").trim()) {
      throw new Error("通过审核前必须补齐证据摘要与来源引用");
    }
    const finalLevel: Interchangeability = input.interchangeability || app.requestedInterchangeability;
    const conditions = input.applicableConditions !== undefined ? input.applicableConditions : app.applicableConditions;
    if (finalLevel === "CONDITIONAL" && !String(conditions || "").trim()) {
      throw new Error("“有条件替代”必须填写适用条件/限制说明");
    }
    const confidence = input.confidence || app.confidence;

    const existing = await tx.partNumberCrossReference.findUnique({
      where: {
        sourcePartNumberId_targetPartNumberId_relationType: {
          sourcePartNumberId: app.sourcePartNumberId,
          targetPartNumberId: app.targetPartNumberId,
          relationType: app.relationType,
        },
      },
    });
    const canonical = existing
      ? await tx.partNumberCrossReference.update({
          where: { id: existing.id },
          data: {
            verificationStatus: "VERIFIED",
            confidence,
            interchangeability: finalLevel,
            evidenceSummary: app.evidenceSummary,
            sourceReference: app.sourceReference,
            verifiedAt: at,
            verifiedById: adminId,
            rejectionReason: null,
            rejectedAt: null,
          },
        })
      : await tx.partNumberCrossReference.create({
          data: {
            sourcePartNumberId: app.sourcePartNumberId,
            targetPartNumberId: app.targetPartNumberId,
            relationType: app.relationType,
            verificationStatus: "VERIFIED",
            confidence,
            interchangeability: finalLevel,
            evidenceSummary: app.evidenceSummary,
            sourceReference: app.sourceReference,
            verifiedAt: at,
            verifiedById: adminId,
          },
        });

    await tx.partNumberCrossReferenceApplication.update({
      where: { id },
      data: {
        status: "APPROVED",
        reviewReason: reason,
        reviewedById: adminId,
        reviewedAt: at,
        applicableConditions: conditions,
        canonicalCrossReferenceId: canonical.id,
        reviewHistory: appendReviewHistory(app.reviewHistory, {
          at: at.toISOString(), actor: "ADMIN", action: "APPROVED", from: app.status, to: "APPROVED", reason, byId: adminId, canonicalId: canonical.id, revisionNumber: app.revisionNumber,
        }),
      },
    });

    return { status: "APPROVED", canonicalCrossReferenceId: canonical.id };
  });
}
