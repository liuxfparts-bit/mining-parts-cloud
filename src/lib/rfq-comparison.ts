import { latestQuoteVersions } from "@/lib/quote-lifecycle";
import type { PartNumber, Quote, QuoteItem, RFQItem, Supplier } from "@prisma/client";

/**
 * 报价比较公共数据层
 * 网页"分项比价"与 Excel"报价比较"导出共用同一套组装逻辑：
 *   RFQItem 决定行，Supplier 决定列组，QuoteItem 决定报价值。
 * 不修改任何原始报价数据，仅做读取与组装。
 */

export type ComparisonQuote = Quote & { supplier: Supplier; items: QuoteItem[] };
export type ComparisonItem = RFQItem & { partNumber?: PartNumber | null };

/** 撤回报价与已驳回报价不再构成有效报价，不参与计数、排名或明细分项展示。 */
export function isActiveQuote(quote: { status: string; businessAuthenticity: string }): boolean {
  return quote.businessAuthenticity === "REAL" && quote.status === "PENDING";
}

type QuoteParticipation = {
  supplierId: number; versionNo?: number; status: string; businessAuthenticity: string;
  unitPrice: number | null; items: { unitPrice: number | null }[];
};

/** Current and selected are separate; historical records remain accessible. */
export function summarizeQuoteParticipation(rfq: { businessAuthenticity: string; status: string }, quotes: QuoteParticipation[]) {
  const current = new Set<number>(), historical = new Set<number>(), selected = new Set<number>();
  const latest = new Set(latestQuoteVersions(quotes));
  if (rfq.businessAuthenticity === "REAL") for (const q of quotes) {
    if (q.businessAuthenticity !== "REAL") continue;
    historical.add(q.supplierId);
    if (q.status === "ACCEPTED") selected.add(q.supplierId);
    if (latest.has(q) && q.status === "PENDING" && ["COLLECTING", "QUOTED"].includes(rfq.status) &&
        (q.unitPrice != null || q.items.some(x => x.unitPrice != null))) current.add(q.supplierId);
  }
  return { current: current.size, historical: historical.size, selected: selected.size };
}

/** 供应商列组：有效报价的供应商（有 QuoteItem 单价或旧结构总价） */
export function buildSupplierColumns(quotes: ComparisonQuote[]): { quoteId: number; name: string }[] {
  return latestQuoteVersions(quotes)
    .filter((q) => isActiveQuote(q))
    .filter((q) => q.items.some((x) => x.unitPrice != null) || q.unitPrice != null)
    .map((q) => ({ quoteId: q.id, name: q.supplier.shortName || q.supplier.name || "供应商" }));
}

/** 报价矩阵：rfqItemId → (quoteId → QuoteItem | null)；未报价为 null */
export function buildQuoteMatrix(
  items: ComparisonItem[],
  quotes: ComparisonQuote[]
): Record<number, Record<number, QuoteItem | null>> {
  const matrix: Record<number, Record<number, QuoteItem | null>> = {};
  for (const item of items) {
    const row: Record<number, QuoteItem | null> = {};
    for (const q of latestQuoteVersions(quotes)) {
      const qi = q.items.find((x) => x.rfqItemId === item.id);
      row[q.id] = isActiveQuote(q) && qi && qi.unitPrice != null ? qi : null;
    }
    matrix[item.id] = row;
  }
  return matrix;
}

export type RankCell = { price: number; currency: string; rank: number | null };

/**
 * 分项价格排名：同一 RFQItem + 同一币种，unitPrice 从低到高排序。
 * 无报价供应商不参与排名；不同币种不互相比较。最低价仅代表价格第 1 名。
 */
export function buildItemRanks(
  items: ComparisonItem[],
  quotes: ComparisonQuote[]
): Record<number, Record<number, RankCell>> {
  const itemRanks: Record<number, Record<number, RankCell>> = {};
  for (const item of items) {
    const cells: { qId: number; price: number; currency: string }[] = [];
    for (const q of latestQuoteVersions(quotes)) {
      if (!isActiveQuote(q)) continue;
      const qi = q.items.find((x) => x.rfqItemId === item.id);
      if (qi?.unitPrice != null) cells.push({ qId: q.id, price: qi.unitPrice, currency: qi.currency || "CNY" });
    }
    const byCur = new Map<string, { qId: number; price: number }[]>();
    for (const c of cells) {
      if (!byCur.has(c.currency)) byCur.set(c.currency, []);
      byCur.get(c.currency)!.push({ qId: c.qId, price: c.price });
    }
    const row: Record<number, RankCell> = {};
    for (const cur of Array.from(byCur.keys())) {
      const arr = byCur.get(cur)!;
      const sorted = [...arr].sort((a, b) => a.price - b.price);
      sorted.forEach((p, idx) => {
        row[p.qId] = { price: p.price, currency: cur, rank: idx + 1 };
      });
    }
    itemRanks[item.id] = row;
  }
  return itemRanks;
}

/** 有效报价供应商数量（有 QuoteItem 单价或旧结构总价；撤回/驳回报价不计） */
export function quotedSupplierCount(quotes: ComparisonQuote[]): number {
  const suppliers = new Set<number>();
  for (const q of latestQuoteVersions(quotes)) {
    if (!isActiveQuote(q)) continue;
    if (q.items.some((x) => x.unitPrice != null) || q.unitPrice != null) suppliers.add(q.supplierId);
  }
  return suppliers.size;
}

export const CURRENCY_ORDER = ["CNY", "USD", "EUR", "INR", "RUB", "ZAR"];

export type ItemQuoteRow = {
  quoteId: number;
  supplierId: number;
  supplierName: string;
  supplierLocation: string | null;
  supplierVerified: boolean;
  quoteStatus: string;
  quality: string | null;
  currency: string;
  unitPrice: number;
  quantity: number;
  subtotal: number | null;
  leadTime: string | null;
  leadTimeDays: number | null;
  moq: number | null;
  stockStatus: string | null;
  remarks: string | null;
  incoterm: string | null;
  rank: number;
  quoteHref: string;
};

export type ItemQuoteGroup = { currency: string; rows: ItemQuoteRow[] };

export type ItemQuoteSummary = {
  groups: ItemQuoteGroup[];
  /** 该明细收到的有效报价行数（1 家供应商最多 1 条） */
  totalRows: number;
  /** 该明细有效报价涉及的供应商数 */
  supplierCount: number;
  /** 每个币种的最低单价（只在本币种内比较） */
  minByCurrency: { currency: string; unitPrice: number }[];
  /** 可解析为天/周的最短交期；无法解析的不参与比较 */
  shortestLeadTime: { days: number; supplierName: string } | null;
};

/**
 * 解析供应商交期文本。只接受明确的“天/日”或“周/星期”：
 * 范围取较低值（如 3-5 天 → 3 天）；无法明确解析时返回 null，不推测。
 */
export function parseLeadTimeDays(value: string | null | undefined): number | null {
  if (!value) return null;
  const text = value.toLowerCase().replace(/，/g, ",").replace(/：/g, ":").replace(/\s+/g, " ").trim();
  const match = text.match(
    /(\d+(?:\.\d+)?)(?:\s*(?:-|~|至|to)\s*(\d+(?:\.\d+)?))?\s*(days?|d|天|日|weeks?|w|周|星期)/
  );
  if (!match) return null;
  const first = Number.parseFloat(match[1]);
  if (!Number.isFinite(first) || first < 0) return null;
  const unit = match[3];
  if (/^(周|星期|weeks?|w)$/.test(unit)) return Math.round(first * 7);
  return Math.round(first);
}

function currencyRank(currency: string): number {
  const idx = CURRENCY_ORDER.indexOf(currency);
  return idx === -1 ? CURRENCY_ORDER.length : idx;
}

/**
 * 按单个 RFQItem 组装有效报价。只认 QuoteItem.rfqItemId + unitPrice，
 * 绝不把 Quote 整单价格复制到每个 Item；撤回报价不进入有效报价。
 */
export function buildItemQuoteSummary(
  item: ComparisonItem,
  quotes: ComparisonQuote[],
  options: { acceptedOnly?: boolean } = {}
): ItemQuoteSummary {
  const rows: Omit<ItemQuoteRow, "rank">[] = [];

  for (const q of latestQuoteVersions(quotes)) {
    const visible = options.acceptedOnly
      ? q.businessAuthenticity === "REAL" && q.status === "ACCEPTED"
      : isActiveQuote(q);
    if (!visible) continue;
    const qi = q.items.find((x) => x.rfqItemId === item.id);
    if (!qi || qi.unitPrice == null) continue;

    const currency = String(qi.currency || q.currency || "CNY").trim().toUpperCase() || "CNY";
    const quantity = qi.quantity != null ? qi.quantity : item.quantity;
    rows.push({
      quoteId: q.id,
      supplierId: q.supplierId,
      supplierName: q.supplier.name,
      supplierLocation: [q.supplier.province, q.supplier.city].filter(Boolean).join(" · ") || null,
      supplierVerified: q.supplier.verifiedStatus === "VERIFIED",
      quoteStatus: q.status,
      quality: qi.quality,
      currency,
      unitPrice: qi.unitPrice,
      quantity,
      subtotal: Number.isFinite(qi.unitPrice * quantity) ? qi.unitPrice * quantity : null,
      leadTime: qi.leadTime?.trim() || null,
      leadTimeDays: parseLeadTimeDays(qi.leadTime),
      moq: qi.moq,
      stockStatus: qi.stockStatus,
      remarks: qi.remarks?.trim() || null,
      incoterm: q.incoterm?.trim() || null,
      quoteHref: `/dashboard/quotes/${q.id}`,
    });
  }

  const byCurrency = new Map<string, Omit<ItemQuoteRow, "rank">[]>();
  for (const row of rows) {
    if (!byCurrency.has(row.currency)) byCurrency.set(row.currency, []);
    byCurrency.get(row.currency)!.push(row);
  }

  const groups: ItemQuoteGroup[] = Array.from(byCurrency.entries())
    .sort((a, b) => {
      const byOrder = currencyRank(a[0]) - currencyRank(b[0]);
      return byOrder !== 0 ? byOrder : a[0].localeCompare(b[0]);
    })
    .map(([currency, groupRows]) => {
      const sorted = [...groupRows].sort((a, b) => {
        if (a.unitPrice !== b.unitPrice) return a.unitPrice - b.unitPrice;
        return a.supplierName.localeCompare(b.supplierName, "zh-CN");
      });
      return {
        currency,
        rows: sorted.map((row, idx) => ({ ...row, rank: idx + 1 })),
      };
    });

  const supplierSet = new Set(rows.map((r) => r.supplierId));
  let shortest: ItemQuoteSummary["shortestLeadTime"] = null;
  for (const row of rows) {
    if (row.leadTimeDays == null) continue;
    if (!shortest || row.leadTimeDays < shortest.days) {
      shortest = { days: row.leadTimeDays, supplierName: row.supplierName };
    }
  }

  return {
    groups,
    totalRows: rows.length,
    supplierCount: supplierSet.size,
    minByCurrency: groups.map((g) => ({ currency: g.currency, unitPrice: g.rows[0].unitPrice })),
    shortestLeadTime: shortest,
  };
}

/** 当前 RFQ 没有任何 Item 级有效报价的明细数量 */
export function pendingItemCount(
  items: ComparisonItem[],
  quotes: ComparisonQuote[],
  options: { acceptedOnly?: boolean } = {}
): number {
  return items.filter((item) => buildItemQuoteSummary(item, quotes, options).totalRows === 0).length;
}

/** 仅含整单旧价格、没有 QuoteItem 的有效旧报价数量（无法拆到明细） */
export function legacyWholeQuoteCount(quotes: ComparisonQuote[]): number {
  return latestQuoteVersions(quotes).filter(
    (q) => isActiveQuote(q) && q.items.length === 0 && q.unitPrice != null
  ).length;
}
