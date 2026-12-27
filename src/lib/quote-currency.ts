// Shared by the form and both server routes. Only omitted or blank input defaults.
export const QUOTE_CURRENCIES = ["CNY", "USD", "EUR", "INR", "RUB", "ZAR"] as const;
export type QuoteCurrency = (typeof QUOTE_CURRENCIES)[number];
export const DEFAULT_QUOTE_CURRENCY: QuoteCurrency = "CNY";
export const CURRENCY_ERROR = "币种无效，请填写 " + QUOTE_CURRENCIES.join("、") + "，留空默认 CNY";

export function isQuoteCurrency(value: unknown): value is QuoteCurrency {
  return QUOTE_CURRENCIES.some(code => code === value);
}

export function normalizeQuoteCurrency(value: unknown): QuoteCurrency | null {
  if (value === undefined) return DEFAULT_QUOTE_CURRENCY;
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return DEFAULT_QUOTE_CURRENCY;
  if (!/^[a-zA-Z]{3}$/.test(raw)) return null;
  const code = raw.toUpperCase();
  return isQuoteCurrency(code) ? code : null;
}
