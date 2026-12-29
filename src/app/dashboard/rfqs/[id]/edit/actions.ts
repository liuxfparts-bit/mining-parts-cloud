"use server";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireVerifiedBuyer } from "@/lib/buyer-company";
import { canBuyerAccessRfq } from "@/lib/rfq-supplier-access";
import { rfqEditBlockReason } from "@/lib/rfq-edit-policy";
import { resolveTrustedPartNumberId } from "@/lib/supplier-capability";

export type RfqEditState = { error?: string };

class EditRejectedError extends Error {}

function valueOf(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

export async function updateMyRfq(
  rfqId: number,
  _prevState: RfqEditState,
  formData: FormData
): Promise<RfqEditState> {
  if (!Number.isInteger(rfqId) || rfqId <= 0) return { error: "询价编号无效" };

  const session = await auth();
  if (!session?.user) return { error: "登录已失效，请重新登录后再编辑询价" };

  const user = await prisma.user.findUnique({
    where: { email: String((session.user as any).email).toLowerCase() },
    select: { id: true, role: true, status: true, buyerCompanyId: true },
  });
  if (!user) return { error: "登录已失效，请重新登录后再编辑询价" };
  if (user.role !== "BUYER") return { error: "仅采购商账号可编辑询价" };
  if (user.status !== "ACTIVE") return { error: "账号状态异常，不能编辑询价" };

  const gate = await requireVerifiedBuyer(user.id);
  if (!gate.allowed) {
    const gateReason = (gate.reason || "").replace(/发布询价/g, "编辑询价");
    return { error: gateReason || "企业认证状态异常，不能编辑询价" };
  }

  const title = valueOf(formData, "title");
  if (!title) return { error: "询价标题不能为空" };

  const deliveryDateRaw = valueOf(formData, "deliveryDate");
  let deliveryDate: Date | null = null;
  if (deliveryDateRaw) {
    const parsed = new Date(`${deliveryDateRaw}T00:00:00`);
    if (Number.isNaN(parsed.getTime())) return { error: "期望交期格式无效" };
    deliveryDate = parsed;
  }
  const deliveryLocation = valueOf(formData, "deliveryLocation");
  const incoterm = valueOf(formData, "incoterm");

  const existingItems = await prisma.rFQItem.findMany({
    where: { rfqId },
    orderBy: { seq: "asc" },
  });
  if (existingItems.length === 0) return { error: "当前询价没有可编辑的采购明细" };

  type ParsedItem = {
    id: number;
    seq: number;
    brandId: number | null;
    partNumberId: number | null;
    brandName: string | null;
    equipmentModel: string | null;
    productName: string | null;
    partNumberStr: string | null;
    quantity: number;
    unit: string;
    description: string | null;
    images: string | null;
  };

  const parsedItems: ParsedItem[] = [];
  try {
    for (const item of existingItems) {
      const prefix = `item_${item.id}_`;
      const brandName = valueOf(formData, `${prefix}brandName`);
      const equipmentModel = valueOf(formData, `${prefix}equipmentModel`);
      const productName = valueOf(formData, `${prefix}productName`);
      const partNumberStr = valueOf(formData, `${prefix}partNumber`);
      const quantityRaw = valueOf(formData, `${prefix}quantity`);
      const unit = valueOf(formData, `${prefix}unit`);
      const description = valueOf(formData, `${prefix}description`);

      if (!partNumberStr && !productName && !brandName) {
        return { error: `Item ${item.seq} 至少需要填写件号、配件名称或品牌` };
      }
      const quantity = Number(quantityRaw);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        return { error: `Item ${item.seq} 的采购数量必须为正整数` };
      }
      if (quantity > 2147483647) return { error: `Item ${item.seq} 的采购数量过大` };
      if (!unit) return { error: `Item ${item.seq} 的单位不能为空` };

      const samePartNumber =
        (item.partNumberStr || "").trim().toUpperCase() === partNumberStr.toUpperCase();
      let partNumberId: number | null = null;
      if (partNumberStr) {
        partNumberId = samePartNumber ? item.partNumberId : await resolveTrustedPartNumberId(partNumberStr);
      }

      parsedItems.push({
        id: item.id,
        seq: item.seq,
        brandId:
          (item.brandName || "").trim() === brandName ? item.brandId : null,
        partNumberId,
        brandName: brandName || null,
        equipmentModel: equipmentModel || null,
        productName: productName || null,
        partNumberStr: partNumberStr || null,
        quantity,
        unit,
        description: description || null,
        images: item.images,
      });
    }
  } catch {
    console.error("updateMyRfq item parse failed", { code: "RFQ_ITEM_PARSE_FAILED" });
    return { error: "采购明细校验失败，请稍后重试" };
  }

  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "RFQ" WHERE "id" = ${rfqId} FOR UPDATE`;
        const rfq = await tx.rFQ.findUnique({
          where: { id: rfqId },
          select: { id: true, status: true, userID: true, companyID: true },
        });
        if (!rfq) throw new EditRejectedError("询价不存在");
        if (
          !canBuyerAccessRfq(rfq, {
            id: user.id,
            buyerCompanyId: user.buyerCompanyId,
          })
        ) {
          throw new EditRejectedError("无权编辑此询价");
        }

        const [quoteCount, blockingInvitationCount] = await Promise.all([
          tx.quote.count({ where: { rfqId } }),
          tx.rFQInvitation.count({
            where: { rfqId, status: { not: "PENDING_VIEW" } },
          }),
        ]);
        const blocked = rfqEditBlockReason({
          status: rfq.status,
          quoteCount,
          blockingInvitationCount,
        });
        if (blocked) throw new EditRejectedError(blocked);

        for (const parsed of parsedItems) {
          const updated = await tx.rFQItem.updateMany({
            where: { id: parsed.id, rfqId },
            data: {
              brandId: parsed.brandId,
              partNumberId: parsed.partNumberId,
              brandName: parsed.brandName,
              equipmentModel: parsed.equipmentModel,
              productName: parsed.productName,
              partNumberStr: parsed.partNumberStr,
              quantity: parsed.quantity,
              unit: parsed.unit,
              description: parsed.description,
            },
          });
          if (updated.count !== 1) {
            throw new EditRejectedError("采购明细已被其他操作修改，请刷新后重试");
          }
        }

        const first = parsedItems[0];
        await tx.rFQ.update({
          where: { id: rfqId },
          data: {
            title,
            deliveryDate,
            deliveryLocation: deliveryLocation || null,
            incoterm: incoterm || null,
            // 兼容旧字段：与第一条明细保持一致，避免列表/后台显示旧值。
            brandName: first.brandName,
            equipmentModel: first.equipmentModel,
            productName: first.productName,
            partNumberStr: first.partNumberStr,
            partNumberId: first.partNumberId,
            quantity: first.quantity,
            unit: first.unit,
            description: first.description || "",
            images: first.images,
          },
        });
      },
      { isolationLevel: "Serializable" }
    );
  } catch (error) {
    if (error instanceof EditRejectedError) return { error: error.message };
    console.error("updateMyRfq transaction failed", { code: "RFQ_UPDATE_FAILED" });
    return { error: "保存失败，可能询价状态已变化，请刷新后重试" };
  }

  revalidatePath(`/dashboard/rfqs/${rfqId}`);
  revalidatePath("/dashboard/rfqs");
  revalidatePath(`/rfq/${rfqId}`);
  redirect(`/dashboard/rfqs/${rfqId}?edit=1`);
}
