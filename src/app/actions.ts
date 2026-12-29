"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { findSessionUser } from "@/lib/session-user";
import { requireVerifiedBuyer } from "@/lib/buyer-company";
import { resolveTrustedPartNumberId } from "@/lib/supplier-capability";
import { genInviteToken } from "@/lib/rfq-invitation";
import { resolveRfqTarget } from "@/lib/rfq-target";
import { writeBusinessEvent } from "@/lib/analytics";
import { splitStoredUploadUrls, uploadPrincipal, uploadUrlsBelongToPrincipal } from "@/lib/upload-policy";
import { parseRfqQuantityInput, RFQ_QUANTITY_MAX } from "@/lib/excel";
import { parseRfqDeadlineInput, RFQ_DEADLINE_SOURCE } from "@/lib/rfq-deadline";

export async function createRFQ(prevState: { error?: string; success?: boolean }, formData: FormData) {
  // 服务端身份校验：必须登录，归属写入当前登录用户（禁止前端传 buyerId/userId）
  const session = await auth();
  if (!session?.user) {
    return { error: "登录已失效，请重新登录后再发布询价" };
  }
  const sessionUser = await findSessionUser(session, {
    id: true, role: true, status: true, buyerCompanyId: true,
  });
  if (!sessionUser) {
    return { error: "登录已失效，请重新登录后再发布询价" };
  }
  // 禁用账号不得沿用旧会话创建生产经营数据（R04）。
  if (sessionUser.status !== "ACTIVE") {
    return { error: "账号当前不可用，请联系平台管理员" };
  }
  // RFQ is a buyer-side business action. Supplier/admin sessions must not create
  // buyer-owned RFQs through this endpoint.
  if (sessionUser.role !== "BUYER") {
    return { error: "仅采购商账号可发布询价" };
  }
  const gate = await requireVerifiedBuyer(sessionUser.id);
  if (!gate.allowed || !gate.company) {
    return { error: gate.reason || "企业认证未通过，无法发布询价" };
  }

  const visibility = String(formData.get("visibility") || "PUBLIC");
  if (!["PUBLIC", "MATCHED_SUPPLIERS", "PRIVATE"].includes(visibility)) {
    return { error: "询价可见范围无效" };
  }

  // Targeted RFQ: the URL only supplies navigation context. Re-query public
  // eligibility and supplier/product ownership before writing anything.
  const targetSupplierSlug = String(formData.get("targetSupplier") || "").trim();
  const targetProductId = Number.parseInt(String(formData.get("targetProduct") || ""), 10);
  const targetResolution =
    targetSupplierSlug || (Number.isInteger(targetProductId) && targetProductId > 0)
      ? await resolveRfqTarget({ supplierSlug: targetSupplierSlug, productId: targetProductId })
      : ({ ok: true, target: null } as const);
  if (!targetResolution.ok) {
    return { error: `定向询价上下文无效：${targetResolution.error}` };
  }
  const target = targetResolution.target;

  const postedTargetPart = String(formData.get("targetPartNumber") || "").trim();
  if (
    target?.product &&
    postedTargetPart &&
    postedTargetPart.toUpperCase() !== target.product.partNumber.number.toUpperCase()
  ) {
    return { error: "定向询价上下文中的件号与公开产品记录不一致" };
  }

  // A targeted RFQ is always MATCHED_SUPPLIERS. PRIVATE never grants a supplier
  // access, so it must not be used as a substitute for a real targeted RFQ.
  const effectiveVisibility = target ? "MATCHED_SUPPLIERS" : visibility;

  const title = String(formData.get("title") || "");
  const deliveryDateStr = String(formData.get("deliveryDate") || "");
  const deliveryLocation = String(formData.get("deliveryLocation") || "");
  const incoterm = String(formData.get("incoterm") || "");
  const contactName = String(formData.get("contactName") || "");
  const contactPhone = String(formData.get("contactPhone") || "");
  const contactEmail = String(formData.get("contactEmail") || "");
  const whatsapp = String(formData.get("whatsapp") || "");
  const itemsRaw = String(formData.get("items") || "[]");
  let items: {
    brandName?: string;
    equipmentModel?: string;
    productName?: string;
    partNumber?: string;
    quantity?: unknown;
    unit?: string;
    description?: string;
    images?: string[];
  }[] = [];
  try {
    items = JSON.parse(itemsRaw);
    if (!Array.isArray(items)) items = [];
  } catch {
    items = [];
  }

  const deadlineLocal = formData.get("deadlineLocal");
  const deadlineTimeZone = formData.get("deadlineTimeZone");
  const deadlinePreview = parseRfqDeadlineInput({
    localValue: deadlineLocal,
    timeZone: deadlineTimeZone,
    now: new Date(),
  });
  if (!deadlinePreview.ok) return { error: deadlinePreview.error };

  const uploadPrincipalId = uploadPrincipal("BUYER", gate.company.id);
  items = items.map((it) => ({ ...it, images: splitStoredUploadUrls(it.images) }));
  if (items.some((it) => !uploadUrlsBelongToPrincipal(it.images || [], "rfq-image", uploadPrincipalId))) {
    return { error: "询价图片不属于当前采购企业或上传用途无效" };
  }

  const hasText = (value: unknown) => String(value ?? "").trim() !== "";
  const quantityErrors: string[] = [];
  const parsedRows = items.map((it, idx) => {
    const rowNumber = idx + 1;
    const hasContent =
      hasText(it.productName) || hasText(it.partNumber) || hasText(it.brandName) ||
      hasText(it.equipmentModel) || hasText(it.unit) || hasText(it.description) ||
      hasText(it.quantity) || (Array.isArray(it.images) && it.images.length > 0);
    const quantity = parseRfqQuantityInput(it.quantity);
    if (hasContent && quantity.error) {
      if (quantity.error === "EMPTY") {
        quantityErrors.push(`第 ${rowNumber} 行数量为空`);
      } else if (quantity.error === "OUT_OF_RANGE") {
        quantityErrors.push(`第 ${rowNumber} 行数量超出 int4 上限（${quantity.displayRaw}），最大为 ${RFQ_QUANTITY_MAX.toLocaleString("en-US")}`);
      } else {
        quantityErrors.push(`第 ${rowNumber} 行数量无效（${quantity.displayRaw || "空"}），必须是 1–${RFQ_QUANTITY_MAX.toLocaleString("en-US")} 的完整正整数`);
      }
    }
    return { ...it, idx, rowNumber, hasContent, parsedQuantity: quantity };
  });
  if (quantityErrors.length > 0) {
    return { error: `采购数量校验未通过，整单未保存：${quantityErrors.slice(0, 10).join("；")}` };
  }

  // 过滤完全空白行；有身份信息的行必须携带已通过严格校验的数量。
  const validItems = parsedRows.filter(
    (it) =>
      (hasText(it.productName) || hasText(it.partNumber) || hasText(it.brandName)) &&
      it.parsedQuantity.value != null
  );

  if (!title || validItems.length === 0 || !contactName || !contactPhone) {
    return { error: "请填写询价标题、至少一条有效采购明细和联系人信息" };
  }

  // The first item of a product-level targeted RFQ is pinned to the real public
  // product record. Client edits cannot substitute another part number.
  if (target?.product) {
    validItems[0] = {
      ...validItems[0],
      productName: target.product.name,
      partNumber: target.product.partNumber.number,
      brandName: target.product.partNumber.brandName || validItems[0].brandName || "",
    };
  }

  let deadlineRejection: string | null = null;
  try {
    // Resolve trusted part-number links only. Supplier recommendations must not
    // become RFQ authorization implicitly; MATCHED_SUPPLIERS starts with no grants.
    const itemDatas: {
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
    }[] = [];

    for (const it of validItems) {
      let partNumberId: number | null = null;
      const pn = String(it.partNumber || "").trim();
      if (pn) {
        partNumberId = await resolveTrustedPartNumberId(pn);
      }
      itemDatas.push({
        seq: validItems.indexOf(it) + 1,
        brandId: null,
        partNumberId,
        brandName: String(it.brandName || "").trim() || null,
        equipmentModel: String(it.equipmentModel || "").trim() || null,
        productName: String(it.productName || "").trim() || null,
        partNumberStr: pn || null,
        quantity: it.parsedQuantity.value!,
        unit: String(it.unit || "pcs"),
        description: String(it.description || "").trim() || null,
        images: Array.isArray(it.images) && it.images.length ? JSON.stringify(it.images) : null,
      });
    }

    const first = itemDatas[0];

    let createdRfqId: number | null = null;
    await prisma.$transaction(async (tx) => {
      const [clockRow] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      const deadline = parseRfqDeadlineInput({
        localValue: deadlineLocal,
        timeZone: deadlineTimeZone,
        now: clockRow.now,
      });
      if (!deadline.ok) {
        deadlineRejection = deadline.error;
        throw new Error("RFQ_DEADLINE_REJECTED");
      }

      // 生成 rfqNo：RFQ-YYYYMMDD-当天序号
      const now = clockRow.now;
      const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayCount = await tx.rFQ.count({ where: { createdAt: { gte: dayStart } } });
      const rfqNo = `RFQ-${ymd}-${String(dayCount + 1).padStart(3, "0")}`;

      const rfq = await tx.rFQ.create({
        data: {
          title,
          // 归属字段：RFQ 必须绑定当前登录采购商（session 服务端身份）
          userID: sessionUser.id,
          // 企业归属：同企业主/子账号共享 RFQ（主子账号体系）
          companyID: sessionUser.buyerCompanyId || null,
          // 兼容字段：第一条明细同步写入 RFQ 旧字段，保证旧列表/后台照常显示
          brandName: first.brandName,
          equipmentModel: first.equipmentModel,
          productName: first.productName,
          partNumberStr: first.partNumberStr,
          partNumberId: first.partNumberId,
          quantity: first.quantity,
          unit: first.unit,
          description: first.description || "",
          images: first.images,
          rfqNo,
          expiresAt: deadline.expiresAt,
          deadlineSource: deadline.expiresAt ? RFQ_DEADLINE_SOURCE : null,
          deadlineTimeZone: deadline.timeZone,
          deadlineLocalValue: deadline.localValue,
          deadlineRecordedAt: deadline.expiresAt ? clockRow.now : null,
          deliveryDate: deliveryDateStr ? new Date(deliveryDateStr) : null,
          deliveryLocation: deliveryLocation || null,
          incoterm: incoterm || null,
          contactName,
          contactPhone,
          contactEmail: contactEmail || null,
          whatsapp: whatsapp || null,
          visibility: effectiveVisibility,
          // Trust Kernel: authenticated, verified-buyer production submissions are real business events.
          businessAuthenticity: "REAL",
          matchedSuppliers: target
            ? JSON.stringify([target.supplier.id])
            : effectiveVisibility === "MATCHED_SUPPLIERS"
              ? "[]"
              : null,
        },
      });

      createdRfqId = rfq.id;

      for (const it of itemDatas) {
        await tx.rFQItem.create({
          data: { ...it, rfqId: rfq.id },
        });
      }

      if (target) {
        const invitation = await tx.rFQInvitation.create({
          data: {
            rfqId: rfq.id,
            supplierId: target.supplier.id,
            token: genInviteToken(),
            businessAuthenticity: "REAL",
          },
        });
        const supplierUser = await tx.user.findFirst({
          where: { supplierId: target.supplier.id, status: { not: "DISABLED" } },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        if (supplierUser) {
          await tx.notification.create({
            data: {
              userId: supplierUser.id,
              type: "RFQ_INVITATION",
              title: "您收到一条定向询价",
              content: `采购方定向邀请您对「${rfq.title}」（${rfq.rfqNo}）报价`,
              link: `/supplier/invitations?highlight=${invitation.id}`,
            },
          });
        }
      }
    });
    if (createdRfqId) {
      await writeBusinessEvent({
        eventType: "RFQ_CREATE",
        path: "/rfq/create",
        userId: sessionUser.id,
        entityType: "RFQ",
        entityId: createdRfqId,
        metadata: {
          visibility: effectiveVisibility,
          itemCount: itemDatas.length,
          targetSupplierId: target?.supplier.id || null,
          targetProductId: target?.product?.id || null,
        },
      });
    }
  } catch (e) {
    if (e instanceof Error && e.message === "RFQ_DEADLINE_REJECTED" && deadlineRejection) {
      return { error: deadlineRejection };
    }
    // 只记录固定原因码：异常对象可能包含 Prisma 参数（联系人、明细原文）。
    console.error("createRFQ failed", { code: "RFQ_CREATE_FAILED" });
    return { error: "提交失败，请重试" };
  }

  revalidatePath("/rfq");
  revalidatePath("/rfqs");
  revalidatePath("/supplier/invitations");
  // 发布成功后按角色回到各自询价管理页（采购商 → 后台"我的询价"，不再跳到前台公共页）
  redirect("/dashboard/rfqs");
}
