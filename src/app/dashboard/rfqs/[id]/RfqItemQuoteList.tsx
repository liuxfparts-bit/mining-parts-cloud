"use client";

import { useState } from "react";
import Link from "next/link";
import StatusBadge from "@/components/StatusBadge";
import type { ItemQuoteGroup } from "@/lib/rfq-comparison";

const QUALITY_LABELS: Record<string, string> = {
  OEM: "原厂件",
  OEM_COMPATIBLE: "原厂适配件",
  AFTERMARKET: "品牌副厂件",
  REPLACEMENT: "替代件",
  OTHER: "其他",
};

const STOCK_LABELS: Record<string, string> = {
  IN_STOCK: "现货",
  MADE_TO_ORDER: "按单生产",
  OUT_OF_STOCK: "缺货",
};

function money(value: number, currency: string): string {
  return `${currency} ${value.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;
}

function qualityLabel(value: string | null): string | null {
  if (!value) return null;
  return QUALITY_LABELS[value] || value;
}

function stockLabel(value: string | null): string | null {
  if (!value) return null;
  return STOCK_LABELS[value] || value;
}

function QuoteRows({ groups }: { groups: ItemQuoteGroup[] }) {
  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <div key={group.currency}>
          <div className="mb-1.5 flex items-center gap-2">
            <span className="rounded bg-gray-100 px-2 py-0.5 text-[11px] font-semibold text-gray-700">
              {group.currency} 币种
            </span>
            <span className="text-[11px] text-gray-400">仅在本币种内比较单价</span>
          </div>
          <div className="space-y-2">
            {group.rows.map((row) => (
              <div key={row.quoteId} className="rounded-lg border border-gray-200 bg-white p-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="break-words text-sm font-semibold text-gray-900">{row.supplierName}</span>
                      <span className="rounded border border-gray-200 bg-gray-50 px-1.5 py-0.5 text-[10px] text-gray-600">
                        {group.currency} 第 {row.rank} 名
                      </span>
                      <StatusBadge domain="quoteStatus" value={row.quoteStatus} />
                      {row.supplierVerified && (
                        <span className="rounded border border-green-200 bg-green-50 px-1.5 py-0.5 text-[10px] text-green-700">
                          已认证供应商
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-gray-500">
                      {row.supplierLocation && <span>所在地：{row.supplierLocation}</span>}
                      {qualityLabel(row.quality) && <span>原厂/替代属性：{qualityLabel(row.quality)}</span>}
                    </div>
                  </div>
                  <div className="shrink-0 sm:text-right">
                    <div className="font-mono text-base font-bold text-gray-900">{money(row.unitPrice, row.currency)}</div>
                    <div className="text-[11px] text-gray-500">
                      单价 · 报价数量 {row.quantity}
                      {row.subtotal != null ? ` · 小计 ${money(row.subtotal, row.currency)}` : ""}
                    </div>
                  </div>
                </div>

                <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 rounded bg-gray-50 px-2.5 py-2 text-[11px] text-gray-600 sm:grid-cols-4">
                  <div><span className="text-gray-400">交期：</span>{row.leadTime || "—"}</div>
                  <div><span className="text-gray-400">MOQ：</span>{row.moq != null ? row.moq : "—"}</div>
                  <div><span className="text-gray-400">库存：</span>{stockLabel(row.stockStatus) || "—"}</div>
                  <div><span className="text-gray-400">贸易条款：</span>{row.incoterm || "—"}</div>
                  {row.remarks && (
                    <div className="col-span-2 break-words sm:col-span-4">
                      <span className="text-gray-400">报价备注：</span>{row.remarks}
                    </div>
                  )}
                </div>

                <div className="mt-2 text-right">
                  <Link href={row.quoteHref} className="text-xs text-blue-600 hover:underline">
                    查看报价详情与后续操作 →
                  </Link>
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function RfqItemQuoteList({ groups }: { groups: ItemQuoteGroup[] }) {
  const [expanded, setExpanded] = useState(false);
  const total = groups.reduce((sum, g) => sum + g.rows.length, 0);

  const visibleGroups =
    expanded || total <= 3
      ? groups
      : (() => {
          let remaining = 3;
          const out: ItemQuoteGroup[] = [];
          for (const group of groups) {
            if (remaining <= 0) break;
            const rows = group.rows.slice(0, remaining);
            if (rows.length > 0) out.push({ ...group, rows });
            remaining -= rows.length;
          }
          return out;
        })();

  return (
    <div>
      <QuoteRows groups={visibleGroups} />
      {total > 3 && (
        <div className="mt-3 text-center">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rounded border border-gray-300 bg-white px-4 py-1.5 text-xs text-gray-700 hover:bg-gray-50"
          >
            {expanded ? "收起报价" : `展开全部 ${total} 条报价`}
          </button>
          {!expanded && <p className="mt-1 text-[10px] text-gray-400">默认展示前 3 条；不同币种分组排列</p>}
        </div>
      )}
    </div>
  );
}
