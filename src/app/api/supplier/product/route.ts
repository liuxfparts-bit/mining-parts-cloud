import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";
import { splitStoredUploadUrls, uploadPrincipal, uploadUrlsBelongToPrincipal } from "@/lib/upload-policy";
import { SUPPLIER_SELECTABLE_PN_WHERE } from "@/lib/part-number";
import { parseOptionalProductPrice } from "@/lib/product-price";
import {
  PRODUCT_DEDUP_KEY_LABEL,
  findContractDuplicate,
  legacyProductTypeFor,
  resolveOemReference,
} from "@/lib/supply-contract";
import { parseContractSelection, parseEvidenceItems } from "@/lib/product-contract-input";

const dupResponse = (dup: { id: number; name: string; status: string; verificationStatus: string }, extra: Record<string, unknown> = {}) =>
  NextResponse.json({
    success: false,
    code: "PRODUCT_ALREADY_EXISTS",
    message: `已有供货性质与产品状态完全相同的产品记录（#${dup.id}），本次没有创建新产品。判重维度：${PRODUCT_DEDUP_KEY_LABEL}`,
    existingProduct: { id: dup.id, name: dup.name, status: dup.status, verificationStatus: dup.verificationStatus },
    ...extra,
  }, { status: 409 });

export async function POST(req: Request) {
  const access = await resolveSupplierWriteAccess("BUSINESS");
  if (!access.ok) return NextResponse.json({ success: false, message: access.message, code: access.code }, { status: access.status });
  const supplierId = access.supplierId;

  const b = await req.json();
  const price = parseOptionalProductPrice(b.price);
  if (!price.ok) {
    return NextResponse.json({ success: false, message: price.message, code: price.code }, { status: 400 });
  }
  const imageUrls = splitStoredUploadUrls(b.images);
  const principal = uploadPrincipal("SUPPLIER", supplierId);
  if (!uploadUrlsBelongToPrincipal(imageUrls, "product-image", principal)) {
    return NextResponse.json({ success: false, message: "产品图片不属于当前供应商或上传用途无效" }, { status: 400 });
  }
  const partNumberId = parseInt(b.partNumberId);
  if (!partNumberId) return NextResponse.json({ success: false, message: "未选件号" }, { status: 400 });

  // KPY-OPS-04A：新建产品一律按统一数据契约提交，供货性质与产品状态必选、无默认值。
  const selection = parseContractSelection(b);
  if (!selection.ok) return NextResponse.json({ success: false, message: selection.message }, { status: 400 });
  if (!selection.provided) {
    return NextResponse.json({ success: false, message: "请选择供货性质与产品状态" }, { status: 400 });
  }
  const evidence = parseEvidenceItems(b, principal);
  if (!evidence.ok) return NextResponse.json({ success: false, message: evidence.message }, { status: 400 });

  const optionalText = (value: unknown) => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  };
  const declaredOemNumber = optionalText(b.declaredOemNumber);
  const supplierPartNumber = optionalText(b.supplierPartNumber);
  const description = optionalText(b.description);
  const submitForReview = b.action === "submit" || b.status === "PENDING";
  if (submitForReview) {
    if (!optionalText(b.name)) {
      return NextResponse.json({ success: false, message: "产品名称不能为空" }, { status: 400 });
    }
    if (!description || description.length < 5) {
      return NextResponse.json({ success: false, message: "提交审核前请填写不少于 5 个字的产品描述" }, { status: 400 });
    }
  }

  // Phase 1-B: supplier may select UNVERIFIED / HOLD part numbers, but never
  // REJECTED / HIDDEN / marked-test part numbers.
  const partNumber = await prisma.partNumber.findFirst({
    where: { id: partNumberId, ...SUPPLIER_SELECTABLE_PN_WHERE },
    select: { id: true },
  });
  if (!partNumber) {
    return NextResponse.json({ success: false, message: "件号不存在或不可选择" }, { status: 400 });
  }

  // D14: every creation path starts at DRAFT / UNVERIFIED. An explicit submit
  // request performs the only allowed transition to PENDING / PENDING.
  // 四维判重在事务内执行，数据库唯一索引作为并发提交的最后一道闸。
  try {
    const result = await prisma.$transaction(async (tx) => {
      const dup = await findContractDuplicate(tx, {
        supplierId,
        partNumberId,
        supplyNature: selection.supplyNature,
        productCondition: selection.productCondition,
      });
      if (dup) return { dup };

      const oemReference = await resolveOemReference({ linkedPartNumberId: partNumberId, declaredOemNumber, tx });

      const created = await tx.product.create({
        data: {
          name: b.name || "",
          partNumberId,
          supplierId,
          // 旧字段只写兼容值，真实语义以 supplyNature / productCondition 为准
          productType: legacyProductTypeFor(selection.supplyNature, selection.productCondition),
          oemNumber: declaredOemNumber,
          price: price.value,
          currency: b.currency || "CNY",
          moq: b.moq || 1,
          stockStatus: b.stockStatus || "IN_STOCK",
          stock: b.stock,
          leadTime: b.leadTime,
          warranty: b.warranty,
          description,
          specification: optionalText(b.specification),
          material: optionalText(b.material),
          application: optionalText(b.application),
          datasheet: optionalText(b.datasheet),
          drawing: optionalText(b.drawing),
          images: imageUrls.join(","),
          status: "DRAFT",
          verificationStatus: "UNVERIFIED",
          contractVersion: 2,
          supplyNature: selection.supplyNature as never,
          productCondition: selection.productCondition as never,
          supplierPartNumber,
          declaredOemNumber,
          oemReferencePartNumberId: "partNumberId" in oemReference ? oemReference.partNumberId : null,
          sourceEvidence: evidence.items.length > 0 ? (evidence.items as unknown as Prisma.InputJsonValue) : undefined,
        },
        select: { id: true },
      });
      if (submitForReview) {
        await tx.product.update({
          where: { id: created.id },
          data: { status: "PENDING", verificationStatus: "PENDING" },
        });
      }
      await tx.securityAuditLog.create({
        data: {
          actorUserId: access.userId,
          action: submitForReview ? "PRODUCT_SUBMITTED_FOR_REVIEW" : "PRODUCT_CREATED",
          targetType: "PRODUCT",
          targetId: String(created.id),
          summary: submitForReview ? "供应商新建产品并提交审核" : "供应商新建产品草稿",
          metadata: {
            supplierId,
            partNumberId,
            fromStatus: "NEW",
            toStatus: submitForReview ? "PENDING" : "DRAFT",
            toVerificationStatus: submitForReview ? "PENDING" : "UNVERIFIED",
            source: "SUPPLIER_PRODUCT_CREATE",
            contractVersion: 2,
            supplyNature: selection.supplyNature,
            productCondition: selection.productCondition,
            oemReference: oemReference.kind,
            sourceEvidenceCount: evidence.items.length,
          },
        },
      });
      return { created };
    });
    if ("dup" in result && result.dup) return dupResponse(result.dup);
    return NextResponse.json({
      success: true,
      id: result.created.id,
      status: submitForReview ? "PENDING" : "DRAFT",
      contractVersion: 2,
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const dup = await prisma.product.findFirst({
        where: { supplierId, partNumberId, supplyNature: selection.supplyNature as never, productCondition: selection.productCondition as never, contractVersion: 2 },
        select: { id: true, name: true, status: true, verificationStatus: true },
      });
      if (dup) return dupResponse(dup, { concurrent: true });
      return NextResponse.json({ success: false, code: "PRODUCT_ALREADY_EXISTS", message: "同一供应商、件号、供货性质与产品状态的产品已存在（并发提交），本次没有创建新产品" }, { status: 409 });
    }
    throw e;
  }
}
