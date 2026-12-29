export const RFQ_DEADLINE_SOURCE = "BUYER_FORM_EXPLICIT_V1";
export const DEFAULT_RFQ_DEADLINE_TIMEZONE = "Asia/Shanghai";

// Keep this server-side allowlist identical to the RFQ form options.
// General IANA validity is insufficient because unsupported zones can expose
// DST gap/overlap cases that the buyer UI does not claim to support.
const ALLOWED_RFQ_DEADLINE_TIME_ZONES = new Set([
  "Asia/Shanghai",
  "Europe/Moscow",
  "UTC",
]);

export type RfqDeadlineFields = {
  expiresAt?: Date | string | null;
  deadlineSource?: string | null;
  deadlineTimeZone?: string | null;
  deadlineLocalValue?: string | null;
  deadlineRecordedAt?: Date | string | null;
};

export type DeadlineProvenance = "EXPLICIT_UTC_CONVENTION" | "UNKNOWN_LEGACY" | null;

const LOCAL_DEADLINE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

export function isValidIanaTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function isAllowedRfqDeadlineTimeZone(timeZone: string): boolean {
  return ALLOWED_RFQ_DEADLINE_TIME_ZONES.has(timeZone) && isValidIanaTimeZone(timeZone);
}

function zonedWallAsUtc(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || "0");
  let hour = get("hour");
  // Some engines emit 24 for midnight.
  if (hour === 24) hour = 0;
  return Date.UTC(get("year"), get("month") - 1, get("day"), hour, get("minute"), get("second"));
}

function isValidCalendarWall(y: number, m: number, d: number, hh: number, mi: number, ss: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mi > 59 || ss > 59) return false;
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mi, ss));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d &&
    dt.getUTCHours() === hh && dt.getUTCMinutes() === mi && dt.getUTCSeconds() === ss;
}

export type ParsedRfqDeadline =
  | { ok: true; expiresAt: Date | null; timeZone: string | null; localValue: string | null }
  | { ok: false; error: string; code: "INVALID_DEADLINE" | "AMBIGUOUS_DEADLINE" | "DEADLINE_IN_PAST" };

/**
 * Interpret a buyer-entered datetime-local wall time in an explicitly selected IANA zone.
 * The server never trusts a client-submitted UTC instant or offset.
 */
export function parseRfqDeadlineInput(input: {
  localValue?: unknown;
  timeZone?: unknown;
  now?: Date;
}): ParsedRfqDeadline {
  const rawLocal = String(input.localValue ?? "").trim();
  if (!rawLocal) return { ok: true, expiresAt: null, timeZone: null, localValue: null };

  const timeZone = String(input.timeZone || DEFAULT_RFQ_DEADLINE_TIMEZONE).trim() || DEFAULT_RFQ_DEADLINE_TIMEZONE;
  if (!isAllowedRfqDeadlineTimeZone(timeZone)) {
    return { ok: false, code: "INVALID_DEADLINE", error: "报价截止时区无效或不在当前支持范围内" };
  }

  const match = LOCAL_DEADLINE_RE.exec(rawLocal);
  if (!match) {
    return { ok: false, code: "INVALID_DEADLINE", error: "报价截止时间格式无效，请选择有效的日期和时间" };
  }
  const y = Number(match[1]);
  const mo = Number(match[2]);
  const d = Number(match[3]);
  const hh = Number(match[4]);
  const mi = Number(match[5]);
  const ss = Number(match[6] || "0");
  if (!isValidCalendarWall(y, mo, d, hh, mi, ss)) {
    return { ok: false, code: "INVALID_DEADLINE", error: "报价截止时间不是有效日期时间" };
  }

  const wallMs = Date.UTC(y, mo - 1, d, hh, mi, ss);
  const firstGuess = new Date(wallMs);
  const firstOffset = zonedWallAsUtc(firstGuess, timeZone) - wallMs;
  const instant = new Date(wallMs - firstOffset);

  // Spring-forward gaps do not map back to the entered wall time.
  if (zonedWallAsUtc(instant, timeZone) !== wallMs) {
    return { ok: false, code: "INVALID_DEADLINE", error: "该截止时间在所选时区不存在（夏令时跳时），请重新选择" };
  }

  // Fall-back overlap: reject an ambiguous wall time instead of silently choosing one offset.
  const laterProbe = new Date(instant.getTime() + 2 * 60 * 60 * 1000);
  const secondOffset = zonedWallAsUtc(laterProbe, timeZone) - laterProbe.getTime();
  if (secondOffset !== firstOffset) {
    const alternative = new Date(wallMs - secondOffset);
    if (zonedWallAsUtc(alternative, timeZone) === wallMs && alternative.getTime() !== instant.getTime()) {
      return { ok: false, code: "AMBIGUOUS_DEADLINE", error: "该截止时间在所选时区存在夏令时重复时刻，请明确选择其他时间或时区" };
    }
  }

  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime()) || instant.getTime() <= now.getTime()) {
    return { ok: false, code: "DEADLINE_IN_PAST", error: "报价截止时间必须晚于服务器当前时间" };
  }

  const pad = (n: number) => String(n).padStart(2, "0");
  const normalizedLocal = `${y}-${pad(mo)}-${pad(d)}T${pad(hh)}:${pad(mi)}${match[6] ? `:${pad(ss)}` : ""}`;
  return { ok: true, expiresAt: instant, timeZone, localValue: normalizedLocal };
}

export function rfqDeadlineProvenance(rfq: RfqDeadlineFields | null | undefined): DeadlineProvenance {
  if (!rfq?.expiresAt) return null;
  const expiresAt = rfq.expiresAt instanceof Date ? rfq.expiresAt : new Date(rfq.expiresAt);
  if (!Number.isFinite(expiresAt.getTime())) return "UNKNOWN_LEGACY";

  const complete =
    rfq.deadlineSource === RFQ_DEADLINE_SOURCE &&
    typeof rfq.deadlineTimeZone === "string" && isValidIanaTimeZone(rfq.deadlineTimeZone) &&
    typeof rfq.deadlineLocalValue === "string" && LOCAL_DEADLINE_RE.test(rfq.deadlineLocalValue) &&
    rfq.deadlineRecordedAt != null &&
    Number.isFinite(new Date(rfq.deadlineRecordedAt).getTime());
  if (!complete) return "UNKNOWN_LEGACY";

  // The stored instant must reproduce the recorded wall time in the declared zone.
  if (zonedWallAsUtc(expiresAt, rfq.deadlineTimeZone!) !== Date.parse(`${rfq.deadlineLocalValue}Z`)) {
    return "UNKNOWN_LEGACY";
  }
  return "EXPLICIT_UTC_CONVENTION";
}

export function evaluateRfqQuoteDeadline(
  rfq: RfqDeadlineFields | null | undefined,
  lockedNow: Date
): { ok: true; code: "ALLOW_NULL_BY_STATE" | "ALLOW_BEFORE_DEADLINE" } |
   { ok: false; code: "DENY_AMBIGUOUS_TIMEZONE" | "DENY_AT_OR_AFTER_DEADLINE" | "DENY_INVALID_DEADLINE_CLOCK" } {
  if (!rfq?.expiresAt) return { ok: true, code: "ALLOW_NULL_BY_STATE" };
  const expiresAt = rfq.expiresAt instanceof Date ? rfq.expiresAt : new Date(rfq.expiresAt);
  const provenance = rfqDeadlineProvenance(rfq);
  if (provenance !== "EXPLICIT_UTC_CONVENTION") {
    console.warn("QUOTE_DEADLINE_AMBIGUOUS_PROVENANCE");
    return { ok: false, code: "DENY_AMBIGUOUS_TIMEZONE" };
  }
  if (!Number.isFinite(lockedNow.getTime())) return { ok: false, code: "DENY_INVALID_DEADLINE_CLOCK" };
  return lockedNow.getTime() < expiresAt.getTime()
    ? { ok: true, code: "ALLOW_BEFORE_DEADLINE" }
    : { ok: false, code: "DENY_AT_OR_AFTER_DEADLINE" };
}

export function formatRfqDeadline(rfq: RfqDeadlineFields | null | undefined): string {
  if (!rfq?.expiresAt) return "无时间限制";
  const date = rfq.expiresAt instanceof Date ? rfq.expiresAt : new Date(rfq.expiresAt);
  if (!Number.isFinite(date.getTime())) return "时间无效";
  const provenance = rfqDeadlineProvenance(rfq);
  if (provenance === "EXPLICIT_UTC_CONVENTION" && rfq.deadlineTimeZone) {
    const text = new Intl.DateTimeFormat("zh-CN", {
      timeZone: rfq.deadlineTimeZone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(date);
    return `${text}（${rfq.deadlineTimeZone}）`;
  }
  const text = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
  return `${text}（Asia/Shanghai 展示；历史时间来源/时区未核实）`;
}
