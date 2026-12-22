import { prisma } from "@/lib/prisma";
import { PUBLIC_PRODUCT_WHERE, PUBLIC_SUPPLIER_WHERE } from "@/lib/public-product";

export type ResolvedRfqTarget = {
  supplier: {
    id: number;
    slug: string;
    name: string;
    shortName: string | null;
  };
  product: {
    id: number;
    name: string;
    partNumber: {
      id: number;
      number: string;
      name: string;
      brandName: string | null;
    };
  } | null;
};

export type RfqTargetResolution =
  | { ok: true; target: ResolvedRfqTarget | null }
  | { ok: false; error: string };

/**
 * Resolve supplier/product context supplied by a URL. Client parameters are
 * navigation hints only; this re-queries public eligibility and ownership.
 */
export async function resolveRfqTarget(input: {
  supplierSlug?: string;
  productId?: number;
}): Promise<RfqTargetResolution> {
  const supplierSlug = String(input.supplierSlug || "").trim();
  const productId = Number(input.productId || 0);

  if (!supplierSlug) {
    if (Number.isInteger(productId) && productId > 0) {
      return { ok: false, error: "定向产品缺少供应商上下文" };
    }
    return { ok: true, target: null };
  }

  const supplier = await prisma.supplier.findFirst({
    where: { slug: supplierSlug, ...PUBLIC_SUPPLIER_WHERE },
    select: { id: true, slug: true, name: true, shortName: true },
  });
  if (!supplier) {
    return { ok: false, error: "目标供应商不存在或当前未满足公开条件" };
  }

  if (!Number.isInteger(productId) || productId <= 0) {
    return { ok: true, target: { supplier, product: null } };
  }

  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      supplierId: supplier.id,
      ...PUBLIC_PRODUCT_WHERE,
    },
    select: {
      id: true,
      name: true,
      partNumber: {
        select: {
          id: true,
          number: true,
          name: true,
          brand: { select: { name: true } },
        },
      },
    },
  });
  if (!product) {
    return { ok: false, error: "目标产品不属于该供应商，或当前未满足公开条件" };
  }

  return {
    ok: true,
    target: {
      supplier,
      product: {
        id: product.id,
        name: product.name,
        partNumber: {
          id: product.partNumber.id,
          number: product.partNumber.number,
          name: product.partNumber.name,
          brandName: product.partNumber.brand?.name || null,
        },
      },
    },
  };
}
