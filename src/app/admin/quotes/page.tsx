export const dynamic = 'force-dynamic';

import { prisma } from "@/lib/prisma";
import { setQuoteBusinessAuthenticity } from "../rfqs/actions";
import StatusBadge from "@/components/StatusBadge";

export default async function AdminQuotesPage() {
  const items = await prisma.quote.findMany({
    include: { supplier: true, rfq: true, items: true },
    orderBy: { createdAt: "desc" },
  });
  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-4">
        <h1 className="text-xl font-bold">报价记录</h1>
        <span className="text-sm text-gray-500">共 {items.length} 条</span>
      </div>
      <div className="bg-white rounded-lg border overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b">
            <tr>
              <th className="text-left p-3">ID</th>
              <th className="text-left p-3">RFQ</th>
              <th className="text-left p-3">供应商</th>
              <th className="text-left p-3">单价</th>
              <th className="text-left p-3">交期</th>
              <th className="text-left p-3">质保</th>
              <th className="text-left p-3">备注</th>
              <th className="text-left p-3">时间</th>
              <th className="text-left p-3">状态</th>
              <th className="text-left p-3">业务真实性</th>
            </tr>
          </thead>
          <tbody>
            {items.map((q) => (
              <tr key={q.id} className="border-b hover:bg-gray-50">
                <td className="p-3">{q.id}</td>
                <td className="p-3"><a href={`/rfq/${q.rfqId}`} className="text-blue-600">#{q.rfqId}</a></td>
                <td className="p-3">{q.supplier.name}</td>
                <td className="p-3">
                  {q.unitPrice != null ? (
                    <span>{q.currency} {q.unitPrice}</span>
                  ) : q.items.length === 1 && q.items[0].unitPrice != null ? (
                    <span>{q.currency} {q.items[0].unitPrice}</span>
                  ) : q.items.length > 0 ? (
                    <span>
                      多明细（{q.items.length} 项）
                      {q.totalAmount != null && (
                        <span className="block text-xs text-slate-500">总额 {q.currency} {q.totalAmount}</span>
                      )}
                    </span>
                  ) : q.totalAmount != null ? (
                    <span>总额 {q.currency} {q.totalAmount}</span>
                  ) : (
                    "-"
                  )}
                </td>
                <td className="p-3">{q.leadTime || "-"}</td>
                <td className="p-3">{q.warranty || "-"}</td>
                <td className="p-3 max-w-xs truncate">{q.remarks || "-"}</td>
                <td className="p-3">{q.createdAt.toLocaleString("zh-CN")}</td>
                <td className="p-3"><StatusBadge domain="quoteStatus" value={q.status} showRawValue /></td>
                <td className="p-3">
                  <div className="flex items-center gap-1 flex-wrap">
                    <span className={`text-xs font-bold ${q.businessAuthenticity === "REAL" ? "text-green-700" : q.businessAuthenticity === "TEST" ? "text-red-700" : "text-amber-700"}`}>
                      {q.businessAuthenticity}
                    </span>
                    {(["REAL", "TEST", "UNKNOWN"] as const).filter((v) => v !== q.businessAuthenticity).map((v) => (
                      <form key={v} action={async () => { "use server"; await setQuoteBusinessAuthenticity(q.id, v); }}>
                        <button className="text-[10px] px-1.5 py-0.5 border rounded">{v}</button>
                      </form>
                    ))}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
