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
