import Link from "next/link";
import { getSupplierProductReviewOverview } from "@/lib/supplier-product-todo";

/**
 * KPY-OPS-03｜供应商工作台「产品审核与发布状态」
 * 只读展示：数据取自 Product 状态、退回原因与 SecurityAuditLog 审核记录，不新增业务数据。
 * 本区块与通知已读状态无关：把通知标为已读不会让这里的待办消失。
 */
export default async function SupplierProductReviewPanel({ supplierId }: { supplierId: number }) {
  const overview = await getSupplierProductReviewOverview(supplierId);

  const fmt = (d: Date) =>
    new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);

  const cards = [
    { key: "pending", label: "审核中", value: overview.pending, tone: "bg-amber-50 text-amber-700", filter: "/supplier/products?status=PENDING" },
    { key: "returned", label: "待补充资料", value: overview.returned, tone: "bg-red-50 text-red-700", filter: "/supplier/products?status=DRAFT" },
    { key: "approved", label: "审核通过待发布", value: overview.approved, tone: "bg-blue-50 text-blue-700", filter: "/supplier/products?status=APPROVED" },
    { key: "published", label: "已发布", value: overview.published, tone: "bg-green-50 text-green-700", filter: "/supplier/products?status=PUBLISHED" },
  ];

  return (
    <section
      className="bg-white rounded-xl border shadow-sm p-5"
      data-testid="supplier-product-review-panel"
      data-pending={overview.pending}
      data-returned={overview.returned}
      data-approved={overview.approved}
      data-published={overview.published}
      data-rejected={overview.rejected}
      data-todo={overview.todoCount}
    >
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <h2 className="font-semibold text-sm text-slate-700">产品审核与发布状态</h2>
        {overview.todoCount > 0 && (
          <span className="text-[11px] px-2 py-0.5 rounded bg-red-100 text-red-700">
            {overview.todoCount} 个产品需要您处理
          </span>
        )}
        <Link href="/supplier/products" className="ml-auto text-xs text-blue-600 hover:underline">
          产品管理 →
        </Link>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {cards.map((c) => (
          <Link
            key={c.key}
            href={c.filter}
            className="rounded-lg border border-slate-200/80 p-3 hover:border-blue-300"
            data-testid={`product-review-count-${c.key}`}
          >
            <div className={`inline-flex text-[11px] px-1.5 py-0.5 rounded ${c.tone}`}>{c.label}</div>
            <div className="mt-2 text-2xl font-bold text-slate-800">{c.value}</div>
          </Link>
        ))}
      </div>
      {overview.rejected > 0 && (
        <div className="mt-3 text-xs text-red-700">
          另有 {overview.rejected} 个产品审核未通过，
          <Link href="/supplier/products?status=REJECTED" className="underline">查看原因 →</Link>
        </div>
      )}

      {overview.returnedItems.length > 0 && (
        <div className="mt-4" data-testid="returned-products">
          <div className="text-sm font-medium text-slate-700 mb-2">被退回，待补充资料的产品</div>
          <div className="overflow-x-auto border border-slate-200 rounded-lg">
            <table className="w-full text-sm min-w-[640px]">
              <thead className="bg-slate-50 text-xs text-slate-500">
                <tr>
                  <th className="text-left px-3 py-2">产品名称</th>
                  <th className="text-left px-3 py-2">件号</th>
                  <th className="text-left px-3 py-2 whitespace-nowrap">退回时间</th>
                  <th className="text-left px-3 py-2">退回原因</th>
                  <th className="text-left px-3 py-2 whitespace-nowrap">操作</th>
                </tr>
              </thead>
              <tbody>
                {overview.returnedItems.map((p) => (
                  <tr key={p.id} className="border-t border-slate-100" data-testid={`returned-product-${p.id}`}>
                    <td className="px-3 py-2.5 text-slate-800">{p.name}</td>
                    <td className="px-3 py-2.5 font-mono text-xs text-slate-600">{p.partNumber}</td>
                    <td className="px-3 py-2.5 text-xs text-slate-500 whitespace-nowrap">{fmt(p.returnedAt)}</td>
                    <td className="px-3 py-2.5 text-xs text-amber-800 min-w-[260px]">{p.reason}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Link
                        href={`/supplier/products/${p.id}/edit`}
                        className="inline-block bg-blue-600 text-white text-xs px-3 py-1.5 rounded-lg hover:bg-blue-700"
                      >
                        补充资料 →
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
