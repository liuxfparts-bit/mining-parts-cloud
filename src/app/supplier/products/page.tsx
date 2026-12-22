export const dynamic = "force-dynamic";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import Link from "next/link";
import Pagination from "@/components/Pagination";
import StatusBadge from "@/components/StatusBadge";
import { statusLabel } from "@/lib/status-labels";
import { getSupplierProductReviewOverview } from "@/lib/supplier-product-todo";
import { resolveSupply } from "@/lib/supply-contract";

export default async function SupplierProducts({ searchParams }: { searchParams: { q?: string; status?: string; v?: string; page?: string; pageSize?: string; created?: string } }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if ((session.user as any).role === "ADMIN") redirect("/admin/products");
  const user = await prisma.user.findUnique({ where: { email: (session.user as any).email } });
  if (!user?.supplierId) redirect("/supplier");

  const q = (searchParams.q || "").trim();
  const page = Math.max(1, parseInt(searchParams.page || "1"));
  const pageSize = [20, 50, 100].includes(parseInt(searchParams.pageSize || "20")) ? parseInt(searchParams.pageSize || "20") : 20;
  const where: any = { supplierId: user.supplierId };
  if (q) where.OR = [{ name: { contains: q, mode: "insensitive" as const } }, { partNumber: { number: { contains: q, mode: "insensitive" as const } } }];
  if (searchParams.status) where.status = searchParams.status;
  if (searchParams.v) where.verificationStatus = searchParams.v;

  const [products, total] = await Promise.all([
    prisma.product.findMany({ where, include: { partNumber: true }, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.product.count({ where }),
  ]);
  const returnLogs = products.length === 0 ? [] : await prisma.securityAuditLog.findMany({
    where: {
      targetType: "PRODUCT",
      targetId: { in: products.map((p) => String(p.id)) },
      action: "PRODUCT_RETURNED_FOR_REVISION",
    },
    orderBy: { createdAt: "desc" },
    select: { targetId: true, createdAt: true, metadata: true },
  });
  const lastReturnByProduct = new Map<string, { createdAt: Date; reason: string }>();
  for (const log of returnLogs) {
    if (!log.targetId) continue;
    if (lastReturnByProduct.has(log.targetId)) continue;
    const meta = log.metadata && typeof log.metadata === "object" && !Array.isArray(log.metadata)
      ? (log.metadata as Record<string, unknown>)
      : {};
    lastReturnByProduct.set(log.targetId, { createdAt: log.createdAt, reason: String(meta.reason || "") });
  }
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const overview = await getSupplierProductReviewOverview(user.supplierId);

  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-4">
        <h1 className="text-2xl font-bold">我的产品</h1>
        <Link href="/supplier/products/bulk" className="text-sm text-blue-600 underline">商品 Excel 批量导入</Link>
        <Link href="/supplier/products/new" className="bg-blue-600 text-white px-4 py-2 rounded text-sm">+ 新增产品</Link>
      </div>

      {searchParams.created === "submit" && (
        <div className="mb-4 rounded border border-green-300 bg-green-50 px-4 py-3 text-sm text-green-800">
          产品已提交审核。管理员审核通过前不会公开；可在下方查看当前审核状态。
        </div>
      )}
      {searchParams.created === "draft" && (
        <div className="mb-4 rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          产品已保存为草稿，尚未提交审核。请在下方的草稿记录中继续编辑并点击“提交审核”。
        </div>
      )}

      {/* KPY-OPS-03：审核与发布状态快捷筛选（数量取自产品状态与审核记录） */}
      {(() => {
        const chips = [
          { k: "DRAFT", label: "待补充资料", n: overview.returned },
          { k: "PENDING", label: "审核中", n: overview.pending },
          { k: "APPROVED", label: "审核通过待发布", n: overview.approved },
          { k: "PUBLISHED", label: "已发布", n: overview.published },
          { k: "REJECTED", label: "审核未通过", n: overview.rejected },
        ];
        return (
          <div className="flex gap-2 mb-4 flex-wrap" data-testid="product-status-chips">
            {chips.map((c) => (
              <a
                key={c.k}
                href={`/supplier/products?status=${c.k}`}
                data-testid={`product-chip-${c.k}`}
                data-count={c.n}
                className={`text-xs px-3 py-1.5 rounded border ${searchParams.status === c.k ? "bg-blue-600 text-white border-blue-600" : "bg-white text-slate-600 border-slate-200 hover:border-blue-300"}`}
              >
                {c.label} {c.n}
              </a>
            ))}
          </div>
        );
      })()}

      {/* Toolbar */}
      <form method="GET" className="bg-white border rounded-lg p-3 mb-4 flex gap-2 flex-wrap items-center">
        <input name="q" defaultValue={q} placeholder="产品名称 / 件号" className="border rounded px-3 py-2 text-sm flex-1 min-w-[200px]" />
        <select name="status" defaultValue={searchParams.status || ""} className="border rounded px-3 py-2 text-sm">
          <option value="">全部发布状态</option>
          <option value="PUBLISHED">{statusLabel("productStatus", "PUBLISHED")}</option>
          <option value="PENDING">{statusLabel("productStatus", "PENDING")}</option>
          <option value="APPROVED">{statusLabel("productStatus", "APPROVED")}</option>
          <option value="ACTIVE">{statusLabel("productStatus", "ACTIVE")}</option>
          <option value="INACTIVE">{statusLabel("productStatus", "INACTIVE")}</option>
          <option value="REJECTED">{statusLabel("productStatus", "REJECTED")}</option>
          <option value="OFFLINE">{statusLabel("productStatus", "OFFLINE")}</option>
          <option value="DRAFT">{statusLabel("productStatus", "DRAFT")}</option>
        </select>
        <select name="v" defaultValue={searchParams.v || ""} className="border rounded px-3 py-2 text-sm">
          <option value="">全部核验状态</option>
          <option value="VERIFIED">{statusLabel("productVerification", "VERIFIED")}</option>
          <option value="UNVERIFIED">{statusLabel("productVerification", "UNVERIFIED")}</option>
          <option value="PENDING">{statusLabel("productVerification", "PENDING")}</option>
          <option value="REJECTED">{statusLabel("productVerification", "REJECTED")}</option>
        </select>
        <button className="bg-blue-600 text-white px-4 py-2 rounded text-sm">筛选</button>
        <a href="/supplier/products" className="border px-4 py-2 rounded text-sm">重置</a>
      </form>

      <div className="bg-white border rounded-lg overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b">
            <tr>
              <th className="text-left p-3 w-10">图片</th>
              <th className="text-left p-3">产品</th>
              <th className="text-left p-3">件号</th>
              <th className="text-left p-3">供货性质 / 状态</th>
              <th className="text-left p-3">价格</th>
              <th className="text-left p-3">发布状态</th>
              <th className="text-left p-3">核验状态</th>
              <th className="text-left p-3">操作</th>
            </tr>
          </thead>
          <tbody>
            {products.length === 0 ? <tr><td colSpan={8} className="p-6 text-center text-gray-500">暂无产品</td></tr> :
              products.map((p) => {
                const img = p.images ? p.images.split(",")[0] : null;
                const lastReturn = lastReturnByProduct.get(String(p.id));
                return (
                  <tr key={p.id} className="border-b">
                    <td className="p-3">
                      {img ? <img src={img} className="h-12 w-12 object-cover rounded border" /> : <div className="h-12 w-12 rounded bg-gray-100 border flex items-center justify-center text-gray-400 text-xs">无图</div>}
                    </td>
                    <td className="p-3">
                      {p.name}
                      {p.status === "REJECTED" && p.verificationReason && (
                        <div className="text-xs text-red-600 mt-1">驳回原因：{p.verificationReason}</div>
                      )}
                      {lastReturn && ["DRAFT", "PENDING", "APPROVED"].includes(p.status) && (
                        <div className="text-xs text-amber-700 mt-1">
                          上次退回原因（{lastReturn.createdAt.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}）：{lastReturn.reason || "管理员未填写具体原因"}
                          {p.status === "PENDING" && <span className="ml-1 text-gray-500">（已于退回后重新提交，当前在审核中）</span>}
                        </div>
                      )}
                    </td>
                    <td className="p-3 font-mono">{p.partNumber?.number || "-"}</td>
                    {/* KPY-OPS-04A：供货性质与产品状态标签；历史产品显示过渡说明 */}
                    <td className="p-3 whitespace-nowrap" data-testid={`supplier-product-supply-${p.id}`}>
                      <div>{resolveSupply(p).label}</div>
                      {p.contractVersion === 2 ? (
                        <div className="text-[11px] text-gray-500">
                          {p.supplyNature} · {p.productCondition}
                          {p.supplyNature === "ORIGINAL" ? (p.sourceVerifiedAt ? " · 来源已核实" : " · 来源未核实") : ""}
                        </div>
                      ) : (
                        <div className="text-[11px] text-amber-700">历史产品，编辑时请补全</div>
                      )}
                      {p.duplicateOfProductId && <div className="text-[11px] text-gray-400">历史重复（同 #${p.duplicateOfProductId}），仅标记，不影响使用</div>}
                    </td>
                    <td className="p-3">{p.price ? `${p.currency} ${p.price}` : "-"}</td>
                    <td className="p-3"><StatusBadge domain="productStatus" value={p.status} showRawValue /></td>
                    <td className="p-3"><StatusBadge domain="productVerification" value={p.verificationStatus} showRawValue /></td>
                    <td className="p-3"><Link href={`/supplier/products/${p.id}/edit`} className="text-blue-600">编辑</Link></td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
      <Pagination page={page} totalPages={totalPages} total={total} pageSize={pageSize} baseQuery={new URLSearchParams(searchParams as any)} />
    </div>
  );
}
