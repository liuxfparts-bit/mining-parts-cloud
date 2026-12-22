"use server";

import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import {
  parseEvidenceLevel,
  parseInterchangeability,
  reviewCrossReferenceApplication,
  reviewFitmentApplication,
  type ReviewAction,
} from "@/lib/relation-applications";

async function requireAdmin() {
  const session = await auth();
  if (!session?.user || (session.user as any).role !== "ADMIN") throw new Error("Forbidden");
  const adminId = Number((session.user as any).id);
  if (!Number.isSafeInteger(adminId) || adminId <= 0) throw new Error("管理员身份无效");
  return adminId;
}

function fail(id: string, error: unknown): never {
  const message = error instanceof Error ? error.message : "审核失败，请重试";
  redirect(`/admin/relation-applications/${id}?error=${encodeURIComponent(message)}`);
}

function readAction(raw: FormDataEntryValue | null): ReviewAction {
  const value = String(raw || "").trim();
  if (value !== "APPROVED" && value !== "NEEDS_INFO" && value !== "REJECTED") throw new Error("审核动作无效");
  return value;
}

function hasReviewLocator(text: string) {
  return /[0-9０-９]|页|图|行|版本|批次|编号|件号|型号|尺寸|手册|目录|报告|记录|邮件|附件|测量|照片|铭牌|图纸|样本|规格|表/.test(text);
}

function buildReviewReason(action: ReviewAction, formData: FormData) {
  const explanation = String(formData.get("reason") || "").trim();
  if (explanation.length < 2 || explanation.length > 2000) throw new Error("审核说明必填，长度需在 2-2000 字符之间");
  if (action !== "APPROVED") return explanation;

  const conclusion = String(formData.get("verificationConclusion") || "").trim();
  if (String(formData.get("evidenceChecked") || "") !== "yes") {
    throw new Error("审核通过前必须确认已核对来源、件号与适用条件");
  }
  if (conclusion.length < 12) throw new Error("核对结论至少 12 字，请写明实际核对到的资料、件号、页码/图号或测量结果");
  if (!hasReviewLocator(conclusion)) throw new Error("核对结论缺少可核对的定位信息，请写明资料名称、页码/图号/版本/件号/批次或测量结果之一");
  if (explanation.length < 8) throw new Error("审核说明至少 8 字，请写明核对依据和仍需保留的限制");
  const combined = `【核对结论】${conclusion}\n【审核说明】${explanation}`;
  if (combined.length > 2000) throw new Error("核对结论与审核说明合计不能超过 2000 字符");
  return combined;
}

export async function reviewFitment(formData: FormData) {
  const adminId = await requireAdmin();
  const id = Number(String(formData.get("id") || ""));
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("申请编号无效");
  try {
    const action = readAction(formData.get("action"));
    const reason = buildReviewReason(action, formData);
    await reviewFitmentApplication(id, adminId, {
      action,
      reason,
      evidenceStatus: action === "APPROVED" ? parseEvidenceLevel(formData.get("evidenceStatus")) : undefined,
      applicableConditions: action === "APPROVED" ? String(formData.get("applicableConditions") || "").trim() || null : undefined,
    });
  } catch (error) {
    fail(String(id), error);
  }
  revalidatePath("/admin/relation-applications");
  revalidatePath("/admin/dashboard");
  revalidatePath(`/admin/relation-applications/${id}`);
  revalidatePath("/part-number/[partNumber]", "page");
  revalidatePath("/search");
  redirect(`/admin/relation-applications/${id}?ok=${encodeURIComponent("设备适配申请审核已保存")}`);
}

export async function reviewCrossReference(formData: FormData) {
  const adminId = await requireAdmin();
  const id = Number(String(formData.get("id") || ""));
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("申请编号无效");
  try {
    const action = readAction(formData.get("action"));
    const reason = buildReviewReason(action, formData);
    const confidenceRaw = String(formData.get("confidence") || "MEDIUM");
    if (!["HIGH", "MEDIUM", "LOW"].includes(confidenceRaw)) throw new Error("证据可信度无效");
    await reviewCrossReferenceApplication(id, adminId, {
      action,
      reason,
      confidence: action === "APPROVED" ? (confidenceRaw as "HIGH" | "MEDIUM" | "LOW") : undefined,
      interchangeability: action === "APPROVED" ? parseInterchangeability(formData.get("interchangeability")) : undefined,
      applicableConditions: action === "APPROVED" ? String(formData.get("applicableConditions") || "").trim() || null : undefined,
    });
  } catch (error) {
    fail(String(id), error);
  }
  revalidatePath("/admin/relation-applications");
  revalidatePath("/admin/dashboard");
  revalidatePath(`/admin/relation-applications/${id}`);
  revalidatePath("/part-number/[partNumber]", "page");
  revalidatePath("/search");
  redirect(`/admin/relation-applications/${id}?ok=${encodeURIComponent("替代件关系申请审核已保存")}`);
}
