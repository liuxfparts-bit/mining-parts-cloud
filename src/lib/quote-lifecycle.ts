export const QUOTE_STATUS = {
  PENDING: "PENDING",
  ACCEPTED: "ACCEPTED",
  REJECTED: "REJECTED",
  WITHDRAWN: "WITHDRAWN",
} as const;

export type QuoteStatus = (typeof QUOTE_STATUS)[keyof typeof QUOTE_STATUS];

const transitions: Record<QuoteStatus, readonly QuoteStatus[]> = {
  PENDING: ["ACCEPTED", "REJECTED", "WITHDRAWN"],
  ACCEPTED: [],
  REJECTED: [],
  WITHDRAWN: [],
};

export function isQuoteStatus(value: unknown): value is QuoteStatus {
  return typeof value === "string" && Object.hasOwn(transitions, value);
}

/** Unknown and terminal states fail closed. */
export function canTransitionQuote(from: unknown, to: unknown): boolean {
  return isQuoteStatus(from) && isQuoteStatus(to) && transitions[from].includes(to);
}

/** C3a: terminal quotes remain historical; no resubmission. */
export function quoteEditBlock(quote: { status: unknown } | null | undefined) {
  if (!quote || quote.status === "PENDING") return null;
  if (!isQuoteStatus(quote.status)) console.warn("QUOTE_STATUS_UNKNOWN: write blocked");
  return quote.status === "WITHDRAWN"
    ? { code: "QUOTE_WITHDRAWN", error: "报价已撤回，历史报价与附件保留；当前不能重新提交或修改。" }
    : { code: "QUOTE_NOT_EDITABLE", error: "该报价已处于不可编辑状态，不能修改或重新提交。" };
}

/** READ phase is deliberately closed, independent of environment variables. */
export const QUOTE_RESUBMISSION_ENABLED = false;

/** Latest is determined before status/authenticity filtering. Never revive an older row. */
export function latestQuoteVersions<T extends { supplierId: number; rfqId?: number; versionNo?: number }>(quotes: readonly T[]): T[] {
  const latest = new Map<string, T>();
  const ambiguous = new Set<string>();
  for (const quote of quotes) {
    const key = `${quote.rfqId ?? ""}:${quote.supplierId}`;
    const prior = latest.get(key);
    // Older read DTOs omit the field; persisted rows always have the database default.
    const version = quote.versionNo ?? 1;
    if (!Number.isSafeInteger(version) || version < 1) ambiguous.add(key);
    if (!prior || version > (prior.versionNo ?? 1)) latest.set(key, quote);
    else if (version === (prior.versionNo ?? 1) && quote.versionNo !== undefined && prior.versionNo !== undefined) ambiguous.add(key);
  }
  return [...latest].filter(([key]) => !ambiguous.has(key)).map(([, quote]) => quote);
}
