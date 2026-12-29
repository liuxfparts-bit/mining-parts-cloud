import crypto from "crypto";
import { CURRENCY_ERROR, DEFAULT_QUOTE_CURRENCY, isQuoteCurrency, normalizeQuoteCurrency } from "@/lib/quote-currency";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { bulkActor, newBatchToken, num, str, validateRowCount } from "@/lib/bulk-import";
import { canSupplierOperateRfq } from "@/lib/rfq-operating";
import { markSupplierInvitationsQuoted } from "@/lib/rfq-invitation";
import { evaluateSupplierQuoteQualification, QuoteQualificationError, BatchConcurrentConfirmError } from "@/lib/quote-qualification";
import { resolveQuoteAccess, lockQuoteActor, recheckQuoteItems, QuoteWriteConflict, quoteLockTimeout,
  canonical, checkResubmission, resubmissionResult, bindOrdinaryQuote, assertOrdinaryQuoteBinding, OrdinaryQuoteBinding } from "@/lib/quote-write";
import { summarizeQuoteAmounts, singleQuoteCurrency } from "@/lib/quote-amounts";

export const dynamic = "force-dynamic";

/* ==== 新版中文模板 + 字段映射导入（隔离验证版 / 部分报价收口） ==== */
const VISIBLE_HEADERS = [
  "序号", "件号", "配件名称", "询价数量", "单位",
  "报价单价", "币种", "交货期", "供货类型", "报价有效期至", "报价备注",
];
const SYS_HEADERS = ["_sys_rfq_id", "_sys_rfq_item_id"];
const ALL_HEADERS = VISIBLE_HEADERS.concat(SYS_HEADERS);

// C 项：报价有效期列（J 列，索引 9）单元格批注文案。SheetJS CE 0.18.5 单元格级 c 属性可可靠写入/导出/重读。
// 作者名用 ASCII：SheetJS 0.18.5 以 latin1 编码批注 author，中文会乱码；可见标题放入正文首行。
const VALID_UNTIL_COMMENT_AUTHOR = "KPY";
const VALID_UNTIL_COMMENT_BODY = [
  "报价有效期至（选填）",
  "支持以下日期格式：",
  "20261227",
  "2026-12-27",
  "2026/12/27",
  "Excel 标准日期",
  "",
  "整份报价只需在任意一条已报价明细中填写一次有效期。",
  "留空表示未声明有效期。",
  "填写多个日期时，日期必须一致。",
].join("\n");

const NATURE_TO_LABEL: Record<string, string> = {
  ORIGINAL: "原厂来源", AFTERMARKET: "非原厂替代件", UNCONFIRMED: "来源待确认",
};
const LABEL_TO_NATURE: Record<string, string> = Object.fromEntries(
  Object.entries(NATURE_TO_LABEL).map(([k, v]) => [v, k])
);
const LEGACY_NATURE: Record<string, string> = {
  ORIGINAL: "ORIGINAL", GENUINE: "ORIGINAL", OEM: "ORIGINAL",
  AFTERMARKET: "AFTERMARKET", AM: "AFTERMARKET", UNCONFIRMED: "UNCONFIRMED",
};

const FIELD_ALIASES: Record<string, string[]> = {
  seq: ["序号", "seq"],
  partNumber: ["件号", "part_number", "partNumber", "partNumberStr"],
  productName: ["配件名称", "product_name", "productName"],
  quantity: ["询价数量", "quantity", "qty"],
  unit: ["单位", "unit"],
  unitPrice: ["报价单价", "unit_price", "unitPrice"],
  currency: ["币种", "currency"],
  leadTime: ["交货期", "lead_time", "leadTime"],
  quality: ["供货类型", "quality"],
  validUntil: ["报价有效期至", "valid_until", "validUntil"],
  remarks: ["报价备注", "remarks"],
  sysRfqId: ["_sys_rfq_id", "rfq_id", "rfqId"],
  sysRfqItemId: ["_sys_rfq_item_id", "rfq_item_id", "rfqItemId"],
};

function aliasToField(header: string): string | null {
  const h = String(header ?? "").trim();
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    if (aliases.includes(h)) return field;
  }
  return null;
}

type VuKind = "date" | "number" | "text" | "iso" | "empty";
type MappedRow = {
  sourceRow: number; seq: string; partNumber: string; productName: string;
  quantity: unknown; unit: string; unitPrice: number; unitPriceRaw: string; currency: string;
  leadTime: string; quality: string; qualityRaw: string; validUntil: string;
  remarks: string; rfqId: number; rfqItemId: number; isLegacy: boolean;
  validUntilRaw: unknown; validUntilDisplay: string;
  validUntilKind: VuKind; validUntilISO: string | null; validUntilYMD: string;
  validUntilExact: boolean; validUntilReason: string; validUntilDiag: string;
};

function mapRowsFromSheet(ws: any): { rows: MappedRow[]; warnings: string[] } {
  const XLSX = require("xlsx");
  const raw = XLSX.utils.sheet_to_json(ws, { defval: "", header: 1 }) as unknown[][];
  if (!raw.length) return { rows: [], warnings: ["EMPTY"] };
  const headers = (raw[0] || []).map(String);
  // 旧英文模板：表头为 rfq_id / rfq_item_id / unit_price 等英文别名。
  // 新版中文模板：表头为 序号/件号/... 及 _sys_ 隐藏列。
  const isLegacy = headers.some((h) => ["rfq_id", "rfq_item_id", "unit_price"].includes(String(h).trim()));
  const mapping: Record<string, number> = {};
  const warnings: string[] = [];
  headers.forEach((h, i) => {
    const f = aliasToField(h);
    if (f && mapping[f] == null) mapping[f] = i;
    else if (!f) warnings.push("UNKNOWN_HEADER:" + h);
  });
  for (const f of ["unitPrice", "sysRfqId", "sysRfqItemId"]) {
    if (mapping[f] == null) warnings.push("MISSING_FIELD:" + f);
  }
  const origin = XLSX.utils.decode_range(ws["!ref"]).s;
  const rows = raw.slice(1).map((r, idx) => {
    const get = (f: string) => (mapping[f] == null ? "" : r[mapping[f]]);
    // SheetJS maps error cells to defval. Never treat a spreadsheet error as an empty currency.
    const currencyCell = mapping.currency == null ? undefined : ws[XLSX.utils.encode_cell({
      r: origin.r + idx + 1, c: origin.c + mapping.currency,
    })];
    const currency = currencyCell?.t === "e" || (currencyCell?.f && currencyCell.v == null)
      ? null : normalizeQuoteCurrency(get("currency"));
    const qualityRaw = String(get("quality") ?? "").trim();
    const quality = LABEL_TO_NATURE[qualityRaw] || LEGACY_NATURE[qualityRaw.toUpperCase()] || qualityRaw.toUpperCase();
    const vuRaw = get("validUntil");
    const vu = parseValidUntilStrict(vuRaw);
    return {
      sourceRow: idx + 2,
      seq: String(get("seq") ?? ""),
      partNumber: String(get("partNumber") ?? "").trim(),
      productName: String(get("productName") ?? "").trim(),
      quantity: get("quantity"),
      unit: String(get("unit") ?? "").trim(),
      unitPrice: num(get("unitPrice"), 0),
      unitPriceRaw: String(get("unitPrice") ?? "").trim(),
      currency: currency ?? "",
      leadTime: String(get("leadTime") ?? "").trim(),
      quality, qualityRaw,
      validUntil: String(vuRaw ?? "").trim(),
      validUntilRaw: vuRaw,   // 保留原始对象：真 Excel 日期单元格为 Date，普通值为数字/文本
      validUntilDisplay: vu.ok ? vu.ymd : "",
      validUntilKind: vu.kind,
      validUntilISO: vu.ok ? vu.iso : null,
      validUntilYMD: vu.ok ? vu.ymd : "",
      validUntilExact: vu.ok ? vu.exact : false,
      validUntilReason: vu.ok ? "" : vu.reason,
      validUntilDiag: vu.ok ? "" : vu.diag,
      remarks: String(get("remarks") ?? "").trim(),
      rfqId: num(get("sysRfqId"), 0),
      rfqItemId: num(get("sysRfqItemId"), 0),
      isLegacy,
    };
  });
  return { rows, warnings };
}

/* ---- 报价有效期：严格解析 + 整单统一汇总（预览与写入共用同一规则） ----
 * 输入类型：
 *  - 数值/文本 20261227；2026-12-27；2026/12/27
 *  - 真 Excel 日期单元格：XLSX.read({cellDates:true}) 解析为 Date；按"日历日"价语义，到期取当天 23:59:59.999Z
 *  - 用户手填合法 ISO 日期时间：完整匹配并保留原始时刻与时区语义（不得被改写为当天结束）
 *  - 空白：整单未声明
 * 严格性：严格年月日/闰年、分隔符一致、ISO 完整匹配、时分秒/时区合法；拒绝残缺、截断、进位、混合分隔符。
 * 区分：Excel 日期对象序列化后的 ISO 字符串（kind=date，无精确时刻语义）与用户手填精确 ISO（kind=iso，exact=true）。
 * 预览批次 payload 保留 kind/iso/ymd/exact，确认提交据此恢复原始语义，不依赖 valid[0]。
 */
const VALID_UNTIL_EXAMPLE = "2026-12-27";

function strictYMD(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1900 || y > 2999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const ymdStr = (y: number, m: number, d: number) => `${y}-${pad2(m)}-${pad2(d)}`;

type VuParsed = {
  ok: true;
  kind: VuKind;
  exact: boolean;      // 是否用户手填精确 ISO 时刻（true=保留时刻；false=当天结束）
  ymd: string;         // 规范化日历日 YYYY-MM-DD（用于冲突"同一天"判定与显示）
  iso: string | null;  // 可被 new Date() 还原的到期 ISO；null=未声明
  reason: string;      // 中文可读原因（正常为空）
  diag: string;        // 诊断码（技术核查用）
};
type VuBad = { ok: false; kind: VuKind; exact: false; ymd: ""; iso: null; reason: string; diag: string };

// 真 Excel 日期单元格：以"日历日"为准。cellDates:true 下 SheetJS 按工作簿日期系统换算为 UTC 午夜 Date。
function excelDateToYMD(v: Date): { y: number; m: number; d: number } | null {
  if (Number.isNaN(v.getTime())) return null;
  return { y: v.getUTCFullYear(), m: v.getUTCMonth() + 1, d: v.getUTCDate() };
}

// 严格 ISO 日期时间：完整匹配 YYYY-MM-DDTHH:mm:ss[.sss](Z|±HH:mm)，校验时分秒与时区数值。
// 返回 { y,m,d, iso }；iso 保留原始时刻（相对偏移换算为 UTC 等价瞬时），exact=true。
function parseIsoDateTime(s: string): { y: number; m: number; d: number; iso: string } | null {
  const re = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;
  const mm = re.exec(s);
  if (!mm) return null;
  const y = +mm[1], mo = +mm[2], d = +mm[3];
  const hh = +mm[4], mi = +mm[5], ss = +mm[6];
  const frac = mm[7] || "";
  const tz = mm[8];
  if (!strictYMD(y, mo, d)) return null;
  if (hh < 0 || hh > 23 || mi < 0 || mi > 59 || ss < 0 || ss > 59) return null;
  if (tz !== "Z") {
    const tzm = /^([+-])(\d{2}):(\d{2})$/.exec(tz);
    if (!tzm) return null;
    const tzh = +tzm[2], tzm2 = +tzm[3];
    if (tzh > 23 || tzm2 > 59) return null;
  }
  const dObj = new Date(s);
  if (Number.isNaN(dObj.getTime())) return null;
  const ms = frac ? frac.padEnd(3, "0") : "000";
  // 以 UTC 等价瞬时保留原始时刻语义；消费者 new Date(iso) 可还原同一瞬时。
  const iso = `${ymdStr(y, mo, d)}T${pad2(hh)}:${pad2(mi)}:${pad2(ss)}.${ms}Z`;
  // 校验换算一致性：若浏览器/运行环境对偏移解析不同，以 Date 解析结果为准回写。
  const isoFinal = new Date(dObj.getTime()).toISOString();
  return { y, m: mo, d, iso: isoFinal.length >= 24 ? isoFinal : iso };
}

function parseValidUntilStrict(raw: unknown): VuParsed | VuBad {
  const bad = (kind: VuKind, reason: string, diag: string): VuBad =>
    ({ ok: false, kind, exact: false, ymd: "", iso: null, reason, diag });

  // 1) 真 Excel 日期单元格（Date 对象）：按日历日，到期当天 23:59:59.999Z
  if (raw instanceof Date) {
    const p = excelDateToYMD(raw);
    if (!p || !strictYMD(p.y, p.m, p.d)) return bad("date", "该日期不存在", "EXCEL_DATE_INVALID");
    return { ok: true, kind: "date", exact: false, ymd: ymdStr(p.y, p.m, p.d), iso: `${ymdStr(p.y, p.m, p.d)}T23:59:59.999Z`, reason: "", diag: "" };
  }

  const s = String(raw ?? "").trim();
  if (!s) return { ok: true, kind: "empty", exact: false, ymd: "", iso: null, reason: "", diag: "" };

  // 2) 用户手填 ISO 日期时间（含 T）：必须完整匹配，保留原始时刻
  if (s.includes("T") || s.includes("t")) {
    const iso = parseIsoDateTime(s);
    if (!iso) return bad("iso", "ISO 日期时间格式不完整或含非法时间/时区", "ISO_INVALID");
    return { ok: true, kind: "iso", exact: true, ymd: ymdStr(iso.y, iso.m, iso.d), iso: iso.iso, reason: "", diag: "" };
  }

  // 3) 8 位紧凑 20261227（数值或文本）
  let mm = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (mm) {
    const y = +mm[1], mo = +mm[2], d = +mm[3];
    if (!strictYMD(y, mo, d)) return bad("number", "该日期不存在", "YMD_INVALID");
    return { ok: true, kind: "number", exact: false, ymd: ymdStr(y, mo, d), iso: `${ymdStr(y, mo, d)}T23:59:59.999Z`, reason: "", diag: "" };
  }

  // 4) 分隔符日期：分隔符必须一致（- 与 - 或 / 与 /），拒绝 2026-12/27 混合
  mm = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (!mm) mm = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(s);
  if (mm) {
    const y = +mm[1], mo = +mm[2], d = +mm[3];
    if (!strictYMD(y, mo, d)) return bad("text", "该日期不存在", "YMD_INVALID");
    return { ok: true, kind: "text", exact: false, ymd: ymdStr(y, mo, d), iso: `${ymdStr(y, mo, d)}T23:59:59.999Z`, reason: "", diag: "" };
  }

  // 5) 混合分隔符或其他残缺形式：明确拒绝，禁止截取
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(s)) return bad("text", "日期分隔符不一致", "MIXED_SEPARATOR");
  return bad("text", "日期格式无法识别", "UNPARSEABLE");
}

// 兼容旧签名：确认提交/写入处若仍调用，返回 Date（精确 ISO 用其原始瞬时；其余为当天结束）
function parseValidUntil(raw: unknown): Date | null {
  const r = parseValidUntilStrict(raw);
  if (!r.ok || !r.iso) return null;
  const d = new Date(r.iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/* ---- 整单有效期统一汇总（A 项 + REVIEW-FIX 审阅项一/二）----
 * 输入：已通过行级校验的"已报价行"（status=QUOTED 且 errors=0）。
 * 规则：全部留空 => null；任意一条填写 => 取该值；多条"实际到期时刻相同" => 允许；
 *       出现两个及以上不同到期时刻 => 冲突。
 * 判定键 = 规范化后的实际到期瞬时（new Date(iso).getTime()），不再用 DAY:/ISO: 前缀区分：
 *   普通日期 20261227 -> iso=当天 23:59:59.999Z；精确 ISO 2026-12-27T23:59:59.999Z -> 同一瞬时 => 合并。
 *   2026-12-27T00:30:00+08:00 与 2026-12-26T16:30:00Z -> 同一瞬时 => 合并。
 * 确定性显示（与行序无关）：组内存在精确 ISO => 统一 UTC ISO（标注时区、保留真实时刻，如 2026-12-26T16:30:00Z）；
 *   否则全为普通日历日期 => 保持该日历日 YYYY-MM-DD。
 * 冲突提示保留每行的原始输入与来源行号，按到期瞬时排序，输出确定。
 */
type VuResolved =
  | { status: "EMPTY"; iso: null; ymd: ""; conflict: null }
  | { status: "OK"; iso: string; ymd: string; conflict: null }
  | { status: "CONFLICT"; iso: null; ymd: ""; conflict: string };

// 精确 ISO / 组内含精确时刻时的确定性显示：UTC、明确 Z 时区、保留真实到期时刻（毫秒为 0 时省略）。
function formatUtcForDisplay(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  const base = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  const ms = d.getUTCMilliseconds();
  return ms ? `${base}.${String(ms).padStart(3, "0")}Z` : `${base}Z`;
}

function resolveQuoteValidUntil(validRows: any[]): VuResolved {
  type Seen = {
    instantMs: number;      // 规范化到期瞬时（判定键）
    iso: string;            // 写入用规范 UTC ISO
    dayYmd: string;         // 普通日历日（无精确 ISO 时显示）
    hasExact: boolean;      // 组内是否存在精确 ISO 输入
    rows: number[];         // 来源行号（保留）
    originals: string[];    // 原始输入（保留）
  };
  const seen: Seen[] = [];
  for (const p of validRows) {
    // 回退：旧批次 payload 无新字段时，从原始输入重新解析，保证新建/修改/确认规则一致
    let iso = p.validUntilISO as string | null | undefined;
    let exact = !!p.validUntilExact;
    let ymd = (p.validUntilYMD as string) || "";
    if (iso === undefined) {
      const fb = parseValidUntilStrict(p.validUntilRaw ?? p.validUntil);
      if (!fb.ok || !fb.iso) continue;
      iso = fb.iso; exact = fb.exact; ymd = fb.ymd;
    }
    if (!iso) continue; // 留空不参与汇总
    const instantMs = new Date(iso).getTime();
    if (!Number.isFinite(instantMs)) continue;
    if (!ymd) ymd = iso.slice(0, 10);
    const rawVal = p.validUntilRaw ?? p.validUntil;
    const rawShown = rawVal instanceof Date ? rawVal.toISOString() : String(rawVal ?? "").trim();
    const hit = seen.find((x) => x.instantMs === instantMs);
    if (hit) {
      hit.rows.push(p.sourceRow);
      hit.originals.push(rawShown);
      if (exact) hit.hasExact = true;
    } else {
      seen.push({ instantMs, iso: new Date(instantMs).toISOString(), dayYmd: ymd, hasExact: exact, rows: [p.sourceRow], originals: [rawShown] });
    }
  }
  if (seen.length === 0) return { status: "EMPTY", iso: null, ymd: "", conflict: null };
  if (seen.length === 1) {
    const g = seen[0];
    // 确定性显示：与行序无关；含精确 ISO 用统一 UTC ISO，否则用普通日历日
    const display = g.hasExact ? formatUtcForDisplay(g.iso) : g.dayYmd;
    return { status: "OK", iso: g.iso, ymd: display, conflict: null };
  }
  const parts = [...seen].sort((a, b) => a.instantMs - b.instantMs).map((g) => {
    const vals = g.originals.map((o) => `「${o}」`).join("、");
    return `Excel 第 ${g.rows.join("、")} 行填写了 ${vals}（到期 ${formatUtcForDisplay(g.iso)}）`;
  }).join("；");
  return { status: "CONFLICT", iso: null, ymd: "", conflict: `同一份报价只能设置一个有效期。${parts}。请统一日期后重新上传。` };
}

// 部分报价：判断该行是否填写了"报价内容"（相对于模板预填值的增量）。
// 不计入报价内容的预填值：
//   - 默认币种 CNY（两版模板均预填）
//   - 件号/数量（两版模板均预填）
// 旧英文模板额外预填，单独出现时不计入：
//   - 供货类型 AFTERMARKET（旧模板每行预填）
//   - 原始件号备注 "RFQItem#<id> 件号 <partNumber>"（旧模板每行预填）
// 供应商实际新增/修改的内容（交货期、有效期、非默认供货类型、非原始备注、非默认币种）仍计入。
const LEGACY_REMARKS_RE = /^RFQItem#\d+\s+件号\s+\S+$/;
function hasQuoteContent(p: any): boolean {
  const leadTime = String(p.leadTime ?? "").trim();
  if (leadTime) return true;
  const validUntil = String(p.validUntil ?? "").trim();
  if (validUntil) return true;
  const curr = String(p.currency ?? "").trim().toUpperCase();
  if (curr && curr !== DEFAULT_QUOTE_CURRENCY) return true;

  const qualityRaw = String(p.qualityRaw ?? "").trim();
  const remarks = String(p.remarks ?? "").trim();
  if (p.isLegacy) {
    // 旧模板：预填 AFTERMARKET 与原始件号备注视为未填；改动过才算报价内容。
    if (qualityRaw && qualityRaw.toUpperCase() !== "AFTERMARKET") return true;
    if (remarks && !LEGACY_REMARKS_RE.test(remarks)) return true;
    return false;
  }
  // 新版中文模板：供货类型/备注默认留空，任何非空即为供应商填写。
  if (qualityRaw) return true;
  if (remarks) return true;
  return false;
}

export async function GET(req: NextRequest) {
  const actor = await bulkActor();
  if (!actor || actor.role !== "SUPPLIER" || !actor.supplierId) {
    return NextResponse.json({ error: "需要供应商登录" }, { status: 401 });
  }
  const rfqId = Number(req.nextUrl.searchParams.get("rfqId") || 0);
  if (!Number.isSafeInteger(rfqId) || rfqId <= 0) {
    return NextResponse.json({ error: "缺少有效询价 ID" }, { status: 400 });
  }
  const rfq = await prisma.rFQ.findUnique({ where: { id: rfqId }, include: { items: { orderBy: { seq: "asc" } } } });
  if (!rfq || !canSupplierOperateRfq(rfq as any, actor.supplierId)) {
    return NextResponse.json({ error: "无权访问该询价" }, { status: 403 });
  }
  const XLSX = await import("xlsx");
  const rows = rfq.items.map((it) => [
    it.seq, it.partNumberStr || "", it.productName || "", it.quantity, it.unit || "pcs",
    "", DEFAULT_QUOTE_CURRENCY, "", "", "", "", // 单价/币种/交货期/供货类型/有效期/备注：供货类型默认留空
    rfq.id, it.id,
  ]);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([ALL_HEADERS, ...rows]);
  ws["!cols"] = [
    { wch: 6 }, { wch: 22 }, { wch: 28 }, { wch: 10 }, { wch: 8 },
    { wch: 12 }, { wch: 9 }, { wch: 14 }, { wch: 16 }, { wch: 16 }, { wch: 30 },
    { hidden: true, wch: 12 }, { hidden: true, wch: 14 },
  ];
  // C 项：有效期列（J，索引 9）表头与数据单元格加批注，供应商在首表填写时直接可见。
  // 仅加 c 属性；不改列名/列映射/数据起始行/隐藏系统列，导入只读首个 sheet 不受影响。
  const vuCol = 9; // J 列
  const vuHeaderAddr = XLSX.utils.encode_cell({ r: 0, c: vuCol });
  if (ws[vuHeaderAddr]) ws[vuHeaderAddr].c = [{ a: VALID_UNTIL_COMMENT_AUTHOR, t: VALID_UNTIL_COMMENT_BODY }];
  for (let r = 1; r <= rows.length; r++) {
    const addr = XLSX.utils.encode_cell({ r, c: vuCol });
    if (ws[addr]) ws[addr].c = [{ a: VALID_UNTIL_COMMENT_AUTHOR, t: VALID_UNTIL_COMMENT_BODY }];
  }
  XLSX.utils.book_append_sheet(wb, ws, "报价导入模板");
  // 填写示例（独立 sheet，不改列名/系统标识/数据行；导入只读首个 sheet，兼容旧模板）
  const note = XLSX.utils.aoa_to_sheet([
    ["报价有效期至 · 填写说明"],
    ["示例", VALID_UNTIL_EXAMPLE],
    ["接受格式", "20261227（数值或文本）、2026-12-27、2026/12/27、Excel 日期单元格"],
    ["留空", "选填，可留空"],
    ["提示", "按日历日校验；如 2026-02-30 无效，2028-02-29 有效"],
  ]);
  note["!cols"] = [{ wch: 14 }, { wch: 60 }];
  XLSX.utils.book_append_sheet(wb, note, "填写说明");
  const buf = Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  return new NextResponse(buf, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="R04-quote-template-RFQ-${rfqId}-CN.xlsx"`,
    },
  });
}

export async function POST(req: Request) {
  // RFQ35-QUOTE-QUALIFICATION-01：批量报价写入口复用普通报价的 BUSINESS 写授权门禁，
  // 使 REJECTED / DISABLED 供应商在两入口得到相同拒绝原因；保留 bulkActor 的 actor 结构用于批次绑定。
  const access = await resolveQuoteAccess();
  if (!access.ok) {
    return NextResponse.json({ error: access.message, code: access.code }, { status: access.status });
  }
  const actor = { id: access.userId, role: "SUPPLIER", supplierId: access.supplierId, buyerCompanyId: null };
  const fd = await req.formData();
  const mode = String(fd.get("mode") || "preview");
  const file = fd.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "缺少 Excel 文件" }, { status: 400 });
  const XLSX = await import("xlsx");
  const fileBuf = Buffer.from(await file.arrayBuffer());
  // REVIEW-FIX 审阅项三：文件内容摘要，用于 confirm 绑定"同一份文件"。
  const fileSha256 = crypto.createHash("sha256").update(fileBuf).digest("hex");
  const wb = XLSX.read(fileBuf, { type: "buffer", cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const mapped = mapRowsFromSheet(ws);
  const rows = mapped.rows;
  const countError = validateRowCount(rows);
  if (countError) return NextResponse.json({ error: countError }, { status: 400 });

  const prepared = rows.map((r) => ({
    sourceRow: r.sourceRow,
    seq: r.seq, partNumber: r.partNumber, productName: r.productName,
    quantity: r.quantity, unit: r.unit,
    rfqId: r.rfqId, rfqItemId: r.rfqItemId,
    unitPrice: r.unitPrice,
    unitPriceRaw: r.unitPriceRaw,
    currency: r.currency,
    validUntil: r.validUntilDisplay || r.validUntil,   // 预览/回读统一显示 2026-12-27
    validUntilRaw: r.validUntilRaw,                    // 原始输入用于写入解析
    validUntilKind: r.validUntilKind,                  // 输入类型，供确认阶段恢复语义
    validUntilISO: r.validUntilISO,                    // 标准化到期 ISO（普通日期=当天结束；精确 ISO=原始时刻）
    validUntilYMD: r.validUntilYMD,                    // 规范化日历日
    validUntilExact: r.validUntilExact,                // 是否用户手填精确时刻
    validUntilReason: r.validUntilReason,              // 中文可读错误原因
    validUntilDiag: r.validUntilDiag,                  // 诊断码
    leadTime: r.leadTime || null,
    quality: r.quality || "AFTERMARKET",
    qualityRaw: r.qualityRaw,
    remarks: r.remarks || null,
    isLegacy: r.isLegacy,
    status: "UNQUOTED" as string,
    result: "未报价" as string,
    errors: [] as string[],
  }));

  const rfqIds = Array.from(new Set(prepared.map((p) => p.rfqId)));
  if (rfqIds.length !== 1 || rfqIds[0] <= 0) {
    return NextResponse.json({ error: "一次只能对一个询价提交报价，且 rfq_id 必须有效" }, { status: 400 });
  }
  const rfqId = rfqIds[0];
  const rfq = await prisma.rFQ.findUnique({ where: { id: rfqId }, include: { items: { select: { id: true, quantity: true, seq: true, partNumberStr: true, productName: true, unit: true } } } });
  // RFQ35-QUOTE-QUALIFICATION-01：预览阶段执行与普通报价统一的服务端资格判断。
  // 公开询价不符合 G1-plus 时，返回与普通入口一致的企业认证提示（code/reasons）。
  const qualification = await evaluateSupplierQuoteQualification({ supplierId: actor.supplierId!, rfq });
  if (!qualification.ok) {
    return NextResponse.json(
      { error: qualification.error, code: qualification.code, reasons: qualification.reasons },
      { status: qualification.status }
    );
  }
  const itemMap = new Map(rfq!.items.map((x) => [x.id, x]));
  const seen = new Set<number>();
  for (const p of prepared) {
    const structural: string[] = [];
    if (!itemMap.has(p.rfqItemId)) structural.push("原询价行(rfq_item_id)不属于该询价");
    if (seen.has(p.rfqItemId)) structural.push("同一原询价行重复");
    seen.add(p.rfqItemId);
    if (!isQuoteCurrency(p.currency)) structural.push("Excel第" + p.sourceRow + "行，" + CURRENCY_ERROR);
    const pp = p as any;
    const vuRaw = String(pp.validUntilRaw ?? "").trim();
    if (vuRaw && !pp.validUntilISO) {
      const shown = pp.validUntilRaw instanceof Date ? String(pp.validUntilRaw.toISOString()).slice(0, 24) : vuRaw;
      structural.push(
        `Excel第${p.sourceRow}行，报价有效期至填写错误。原值：${shown}。${pp.validUntilReason || "日期无效"}，请填写有效日期，例如 20261227 或 2026-12-27。`
      );
    }

    const raw = String(p.unitPriceRaw ?? "").trim();
    if (structural.length) {
      p.errors.push(...structural);
      p.status = "ERROR"; p.result = "填写错误";
    } else if (raw === "") {
      if (hasQuoteContent(p)) {
        // 保留其输入，仅指出遗漏单价
        p.errors.push("已填写交货期/供货类型/有效期/备注等报价内容，但遗漏报价单价（原输入已保留）");
        p.status = "ERROR"; p.result = "填写错误";
      } else {
        // 模板预填的件号/数量/默认币种 CNY 不算报价内容 → 未报价
        p.status = "UNQUOTED"; p.result = "未报价";
      }
    } else {
      const val = num(raw, NaN);
      if (!Number.isFinite(val) || val <= 0) {
        p.errors.push(`单价格式错误：原值「${raw}」非有效正数（原输入已保留）`);
        p.status = "ERROR"; p.result = "填写错误";
      } else {
        p.unitPrice = val;
        p.status = "QUOTED"; p.result = "已报价";
      }
    }
  }
  const summary = {
    input: rows.length,
    quoted: prepared.filter((p) => p.status === "QUOTED").length,
    unquoted: prepared.filter((p) => p.status === "UNQUOTED").length,
    error: prepared.filter((p) => p.status === "ERROR").length,
    rfqId,
  };
  // 整单有效期汇总（A 项）：基于已报价且无错误的行；结果用于预览显示，确认时再基于已保存批次独立复核。
  const validForVu = prepared.filter((p) => p.status === "QUOTED" && p.errors.length === 0);
  const vuResolved = resolveQuoteValidUntil(validForVu);
  const quoteValidUntil = vuResolved.status === "OK" ? vuResolved.ymd : (vuResolved.status === "EMPTY" ? "未声明" : "");
  const quoteValidUntilScope = vuResolved.status === "CONFLICT" ? "" : "本次整份报价";
  const requestTarget = { intent: fd.get("intent"), expectedQuoteId: fd.get("expectedQuoteId"),
    expectedVersion: fd.get("expectedVersion"), requestId: fd.get("requestId") };
  if (fd.has("rfqId") && Number(fd.get("rfqId")) !== rfqId)
    return NextResponse.json({ error: "文件与当前询价不一致，请重新预览" }, { status: 409 });
  if (mode === "preview") {
    const token = newBatchToken("QUOTE");
    try {
      await prisma.$transaction(async tx => {
        const locked = await lockQuoteActor(tx, rfqId, access);
        const target = await tx.quote.findFirst({ where: { rfqId, supplierId: actor.supplierId! }, orderBy: { versionNo: "desc" } });
        const quoteBinding = bindOrdinaryQuote(target, requestTarget);
        if (quoteBinding.intent === "RESUBMIT") await checkResubmission(tx, locked, target, quoteBinding);
        const snapshot = (await tx.rFQ.findUnique({ where: { id: rfqId }, select: { items: { orderBy: { id: "asc" },
          select: { id: true, quantity: true, seq: true, partNumberStr: true, productName: true, unit: true } } } }))!.items;
        if (canonical(snapshot) !== canonical([...rfq!.items].sort((a,b) => a.id-b.id)))
          throw new QuoteWriteConflict("RFQ_ITEMS_CHANGED", "询价明细已变化，请重新预览");
        await tx.bulkImportBatch.create({
          data: {
            token, kind: "QUOTE", actorId: actor.id, scopeId: actor.supplierId,
            summary: summary as never,
            // REVIEW-FIX 审阅项三：绑定预览批次到文件摘要 + RFQ + 供应商 + 操作人。
            payload: {
              rows: prepared, warnings: mapped.warnings, quoteValidUntil, vuResolved,
              fileSha256, rfqId, supplierId: actor.supplierId, actorId: actor.id,
              quoteBinding, snapshot, contractVersion: 2, quoteBindingVersion: quoteBinding.intent === "RESUBMIT" ? 2 : 1,
            } as never,
          },
        });
      });
    } catch (e) {
      const conflict = e instanceof QuoteWriteConflict ? e : quoteLockTimeout(e);
      if (conflict) {
        return NextResponse.json({ error: conflict.message, code: conflict.code }, { status: conflict.httpStatus });
      }
      if (e instanceof QuoteQualificationError) {
        return NextResponse.json({ error: e.message, code: e.code, reasons: e.reasons }, { status: e.httpStatus });
      }
      throw e;
    }
    return NextResponse.json({
      mode, token, summary, warnings: mapped.warnings, rows: prepared,
      quoteValidUntil, quoteValidUntilScope, fileSha256,
      conflict: vuResolved.status === "CONFLICT" ? vuResolved.conflict : null,
    });
  }
  if (mode === "confirm") {
    const token = String(fd.get("token") || "");
    const batch = await prisma.bulkImportBatch.findUnique({ where: { token } });
    if (!batch || batch.kind !== "QUOTE" || batch.actorId !== actor.id) {
      return NextResponse.json({ error: "预览批次不匹配，请重新预览" }, { status: 409 });
    }
    const payload = batch.payload as {
      rows: typeof prepared; quoteValidUntil?: string; vuResolved?: VuResolved;
      snapshot?: unknown; contractVersion?: number; quoteBinding?: OrdinaryQuoteBinding; quoteBindingVersion?: number;
      fileSha256?: string; rfqId?: number; supplierId?: number | null; actorId?: number;
    };
    // FINAL-CLOSE 问题二：确认必须绑定"已预览的同一份文件 + 同一询价 + 同一供应商 + 同一操作人"。
    // 旧版批次 payload 无 fileSha256 等绑定信息时，缺项即拒绝要求重新预览，不再静默跳过校验。
    // 全部校验在 claim 批次、删除原报价明细、创建/更新报价之前完成；失败不改变任何既有数据。
    const REVIEW_REPREVIEW = "报价文件或预览版本已发生变化，请重新预览后再确认提交。";
    const binding = payload &&
      typeof payload.fileSha256 === "string" && /^[0-9a-f]{64}$/.test(payload.fileSha256) &&
      Number.isInteger(payload.rfqId) && (payload.rfqId as number) > 0 &&
      Number.isInteger(payload.supplierId) && (payload.supplierId as number) > 0 &&
      Number.isInteger(payload.actorId) && (payload.actorId as number) > 0;
    if (!binding || payload.contractVersion !== 2 || !payload.quoteBinding ||
        payload.quoteBindingVersion !== (payload.quoteBinding.intent === "RESUBMIT" ? 2 : 1)) {
      return NextResponse.json({ error: REVIEW_REPREVIEW }, { status: 409 });
    }
    if (payload.fileSha256 !== fileSha256) {
      return NextResponse.json({ error: "报价文件内容已变更，请重新预览后再确认提交" }, { status: 409 });
    }
    if (payload.rfqId !== rfqId) {
      return NextResponse.json({ error: "报价文件所属询价与预览批次不一致，请重新预览" }, { status: 409 });
    }
    if (payload.supplierId !== actor.supplierId) {
      return NextResponse.json({ error: "供应商身份与预览批次不一致" }, { status: 409 });
    }
    if (payload.actorId !== actor.id) {
      return NextResponse.json({ error: "操作人与预览批次不一致" }, { status: 409 });
    }
    // 核对批次归属（scopeId 存供应商），与 actor 及 payload 双重一致
    if (batch.scopeId !== actor.supplierId || batch.scopeId !== payload.supplierId) {
      return NextResponse.json({ error: "预览批次归属与当前供应商不一致" }, { status: 409 });
    }
    // RFQ35-QUOTE-QUALIFICATION-01：确认阶段从服务端当前状态重新执行统一资格判断，
    // 不依赖预览时的资格快照；在 claim 批次、删除原报价明细、创建/更新报价之前完成。
    // 失败时原报价、附件及批次状态保持完整。
    // 事务外快速失败：使用当前状态复核资格，保留既有错误原因与 HTTP 语义。
    // 该判断不是最终依据——事务内取得询价锁后会再次以 tx 客户端 + 最新记录复核。
    const currentRfq = await prisma.rFQ.findUnique({ where: { id: rfqId } });
    const confirmQualification = await evaluateSupplierQuoteQualification({ supplierId: actor.supplierId!, rfq: currentRfq });
    if (!confirmQualification.ok) {
      return NextResponse.json(
        { error: confirmQualification.error, code: confirmQualification.code, reasons: confirmQualification.reasons },
        { status: confirmQualification.status }
      );
    }
    // A currency error must never silently remove an existing line during replacement.
    const badCurrency = prepared.find(row => !isQuoteCurrency(row.currency));
    if (badCurrency) {
      return NextResponse.json({
        code: "INVALID_QUOTE_CURRENCY", row: badCurrency.sourceRow, field: "currency",
        error: "Excel第" + badCurrency.sourceRow + "行，" + CURRENCY_ERROR + "。请修正后重新预览。",
      }, { status: 400 });
    }
    // A saved preview must contain the canonical currency for the same file line.
    if (!Array.isArray(payload.rows) || payload.rows.length !== prepared.length ||
        prepared.some((row, i) => {
          const saved = payload.rows[i];
          return !saved || saved.sourceRow !== row.sourceRow || saved.rfqItemId !== row.rfqItemId ||
            !isQuoteCurrency(saved.currency) || saved.currency !== row.currency;
        })) {
      return NextResponse.json({ code: "QUOTE_CURRENCY_PREVIEW_CHANGED",
        error: "预览币种或行信息已变化，请重新预览后确认" }, { status: 409 });
    }
    // 部分报价：仅提交"已报价"行；未报价/填写错误行不生成明细
    const valid = payload.rows.filter((p) => p.status === "QUOTED" && p.errors.length === 0);
    if (valid.length === 0) return NextResponse.json({ error: "没有可提交的有效报价明细" }, { status: 400 });
    // A 项：服务端基于已保存的预览批次独立复核整单有效期与冲突。
    // 必须在 claim 批次、删除原报价明细、创建/更新报价之前完成；冲突时原报价与批次均不改动。
    const vuConfirm = resolveQuoteValidUntil(valid);
    if (vuConfirm.status === "CONFLICT") {
      return NextResponse.json({ error: vuConfirm.conflict, conflict: vuConfirm.conflict }, { status: 409 });
    }
    let result;
    try {
      result = await prisma.$transaction(async (tx) => {
        const locked = await lockQuoteActor(tx, rfqId, access);
        const quantities = await recheckQuoteItems(tx, rfqId, rfq!.items);
        if (valid.some(p => !quantities.has(p.rfqItemId))) {
          throw new QuoteWriteConflict("RFQ_ITEMS_CHANGED", "询价明细已变更，请重新预览");
        }
        const latest = await tx.bulkImportBatch.findUnique({ where: { token } });
        if (!latest || latest.id !== batch.id || latest.kind !== "QUOTE" ||
            latest.actorId !== actor.id || latest.scopeId !== actor.supplierId ||
            canonical(latest.payload) !== canonical(batch.payload)) throw new BatchConcurrentConfirmError();
        const target = await tx.quote.findFirst({ where: { rfqId, supplierId: actor.supplierId }, orderBy: { versionNo: "desc" } });
        const binding = payload.quoteBinding!;
        if (Object.values(requestTarget).some(v => v !== null) || binding.intent === "RESUBMIT" || (target?.versionNo ?? 1) > 1) {
          if (canonical(bindOrdinaryQuote(target, requestTarget)) !== canonical(binding))
            throw new QuoteWriteConflict("QUOTE_VERSION_CONFLICT", "确认目标与预览不一致，请重新预览");
        }
        const submission = binding.intent === "RESUBMIT" ? await resubmissionResult(tx, rfqId, actor.supplierId, actor.id,
          binding, { fileSha256, token, rows: valid, validUntil: vuConfirm }) : null;
        if (latest.status === "CONFIRMED" && submission?.replay) return { quoteId: submission.replay.id };
        if (latest.status !== "PREVIEWED" || submission?.replay)
          throw new QuoteWriteConflict("QUOTE_BATCH_STALE", "批次已失效或已确认，请重新预览");
        const snapshot = (await tx.rFQ.findUnique({ where: { id: rfqId }, select: { items: { orderBy: { id: "asc" },
          select: { id: true, quantity: true, seq: true, partNumberStr: true, productName: true, unit: true } } } }))!.items;
        if (canonical(snapshot) !== canonical(payload.snapshot) || canonical(prepared) !== canonical(payload.rows))
          throw new QuoteWriteConflict("RFQ_ITEMS_CHANGED", "询价或报价明细已变化，请重新预览");
        if (submission) await checkResubmission(tx, locked, target, binding);
        else assertOrdinaryQuoteBinding(target, binding);
        const existing = submission ? null : target;
        // 批次唯一确认与报价写入放进同一事务：claim 失败或后续写入失败均整体回滚。
        const claim = await tx.bulkImportBatch.updateMany({
          where: { id: batch.id, status: "PREVIEWED", actorId: actor.id, scopeId: actor.supplierId, kind: "QUOTE" }, data: { status: "CONFIRMED", confirmedAt: new Date() },
        });
        if (claim.count !== 1) throw new BatchConcurrentConfirmError();
        // A 项：整单有效期取汇总结果（vuConfirm），与行序无关；CONFLICT 已在事务前阻断。
        const quoteValidUntilDate = vuConfirm.status === "OK" ? new Date(vuConfirm.iso) : null;
        const quote = existing || await tx.quote.create({
          data: {
            ...submission?.data, rfqId, supplierId: actor.supplierId!, status: "PENDING",
            businessAuthenticity: locked!.businessAuthenticity,
            validUntil: quoteValidUntilDate,
          },
        });
        if (existing) await tx.quoteItem.deleteMany({ where: { quoteId: quote.id } });
        for (const p of valid) {
          const quantity = quantities.get(p.rfqItemId)!;
          await tx.quoteItem.create({
            data: {
              quoteId: quote.id, rfqItemId: p.rfqItemId, unitPrice: p.unitPrice,
              currency: p.currency, quantity, leadTime: p.leadTime,
              quality: p.quality, remarks: p.remarks,
            },
          });
        }
        const totalItems = await tx.rFQItem.count({ where: { rfqId } });
        const pricedLines = valid.map((p) => ({
          unitPrice: p.unitPrice,
          quantity: quantities.get(p.rfqItemId)!,
          currency: p.currency,
        }));
        const amountGroups = summarizeQuoteAmounts(pricedLines);
        const quoteCurrency = singleQuoteCurrency(pricedLines);
        const subtotal = quoteCurrency && amountGroups.length === 1 ? amountGroups[0].amount : null;
        const complete = valid.length >= totalItems;
        const updated = await tx.quote.update({
          where: { id: quote.id },
          data: {
            quotedCount: valid.length,
            totalAmount: subtotal,
            ...(quoteCurrency ? { currency: quoteCurrency } : {}),
            validUntil: quoteValidUntilDate,
          },
        });
        if (locked!.status === "COLLECTING") await tx.rFQ.update({ where: { id: rfqId }, data: { status: "QUOTED" } });
        const invUpdates = await markSupplierInvitationsQuoted(rfqId, actor.supplierId!, tx);
        return { quoteId: updated.id, status: updated.status, quotedCount: updated.quotedCount, totalAmount: updated.totalAmount, complete, remaining: totalItems - valid.length, invitationUpdates: invUpdates };
      }, { maxWait: 20000, timeout: 180000 });
    } catch (e) {
      const conflict = e instanceof QuoteWriteConflict ? e : quoteLockTimeout(e);
      if (conflict) {
        return NextResponse.json({ error: conflict.message, code: conflict.code }, { status: conflict.httpStatus });
      }
      if (e instanceof QuoteQualificationError) {
        return NextResponse.json(
          { error: e.message, code: e.code, reasons: e.reasons },
          { status: e.httpStatus }
        );
      }
      if (e instanceof BatchConcurrentConfirmError) {
        return NextResponse.json({ error: e.message }, { status: 409 });
      }
      // 写入失败等其它异常：事务已回滚，批次保持 PREVIEWED、原报价不变；沿用既有 500 语义。
      throw e;
    }
    return NextResponse.json({ mode, token, batchId: batch.id, summary: { ...summary, ...result } });
  }
  return NextResponse.json({ error: "未知模式" }, { status: 400 });
}
