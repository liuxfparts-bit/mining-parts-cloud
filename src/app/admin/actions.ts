"use server";

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { canAdminTransitionRfq } from "@/lib/rfq-lifecycle";
import { writeSecurityAudit } from "@/lib/security-audit";
import { productApprovalDependencyErrors } from "@/lib/product-verification";
import { productReviewErrors, productReviewWarnings } from "@/lib/product-review";
import { NUMBER_OWNER_TYPE_VALUES, parseSourceEvidence, productG3bErrors } from "@/lib/supply-contract";
import { partNumberApprovalErrors, resolvePartNumberPublishStatus, supplierApprovalErrors, supplierRereviewErrors } from "@/lib/review-guards";
import { notifySupplierUsers } from "@/lib/review-notify";
import { G3_PUBLIC_PRODUCT_WHERE } from "@/lib/public-qualification";
import { resolveWebEvidence, buildWebRealBatch, runWebS1Apply, publishWeb } from "@/lib/s1-web-publish";
import { normalizePartNumber } from "@/lib/part-number";

async function requireAdmin() {
  const session = await auth();
  if (!session?.user || (session.user as any).role !== "ADMIN") {
    throw new Error("Forbidden");
  }
  return session;
}

/** R02-FIX01: database-derived admin identity for the S1 controller. No authorization verdict here. */
async function webAdminIdentity(): Promise<{ userId: number; email: string }> {
  const session = await requireAdmin();
  const uid = Number((session.user as any).id);
  if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error("Forbidden");
  const u = await prisma.user.findUnique({
    where: { id: uid },
    select: { id: true, email: true, role: true, status: true },
  });
  if (!u || u.role !== "ADMIN" || u.status !== "ACTIVE") throw new Error("Forbidden");
  return { userId: u.id, email: u.email };
}

// 编辑企业
export async function updateCompany(id: string, formData: FormData) {
  await requireAdmin();
  const sid = parseInt(id);
  const current = await prisma.supplier.findUnique({ where: { id: sid } });
  if (!current) throw new Error("企业不存在");

  const v = (k: string) => (formData.get(k) as string)?.trim() || null;
  const memberLevel = (formData.get("memberLevel") as string) || "FREE";

  if (current.verifiedStatus === "VERIFIED") {
    await prisma.supplier.update({ where: { id: sid }, data: { memberLevel } });
  } else {
    await prisma.supplier.update({
      where: { id: sid },
      data: {
        name: v("name") || current.name,
        nameEn: v("nameEn"),
        shortName: v("shortName"),
        contactName: v("contactName"),
        position: v("position"),
        mobile: v("mobile"),
        telephone: v("telephone"),
        email: v("email"),
        website: v("website"),
        wechat: v("wechat"),
        whatsapp: v("whatsapp"),
        province: v("province"),
        city: v("city"),
        address: v("address"),
        mainBusiness: v("mainBusiness") || "",
        mainBrands: v("mainBrands"),
        mainEquipment: v("mainEquipment"),
        description: v("description"),
        memberLevel,
        // Trust Kernel: identity review state is never editable from the generic
        // company form. VERIFIED/REJECTED transitions must use review actions.
      },
    });
  }
  revalidatePath("/admin/suppliers");
  revalidatePath(`/admin/suppliers/${sid}`);
  redirect("/admin/suppliers");
}

// 审核通过（V2.2 WP1-01/02 + Phase 1：状态守卫、事务、通知幂等）
export async function approveCompany(id: string, evidenceConfirmed?: boolean) {
  const session = await requireAdmin();
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);
  const sid = parseInt(id);
  const current = await prisma.supplier.findUnique({ where: { id: sid } });
  if (!current) throw new Error("企业不存在");

  // Already approved: idempotent no-op, no duplicate audit / notification.
  if (current.verifiedStatus === "VERIFIED") {
    revalidatePath("/admin/verification");
    redirect("/admin/verification");
  }
  if (current.verifiedStatus === "DISABLED") {
    throw new Error("已禁用企业不能直接审核通过，请先恢复为待审核");
  }

  const errors = supplierApprovalErrors({
    businessLicense: current.businessLicense,
    certificates: current.certificates,
    evidenceConfirmed: evidenceConfirmed === true,
  });
  if (errors.length > 0) throw new Error("不能认定已审核：" + errors.join("；"));

  const changed = await prisma.$transaction(async (tx) => {
    const update = await tx.supplier.updateMany({
      where: { id: sid, verifiedStatus: { in: ["PENDING", "REJECTED"] } },
      data: {
        verifiedStatus: "VERIFIED",
        approvedAt: new Date(),
        approvedBy: adminId,
        rejectedAt: null,
        rejectedBy: null,
        rejectionReason: null,
      },
    });
    if (update.count === 0) return false;
    // 审核通过后启用该企业关联的账号（注册时为 PENDING，避免无法登录且被前台过滤）
    await tx.user.updateMany({ where: { supplierId: sid }, data: { status: "ACTIVE" } });
    await writeSecurityAudit({
      actorUserId: adminId,
      action: "SUPPLIER_APPROVED",
      targetType: "SUPPLIER",
      targetId: sid,
      metadata: {
        evidenceConfirmed: true,
        businessLicensePresent: Boolean(String(current.businessLicense || "").trim()),
        certificatesPresent: String(current.certificates || "").trim() !== "",
      },
    }, tx);
    await notifySupplierUsers(sid, {
      title: "企业认证审核已通过",
      content: "企业认证材料已通过平台审核。公开页面仅在营业执照、审批链与公开产品同时满足时展示。",
      link: "/supplier/profile",
    }, tx);
    return true;
  });

  if (!changed) throw new Error("企业状态已被其他审核动作变更，请刷新后重试");

  revalidatePath("/admin/verification");
  revalidatePath("/admin/suppliers");
  revalidatePath("/");
  revalidatePath("/suppliers");
  revalidatePath("/search");
  revalidatePath("/sitemap.xml");
  redirect("/admin/verification");
}

// 驳回（Phase 1：只允许 PENDING、事务、通知幂等）
export async function rejectCompany(id: string, reason: string) {
  const session = await requireAdmin();
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);
  const sid = parseInt(id);
  const current = await prisma.supplier.findUnique({ where: { id: sid } });
  if (!current) throw new Error("企业不存在");

  if (current.verifiedStatus === "REJECTED") {
    revalidatePath("/admin/verification");
    redirect("/admin/verification");
  }
  if (current.verifiedStatus !== "PENDING") {
    throw new Error("仅待审核企业可驳回；已认证企业请先走复核/禁用流程");
  }

  const changed = await prisma.$transaction(async (tx) => {
    const update = await tx.supplier.updateMany({
      where: { id: sid, verifiedStatus: "PENDING" },
      data: {
        verifiedStatus: "REJECTED",
        rejectionReason: reason,
        rejectedAt: new Date(),
        rejectedBy: adminId,
        approvedAt: null,
        approvedBy: null,
      },
    });
    if (update.count === 0) return false;
    await writeSecurityAudit(
      { actorUserId: adminId, action: "SUPPLIER_REJECTED", targetType: "SUPPLIER", targetId: sid },
      tx
    );
    await notifySupplierUsers(sid, {
      title: "企业认证审核未通过",
      content: `未通过原因：${reason}`,
      link: "/supplier/profile",
    }, tx);
    return true;
  });

  if (!changed) throw new Error("企业状态已被其他审核动作变更，请刷新后重试");

  revalidatePath("/admin/verification");
  revalidatePath("/admin/suppliers");
  revalidatePath("/");
  revalidatePath("/suppliers");
  revalidatePath("/search");
  revalidatePath("/sitemap.xml");
  redirect("/admin/verification");
}

// 切换禁用（沿用 verifiedStatus 标记 DISABLED，前台查询已排除）
export async function toggleDisableCompany(id: string) {
  const session = await requireAdmin();
  const sid = parseInt(id);
  const cur = await prisma.supplier.findUnique({ where: { id: sid } });
  if (!cur) return;
  const nextStatus = cur.verifiedStatus === "DISABLED" ? "PENDING" : "DISABLED";
  await prisma.supplier.update({ where: { id: sid }, data: { verifiedStatus: nextStatus } });
  await writeSecurityAudit({ actorUserId: Number((session.user as any).id), action: "SUPPLIER_STATUS_CHANGED", targetType: "SUPPLIER", targetId: sid, metadata: { from: cur.verifiedStatus, to: nextStatus } });
  revalidatePath("/admin/suppliers");
  revalidatePath("/");
  revalidatePath("/suppliers");
  revalidatePath("/search");
  revalidatePath("/sitemap.xml");
}

// ===== 兼容旧导出 =====
// Phase 1: legacy callers must use the same state guards, transaction and
// notification invariants as the canonical review actions. No raw VERIFIED write.
export async function reviewSupplier(id: number, status: "VERIFIED" | "REJECTED", reason?: string, evidenceConfirmed?: boolean) {
  const session = await requireAdmin();
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);
  const now = new Date();
  const current = await prisma.supplier.findUnique({ where: { id } });
  if (!current) throw new Error("企业不存在");

  if (status === "VERIFIED") {
    if (current.verifiedStatus === "VERIFIED") {
      revalidatePath("/admin/suppliers");
      return;
    }
    if (current.verifiedStatus === "DISABLED") throw new Error("已禁用企业不能直接审核通过");
    const errors = supplierApprovalErrors({
      businessLicense: current.businessLicense,
      certificates: current.certificates,
      evidenceConfirmed: evidenceConfirmed === true,
    });
    if (errors.length > 0) throw new Error("不能认定已审核：" + errors.join("；"));

    const changed = await prisma.$transaction(async (tx) => {
      const update = await tx.supplier.updateMany({
        where: { id, verifiedStatus: { in: ["PENDING", "REJECTED"] } },
        data: {
          verifiedStatus: "VERIFIED",
          approvedAt: now,
          approvedBy: adminId,
          rejectedAt: null,
          rejectedBy: null,
          rejectionReason: null,
        },
      });
      if (update.count === 0) return false;
      await tx.user.updateMany({ where: { supplierId: id }, data: { status: "ACTIVE" } });
      await writeSecurityAudit({
        actorUserId: adminId,
        action: "SUPPLIER_APPROVED",
        targetType: "SUPPLIER",
        targetId: id,
        metadata: { source: "legacy-reviewSupplier", reason: reason?.trim() || null, evidenceConfirmed: evidenceConfirmed === true },
      }, tx);
      await notifySupplierUsers(id, {
        title: "企业认证审核已通过",
        content: "企业认证材料已通过平台审核。公开页面仅在营业执照、审批链与公开产品同时满足时展示。",
        link: "/supplier/profile",
      }, tx);
      return true;
    });
    if (!changed) throw new Error("企业状态已被其他审核动作变更，请刷新后重试");
  } else {
    if (current.verifiedStatus === "REJECTED") {
      revalidatePath("/admin/suppliers");
      return;
    }
    if (current.verifiedStatus !== "PENDING") {
      throw new Error("仅待审核企业可驳回；已认证企业请先走复核/禁用流程");
    }

    const changed = await prisma.$transaction(async (tx) => {
      const update = await tx.supplier.updateMany({
        where: { id, verifiedStatus: "PENDING" },
        data: {
          verifiedStatus: "REJECTED",
          rejectionReason: reason?.trim() || "管理员驳回",
          rejectedAt: now,
          rejectedBy: adminId,
          approvedAt: null,
          approvedBy: null,
        },
      });
      if (update.count === 0) return false;
      await writeSecurityAudit({
        actorUserId: adminId,
        action: "SUPPLIER_REJECTED",
        targetType: "SUPPLIER",
        targetId: id,
        metadata: { source: "legacy-reviewSupplier", reason: reason?.trim() || null },
      }, tx);
      await notifySupplierUsers(id, {
        title: "企业认证审核未通过",
        content: `未通过原因：${reason?.trim() || "管理员驳回"}`,
        link: "/supplier/profile",
      }, tx);
      return true;
    });
    if (!changed) throw new Error("企业状态已被其他审核动作变更，请刷新后重试");
  }

  revalidatePath("/admin/suppliers");
  revalidatePath("/");
  revalidatePath("/suppliers");
  revalidatePath("/search");
  revalidatePath("/sitemap.xml");
}

/**
 * V2.2 WP1-01｜企业复核（VERIFIED → VERIFIED）
 * - 只允许 VERIFIED 企业；
 * - 必须存在真实认证材料（营业执照或证书），且管理员勾选“已人工核实”；
 * - 必须填写复核说明（2-2000 字）；
 * - 每次复核写 SecurityAuditLog（action=SUPPLIER_REREVIEW），记录上次审批轨迹。
 * 说明：本动作只刷新审批轨迹，不改变公开规则判定；是否公开仍由材料与产品链决定。
 */
export async function rereviewCompany(id: string, formData: FormData) {
  const session = await requireAdmin();
  const sid = parseInt(id);
  if (Number.isNaN(sid)) throw new Error("无效的企业 ID");
  const reason = ((formData.get("reason") as string) || "").trim();
  const evidenceConfirmed = formData.get("evidenceConfirmed") === "on";
  const current = await prisma.supplier.findUnique({ where: { id: sid } });
  if (!current) throw new Error("企业不存在");

  const errors = supplierRereviewErrors({
    verifiedStatus: current.verifiedStatus,
    businessLicense: current.businessLicense,
    certificates: current.certificates,
    evidenceConfirmed,
    reason,
  });
  if (errors.length > 0) throw new Error("不能复核：" + errors.join("；"));

  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);
  const approvedAt = new Date();

  await prisma.$transaction(async (tx) => {
    // 复核只允许在 VERIFIED 状态上刷新审批轨迹；条件更新避免并发状态漂移。
    const updated = await tx.supplier.updateMany({
      where: { id: sid, verifiedStatus: "VERIFIED" },
      data: {
        approvedAt,
        approvedBy: adminId,
        rejectedAt: null,
        rejectedBy: null,
        rejectionReason: null,
      },
    });
    if (updated.count !== 1) throw new Error("企业状态已变化，请刷新后重试");

    await writeSecurityAudit(
      {
        actorUserId: adminId,
        action: "SUPPLIER_REREVIEW",
        targetType: "SUPPLIER",
        targetId: sid,
        summary: "企业复核通过（VERIFIED），审批链已刷新",
        metadata: {
          result: "VERIFIED",
          reason,
          evidenceConfirmed: true,
          approvedAt: approvedAt.toISOString(),
          businessLicensePresent: Boolean(String(current.businessLicense || "").trim()),
          certificatesPresent: String(current.certificates || "").trim() !== "",
          previousApprovedAt: current.approvedAt ? current.approvedAt.toISOString() : null,
          previousApprovedBy: current.approvedBy,
        },
      },
      tx
    );
  });
  revalidatePath("/admin/suppliers");
  revalidatePath(`/admin/suppliers/${sid}`);
  revalidatePath("/suppliers");
  redirect(`/admin/suppliers/${sid}`);
}
export async function updateMemberLevel(id: number, level: string) {
  const session = await requireAdmin();
  const current = await prisma.supplier.findUnique({ where: { id }, select: { memberLevel: true } });
  await prisma.supplier.update({ where: { id }, data: { memberLevel: level } });
  await writeSecurityAudit({ actorUserId: Number((session.user as any).id), action: "SUPPLIER_MEMBER_LEVEL_CHANGED", targetType: "SUPPLIER", targetId: id, metadata: { from: current?.memberLevel ?? null, to: level } });
  revalidatePath(`/admin/suppliers/${id}`);
}

/**
 * P0-3｜件号证据录入（仅管理员）。
 * 只写 sourceFiles / evidenceSummary，不改变核验状态；审核仍需走 reviewPartNumberStatus 及其守卫。
 * sourceFiles 采用可读结构：来源类型 + 来源文件（名称/位置）+ 可选 SHA256。
 */
export async function savePartNumberEvidence(id: number, formData: FormData) {
  const session = await requireAdmin();
  const sourceType = ((formData.get("sourceType") as string) || "历史商业及采购凭证").trim();
  const rawSourceFiles = ((formData.get("sourceFiles") as string) || "").trim();
  const evidenceSummary = ((formData.get("evidenceSummary") as string) || "").trim();
  const sourceChecksum = ((formData.get("sourceChecksum") as string) || "").trim();

  const allowedTypes = ["历史商业及采购凭证", "原厂手册/图纸", "供应商提供资料", "其他"];
  if (!allowedTypes.includes(sourceType)) throw new Error("无效的证据来源类型");
  if (rawSourceFiles.length < 2 || rawSourceFiles.length > 6000) {
    throw new Error("来源文件说明必填，长度需在 2-6000 字符之间");
  }
  if (evidenceSummary.length < 2 || evidenceSummary.length > 4000) {
    throw new Error("证据摘要必填，长度需在 2-4000 字符之间");
  }
  if (sourceChecksum && !/^[a-fA-F0-9]{64}$/.test(sourceChecksum)) {
    throw new Error("SHA256 需为 64 位十六进制字符串");
  }

  const current = await prisma.partNumber.findUnique({ where: { id }, select: { id: true } });
  if (!current) throw new Error("Part Number 不存在");

  // 允许重复编辑：如果已有“来源类型：”首行，先移除旧首行，再写入本次选择的类型。
  const sourceBody = rawSourceFiles.replace(/^来源类型：[^\n]*\n?/, "").trim();
  const composedSourceFiles = [
    `来源类型：${sourceType}`,
    sourceBody,
    sourceChecksum ? `SHA256：${sourceChecksum.toLowerCase()}` : null,
  ].filter(Boolean).join("\n");

  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);

  await prisma.$transaction(async (tx) => {
    await tx.partNumber.update({
      where: { id },
      data: { sourceFiles: composedSourceFiles, evidenceSummary },
    });
    await writeSecurityAudit(
      {
        actorUserId: adminId,
        action: "PARTNUMBER_EVIDENCE_UPDATED",
        targetType: "PARTNUMBER",
        targetId: id,
        summary: "件号审核证据已保存",
        metadata: {
          sourceType,
          sourceFilesLength: composedSourceFiles.length,
          evidenceSummaryLength: evidenceSummary.length,
          checksumPresent: Boolean(sourceChecksum),
        },
      },
      tx
    );
  });

  revalidatePath("/admin/part-numbers");
  revalidatePath(`/admin/part-numbers/${id}`);
  redirect(`/admin/part-numbers/${id}`);
}

export async function reviewPartNumberStatus(id: number, formData: FormData) {
  const session = await requireAdmin();
  const requestedVerification = ((formData.get("verificationStatus") as string) || "").trim();
  const requestedPublish = ((formData.get("publishStatus") as string) || "HOLD").trim();
  const reason = ((formData.get("reason") as string) || "").trim();

  const allowedVerification = ["VERIFIED", "UNVERIFIED", "CONFLICT", "REJECTED"];
  if (!allowedVerification.includes(requestedVerification)) {
    throw new Error("无效的 Part Number 审核状态");
  }
  if (reason.length < 2 || reason.length > 2000) {
    throw new Error("审核备注/证据说明必填，长度需在 2-2000 字符之间");
  }

  if (requestedPublish !== "READY" && requestedPublish !== "HOLD") {
    throw new Error("无效的 Part Number 公开状态");
  }

  const publishStatus = resolvePartNumberPublishStatus({
    targetVerification: requestedVerification,
    requestedPublish,
  });
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);

  const current = await prisma.partNumber.findUnique({ where: { id } });
  if (!current) throw new Error("Part Number 不存在");

  // C-FINAL / F02：已有 S1 事实但未取得公开可信资格时，不允许仅靠人工审核把件号
  // 提升为 VERIFIED/READY；错误证据绑定不得借人工审核绕过 G2 可信门槛。
  if (requestedVerification === "VERIFIED") {
    const activeFactCount = await prisma.s1FactVersion.count({
      where: { subjectType: "PART_NUMBER", subjectRef: String(id), active: true },
    });
    const eligibleFact = await prisma.s1FactVersion.findFirst({
      where: {
        subjectType: "PART_NUMBER", subjectRef: String(id), active: true,
        publicEligibilityStatus: "ELIGIBLE_BY_RULE",
      },
      select: { id: true },
    });
    if (activeFactCount > 0 && !eligibleFact) {
      throw new Error("已有 S1 事实未取得公开可信资格，不能确认 VERIFIED；请先取得合法证据事实");
    }
  }

  // KPY-OPS-04A：编号归属（原厂编号 / 非原厂编号 / 待确认）由管理员明确设置，与件号身份核验分别表达。
  // 历史默认值不自动推断；只有“原厂编号 + 已核验 + 可公开”才是已核验的原厂参考件号。
  const requestedOwnerType = ((formData.get("numberOwnerType") as string) || current.numberOwnerType || "UNCONFIRMED").trim();
  if (!NUMBER_OWNER_TYPE_VALUES.includes(requestedOwnerType as (typeof NUMBER_OWNER_TYPE_VALUES)[number])) {
    throw new Error("无效的编号归属");
  }

  // V2.2 WP1-04：证据前置守卫。缺来源文件或证据摘要时，服务端拒绝 VERIFIED。
  // 注意：证据字段非空只代表“有材料”，仍需管理员在备注中说明核实结论并留痕。
  const evidenceErrors = partNumberApprovalErrors({
    targetVerification: requestedVerification,
    sourceFiles: current.sourceFiles,
    evidenceSummary: current.evidenceSummary,
  });
  if (evidenceErrors.length > 0) {
    throw new Error("不能确认 VERIFIED：" + evidenceErrors.join("；"));
  }

  const action =
    requestedVerification === "VERIFIED" ? "VERIFY" :
    requestedVerification === "CONFLICT" ? "MARK_CONFLICT" :
    requestedVerification === "REJECTED" ? "REJECT" :
    publishStatus === "READY" ? "PUBLISH_UNVERIFIED" :
    "REVERT_TO_UNVERIFIED";

  await prisma.$transaction(async (tx) => {
    await tx.partNumber.update({
      where: { id },
      data: {
        verificationStatus: requestedVerification as any,
        publishStatus: publishStatus as any,
        numberOwnerType: requestedOwnerType as never,
        verified: requestedVerification === "VERIFIED" && publishStatus === "READY",
        lastVerifiedAt: requestedVerification === "VERIFIED" ? new Date() : null,
        verifiedById: requestedVerification === "VERIFIED" ? adminId : null,
      },
    });

    await tx.partNumberAuditLog.create({
      data: {
        partNumberId: id,
        action,
        oldVerification: current.verificationStatus,
        newVerification: requestedVerification,
        oldPublishStatus: current.publishStatus,
        newPublishStatus: publishStatus,
        reason:
          requestedOwnerType === current.numberOwnerType
            ? reason
            : `${reason}；编号归属：${current.numberOwnerType} → ${requestedOwnerType}`,
        changedById: adminId,
      },
    });
  });

  revalidatePath("/admin/part-numbers");
  revalidatePath(`/admin/part-numbers/${id}`);
  redirect(`/admin/part-numbers/${id}`);
}
async function loadProductApprovalSnapshot(id: number) {
  return prisma.product.findUnique({
    where: { id },
    include: {
      partNumber: { select: { id: true, number: true, oemStatus: true, numberOwnerType: true, verificationStatus: true, publishStatus: true } },
      supplier: {
        select: {
          verifiedStatus: true,
          approvedAt: true,
          approvedBy: true,
          businessLicense: true,
          users: { where: { status: "DISABLED" }, select: { id: true } },
        },
      },
    },
  });
}

function productDependencyErrors(product: NonNullable<Awaited<ReturnType<typeof loadProductApprovalSnapshot>>>) {
  return productApprovalDependencyErrors({
    partNumberVerificationStatus: product.partNumber.verificationStatus,
    partNumberPublishStatus: product.partNumber.publishStatus,
    supplierVerifiedStatus: product.supplier.verifiedStatus,
    supplierApprovedAt: product.supplier.approvedAt,
    supplierApprovedBy: product.supplier.approvedBy,
    supplierBusinessLicense: product.supplier.businessLicense,
    disabledSupplierUsers: product.supplier.users.length,
  });
}

function productContentErrors(product: NonNullable<Awaited<ReturnType<typeof loadProductApprovalSnapshot>>>) {
  return productReviewErrors({
    name: product.name,
    productType: product.productType,
    description: product.description,
    specification: product.specification,
    material: product.material,
    application: product.application,
    images: product.images,
    datasheet: product.datasheet,
    drawing: product.drawing,
    oemNumber: product.oemNumber,
    partNumberOemStatus: product.partNumber.oemStatus,
    contractVersion: product.contractVersion,
    supplyNature: product.supplyNature,
    productCondition: product.productCondition,
    legacyPublicExempt: product.legacyPublicExempt,
  });
}

function productContentWarnings(product: NonNullable<Awaited<ReturnType<typeof loadProductApprovalSnapshot>>>) {
  return productReviewWarnings({
    specification: product.specification,
    material: product.material,
    application: product.application,
    datasheet: product.datasheet,
    drawing: product.drawing,
    description: product.description,
    contractVersion: product.contractVersion,
    productCondition: product.productCondition,
    images: product.images,
  });
}

/** KPY-OPS-04A：公开发布的契约条件（G3b）。与 G1–G4 并列，只加不减。 */
function productContractErrors(product: NonNullable<Awaited<ReturnType<typeof loadProductApprovalSnapshot>>>) {
  return productG3bErrors({
    contractVersion: product.contractVersion,
    supplyNature: product.supplyNature,
    productCondition: product.productCondition,
    sourceVerifiedAt: product.sourceVerifiedAt,
    legacyPublicExempt: product.legacyPublicExempt,
  });
}

function actionableReason(value: string) {
  const reason = value.trim();
  if (reason.length < 10 || reason.length > 2000) {
    throw new Error("原因必须具体、可执行，长度需在 10-2000 字符之间");
  }
  if (/^(补充资料|补充详细资料|完善资料|资料不全|重新提交|修改后重新提交|补充说明|资料不完整|请补充|重填|重新)$/.test(reason)) {
    throw new Error("原因过于笼统，请写明需要补充的字段、图片、证据或件号核验事项");
  }
  return reason;
}

function revalidateProductTrustSurfaces() {
  revalidatePath("/admin/products");
  revalidatePath("/");
  revalidatePath("/search");
  revalidatePath("/suppliers");
  revalidatePath("/brands");
  revalidatePath("/equipment");
  revalidatePath("/sitemap.xml");
}

export async function setProductStatus(id: number, status: string) {
  const session = await requireAdmin();
  if (!["OFFLINE", "PUBLISHED"].includes(status)) {
    throw new Error("非法产品状态转换");
  }

  const product = await loadProductApprovalSnapshot(id);
  if (!product) throw new Error("产品不存在");

  if (status === "OFFLINE" && product.status !== "PUBLISHED") {
    throw new Error("只有 PUBLISHED 产品可以下架");
  }
  if (status === "PUBLISHED") {
    if (!["OFFLINE", "APPROVED"].includes(product.status)) {
      throw new Error("只有已下架或资料审核通过待发布的产品可以发布");
    }
    if (product.verificationStatus !== "VERIFIED") {
      throw new Error("只有 VERIFIED 产品可以重新发布");
    }
    const errors = [...productDependencyErrors(product), ...productContractErrors(product)];
    if (errors.length > 0) throw new Error("产品不满足可信发布条件：" + errors.join("；"));
  }

  const result = await prisma.product.updateMany({
    where: { id, updatedAt: product.updatedAt },
    data: { status },
  });
  if (result.count !== 1) throw new Error("产品已被其他操作更新，请刷新后重试");

  await writeSecurityAudit({
    actorUserId: Number((session.user as any).id),
    action: "PRODUCT_STATUS_CHANGED",
    targetType: "PRODUCT",
    targetId: id,
    metadata: { from: product.status, to: status },
  });
  revalidateProductTrustSurfaces();
}

// ========== S2B｜已发布且已核验产品撤回为草稿 ==========
// 只允许 PUBLISHED/VERIFIED → DRAFT/VERIFIED；仅改变 status，不清空历史核验字段。
export async function withdrawProductToDraft(id: number, formData: FormData) {
  try {
    const session = await requireAdmin();
    const adminIdRaw = (session.user as any).id;
    const adminId = Number(adminIdRaw);
    if (!Number.isFinite(adminId)) throw new Error("管理员身份无效");

    const reason = ((formData.get("reason") as string) || "").trim();
    if (reason.length < 2 || reason.length > 2000) {
      throw new Error("撤回原因必填，长度需在 2-2000 字符之间");
    }

    const product = await prisma.product.findUnique({
      where: { id },
      select: { id: true, status: true, verificationStatus: true, updatedAt: true },
    });
    if (!product) throw new Error("产品不存在");
    if (product.status !== "PUBLISHED" || product.verificationStatus !== "VERIFIED") {
      throw new Error("只有 PUBLISHED/VERIFIED 产品可以撤回为草稿");
    }

    const operatedAt = new Date().toISOString();
    const changed = await prisma.$transaction(async (tx) => {
      const result = await tx.product.updateMany({
        where: {
          id,
          updatedAt: product.updatedAt,
          status: "PUBLISHED",
          verificationStatus: "VERIFIED",
        },
        data: { status: "DRAFT" },
      });
      if (result.count !== 1) return false;

      await writeSecurityAudit({
        actorUserId: adminId,
        action: "PRODUCT_STATUS_CHANGED",
        targetType: "PRODUCT",
        targetId: id,
        summary: "产品已撤回为草稿",
        metadata: {
          from: "PUBLISHED",
          to: "DRAFT",
          reason,
          actorUserId: adminId,
          operatedAt,
        },
      }, tx);
      return true;
    });
    if (!changed) throw new Error("产品已被其他操作更新，请刷新后重试");

    revalidateProductTrustSurfaces();
    redirect("/admin/products?ok=" + encodeURIComponent("产品已撤回为草稿"));
  } catch (e: any) {
    if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    console.error("[withdrawProductToDraft] ERROR", e);
    redirect("/admin/products?error=" + encodeURIComponent(e?.message || "撤回失败"));
  }
}

// 产品审核闭环：资料审核通过只进入 APPROVED，不直接 PUBLISHED，不绕过件号 G2。
// KPY-OPS-04A：声明原厂来源的产品，管理员必须基于来源证据明确勾选“已核实来源”才能通过；
// 证据不足时应退回补充或驳回，不得替供应商改写来源声明。
export async function approveProductReview(id: number, formData?: FormData) {
  try {
  const s = await requireAdmin();
  const admin = await prisma.user.findUnique({ where: { email: (s.user as any).email } });
  if (!admin) throw new Error("管理员账号不存在");
  const product = await loadProductApprovalSnapshot(id);
  if (!product) throw new Error("产品不存在");

  const errors = productContentErrors(product);
  if (product.status !== "PENDING" || product.verificationStatus !== "PENDING") {
    errors.unshift("只有 PENDING/PENDING 产品可以执行资料审核通过");
  }
  const declaresOriginalSource = product.contractVersion === 2 && product.supplyNature === "ORIGINAL";
  const sourceConfirmed = formData?.get("sourceConfirmed") === "on";
  if (declaresOriginalSource && !sourceConfirmed) {
    errors.unshift("原厂来源未经核实：请查看来源证据并勾选“已核实来源”；证据不足请退回补充或驳回");
  }
  // 来源证据数量为零的原厂声明：即使勾选也不能通过（证据不足只能退回补充或驳回）。
  if (declaresOriginalSource && sourceConfirmed && parseSourceEvidence(product.sourceEvidence).length === 0) {
    errors.unshift("原厂来源没有任何来源证据，不能通过来源审核；请退回补充或驳回");
  }
  if (errors.length > 0) {
    await writeSecurityAudit({
      actorUserId: admin.id,
      action: "PRODUCT_REVIEW_BLOCKED",
      targetType: "PRODUCT",
      targetId: id,
      metadata: { errors, supplyNature: product.supplyNature, productCondition: product.productCondition },
    });
    throw new Error("产品资料不满足审核条件：" + errors.join("；"));
  }

  const warnings = productContentWarnings(product);
  const sourceVerifiedAt = declaresOriginalSource ? new Date() : null;
  const updatedCount = await prisma.$transaction(async (tx) => {
    const result = await tx.product.updateMany({
      where: {
        id,
        updatedAt: product.updatedAt,
        status: "PENDING",
        verificationStatus: "PENDING",
      },
      data: {
        status: "APPROVED",
        verificationStatus: "VERIFIED",
        verificationReason: null,
        verifiedAt: new Date(),
        verifiedBy: admin.id,
        rejectedAt: null,
        rejectedBy: null,
        sourceVerifiedAt,
        sourceVerifiedById: declaresOriginalSource ? admin.id : null,
      },
    });
    if (result.count === 1) {
      await tx.securityAuditLog.create({
        data: {
          actorUserId: admin.id,
          action: "PRODUCT_REVIEW_APPROVED",
          targetType: "PRODUCT",
          targetId: String(id),
          metadata: {
            reviewWarnings: warnings,
            partNumberVerificationStatus: product.partNumber.verificationStatus,
            partNumberPublishStatus: product.partNumber.publishStatus,
            publicRelease: false,
            contractVersion: product.contractVersion,
            supplyNature: product.supplyNature,
            productCondition: product.productCondition,
            sourceVerified: declaresOriginalSource,
          },
        },
      });
      await notifySupplierUsers(product.supplierId, {
        title: "产品资料审核已通过",
        content: `产品「${product.name}」资料审核已通过，但尚未公开发布；公开发布仍需关联件号完成核验并满足可信发布条件。`,
        link: `/supplier/products/${id}/edit`,
      }, tx);
    }
    return result.count;
  });
  if (updatedCount !== 1) throw new Error("产品已被其他操作更新，请刷新后重新审核");
  revalidateProductTrustSurfaces();
  redirect("/admin/products?ok=" + encodeURIComponent("产品资料审核已通过，当前未公开发布"));
  } catch (e: any) {
    if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    console.error("[approveProductReview] ERROR", e);
    redirect("/admin/products?error=" + encodeURIComponent(e?.message || "产品资料审核失败"));
  }
}

export async function publishProduct(id: number) {
  try {
    const s = await requireAdmin();
    const admin = await prisma.user.findUnique({ where: { email: (s.user as any).email } });
    if (!admin) throw new Error("管理员账号不存在");
    const product = await loadProductApprovalSnapshot(id);
    if (!product) throw new Error("产品不存在");

    const errors = [...productDependencyErrors(product), ...productContractErrors(product)];
    if (!["APPROVED", "OFFLINE"].includes(product.status)) {
      errors.unshift("只有资料审核通过待发布或已下架产品可以公开发布");
    }
    if (product.verificationStatus !== "VERIFIED") {
      errors.unshift("产品资料尚未审核通过（VERIFIED）");
    }
    if (errors.length > 0) {
      await writeSecurityAudit({
        actorUserId: admin.id,
        action: "PRODUCT_PUBLISH_BLOCKED",
        targetType: "PRODUCT",
        targetId: id,
        metadata: { errors },
      });
      throw new Error("产品不满足公开发布条件：" + errors.join("；"));
    }

    const updatedCount = await prisma.$transaction(async (tx) => {
      const result = await tx.product.updateMany({
        where: {
          id,
          updatedAt: product.updatedAt,
          status: product.status,
          verificationStatus: "VERIFIED",
        },
        data: { status: "PUBLISHED" },
      });
      if (result.count === 1) {
        await tx.securityAuditLog.create({
          data: {
            actorUserId: admin.id,
            action: "PRODUCT_PUBLISHED",
            targetType: "PRODUCT",
            targetId: String(id),
            metadata: {
              fromStatus: product.status,
              toStatus: "PUBLISHED",
              partNumberVerificationStatus: product.partNumber.verificationStatus,
              partNumberPublishStatus: product.partNumber.publishStatus,
              supplierVerifiedStatus: product.supplier.verifiedStatus,
            },
          },
        });
        await notifySupplierUsers(product.supplierId, {
          title: "产品已公开发布",
          content: `产品「${product.name}」已通过可信发布条件并公开发布。`,
          link: `/supplier/products/${id}/edit`,
        }, tx);
      }
      return result.count;
    });
    if (updatedCount !== 1) throw new Error("产品已被其他操作更新，请刷新后重试");
    revalidateProductTrustSurfaces();
    redirect("/admin/products?ok=" + encodeURIComponent("产品已公开发布"));
  } catch (e: any) {
    if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    console.error("[publishProduct] ERROR", e);
    redirect("/admin/products?error=" + encodeURIComponent(e?.message || "产品发布失败"));
  }
}

export async function rejectProduct(id: number, reason: string) {
  const s = await requireAdmin();
  const admin = await prisma.user.findUnique({ where: { email: (s.user as any).email } });
  if (!admin) throw new Error("管理员账号不存在");
  try {
  const normalizedReason = actionableReason(reason);
  const product = await prisma.product.findUnique({ where: { id } });
  if (!product) throw new Error("产品不存在");

  // Idempotent repeated rejection: no second audit / notification.
  if (product.status === "REJECTED" && product.verificationStatus === "REJECTED") {
    revalidateProductTrustSurfaces();
    redirect("/admin/products");
  }
  if (product.status !== "PENDING" || product.verificationStatus !== "PENDING") {
    throw new Error("只有审核中（PENDING/PENDING）产品可以驳回");
  }

  const changed = await prisma.$transaction(async (tx) => {
    const result = await tx.product.updateMany({
      where: { id, updatedAt: product.updatedAt, status: "PENDING", verificationStatus: "PENDING" },
      data: {
        status: "REJECTED",
        verificationStatus: "REJECTED",
        verificationReason: normalizedReason,
        verifiedAt: null,
        verifiedBy: null,
        rejectedAt: new Date(),
        rejectedBy: admin.id,
      },
    });
    if (result.count !== 1) return false;
    await writeSecurityAudit(
      { actorUserId: admin.id, action: "PRODUCT_REJECTED", targetType: "PRODUCT", targetId: id },
      tx
    );
    await notifySupplierUsers(product.supplierId, {
      title: "产品审核未通过",
      content: `产品「${product.name}」未通过审核。原因：${normalizedReason}`,
      link: `/supplier/products/${id}/edit`,
    }, tx);
    return true;
  });
  if (!changed) throw new Error("产品已被其他操作更新，请刷新后重试");

  revalidateProductTrustSurfaces();
  redirect("/admin/products");
  } catch (e: any) {
    if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    console.error("[rejectProduct] ERROR", e);
    redirect("/admin/products?error=" + encodeURIComponent(e?.message || "驳回产品失败"));
  }
}
export async function updateRfqStatus(id: number, status: string) {
  const session = await requireAdmin();
  const rfq = await prisma.rFQ.findUnique({ where: { id }, select: { status: true } });
  if (!rfq || !canAdminTransitionRfq(rfq.status, status)) throw new Error("非法询价状态转换");
  await prisma.rFQ.updateMany({ where: { id, status: rfq.status }, data: { status } });
  await writeSecurityAudit({ actorUserId: Number((session.user as any).id), action: "RFQ_STATUS_CHANGED", targetType: "RFQ", targetId: id, metadata: { from: rfq.status, to: status } });
  revalidatePath("/admin/rfqs");
}
export async function createBrand(formData: FormData) {
  await requireAdmin();
  try {
    const name = (formData.get("name") as string || "").trim();
    const nameEn = (formData.get("nameEn") as string || "").trim() || null;
    if (!name) throw new Error("品牌名称必填");
    let slug = (formData.get("slug") as string || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
    if (!slug) slug = (nameEn || name).toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
    if (!slug) slug = "brand-" + Date.now().toString();

    const nameDup = await prisma.brand.findUnique({ where: { name } });
    if (nameDup) throw new Error("该品牌名称已存在，请直接编辑已有品牌");
    const slugDup = await prisma.brand.findUnique({ where: { slug } });
    if (slugDup) throw new Error("该品牌 URL 标识已存在，请修改");

    await prisma.brand.create({ data: { name, slug, nameEn } });
    revalidatePath("/admin/brands");
    revalidatePath("/");
    redirect("/admin/brands");
  } catch (e: any) {
    if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    console.error("[createBrand] ERROR", e);
    redirect("/admin/brands?error=" + encodeURIComponent(e?.message || "新增品牌失败"));
  }
}
export async function deleteBrand(id: number) {
  await requireAdmin();
  await prisma.brand.delete({ where: { id } });
  revalidatePath("/admin/brands");
}

export async function updateBrand(id: number, formData: FormData) {
  await requireAdmin();
  try {
    const name = (formData.get("name") as string || "").trim();
    const nameEn = (formData.get("nameEn") as string || "").trim() || null;
    const country = (formData.get("country") as string || "").trim() || null;
    if (!name) throw new Error("品牌名称必填");
    let slug = (formData.get("slug") as string || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
    if (!slug) slug = (nameEn || name).toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
    if (!slug) slug = "brand-" + Date.now().toString();

    const dup = await prisma.brand.findFirst({ where: { OR: [{ slug, NOT: { id } }, { name, NOT: { id } }] } });
    if (dup) throw new Error("品牌名称或 URL 标识已被其他品牌占用");

    await prisma.brand.update({ where: { id }, data: { name, nameEn, country, slug } });
    revalidatePath("/admin/brands");
    revalidatePath("/");
    redirect("/admin/brands");
  } catch (e: any) {
    if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    console.error("[updateBrand] ERROR", e);
    redirect(`/admin/brands?error=` + encodeURIComponent(e?.message || "保存失败"));
  }
}
export async function createEquipment(formData: FormData) {
  await requireAdmin();
  const v = (k: string) => (formData.get(k) as string)?.trim() || null;
  const model = (formData.get("model") as string).trim();
  const name = (formData.get("name") as string).trim();
  const brandId = parseInt(formData.get("brandId") as string);
  const inputSlug = (formData.get("slug") as string)?.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
  const slug = inputSlug || model.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
  await prisma.equipment.create({
    data: {
      model, name, brandId,
      nameEn: v("nameEn"), series: v("series"),
      equipmentType: (formData.get("equipmentType") as string) || "通用",
      application: v("application"), mineType: v("mineType"), manufacturer: v("manufacturer"),
      description: v("description"), imageUrl: v("imageUrl"),
      slug: slug || "eq-" + Date.now(),
      status: "ACTIVE",
    },
  });
  revalidatePath("/admin/equipment");
}
/**
 * R02-FIX01: admin web "add part number" now drives the frozen S1 reliable-task
 * controller (PREVIEW -> AUTHORIZE -> APPLY) so the record is created WITH its
 * real evidence-bound S1 fact versions. A plain Prisma create left the record
 * with no facts, which made /search show 0 results and /part-number/* return 404.
 */
export async function createPartNumber(formData: FormData) {
  await requireAdmin();
  const identity = await webAdminIdentity();
  const number = ((formData.get("number") as string) || "").trim().toUpperCase();
  const name = ((formData.get("name") as string) || "").trim();
  const brandId = parseInt(formData.get("brandId") as string) || null;
  const equipmentId = parseInt(formData.get("equipmentId") as string) || null;
  const evidenceKeys = formData.getAll("evidenceKeys").map(String);
  const summary = ((formData.get("evidenceSummary") as string) || "").trim();

  if (!number || !name || !brandId) throw new Error("件号、名称与品牌必填");
  const brand = await prisma.brand.findUnique({ where: { id: brandId }, select: { name: true } });
  if (!brand) throw new Error("品牌不存在");

  let model: string | null = null;
  if (equipmentId) {
    const eq = await prisma.equipment.findUnique({
      where: { id: equipmentId },
      select: { model: true, status: true, brandId: true },
    });
    if (!eq || eq.status !== "ACTIVE" || eq.brandId !== brandId) throw new Error("设备型号无效或与品牌不符");
    model = eq.model;
  }

  // Exact registered evidence identity/version/hash/locator/scope, never free text.
  const { refs, ids } = resolveWebEvidence(evidenceKeys);
  const batch = buildWebRealBatch({ number, name, brand: brand.name, model, refs, evidenceIds: ids, summary });
  const res = await runWebS1Apply({ opBase: `WEB-NEW-${number}-${Date.now()}`, batch, identity });
  if (!res.taskId || !res.planDigest) throw new Error("WEB_S1_PREVIEW_NO_PLAN");

  revalidatePath("/admin/part-numbers");
  // R04 / D06：跳转到独立确认页，由管理员看到计划摘要后显式确认。
  redirect(`/admin/s1-plans?task=${res.taskId}&digest=${res.planDigest}`);
}

/** R02-FIX01: admin web "publish" produces approved S1 public projections through publishControlled. */
export async function publishPartNumberWeb(id: number, formData: FormData) {
  await requireAdmin();
  const identity = await webAdminIdentity();
  const pn = await prisma.partNumber.findUnique({
    where: { id },
    select: { id: true, verificationStatus: true, publishStatus: true, slug: true },
  });
  if (!pn) throw new Error("Part Number 不存在");
  if (pn.verificationStatus !== "VERIFIED" || pn.publishStatus !== "READY") {
    throw new Error("请先通过网页审核（VERIFIED + READY）再执行公开发布");
  }
  const activeFactCount = await prisma.s1FactVersion.count({
    where: { subjectType: "PART_NUMBER", subjectRef: String(id), active: true },
  });
  const eligibleFact = await prisma.s1FactVersion.findFirst({
    where: {
      subjectType: "PART_NUMBER", subjectRef: String(id), active: true,
      publicEligibilityStatus: "ELIGIBLE_BY_RULE",
    },
    select: { id: true },
  });
  if (activeFactCount > 0 && !eligibleFact) {
    throw new Error("S1_PUBLISH_DENIED:已有事实未取得公开可信资格");
  }
  const res = await publishWeb({ opId: `WEB-PUBLISH-${id}-${Date.now()}`, partNumberIds: [id], identity });
  if (res.status !== "COMPLETED" || !res.approved.some((a: any) => a.partNumberId === id)) {
    throw new Error(`S1_PUBLISH_FAILED:${res.conflict || res.status}`);
  }
  revalidatePath("/");
  revalidatePath("/search");
  revalidatePath("/part-number/" + pn.slug);
  revalidatePath("/admin/part-numbers");
  redirect(`/admin/part-numbers/${id}`);
}

/**
 * R02-FIX01-R1 / 第 1 项（存量件号兼容）
 * 已存在、已审核（VERIFIED + READY）但尚无 S1 事实与公开投影的存量件号：
 * 通过正常网页关联"已注册"证据，由同一个冻结可靠任务控制器（preview -> authorize
 * -> apply）在锁内补写 S1 事实。保留原记录 ID：不新建记录、不删除重建、不覆盖既有字段。
 * 目标不是 VERIFIED+READY 或已有 active 事实时直接拒绝（不得借本路径取得事实）。
 */
export async function adoptPartNumberEvidenceWeb(id: number, formData: FormData) {
  await requireAdmin();
  const identity = await webAdminIdentity();
  const pn = await prisma.partNumber.findUnique({
    where: { id },
    select: {
      id: true, number: true, name: true, brandId: true,
      verificationStatus: true, publishStatus: true,
      brand: { select: { name: true } },
      equipmentRelations: {
        select: { equipmentModel: { select: { id: true, model: true, brandId: true, status: true } } },
        orderBy: { id: "asc" },
      },
    },
  });
  if (!pn) throw new Error("Part Number 不存在");
  if (!pn.brandId || !pn.brand) throw new Error("该件号缺少品牌，无法关联品牌范围证据");
  if (pn.verificationStatus !== "VERIFIED" || pn.publishStatus !== "READY") {
    throw new Error("仅已审核（VERIFIED + READY）的存量件号可关联证据补写 S1 事实");
  }
  const existingFacts = await prisma.s1FactVersion.count({
    where: { subjectType: "PART_NUMBER", subjectRef: String(id), active: true },
  });
  if (existingFacts > 0) throw new Error("该件号已有 S1 事实，无需重复关联");

  const equipmentId = parseInt((formData.get("equipmentId") as string) || "") || null;
  const modelName = ((formData.get("modelName") as string) || "").trim();
  let model: string | null = null;
  if (equipmentId) {
    const eq = await prisma.equipment.findUnique({
      where: { id: equipmentId },
      select: { model: true, status: true, brandId: true },
    });
    if (!eq || eq.status !== "ACTIVE" || eq.brandId !== pn.brandId) throw new Error("设备型号无效或与品牌不符");
    model = eq.model;
  } else if (modelName) {
    // 型号属于证据授权范围的一部分：必须命中本品牌的 ACTIVE 设备，不能自由文本绕过范围校验。
    const eq = await prisma.equipment.findFirst({
      where: { model: modelName, status: "ACTIVE", brandId: pn.brandId },
      select: { model: true },
    });
    if (!eq) throw new Error("设备型号无效或与品牌不符");
    model = eq.model;
  } else if (pn.equipmentRelations.length) {
    const rel = pn.equipmentRelations.find((r) => r.equipmentModel?.status === "ACTIVE" && r.equipmentModel?.brandId === pn.brandId);
    model = rel?.equipmentModel?.model ?? null;
  }
  if (!model) throw new Error("请选择与已注册证据授权范围一致的设备型号（型号是证据范围的一部分）");

  const evidenceKeys = formData.getAll("evidenceKeys").map(String);
  const summary = ((formData.get("evidenceSummary") as string) || "").trim();
  const { refs, ids } = resolveWebEvidence(evidenceKeys);
  const batch = buildWebRealBatch({
    number: pn.number,
    name: pn.name,
    brand: pn.brand.name,
    model,
    refs,
    evidenceIds: ids,
    summary,
  });
  // 预检会判为 UNCHANGED + EXISTING_NUMBER_SAME_BRAND_NO_FACT，控制器在锁内补写事实并保留原 ID。
  const res = await runWebS1Apply({ opBase: `WEB-ADOPT-${id}-${Date.now()}`, batch, identity });
  if (!res.taskId || !res.planDigest) throw new Error("S1_ADOPT_PREVIEW_NO_PLAN");

  revalidatePath("/admin/part-numbers");
  redirect(`/admin/s1-plans?task=${res.taskId}&digest=${res.planDigest}`);
}

export async function updateEquipment(id: number, formData: FormData) {
  await requireAdmin();
  const v = (k: string) => (formData.get(k) as string)?.trim() || null;
  await prisma.equipment.update({
    where: { id },
    data: {
      brandId: parseInt(formData.get("brandId") as string),
      model: (formData.get("model") as string).trim(),
      name: (formData.get("name") as string).trim(),
      nameEn: v("nameEn"),
      series: v("series"),
      equipmentType: (formData.get("equipmentType") as string) || "通用",
      application: v("application"),
      description: v("description"),
      imageUrl: v("imageUrl"),
      brochure: v("brochure"),
      status: (formData.get("status") as string) || "ACTIVE",
    },
  });
  revalidatePath("/admin/equipment");
  revalidatePath("/equipment");
  redirect("/admin/equipment");
}

export async function deleteEquipment(id: number) {
  await requireAdmin();
  const relationUsed = await prisma.partNumberEquipment.count({ where: { equipmentModelId: id } });
  if (relationUsed > 0) {
    await prisma.equipment.update({ where: { id }, data: { status: "OFFLINE" } });
  } else {
    await prisma.equipment.delete({ where: { id } });
  }
  revalidatePath("/admin/equipment");
}

export async function toggleEquipmentStatus(id: number) {
  await requireAdmin();
  const e = await prisma.equipment.findUnique({ where: { id } });
  if (!e) return;
  await prisma.equipment.update({ where: { id }, data: { status: e.status === "ACTIVE" ? "OFFLINE" : "ACTIVE" } });
  revalidatePath("/admin/equipment");
  revalidatePath("/");
  revalidatePath("/equipment");
  revalidatePath(`/equipment/${e.slug}`);
  revalidatePath(`/brands/${e.slug}`);
  revalidatePath("/sitemap.xml");
}

export async function quickCreateBrand(name: string, nameEn?: string) {
  await requireAdmin();
  try {
    const n = (name || "").trim();
    const ne = nameEn?.trim() || null;
    if (!n) return { error: "品牌名必填" };
    const slug = (ne || n).toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
    const exists = await prisma.brand.findFirst({ where: { OR: [{ name: n }, { slug }] } });
    if (exists) return { error: "该品牌已存在", id: exists.id };
    const b = await prisma.brand.create({ data: { name: n, nameEn: ne, slug: slug || "brand-" + Date.now().toString() } });
    revalidatePath("/admin/equipment/new");
    return { id: b.id };
  } catch (e: any) {
    console.error("[quickCreateBrand] ERROR", e);
    if (e?.code === "P2002") return { error: "品牌名称或代号已存在" };
    return { error: "创建失败：" + (e?.message || "未知错误") };
  }
}

export async function updatePartNumber(id: number, formData: FormData) {
  await requireAdmin();
  await prisma.partNumber.update({
    where: { id },
    data: {
      name: (formData.get("name") as string).trim(),
      specification: (formData.get("specification") as string) || null,
      application: (formData.get("application") as string) || null,
    },
  });
  revalidatePath("/admin/part-numbers");
  redirect("/admin/part-numbers");
}

/**
 * CLOSE-02 / 负责人裁决：补齐存量件号缺失的 Normalized PN。
 * 边界（硬性）：
 *  - 只写 normalizedPartNumber 一个字段，不触碰原始 number / name / id / slug / 状态 / 证据；
 *  - 归一化值一律由服务端 normalizePartNumber(原 number) 重算，绝不信任表单/Excel 传入值；
 *  - 仅当字段缺失（null/空）时补齐；已有值不覆盖（幂等）；
 *  - 归一化值与其它件号冲突时拒绝，不猜测、不合并；
 *  - 补齐后使该件号的 active 公开投影失效（保守），等待重新受控发布；
 *  - 全程受控审计，管理员身份来自会话。
 */
export async function backfillNormalizedPartNumber(id: number, formData?: FormData) {
  const session = await requireAdmin();
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);

  const result = await prisma.$transaction(async (tx) => {
    const pn = await tx.partNumber.findUnique({
      where: { id },
      select: { id: true, number: true, name: true, normalizedPartNumber: true },
    });
    if (!pn) throw new Error("PART_NUMBER_NOT_FOUND");
    if (pn.normalizedPartNumber && pn.normalizedPartNumber.trim()) {
      return { id: pn.id, normalized: pn.normalizedPartNumber, changed: false, reason: "ALREADY_PRESENT" };
    }
    const computed = normalizePartNumber(pn.number);
    if (!computed) throw new Error("NORMALIZED_EMPTY");

    // 规范化冲突：已被另一件号占用则拒绝，不覆盖、不猜测。
    const clash = await tx.partNumber.findFirst({
      where: {
        id: { not: id },
        OR: [
          { normalizedPartNumber: { equals: computed, mode: "insensitive" } },
          { number: { equals: computed, mode: "insensitive" } },
        ],
      },
      select: { id: true, number: true },
    });
    if (clash) throw new Error(`NORMALIZED_CONFLICT:${clash.id}`);

    await tx.partNumber.update({
      where: { id },
      data: { normalizedPartNumber: computed },
    });
    // 存量件号可能已有 active 投影；归一化字段补齐后保守失效，等待重新受控发布，
    // 避免"事实/投影指纹仍绑定旧来源形态"的语义漂移。
    const projections = await tx.s1PublicProjection.findMany({
      where: { entityType: "PART_NUMBER", entityId: id, active: true },
      select: { id: true },
    });
    for (const p of projections) {
      await tx.s1PublicProjection.update({
        where: { id: p.id },
        data: { active: false, invalidatedReason: "CLOSE02_NORMALIZED_BACKFILL", invalidatedAt: new Date() },
      });
    }
    await writeSecurityAudit({
      actorUserId: adminId,
      action: "PARTNUMBER_NORMALIZED_BACKFILL",
      targetType: "PART_NUMBER",
      targetId: id,
      summary: "存量件号补齐归一化件号（CLOSE-02）",
      metadata: { id, computed, invalidatedProjections: projections.length },
    }, tx);
    return { id: pn.id, normalized: computed, changed: true, invalidatedProjections: projections.length };
  });

  revalidatePath("/admin/part-numbers");
  revalidatePath(`/admin/part-numbers/${id}`);
  revalidatePath("/part-number");
  return result;
}

export async function toggleFeaturedProduct(id: number) {
  // KPY-OPS-03：首页推荐是服务端强制资格。只有当前满足 G3 正式公开条件
  // （产品 PUBLISHED+VERIFIED、件号 G2、供应商 G1-plus）的产品才能设为推荐；
  // 取消推荐不设限。规则直接复用 canonical 常量，不另写一套条件。
  const session = await requireAdmin();
  const p = await prisma.product.findUnique({ where: { id }, select: { id: true, isFeatured: true } });
  if (!p) return;
  if (!p.isFeatured) {
    const qualified = await prisma.product.count({ where: { id, ...G3_PUBLIC_PRODUCT_WHERE } });
    if (qualified !== 1) {
      await writeSecurityAudit({
        actorUserId: Number((session.user as any).id),
        action: "PRODUCT_FEATURE_BLOCKED",
        targetType: "PRODUCT",
        targetId: id,
        metadata: { reason: "产品未满足正式公开条件（G3），不能设为首页推荐" },
      });
      redirect("/admin/products?error=" + encodeURIComponent("该产品未满足正式公开条件，不能设为首页推荐"));
    }
  }
  await prisma.product.update({ where: { id }, data: { isFeatured: !p.isFeatured } });
  await writeSecurityAudit({
    actorUserId: Number((session.user as any).id),
    action: "PRODUCT_FEATURE_TOGGLED",
    targetType: "PRODUCT",
    targetId: id,
    metadata: { isFeatured: !p.isFeatured },
  });
  revalidatePath("/admin/products");
  revalidatePath("/");
}

// ========== V3.6 Cross Reference 审核动作（VERIFY / REJECT） ==========
// 状态机：只有 CANDIDATE 允许 -> VERIFIED 或 -> REJECTED
// VERIFIED / REJECTED 为终态，第一版不实现撤销
// 并发安全：updateMany with where verificationStatus=CANDIDATE，根据 count 判断
// NO AUTO-ELEVATION：只更新 PartNumberCrossReference，不更新 PartNumber/Equipment/Product 等

export async function verifyCrossReference(id: number) {
  const session = await requireAdmin();
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);

  // 并发安全：只有 CANDIDATE 状态才能转换为 VERIFIED
  const result = await prisma.partNumberCrossReference.updateMany({
    where: { id, verificationStatus: "CANDIDATE" },
    data: {
      verificationStatus: "VERIFIED",
      verifiedAt: new Date(),
      verifiedById: adminId,
      rejectionReason: null,
      rejectedAt: null,
    },
  });

  if (result.count === 0) {
    // 没有行被更新：区分 NOT_FOUND / ALREADY_VERIFIED / INVALID_STATE_TRANSITION
    const current = await prisma.partNumberCrossReference.findUnique({ where: { id } });
    if (!current) throw new Error("Cross Reference 不存在");
    if (current.verificationStatus === "VERIFIED") {
      // NO-OP：已经是 VERIFIED，静默成功（不重复更新时间/审核人）
    } else {
      throw new Error("INVALID_STATE_TRANSITION: 只有 CANDIDATE 状态才能验证，当前状态为 " + current.verificationStatus);
    }
  }

  revalidatePath("/admin/part-numbers/cross-references");
  revalidatePath(`/admin/part-numbers/cross-references/${id}`);
  redirect(`/admin/part-numbers/cross-references/${id}`);
}

// ========== V2.2 第二批 WP1-05｜设备适配关系审核 ==========
// 与件号主数据审核（reviewPartNumberStatus）独立：这里只改 PartNumberEquipment。
// VERIFIED 要求该关系自身有证据（证据摘要 + 来源引用），避免“关系存在即视为明确证据”。
export async function reviewFitment(partNumberId: number, fitmentId: number, formData: FormData) {
  const session = await requireAdmin();
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);

  try {
  const requested = ((formData.get("verificationStatus") as string) || "").trim();
  const evidenceStatusRaw = ((formData.get("evidenceStatus") as string) || "").trim();
  const reason = ((formData.get("reason") as string) || "").trim();

  const allowed = ["VERIFIED", "UNVERIFIED", "CONFLICT", "REJECTED"];
  if (!allowed.includes(requested)) throw new Error("无效的适配关系审核状态");
  const allowedEvidence = ["EXPLICIT", "INFERRED", "NOT_EXPLICIT"];
  if (evidenceStatusRaw && !allowedEvidence.includes(evidenceStatusRaw)) throw new Error("无效的型号证据等级");
  if (reason.length < 2 || reason.length > 2000) throw new Error("审核说明必填，长度需在 2-2000 字符之间");

  const current = await prisma.partNumberEquipment.findFirst({
    where: { id: fitmentId, partNumberId },
    include: { equipmentModel: { select: { model: true } } },
  });
  if (!current) throw new Error("适配关系不存在或不属于该件号");

  if (requested === "VERIFIED") {
    const missing: string[] = [];
    if (!String(current.evidenceSummary || "").trim()) missing.push("证据摘要");
    if (!String(current.sourceReference || "").trim()) missing.push("来源引用");
    if (missing.length > 0) {
      await writeSecurityAudit({
        actorUserId: adminId,
        action: "FITMENT_APPROVAL_BLOCKED",
        targetType: "FITMENT",
        targetId: `${partNumberId}:${fitmentId}`,
        metadata: { missing },
      });
      throw new Error("不能确认适配关系 VERIFIED：缺少" + missing.join("、") + "（请在技术资料中补齐后再审核）");
    }
  }

  const evidenceStatus = requested === "VERIFIED" && !evidenceStatusRaw ? "EXPLICIT" : (evidenceStatusRaw || current.evidenceStatus);

  const result = await prisma.partNumberEquipment.updateMany({
    where: { id: fitmentId, partNumberId, updatedAt: current.updatedAt },
    data: { verificationStatus: requested as any, evidenceStatus: evidenceStatus as any },
  });
  if (result.count !== 1) throw new Error("适配关系已被其他操作更新，请刷新后重试");

  await writeSecurityAudit({
    actorUserId: adminId,
    action: "FITMENT_REVIEWED",
    targetType: "FITMENT",
    targetId: `${partNumberId}:${fitmentId}`,
    metadata: {
      equipmentModel: current.equipmentModel?.model || null,
      fromVerification: current.verificationStatus,
      toVerification: requested,
      fromEvidence: current.evidenceStatus,
      toEvidence: evidenceStatus,
      reason,
    },
  });
  revalidatePath(`/admin/part-numbers/${partNumberId}`);
  revalidatePath("/admin/part-numbers");
  revalidatePath("/");
  revalidatePath("/search");
  redirect(`/admin/part-numbers/${partNumberId}?ok=` + encodeURIComponent("适配关系审核已保存"));
  } catch (e: any) {
    if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    console.error("[reviewFitment] ERROR", e);
    redirect(`/admin/part-numbers/${partNumberId}?error=` + encodeURIComponent(e?.message || "适配关系审核失败"));
  }
}

// ========== V2.2 第二批 WP1-06｜产品退回补充 ==========
// 与「驳回」区分：驳回是 REJECTED 终态；退回补充把产品放回 DRAFT，供应商可继续编辑再提交。
export async function returnProductForRevision(id: number, formData: FormData) {
  const session = await requireAdmin();
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);
  try {
  const reason = actionableReason(((formData.get("reason") as string) || ""));

  const product = await prisma.product.findUnique({ where: { id } });
  if (!product) throw new Error("产品不存在");

  // Idempotent repeated return: no second audit / notification.
  if (product.status === "DRAFT" && product.verificationStatus === "UNVERIFIED") {
    revalidatePath("/admin/products");
    redirect("/admin/products");
  }
  if (product.status !== "PENDING" || product.verificationStatus !== "PENDING") {
    throw new Error("只有审核中（PENDING/PENDING）产品可以退回补充");
  }

  const changed = await prisma.$transaction(async (tx) => {
    const result = await tx.product.updateMany({
      where: { id, updatedAt: product.updatedAt, status: "PENDING", verificationStatus: "PENDING" },
      data: {
        status: "DRAFT",
        verificationStatus: "UNVERIFIED",
        verificationReason: reason,
        verifiedAt: null,
        verifiedBy: null,
        rejectedAt: null,
        rejectedBy: null,
      },
    });
    if (result.count !== 1) return false;
    await writeSecurityAudit({
      actorUserId: adminId,
      action: "PRODUCT_RETURNED_FOR_REVISION",
      targetType: "PRODUCT",
      targetId: id,
      metadata: { fromStatus: product.status, toStatus: "DRAFT", reason },
    }, tx);
    await notifySupplierUsers(product.supplierId, {
      title: "产品需退回补充",
      content: `退回原因：${reason}`,
      link: `/supplier/products/${id}/edit`,
    }, tx);
    return true;
  });
  if (!changed) throw new Error("产品已被其他操作更新，请刷新后重试");

  revalidatePath("/admin/products");
  redirect("/admin/products");
  } catch (e: any) {
    if (e?.digest?.startsWith("NEXT_REDIRECT")) throw e;
    console.error("[returnProductForRevision] ERROR", e);
    redirect("/admin/products?error=" + encodeURIComponent(e?.message || "退回补充失败"));
  }
}

export async function rejectCrossReference(id: number, formData: FormData) {
  await requireAdmin();

  // 驳回原因必填，trim 后 2-2000 字符
  const reason = (formData.get("rejectionReason") as string)?.trim() || "";
  if (reason.length < 2 || reason.length > 2000) {
    throw new Error("驳回原因必填，长度需在 2-2000 字符之间");
  }

  // 并发安全：只有 CANDIDATE 状态才能转换为 REJECTED
  const result = await prisma.partNumberCrossReference.updateMany({
    where: { id, verificationStatus: "CANDIDATE" },
    data: {
      verificationStatus: "REJECTED",
      rejectionReason: reason,
      rejectedAt: new Date(),
      verifiedAt: null,
      verifiedById: null,
    },
  });

  if (result.count === 0) {
    const current = await prisma.partNumberCrossReference.findUnique({ where: { id } });
    if (!current) throw new Error("Cross Reference 不存在");
    if (current.verificationStatus === "REJECTED") {
      // NO-OP：已经是 REJECTED，静默成功（不覆盖原 rejectionReason / rejectedAt）
    } else {
      throw new Error("INVALID_STATE_TRANSITION: 只有 CANDIDATE 状态才能驳回，当前状态为 " + current.verificationStatus);
    }
  }

  revalidatePath("/admin/part-numbers/cross-references");
  revalidatePath(`/admin/part-numbers/cross-references/${id}`);
  redirect(`/admin/part-numbers/cross-references/${id}`);
}
