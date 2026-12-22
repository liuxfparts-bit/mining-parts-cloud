"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireSupplierWriteAccess } from "@/lib/supplier-write-access";
import {
  createCrossReferenceApplication,
  createFitmentApplication,
  parseEvidenceFiles,
  parseEvidenceLevel,
  parseInterchangeability,
  requireText,
  cleanText,
  resubmitCrossReferenceApplication,
  resubmitFitmentApplication,
  withdrawCrossReferenceApplication,
  withdrawFitmentApplication,
} from "@/lib/relation-applications";

function fail(path: string, error: unknown): never {
  const message = error instanceof Error ? error.message : "提交失败，请重试";
  redirect(`${path}?error=${encodeURIComponent(message)}`);
}

function readInt(raw: FormDataEntryValue | null, label: string): number {
  const value = Number(String(raw || "").trim());
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label}无效`);
  return value;
}

function fitmentInput(formData: FormData, supplierId: number) {
  return {
    partNumberId: readInt(formData.get("partNumberId"), "件号"),
    equipmentModelId: readInt(formData.get("equipmentModelId"), "设备型号"),
    equipmentRequestId: null,
    equipmentNameSnapshot: null,
    evidenceStatus: parseEvidenceLevel(formData.get("evidenceStatus")),
    evidenceSummary: requireText(formData.get("evidenceSummary"), "证据摘要", 10, 4000),
    sourceReference: requireText(formData.get("sourceReference"), "来源引用", 5, 2000),
    evidenceFiles: parseEvidenceFiles(formData.get("evidenceFiles"), supplierId),
    applicableConditions: cleanText(formData.get("applicableConditions"), "适用条件/限制说明", 0, 2000),
  };
}

function crossReferenceInput(formData: FormData) {
  const relationType = String(formData.get("relationType") || "").trim();
  if (!["SAME_PART", "CROSS_REFERENCE", "POSSIBLE_MATCH", "SUPERSEDES"].includes(relationType)) {
    throw new Error("关系类型无效");
  }
  const confidence = String(formData.get("confidence") || "MEDIUM").trim();
  if (!["HIGH", "MEDIUM", "LOW"].includes(confidence)) throw new Error("证据可信度无效");
  const requested = parseInterchangeability(formData.get("requestedInterchangeability"));
  if (requested === "DIRECT") throw new Error("供应商不能自行申报“可直接互换”，请由管理员审核确认");
  return {
    sourcePartNumberId: readInt(formData.get("sourcePartNumberId"), "主件号"),
    targetPartNumberId: readInt(formData.get("targetPartNumberId"), "对照件号"),
    relationType: relationType as "SAME_PART" | "CROSS_REFERENCE" | "POSSIBLE_MATCH" | "SUPERSEDES",
    confidence: confidence as "HIGH" | "MEDIUM" | "LOW",
    evidenceSummary: requireText(formData.get("evidenceSummary"), "证据摘要", 10, 4000),
    sourceReference: requireText(formData.get("sourceReference"), "来源引用", 5, 2000),
    evidenceFiles: [] as { url: string; name: string; size: number; type: string }[],
    applicableConditions: cleanText(formData.get("applicableConditions"), "适用条件/限制说明", 0, 2000),
    requestedInterchangeability: requested as "NONE" | "CONDITIONAL",
  };
}

export async function submitFitmentApplication(formData: FormData) {
  const access = await requireSupplierWriteAccess("BUSINESS");
  let result: { id: number; revisionNumber: number };
  try {
    const input = fitmentInput(formData, access.supplierId);
    result = await createFitmentApplication(access.supplierId, access.userId, input);
  } catch (error) {
    fail("/supplier/relation-applications/new", error);
  }
  revalidatePath("/supplier/relation-applications");
  revalidatePath("/admin/relation-applications");
  revalidatePath("/admin/dashboard");
  redirect(`/supplier/relation-applications?ok=${encodeURIComponent(`设备适配申请 #${result.id} 已提交（修订 ${result.revisionNumber}）`)}`);
}

export async function submitCrossReferenceApplication(formData: FormData) {
  const access = await requireSupplierWriteAccess("BUSINESS");
  let result: { id: number; revisionNumber: number };
  try {
    const input = crossReferenceInput(formData);
    input.evidenceFiles = parseEvidenceFiles(formData.get("evidenceFiles"), access.supplierId);
    result = await createCrossReferenceApplication(access.supplierId, access.userId, input);
  } catch (error) {
    fail("/supplier/relation-applications/new", error);
  }
  revalidatePath("/supplier/relation-applications");
  revalidatePath("/admin/relation-applications");
  revalidatePath("/admin/dashboard");
  redirect(`/supplier/relation-applications?ok=${encodeURIComponent(`替代件关系申请 #${result.id} 已提交（修订 ${result.revisionNumber}）`)}`);
}

export async function resubmitFitment(formData: FormData) {
  const access = await requireSupplierWriteAccess("BUSINESS");
  const id = readInt(formData.get("id"), "申请编号");
  try {
    const input = fitmentInput(formData, access.supplierId);
    await resubmitFitmentApplication(id, access.supplierId, access.userId, input);
  } catch (error) {
    fail(`/supplier/relation-applications/${id}/edit`, error);
  }
  revalidatePath("/supplier/relation-applications");
  revalidatePath("/admin/relation-applications");
  revalidatePath("/admin/dashboard");
  redirect(`/supplier/relation-applications?ok=${encodeURIComponent(`申请 #${id} 已补充并重新提交`)}`);
}

export async function resubmitCrossReference(formData: FormData) {
  const access = await requireSupplierWriteAccess("BUSINESS");
  const id = readInt(formData.get("id"), "申请编号");
  try {
    const input = crossReferenceInput(formData);
    input.evidenceFiles = parseEvidenceFiles(formData.get("evidenceFiles"), access.supplierId);
    await resubmitCrossReferenceApplication(id, access.supplierId, access.userId, input);
  } catch (error) {
    fail(`/supplier/relation-applications/${id}/edit`, error);
  }
  revalidatePath("/supplier/relation-applications");
  revalidatePath("/admin/relation-applications");
  revalidatePath("/admin/dashboard");
  redirect(`/supplier/relation-applications?ok=${encodeURIComponent(`申请 #${id} 已补充并重新提交`)}`);
}

export async function withdrawFitment(formData: FormData) {
  const access = await requireSupplierWriteAccess("BUSINESS");
  const id = readInt(formData.get("id"), "申请编号");
  try {
    await withdrawFitmentApplication(id, access.supplierId, access.userId);
  } catch (error) {
    fail("/supplier/relation-applications", error);
  }
  revalidatePath("/supplier/relation-applications");
  revalidatePath("/admin/relation-applications");
  revalidatePath("/admin/dashboard");
  redirect(`/supplier/relation-applications?ok=${encodeURIComponent(`申请 #${id} 已撤回`)}`);
}

export async function withdrawCrossReference(formData: FormData) {
  const access = await requireSupplierWriteAccess("BUSINESS");
  const id = readInt(formData.get("id"), "申请编号");
  try {
    await withdrawCrossReferenceApplication(id, access.supplierId, access.userId);
  } catch (error) {
    fail("/supplier/relation-applications", error);
  }
  revalidatePath("/supplier/relation-applications");
  revalidatePath("/admin/relation-applications");
  revalidatePath("/admin/dashboard");
  redirect(`/supplier/relation-applications?ok=${encodeURIComponent(`申请 #${id} 已撤回`)}`);
}
