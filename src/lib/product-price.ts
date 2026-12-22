export type ProductPriceParseResult =
  | { ok: true; value: number | null }
  | { ok: false; message: string; code: "INVALID_PRICE" };

/**
 * Product.price is optional. Empty input keeps the existing null behavior.
 * Any present value must be a finite, non-negative number; otherwise the API
 * returns 400 before touching the database.
 */
export function parseOptionalProductPrice(value: unknown): ProductPriceParseResult {
  if (value === undefined || value === null) return { ok: true, value: null };

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return { ok: true, value: null };
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { ok: false, message: "价格必须是大于等于 0 的有效数字", code: "INVALID_PRICE" };
    }
    return { ok: true, value: parsed };
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      return { ok: false, message: "价格必须是大于等于 0 的有效数字", code: "INVALID_PRICE" };
    }
    return { ok: true, value };
  }

  return { ok: false, message: "价格必须是大于等于 0 的有效数字", code: "INVALID_PRICE" };
}
