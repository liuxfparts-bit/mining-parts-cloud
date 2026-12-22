const IMAGE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(jpg|jpeg|png|webp|gif|avif)$/i;
const SUPPLIER_PRINCIPAL = /^supplier-([1-9]\d*)$/;
const ADMIN_PRINCIPAL = /^admin-[1-9]\d*$/;

/**
 * Product image URLs are deliberately narrower than generic media URLs:
 * - legacy top-level /uploads/<file> (already served by the public static alias)
 * - /uploads/product-image/supplier-<supplierId>/<file> (the product's own scope)
 * - /uploads/admin-image/admin-<id>/<file> (admin-managed public asset scope)
 *
 * License, RFQ, quote and buyer upload scopes are never accepted here.
 */
function isSafeImageUrl(
  value: string,
  supplierId: number
): boolean {
  if (!value.startsWith("/uploads/")) return false;
  if (value.includes("..") || value.includes("\\") || value.includes("?") || value.includes("#")) return false;

  const parts = value.slice("/uploads/".length).split("/").filter(Boolean);
  if (parts.length === 1) return IMAGE_FILE.test(parts[0]);

  if (parts.length !== 3) return false;
  if (!IMAGE_FILE.test(parts[2])) return false;

  if (parts[0] === "product-image") {
    const match = parts[1].match(SUPPLIER_PRINCIPAL);
    return Boolean(match && Number(match[1]) === supplierId);
  }

  if (parts[0] === "admin-image") return ADMIN_PRINCIPAL.test(parts[1]);

  return false;
}

function parseStoredImageUrls(raw: string | null | undefined): string[] {
  const trimmed = (raw || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
      }
    } catch {
      return [];
    }
  }
  return trimmed.split(",").map((item) => item.trim()).filter(Boolean);
}

/** Return the first acceptable public product image, or null. */
export function publicProductImageUrl(
  raw: string | null | undefined,
  supplierId: number
): string | null {
  for (const candidate of parseStoredImageUrls(raw)) {
    if (isSafeImageUrl(candidate, supplierId)) return candidate;
  }
  return null;
}

/** All acceptable public product images, deduplicated and capped. */
export function publicProductImageUrls(
  raw: string | null | undefined,
  supplierId: number,
  max = 4
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of parseStoredImageUrls(raw)) {
    if (!isSafeImageUrl(candidate, supplierId) || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
    if (result.length >= max) break;
  }
  return result;
}

/**
 * Editorial annotations for known product images that are not single-part
 * photos. Product 457 is the current G3 product for 501056; its stored image
 * is a brake assembly exploded view. Keep this annotation until the supplier
 * replaces it with an accurate part photo.
 */
const PRODUCT_IMAGE_ANNOTATIONS: Record<number, { badge: string; note: string }> = {
  457: {
    badge: "总成参考图",
    note: "该图来自关联产品记录，为制动器总成爆炸图，并非件号单件实物图；件号实物图片待供应商补充。",
  },
};

export function productImageAnnotation(productId: number): { badge: string; note: string } {
  return PRODUCT_IMAGE_ANNOTATIONS[productId] || {
    badge: "关联产品图",
    note: "图片来自供应商产品记录，仅供识别参考，不等同于件号单件实物图或技术图纸。",
  };
}
