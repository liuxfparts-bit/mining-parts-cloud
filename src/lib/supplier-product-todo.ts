import { prisma } from "@/lib/prisma";

/**
 * KPY-OPS-03｜供应商产品待办总览
 * 只读派生：复用 Product.status / verificationReason 与 SecurityAuditLog 审核记录，不新增业务数据。
 *
 * 口径：
 *   审核中          = status PENDING（资料审核中，供应商无需操作）
 *   待补充资料      = status DRAFT 且最近一次「退回补充」晚于最近一次「提交审核」
 *   审核通过待发布  = status APPROVED
 *   已发布          = status PUBLISHED
 *   审核未通过      = status REJECTED
 *   待处理（角标）  = 待补充资料 + 审核未通过（需要供应商动手的两类）
 */

export type ReturnedProductItem = {
  id: number;
  name: string;
  partNumber: string;
  returnedAt: Date;
  reason: string;
};

export type SupplierProductReviewOverview = {
  pending: number;
  returned: number;
  approved: number;
  published: number;
  rejected: number;
  todoCount: number;
  returnedItems: ReturnedProductItem[];
};

/** 左侧菜单角标用：需要供应商处理的产品数（单次查询）。 */
export async function getSupplierProductTodoCount(supplierId: number): Promise<number> {
  return prisma.product.count({
    where: {
      supplierId,
      status: { in: ["DRAFT", "REJECTED"] },
      verificationReason: { not: null },
    },
  });
}

export async function getSupplierProductReviewOverview(supplierId: number): Promise<SupplierProductReviewOverview> {
  const base = { supplierId };
  const [pending, approved, published, rejected, draftCandidates] = await Promise.all([
    prisma.product.count({ where: { ...base, status: "PENDING" } }),
    prisma.product.count({ where: { ...base, status: "APPROVED" } }),
    prisma.product.count({ where: { ...base, status: "PUBLISHED" } }),
    prisma.product.count({ where: { ...base, status: "REJECTED" } }),
    prisma.product.findMany({
      where: { ...base, status: "DRAFT" },
      select: { id: true, name: true, verificationReason: true, partNumber: { select: { number: true } } },
      orderBy: { updatedAt: "desc" },
    }),
  ]);

  const ids = draftCandidates.map((p) => String(p.id));
  let audits: { targetId: string | null; action: string; createdAt: Date; metadata: unknown }[] = [];
  if (ids.length > 0) {
    audits = await prisma.securityAuditLog.findMany({
      where: {
        targetType: "PRODUCT",
        targetId: { in: ids },
        action: { in: ["PRODUCT_RETURNED_FOR_REVISION", "PRODUCT_SUBMITTED_FOR_REVIEW"] },
      },
      orderBy: { createdAt: "desc" },
      select: { targetId: true, action: true, createdAt: true, metadata: true },
    });
  }
  const latestByProduct = new Map<string, { returnedAt: Date | null; submittedAt: Date | null; reason: string }>();
  for (const a of audits) {
    if (!a.targetId) continue;
    const slot = latestByProduct.get(a.targetId) || { returnedAt: null, submittedAt: null, reason: "" };
    if (a.action === "PRODUCT_RETURNED_FOR_REVISION") {
      if (!slot.returnedAt) {
        slot.returnedAt = a.createdAt;
        const meta = a.metadata && typeof a.metadata === "object" && !Array.isArray(a.metadata)
          ? (a.metadata as Record<string, unknown>)
          : {};
        slot.reason = String(meta.reason || "");
      }
    } else if (!slot.submittedAt) {
      slot.submittedAt = a.createdAt;
    }
    latestByProduct.set(a.targetId, slot);
  }

  const returnedItems: ReturnedProductItem[] = [];
  for (const p of draftCandidates) {
    const slot = latestByProduct.get(String(p.id));
    if (!slot?.returnedAt) continue;
    // 退回后已重新提交又回到草稿以外状态的产品不会进入 draftCandidates；
    // 管理员从已发布撤回的草稿，其最近事件是发布而不是退回，这里不当作待补充。
    if (slot.submittedAt && slot.submittedAt > slot.returnedAt) continue;
    returnedItems.push({
      id: p.id,
      name: p.name,
      partNumber: p.partNumber?.number || "-",
      returnedAt: slot.returnedAt,
      reason: slot.reason || p.verificationReason || "管理员未填写具体原因",
    });
  }
  returnedItems.sort((a, b) => b.returnedAt.getTime() - a.returnedAt.getTime());

  return {
    pending,
    returned: returnedItems.length,
    approved,
    published,
    rejected,
    todoCount: returnedItems.length + rejected,
    returnedItems,
  };
}
