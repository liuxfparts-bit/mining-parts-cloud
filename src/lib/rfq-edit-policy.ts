import { prisma } from "@/lib/prisma";
import { canBuyerAccessRfq } from "@/lib/rfq-supplier-access";

export type RfqEditUser = {
  id: number;
  role: string;
  buyerCompanyId: number | null;
};

export type RfqEditPolicy = {
  canView: boolean;
  canEdit: boolean;
  reason: string | null;
  quoteCount: number;
  blockingInvitationCount: number;
  status: string;
};

/** 页面与编辑动作共用同一判定，避免只隐藏前端按钮。 */
export function rfqEditBlockReason(input: {
  status: string;
  quoteCount: number;
  blockingInvitationCount: number;
}): string | null {
  if (input.quoteCount > 0) return "已有供应商提交报价，不能修改实质采购条件";
  if (input.blockingInvitationCount > 0) {
    return "已有供应商查看、接受或处理邀请，不能静默修改采购条件";
  }
  if (input.status !== "COLLECTING") return "当前询价状态不可编辑";
  return null;
}

export async function getRfqEditPolicy(
  rfqId: number,
  user: RfqEditUser
): Promise<RfqEditPolicy> {
  const rfq = await prisma.rFQ.findUnique({
    where: { id: rfqId },
    select: {
      id: true,
      userID: true,
      companyID: true,
      status: true,
    },
  });

  if (!rfq) {
    return {
      canView: false,
      canEdit: false,
      reason: "询价不存在",
      quoteCount: 0,
      blockingInvitationCount: 0,
      status: "",
    };
  }

  const canView =
    user.role === "BUYER" &&
    canBuyerAccessRfq(rfq, { id: user.id, buyerCompanyId: user.buyerCompanyId });

  if (!canView) {
    return {
      canView: false,
      canEdit: false,
      reason: "无权编辑此询价",
      quoteCount: 0,
      blockingInvitationCount: 0,
      status: rfq.status,
    };
  }

  const [quoteCount, blockingInvitationCount] = await Promise.all([
    prisma.quote.count({ where: { rfqId } }),
    // PENDING_VIEW 表示邀请尚未被查看；任何其他状态（含未知状态）均 fail-closed。
    prisma.rFQInvitation.count({
      where: { rfqId, status: { not: "PENDING_VIEW" } },
    }),
  ]);

  const reason = rfqEditBlockReason({ status: rfq.status, quoteCount, blockingInvitationCount });

  return {
    canView: true,
    canEdit: reason == null,
    reason,
    quoteCount,
    blockingInvitationCount,
    status: rfq.status,
  };
}
