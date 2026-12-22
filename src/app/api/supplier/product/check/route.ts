import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";

/**
 * 供应商新建产品前检查该件号下是否已有产品。
 * KPY-OPS-04A：传入供货性质与产品状态时按四维判重（供应商 + 关联件号 + 供货性质 + 产品状态）；
 * 未传入时（兼容旧调用）只提示该供应商在此件号下已有的全部产品，不再直接拦截。
 * 真正的拦截以创建 / 编辑接口的服务端判重与数据库唯一索引为准。
 */
export async function GET(req: Request) {
  const access = await resolveSupplierWriteAccess("BUSINESS");
  if (!access.ok) return NextResponse.json({ exists: false }, { status: access.status });
  const supplierId = access.supplierId;
  const url = new URL(req.url);
  const partNumberId = parseInt(url.searchParams.get("partNumberId") || "0");
  const supplyNature = (url.searchParams.get("supplyNature") || "").trim();
  const productCondition = (url.searchParams.get("productCondition") || "").trim();

  const select = {
    id: true,
    name: true,
    status: true,
    verificationStatus: true,
    createdAt: true,
    updatedAt: true,
    price: true,
    currency: true,
    supplyNature: true,
    productCondition: true,
    contractVersion: true,
    partNumber: { select: { number: true } },
  } as const;

  if (supplyNature && productCondition) {
    const existing = await prisma.product.findFirst({
      where: { supplierId, partNumberId, contractVersion: 2, supplyNature: supplyNature as never, productCondition: productCondition as never },
      select,
    });
    if (!existing) return NextResponse.json({ exists: false, mode: "CONTRACT_DEDUP" });
    return NextResponse.json({
      exists: true,
      mode: "CONTRACT_DEDUP",
      product: {
        id: existing.id,
        name: existing.name,
        status: existing.status,
        verificationStatus: existing.verificationStatus,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
        price: existing.price,
        currency: existing.currency,
        partNumberNumber: existing.partNumber?.number || null,
      },
    });
  }

  const existing = await prisma.product.findFirst({ where: { supplierId, partNumberId }, select });
  if (!existing) return NextResponse.json({ exists: false, mode: "LEGACY_ANY" });
  return NextResponse.json({
    exists: true,
    mode: "LEGACY_ANY",
    product: {
      id: existing.id,
      name: existing.name,
      status: existing.status,
      verificationStatus: existing.verificationStatus,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
      price: existing.price,
      currency: existing.currency,
      partNumberNumber: existing.partNumber?.number || null,
    },
  });
}
