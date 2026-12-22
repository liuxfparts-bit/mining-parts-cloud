export const dynamic = "force-dynamic";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect, notFound } from "next/navigation";
import ProductEditClient from "./ProductEditClient";

export default async function EditProduct({ params }: { params: { id: string } }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if ((session.user as any).role === "ADMIN") redirect("/admin/products");
  const user = await prisma.user.findUnique({ where: { email: (session.user as any).email } });
  if (!user?.supplierId) redirect("/supplier");

  const product = await prisma.product.findUnique({
    where: { id: parseInt(params.id) },
    include: { oemReferencePartNumber: { select: { number: true } } },
  });
  if (!product) notFound();
  if (product.supplierId !== user.supplierId) redirect("/supplier/products");

  const lastReturn = await prisma.securityAuditLog.findFirst({
    where: {
      targetType: "PRODUCT",
      targetId: String(product.id),
      action: "PRODUCT_RETURNED_FOR_REVISION",
    },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, metadata: true, summary: true },
  });
  const returnReason =
    (lastReturn?.metadata && typeof lastReturn.metadata === "object" && !Array.isArray(lastReturn.metadata)
      ? String((lastReturn.metadata as Record<string, unknown>).reason || "")
      : "") ||
    String(lastReturn?.summary || "");

  // KPY-OPS-04A-FIX-01：编辑页必须带回已有来源证据，供应商才能查看、补充、删除；
  // 服务端只做形态归一，不做任何覆盖或清空。
  const sourceEvidenceItems = Array.isArray(product.sourceEvidence)
    ? (product.sourceEvidence as unknown as Array<Record<string, unknown>>).map((item) => ({
        url: typeof item.url === "string" ? item.url : "",
        name: typeof item.name === "string" ? item.name : "",
        size: Number(item.size) || 0,
        mime: typeof item.mime === "string" ? item.mime : "",
        uploadedAt: typeof item.uploadedAt === "string" ? item.uploadedAt : "",
      })).filter((item) => item.url)
    : [];

  return (
    <div className="p-6 max-w-3xl mx-auto">
      <h1 className="text-2xl font-bold mb-4">编辑产品</h1>
      <ProductEditClient product={{
        id: product.id,
        name: product.name,
        productType: product.productType || "Aftermarket",
        oemNumber: product.oemNumber || "",
        price: product.price ?? "",
        currency: product.currency || "CNY",
        moq: product.moq ?? 1,
        stockStatus: product.stockStatus || "IN_STOCK",
        stock: product.stock ?? "",
        leadTime: product.leadTime || "",
        warranty: product.warranty || "",
        description: product.description || "",
        specification: product.specification || "",
        material: product.material || "",
        application: product.application || "",
        datasheet: product.datasheet || "",
        drawing: product.drawing || "",
        images: product.images ? product.images.split(",") : [],
        status: product.status,
        verificationStatus: product.verificationStatus,
        verificationReason: product.verificationReason || "",
        lastReturnReason: returnReason || "",
        lastReturnAt: lastReturn?.createdAt ? lastReturn.createdAt.toISOString() : "",
        contractVersion: product.contractVersion,
        supplyNature: product.supplyNature,
        productCondition: product.productCondition,
        supplierPartNumber: product.supplierPartNumber,
        declaredOemNumber: product.declaredOemNumber,
        oemReferenceNumber: product.oemReferencePartNumber?.number || null,
        legacyPublicExempt: product.legacyPublicExempt,
        sourceEvidence: sourceEvidenceItems,
        sourceVerifiedAt: product.sourceVerifiedAt ? product.sourceVerifiedAt.toISOString() : null,
      }} />
    </div>
  );
}
