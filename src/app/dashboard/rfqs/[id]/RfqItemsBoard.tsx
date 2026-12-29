"use client";

import { latestQuoteVersions } from "@/lib/quote-lifecycle";

import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
import { isActiveQuote, buildItemQuoteSummary, legacyWholeQuoteCount, pendingItemCount, type ComparisonItem, type ComparisonQuote } from "@/lib/rfq-comparison";
import RfqCopyLinkButton from "./RfqCopyLinkButton";
import RfqItemQuoteList from "./RfqItemQuoteList";

function money(value: number, currency: string): string {
  return `${currency} ${value.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;
}

const PAGE_SIZE = 20;

type Filter = "ALL" | "PENDING" | "QUOTED";

export default function RfqItemsBoard({
  items,
  quotes,
  rfqStatus,
  shareUrl,
  shareNote,
  terminalMode = false,
}: {
  items: ComparisonItem[];
  quotes: ComparisonQuote[];
  rfqStatus: string;
  shareUrl: string | null;
  shareNote: string | null;
  terminalMode?: boolean;
}) {
  const quoteOpen = ["COLLECTING", "QUOTED"].includes(rfqStatus);
  quotes = useMemo(() => {
    const latest = latestQuoteVersions(quotes);
    if (terminalMode) {
      return latest.filter((q) => q.businessAuthenticity === "REAL" && q.status === "ACCEPTED");
    }
    return quoteOpen ? latest : [];
  }, [quotes, quoteOpen, terminalMode]);
  const pending = pendingItemCount(items, quotes, terminalMode ? { acceptedOnly: true } : undefined);
  const covered = items.length - pending;
  const legacy = terminalMode ? 0 : legacyWholeQuoteCount(quotes);
  const withdrawn = terminalMode ? 0 : quotes.filter(
    (q) => q.status === "WITHDRAWN" && q.items.some((qi) => qi.unitPrice != null)
  ).length;
  const rejected = terminalMode ? 0 : quotes.filter(
    (q) => q.status === "REJECTED" && q.items.some((qi) => qi.unitPrice != null)
  ).length;
  const canInvite = quoteOpen;
  const hasAnyItemQuote = quotes.some(
    (q) => (terminalMode ? q.status === "ACCEPTED" : isActiveQuote(q)) && q.items.some((qi) => qi.unitPrice != null)
  );

  const [filter, setFilter] = useState<Filter>("ALL");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  const rows = useMemo(() => items.map((item) => ({
    item,
    summary: buildItemQuoteSummary(item, quotes, terminalMode ? { acceptedOnly: true } : undefined),
  })), [items, quotes, terminalMode]);

  const filtered = useMemo(() => rows.filter(({ item, summary }) => {
    if (filter === "PENDING" && summary.totalRows !== 0) return false;
    if (filter === "QUOTED" && summary.totalRows === 0) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [
      item.seq,
      item.partNumberStr,
      item.partNumber?.number,
      item.brandName,
      item.equipmentModel,
      item.productName,
    ].filter(Boolean).join(" ").toLowerCase().includes(q);
  }), [rows, filter, query]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageRows = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  function toggle(id: number) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /**
   * CLOSE-05：分项金额必须与上方展示的最低单价语义一致。
   * groups.rows 已按 unitPrice 升序并标注 rank（rank=1 为该币种最低单价供应商），
   * 因此只取 rank=1 那一行的分项金额；不得把多个备选供应商的 subtotal 相加，
   * 否则会出现"最低单价 ¥100"却配"分项金额 ¥1,400+¥500"的误导性展示。
   */
  function amountsByCurrency(
    groups: ReturnType<typeof buildItemQuoteSummary>["groups"]
  ): string {
    const parts: string[] = [];
    for (const group of groups) {
      const lowest = group.rows.find((row) => row.rank === 1) ?? group.rows[0];
      if (!lowest || lowest.subtotal == null) continue;
      parts.push(money(lowest.subtotal, group.currency));
    }
    return parts.length ? parts.join(" · ") : "—";
  }

  return (
    <div className="mb-4 rounded-lg border bg-white p-4 sm:p-5">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h2 className="font-bold">采购明细与比价看板</h2>
        <span className="rounded bg-gray-100 px-2 py-0.5 text-[11px] text-gray-600">
          {terminalMode
            ? `共 ${items.length} 项 · 已有选定报价 ${covered} 项 · 未覆盖 ${pending} 项`
            : `共 ${items.length} 项 · 待报价 ${pending} 项`}
        </span>
      </div>
      <p className="mb-1 text-xs leading-5 text-gray-500">
        采购明细直接来自原始询价；报价按 RFQ Item 关系挂载。同币种按有效单价从低到高，不同币种分组、不混加。最低单价与分项金额均取自同一家（排名第 1）供应商，不同供应商独立比较，不相加。
      </p>
      <p className="mb-3 text-xs leading-5 text-gray-400">
        最低价仅为该币种的价格第 1 名，不代表“综合最优”；税费、运费和贸易条件未统一折算。
      </p>

      {(legacy > 0 || withdrawn > 0 || rejected > 0) && (
        <div className="mb-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-5 text-amber-800">
          {legacy > 0 && <p>有 {legacy} 份旧结构整单报价没有分项明细，已计入供应商总数，但无法拆分到具体 Item，不虚构挂载。</p>}
          {withdrawn > 0 && <p>有 {withdrawn} 份与明细关联的报价已撤回，未计入有效报价和排名。</p>}
          {rejected > 0 && <p>有 {rejected} 份与明细关联的报价已被驳回，未计入有效报价和排名。</p>}
        </div>
      )}

      {!hasAnyItemQuote && items.length > 0 && (
        terminalMode ? (
          <div className="mb-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-3">
            <p className="text-sm font-medium text-gray-700">询价已结束，当前没有可展示的选定报价明细</p>
            <p className="mt-0.5 text-[11px] text-gray-400">
              未覆盖明细仅表示没有选定报价；不会再显示为继续待报价，也不提供邀请或继续报价入口。
            </p>
          </div>
        ) : (
          <div className="mb-3 rounded-lg border border-gray-200 bg-white px-3 py-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-medium text-gray-700">待报价 / 暂无供应商报价</p>
                <p className="mt-0.5 text-[11px] text-gray-400">
                  采购明细已完整展示；供应商报价提交后，会按具体 Item 自动挂载，不会整单复制到每一条。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canInvite ? (
                  <a href="#rfq-invitations" className="rounded border border-blue-600 bg-white px-3 py-1.5 text-xs text-blue-600 hover:bg-blue-50">
                    去邀请供应商
                  </a>
                ) : (
                  <span className="text-[11px] text-gray-400">当前询价已结束，不能再邀请供应商</span>
                )}
                {shareUrl && <RfqCopyLinkButton url={shareUrl} />}
              </div>
            </div>
            {shareUrl ? (
              <p className="mt-2 text-[10px] leading-4 text-gray-400">{shareNote}</p>
            ) : (
              <p className="mt-2 text-[10px] leading-4 text-gray-400">
                当前询价未开放安全的供应商可访问链接（私有或非真实询价），因此不提供复制入口。
              </p>
            )}
          </div>
        )
      )}

      {items.length === 0 ? (
        <div className="rounded border border-dashed border-gray-300 px-4 py-8 text-center text-sm text-gray-500">
          当前询价没有采购明细。
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="flex rounded border border-gray-200 p-0.5">
              {(["ALL", "PENDING", "QUOTED"] as Filter[]).map((f) => (
                <button
                  key={f}
                  onClick={() => { setFilter(f); setPage(1); }}
                  className={`rounded px-2 py-1 ${filter === f ? "bg-blue-600 text-white" : "text-gray-600"}`}
                >
                  {f === "ALL"
                    ? `全部 ${items.length}`
                    : f === "PENDING"
                      ? terminalMode ? `未覆盖 ${pending}` : `待报价 ${pending}`
                      : terminalMode ? `已有选定报价 ${covered}` : `已报价 ${covered}`}
                </button>
              ))}
            </div>
            <input
              value={query}
              onChange={(e) => { setQuery(e.target.value); setPage(1); }}
              placeholder="按件号 / 品牌 / 型号 / 名称筛选"
              className="rounded border px-2 py-1"
            />
            <span className="text-gray-500">筛选后 {filtered.length} 条 · 第 {currentPage}/{totalPages} 页</span>
          </div>

          <div className="overflow-x-auto rounded border">
            <table className="w-full min-w-[820px] text-xs">
              <thead className="bg-slate-50 text-left text-[11px] text-gray-500">
                <tr>
                  <th className="p-2"></th>
                  <th className="p-2">Item</th>
                  <th className="p-2">件号</th>
                  <th className="p-2">品牌 / 型号</th>
                  <th className="p-2">配件名称</th>
                  <th className="p-2">数量</th>
                  <th className="p-2">报价状态</th>
                  <th className="p-2">最低单价 / 分项金额</th>
                  <th className="p-2">交期</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map(({ item, summary }) => {
                  const partNumber = item.partNumberStr || item.partNumber?.number || "—";
                  const isOpen = expanded.has(item.id);
                  return (
                    <FragmentRow key={item.id}>
                      <tr className="border-t align-top">
                        <td className="p-2">
                          <button
                            onClick={() => toggle(item.id)}
                            className="rounded border px-2 py-0.5 text-gray-600"
                            aria-label={isOpen ? "收起明细" : "展开明细"}
                          >
                            {isOpen ? "−" : "+"}
                          </button>
                        </td>
                        <td className="p-2 font-semibold">#{item.seq}</td>
                        <td className="p-2 break-all font-mono">{partNumber}</td>
                        <td className="p-2">{[item.brandName, item.equipmentModel].filter(Boolean).join(" / ") || "—"}</td>
                        <td className="p-2">{item.productName || "—"}</td>
                        <td className="p-2">{item.quantity} {item.unit}</td>
                        <td className="p-2">
                          <span className={summary.totalRows > 0 ? "text-green-700" : "text-gray-500"}>
                            {summary.totalRows > 0
                              ? terminalMode ? `已选定 · ${summary.supplierCount} 家` : `已报价 · ${summary.supplierCount} 家`
                              : terminalMode ? "未覆盖" : "待报价"}
                          </span>
                        </td>
                        <td className="p-2">
                          {summary.minByCurrency.length
                            ? summary.minByCurrency.map((m) => money(m.unitPrice, m.currency)).join("；")
                            : "—"}
                          <span className="block text-[10px] text-gray-400">{amountsByCurrency(summary.groups)}</span>
                        </td>
                        <td className="p-2">
                          {summary.shortestLeadTime ? `${summary.shortestLeadTime.days} 天` : "—"}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="border-t bg-gray-50/60">
                          <td className="p-3" colSpan={9}>
                            {item.description && <p className="mb-2 break-words text-[11px] text-gray-500">说明：{item.description}</p>}
                            {summary.totalRows === 0 ? (
                              <p className="text-xs text-gray-500">
                                {terminalMode
                                  ? "本明细未出现在选定报价中；不会被表述为仍可继续报价。"
                                  : hasAnyItemQuote
                                    ? "本明细尚未收到有效报价，其他明细的报价不会复制到这里。"
                                    : "采购明细已展示，邀请供应商后报价会按本明细自动挂载。"}
                              </p>
                            ) : (
                              <>
                                <p className="mb-2 text-xs text-gray-600">
                                  {terminalMode ? "选定报价供应商" : "已收到"} {summary.supplierCount} 家{terminalMode ? "" : "有效报价"} · 分项金额：{amountsByCurrency(summary.groups)}
                                  {summary.shortestLeadTime && ` · 最短交期：${summary.shortestLeadTime.days} 天（${summary.shortestLeadTime.supplierName}）`}
                                </p>
                                <RfqItemQuoteList groups={summary.groups} />
                              </>
                            )}
                          </td>
                        </tr>
                      )}
                    </FragmentRow>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between gap-2 text-xs text-gray-500">
            <span>{terminalMode
              ? `明细 ${items.length} 项 · 未覆盖 ${pending} 项。终态页面不开放继续报价。`
              : `明细 ${items.length} 项 · 待报价 ${pending} 项。报价操作在供应商端提交，采购商端不代填。`}</span>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={currentPage <= 1}
                className="rounded border px-2 py-1 disabled:opacity-40"
              >上一页</button>
              <span>第 {currentPage}/{totalPages} 页</span>
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={currentPage >= totalPages}
                className="rounded border px-2 py-1 disabled:opacity-40"
              >下一页</button>
              {canInvite && <Link href="#rfq-invitations" className="ml-2 text-gray-500 hover:text-blue-600">查看询价邀请 ↓</Link>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function FragmentRow({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
