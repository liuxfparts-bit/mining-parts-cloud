import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { changedProductTrustFields } from "@/lib/product-verification";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";
import { splitStoredUploadUrls, uploadPrincipal, uploadUrlsBelongToPrincipal } from "@/lib/upload-policy";
import { parseOptionalProductPrice } from "@/lib/product-price";
import { PRODUCT_DEDUP_KEY_LABEL, findContractDuplicate, legacyProductTypeFor, resolveOemReference } from "@/lib/supply-contract";
import { currentEvidenceItems, parseContractSelection, parseEvidenceItems } from "@/lib/product-contract-input";

export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const access = await resolveSupplierWriteAccess("BUSINESS");
  if (!access.ok) return NextResponse.json({ success: false, message: access.message, code: access.code }, { status: access.status });
  const supplierId = access.supplierId;

  const product = await prisma.product.findUnique({ where: { id: parseInt(params.id) } });
  if (!product) return NextResponse.json({ success: false, message: "不存在" }, { status: 404 });
  if (product.supplierId !== supplierId) {
    return NextResponse.json({ success: false, message: "无权" }, { status: 403 });
  }

  const b = await req.json();
  const price = parseOptionalProductPrice(b.price);
  if (!price.ok) {
    return NextResponse.json({ success: false, message: price.message, code: price.code }, { status: 400 });
  }
  const principal = uploadPrincipal("SUPPLIER", supplierId);

  const optionalText = (value: unknown) => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  };

  // KPY-OPS-04A：供货性质与产品状态由供应商明确选择时，产品升级为新契约记录；
  // 未选择（仅改价格、库存、交期等商业字段）时保持原有契约状态，不触发重新审核。
  const selection = parseContractSelection(b);
  if (!selection.ok) return NextResponse.json({ success: false, message: selection.message }, { status: 400 });
  const evidenceProvided = b.sourceEvidence !== undefined;
  const evidence = parseEvidenceItems(b, principal);
  if (!evidence.ok) return NextResponse.json({ success: false, message: evidence.message }, { status: 400 });

  const isContractProduct = selection.provided || product.contractVersion === 2;
  const description = optionalText(b.description);
  if (b.action === "resubmit") {
    if (!optionalText(b.name)) {
      return NextResponse.json({ success: false, message: "产品名称不能为空" }, { status: 400 });
    }
    if (!description || description.length < 5) {
      return NextResponse.json({ success: false, message: "重新提交前请填写不少于 5 个字的产品描述" }, { status: 400 });
    }
    if (!isContractProduct) {
      return NextResponse.json({ success: false, message: "请先选择供货性质与产品状态，再提交审核" }, { status: 400 });
    }
  }

  const legacyProductType = optionalText(b.productType) || product.productType || "Aftermarket";
  const legacyOemNumber = optionalText(b.oemNumber);
  const declaredOemNumber = selection.provided ? optionalText(b.declaredOemNumber) : product.declaredOemNumber;
  const supplierPartNumber = selection.provided ? optionalText(b.supplierPartNumber) : product.supplierPartNumber;

  // PENDING 产品处于审核中：禁止修改，也禁止重复提交；否则供应商可绕过审核队列。
  if (product.status === "PENDING") {
    return NextResponse.json(
      { success: false, message: "产品正在审核中，暂不可修改或重复提交" },
      { status: 409 }
    );
  }

  const imageUrls = splitStoredUploadUrls(b.images);
  const existingImageUrls = splitStoredUploadUrls(product.images);
  if (!uploadUrlsBelongToPrincipal(imageUrls, "product-image", principal, existingImageUrls)) {
    return NextResponse.json({ success: false, message: "产品图片不属于当前供应商或上传用途无效" }, { status: 400 });
  }

  const upgradingFromLegacy = selection.provided && product.contractVersion !== 2;
  const data: any = {
    name: b.name,
    // 旧字段：新契约产品只写兼容值；历史产品未补全时保持原值
    productType: selection.provided ? legacyProductTypeFor(selection.supplyNature, selection.productCondition) : legacyProductType,
    oemNumber: selection.provided ? declaredOemNumber : legacyOemNumber,
    price: price.value,
    currency: b.currency,
    moq: b.moq ? parseInt(b.moq) : 1,
    stockStatus: b.stockStatus,
    stock: b.stock ? parseInt(b.stock) : null,
    leadTime: b.leadTime,
    warranty: b.warranty,
    description,
    specification: optionalText(b.specification),
    material: optionalText(b.material),
    application: optionalText(b.application),
    datasheet: optionalText(b.datasheet),
    drawing: optionalText(b.drawing),
    images: imageUrls.join(","),
  };
  if (selection.provided) {
    data.supplyNature = selection.supplyNature;
    data.productCondition = selection.productCondition;
    data.contractVersion = 2;
    data.declaredOemNumber = declaredOemNumber;
    data.supplierPartNumber = supplierPartNumber;
    // 过渡豁免只覆盖历史状态；一旦按新契约补全，豁免即失效，必须重新审核。
    if (product.legacyPublicExempt) data.legacyPublicExempt = false;
  }
  if (evidenceProvided) {
    data.sourceEvidence = evidence.items.length > 0 ? (evidence.items as unknown as Prisma.InputJsonValue) : Prisma.JsonNull;
  }

  const effectiveNature = selection.provided ? selection.supplyNature : product.supplyNature;
  const effectiveCondition = selection.provided ? selection.productCondition : product.productCondition;
  const currentEvidence = currentEvidenceItems(product.sourceEvidence);
  const comparableProduct = {
    ...product,
    sourceEvidence: currentEvidence.length > 0 ? currentEvidence : null,
  };
  const comparableData = { ...data, sourceEvidence: evidenceProvided ? (evidence.items.length > 0 ? evidence.items : null) : undefined };

  const changedTrustFields = changedProductTrustFields(comparableProduct as any, comparableData);
  const invalidatesVerification =
    product.verificationStatus === "VERIFIED" && changedTrustFields.length > 0;

  // 重新提交只允许 DRAFT / REJECTED；已核验产品因可信字段变化需要重新审核时，
  // 由 invalidatesVerification 自动进入 PENDING，不依赖客户端传 resubmit。
  if (b.action === "resubmit" && !["DRAFT", "REJECTED"].includes(product.status) && !invalidatesVerification) {
    return NextResponse.json(
      { success: false, message: "当前产品状态不允许重复提交审核" },
      { status: 409 }
    );
  }

  const entersReview = b.action === "resubmit" || invalidatesVerification;
  if (entersReview) {
    data.status = "PENDING";
    data.verificationStatus = "PENDING";
    data.verifiedAt = null;
    data.verifiedBy = null;
    // 原来源核实与原审核结果一并失效
    data.sourceVerifiedAt = null;
    data.sourceVerifiedById = null;
    data.verificationReason = invalidatesVerification
      ? "供应商修改可信字段（含供货性质、产品状态或来源证据），原验证自动失效，需重新审核"
      : null;
    data.rejectedAt = null;
    data.rejectedBy = null;
  }

  // Optimistic concurrency guard: an admin approval or another edit that lands
  // after this page was loaded must not be silently overwritten.
  type Dup = { id: number; name: string; status: string; verificationStatus: string };
  const outcome: { dup: Dup | null } = { dup: null };
  const updatedCount = await prisma.$transaction(async (tx) => {
    if (isContractProduct && effectiveNature && effectiveCondition) {
      const dup = await findContractDuplicate(
        tx,
        { supplierId, partNumberId: product.partNumberId, supplyNature: effectiveNature, productCondition: effectiveCondition },
        product.id
      );
      if (dup) {
        outcome.dup = dup;
        return 0;
      }
    }
    if (selection.provided) {
      const oemReference = await resolveOemReference({
        linkedPartNumberId: product.partNumberId,
        declaredOemNumber,
        tx,
      });
      data.oemReferencePartNumberId = "partNumberId" in oemReference ? oemReference.partNumberId : null;
    }
    const result = await tx.product.updateMany({
      where: { id: product.id, supplierId, updatedAt: product.updatedAt },
      data,
    });
    if (result.count === 1 && invalidatesVerification) {
      await tx.securityAuditLog.create({
        data: {
          actorUserId: access.userId,
          action: "PRODUCT_VERIFICATION_INVALIDATED",
          targetType: "PRODUCT",
          targetId: String(product.id),
          metadata: {
            reason: upgradingFromLegacy ? "LEGACY_PRODUCT_UPGRADED_TO_CONTRACT" : "SUPPLIER_TRUST_FIELD_EDIT",
            changedFields: changedTrustFields,
            fromStatus: product.status,
            fromVerificationStatus: product.verificationStatus,
            toStatus: "PENDING",
            toVerificationStatus: "PENDING",
            contractVersion: 2,
            supplyNature: effectiveNature,
            productCondition: effectiveCondition,
          },
        },
      });
    }
    if (result.count === 1 && b.action === "resubmit" && !invalidatesVerification) {
      await tx.securityAuditLog.create({
        data: {
          actorUserId: access.userId,
          action: "PRODUCT_SUBMITTED_FOR_REVIEW",
          targetType: "PRODUCT",
          targetId: String(product.id),
          summary: "供应商重新提交产品审核",
          metadata: {
            supplierId,
            partNumberId: product.partNumberId,
            fromStatus: product.status,
            fromVerificationStatus: product.verificationStatus,
            toStatus: "PENDING",
            toVerificationStatus: "PENDING",
            source: "SUPPLIER_PRODUCT_RESUBMIT",
            contractVersion: 2,
            supplyNature: effectiveNature,
            productCondition: effectiveCondition,
          },
        },
      });
    }
    return result.count;
  });
  const dupInfo = outcome.dup;
  if (dupInfo) {
    return NextResponse.json({
      success: false,
      code: "PRODUCT_ALREADY_EXISTS",
      message: `已有供货性质与产品状态完全相同的产品记录（#${dupInfo.id}），本次没有保存。判重维度：${PRODUCT_DEDUP_KEY_LABEL}`,
      existingProduct: dupInfo,
    }, { status: 409 });
  }
  if (updatedCount !== 1) {
    return NextResponse.json(
      { success: false, message: "产品已被其他操作更新，请刷新后重试" },
      { status: 409 }
    );
  }

  return NextResponse.json({
    success: true,
    verificationInvalidated: invalidatesVerification,
    contractUpgraded: upgradingFromLegacy,
    changedTrustFields,
  });
}
