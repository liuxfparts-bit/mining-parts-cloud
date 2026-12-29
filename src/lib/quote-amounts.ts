export type QuoteAmountLine = {
  unitPrice?: number | null;
  quantity?: number | null;
  currency?: string | null;
};

export type QuoteCurrencyGroup = {
  currency: string;
  amount: number;
  quotedRows: number;
};

function normalizeCurrency(currency: string | null | undefined): string {
  return String(currency || "").trim().toUpperCase() || "UNKNOWN";
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Sum only actual quoted lines within each currency. Never converts or adds mixed currencies. */
export function summarizeQuoteAmounts(lines: QuoteAmountLine[]): QuoteCurrencyGroup[] {
  const map = new Map<string, QuoteCurrencyGroup>();
  for (const line of lines) {
    if (line.unitPrice == null || !Number.isFinite(line.unitPrice)) continue;
    const quantity = line.quantity != null && Number.isFinite(line.quantity) ? line.quantity : 0;
    const currency = normalizeCurrency(line.currency);
    const current = map.get(currency) || { currency, amount: 0, quotedRows: 0 };
    current.amount = roundMoney(current.amount + line.unitPrice * quantity);
    current.quotedRows += 1;
    map.set(currency, current);
  }
  return Array.from(map.values()).sort((a, b) => a.currency.localeCompare(b.currency));
}

/** A quote master row can truthfully carry one currency only when all priced lines share it. */
export function singleQuoteCurrency(lines: QuoteAmountLine[]): string | null {
  const currencies = new Set(
    lines.filter((line) => line.unitPrice != null && Number.isFinite(line.unitPrice)).map((line) => normalizeCurrency(line.currency))
  );
  return currencies.size === 1 ? Array.from(currencies)[0] : null;
}

export function formatQuoteAmountGroups(groups: QuoteCurrencyGroup[]): string {
  if (groups.length === 0) return "暂无已报价金额";
  return groups.map((group) => `${group.amount.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${group.currency}`).join("；");
}
