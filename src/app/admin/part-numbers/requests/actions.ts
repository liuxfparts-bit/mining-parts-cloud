"use server";

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { toSlug } from "@/lib/slug";
import { writeSecurityAudit } from "@/lib/security-audit";

async function requireAdmin() {
  const session: any = await auth();
  if (!session?.user || (session.user as any).role !== "ADMIN") {
    throw new Error("Forbidden");
  }
  return session;
}

function adminIdFromSession(session: any) {
  const raw = session?.user?.id;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * 审核件号申请。
 *
 * 设计约束（KPY-OPS-02）：
 * - 申请 APPROVED 只代表“申请审核通过”，绝不自动把件号变成 VERIFIED；
 * - 新建件号固定从 UNVERIFIED / HOLD 开始；
 * - 如果正式件号已存在，则只关联现有件号，不覆盖其核验/公开状态；
 * - 审核人、审核时间、关联件号写入 SecurityAuditLog（不新增 Schema 字段）；
 * - 设备适配关系只创建为 UNVERIFIED，仍需独立核验。
 */
export async function approvePartNumberRequest(id: number, categoryId?: number | null) {
  const session = await requireAdmin();
  const adminId = adminIdFromSession(session);

  const req = await prisma.partNumberRequest.findUnique({ where: { id } });
  if (!req) throw new Error("申请不存在");
  if (req.status !== "PENDING") throw new Error("该申请已处理");

  let brandId: number | null = null;
  if (req.brandName) {
    const brand = await prisma.brand.findFirst({ where: { name: req.brandName } });
    if (brand) brandId = brand.id;
  }

  let equipmentId: number | null = null;
  if (req.equipmentModel && brandId) {
    const eq = await prisma.equipment.findFirst({ where: { brandId, model: req.equipmentModel } });
    if (eq) equipmentId = eq.id;
  }

  let slug = toSlug(req.partNumber);
  if (!slug) slug = `pn-${req.id}`;
  const existingSlug = await prisma.partNumber.findUnique({ where: { slug } });
  if (existingSlug && existingSlug.number !== req.partNumber) slug = `${slug}-${req.id}`;

  const result = await prisma.$transaction(async (tx) => {
    // 先原子占用 PENDING，避免并发重复审核；失败时整个事务回滚。
    const claimed = await tx.partNumberRequest.updateMany({
      where: { id: req.id, status: "PENDING" },
      data: { status: "APPROVED" },
    });
    if (claimed.count !== 1) throw new Error("该申请已处理或状态已变化，请刷新后重试");

    let partNumber = await tx.partNumber.findUnique({ where: { number: req.partNumber } });
    const linkedExisting = Boolean(partNumber);

    if (!partNumber) {
      partNumber = await tx.partNumber.create({
        data: {
          number: req.partNumber,
          slug,
          name: req.partName,
          category: (categoryId ?? req.categoryId) ? "" : "其他",
          categoryId: categoryId ?? req.categoryId,
          brandId,
          description: req.description,
          images: req.images,
          // 明确从待核实开始；申请审核通过不等于技术核验通过。
          verificationStatus: "UNVERIFIED",
          publishStatus: "HOLD",
          verified: false,
        },
      });

      await tx.partNumberAuditLog.create({
        data: {
          partNumberId: partNumber.id,
          action: "CREATE_FROM_REQUEST",
          oldVerification: null,
          newVerification: "UNVERIFIED",
          oldPublishStatus: null,
          newPublishStatus: "HOLD",
          reason: `件号申请 #${req.id} 审核通过并创建正式件号；未自动认定为已核验`,
          changedById: adminId,
        },
      });
    } else {
      await tx.partNumberAuditLog.create({
        data: {
          partNumberId: partNumber.id,
          action: "LINK_FROM_REQUEST",
          oldVerification: partNumber.verificationStatus,
          newVerification: partNumber.verificationStatus,
          oldPublishStatus: partNumber.publishStatus,
          newPublishStatus: partNumber.publishStatus,
          reason: `件号申请 #${req.id} 审核通过并关联既有正式件号；未覆盖原核验/公开状态`,
          changedById: adminId,
        },
      });
    }

    if (!partNumber) throw new Error("正式件号创建/关联失败");

    if (equipmentId) {
      const existingFitment = await tx.partNumberEquipment.findFirst({
        where: { partNumberId: partNumber.id, equipmentModelId: equipmentId },
        select: { id: true },
      });
      if (!existingFitment) {
        // Prisma schema 默认 UNVERIFIED / NOT_EXPLICIT；这里显式写出，避免依赖默认值。
        await tx.partNumberEquipment.create({
          data: {
            partNumberId: partNumber.id,
            equipmentModelId: equipmentId,
            verificationStatus: "UNVERIFIED",
            evidenceStatus: "NOT_EXPLICIT",
          },
        });
      }
    }

    await writeSecurityAudit(
      {
        actorUserId: adminId,
        action: "PARTNUMBER_REQUEST_APPROVED",
        targetType: "PARTNUMBER_REQUEST",
        targetId: req.id,
        summary: `件号申请 ${req.partNumber} 审核通过`,
        metadata: {
          requestId: req.id,
          supplierId: req.supplierId,
          partNumber: req.partNumber,
          partName: req.partName,
          partNumberId: partNumber.id,
          linkedExistingPartNumber: linkedExisting,
          fromStatus: "PENDING",
          toStatus: "APPROVED",
          partNumberVerificationStatus: partNumber.verificationStatus,
          partNumberPublishStatus: partNumber.publishStatus,
          categoryId: categoryId ?? req.categoryId ?? null,
          equipmentId,
        },
      },
      tx
    );

    return { partNumberId: partNumber.id, linkedExisting };
  });

  revalidatePath("/admin/part-numbers/requests");
  revalidatePath("/admin/part-numbers");
  revalidatePath("/part-number");
  return result;
}

export async function rejectPartNumberRequest(id: number, reason: string) {
  const session = await requireAdmin();
  const adminId = adminIdFromSession(session);
  const trimmed = (reason || "").trim();
  if (!trimmed) throw new Error("请填写驳回原因");

  const req = await prisma.partNumberRequest.findUnique({ where: { id } });
  if (!req) throw new Error("申请不存在");

  await prisma.$transaction(async (tx) => {
    const updated = await tx.partNumberRequest.updateMany({
      where: { id, status: "PENDING" },
      data: { status: "REJECTED", reviewReason: trimmed },
    });
    if (updated.count !== 1) throw new Error("该申请已处理或状态已变化，请刷新后重试");

    await writeSecurityAudit(
      {
        actorUserId: adminId,
        action: "PARTNUMBER_REQUEST_REJECTED",
        targetType: "PARTNUMBER_REQUEST",
        targetId: id,
        summary: `件号申请 ${req.partNumber} 已驳回`,
        metadata: {
          requestId: id,
          supplierId: req.supplierId,
          partNumber: req.partNumber,
          partName: req.partName,
          fromStatus: req.status,
          toStatus: "REJECTED",
          reason: trimmed,
        },
      },
      tx
    );
  });

  revalidatePath("/admin/part-numbers/requests");
}
