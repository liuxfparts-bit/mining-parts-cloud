export const dynamic = "force-dynamic";

import { prisma } from "@/lib/prisma";
import { PUBLIC_PRODUCT_WHERE } from "@/lib/public-product";
import { supplierPublicityChecks, summarizePublicity } from "@/lib/publicity-diagnostics";
import StatusBadge from "@/components/StatusBadge";

export default async function AdminSuppliersPage() {
  // 公开判定需要：认证/审批轨迹/禁用账号/至少一条公开产品（与 PUBLIC_SUPPLIER_WHERE 同源）
  const suppliers = await prisma.supplier.findMany({
    include: {
      _count: { select: { products: true } },
      users: { where: { status: "DISABLED" }, select: { id: true } },
      products: { where: PUBLIC_PRODUCT_WHERE, select: { id: true }, take: 1 },
    },
    orderBy: { createdAt: "desc" },
  });
  const MEMBER: Record<string, string> = { FREE: "普通会员", BRONZE: "铜牌", SILVER: "银牌", GOLD: "金牌" };

  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-4">
        <h1 className="text-xl font-bold">企业管理</h1>
        <span className="text-sm text-gray-500">共 {suppliers.length} 家企业</span>
      </div>
      <p className="text-xs text-gray-500 mb-3">
        公开判定列与数据库公开规则同源（V2.2 WP1-03）：显示首个失败项，逐项明细见企业详情页。
      </p>
      <div className="bg-white rounded-lg border overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b">
            <tr>
              <th className="text-left p-3">ID</th>
              <th className="text-left p-3">企业名称</th>
              <th className="text-left p-3">地区</th>
              <th className="text-left p-3">产品数</th>
              <th className="text-left p-3">认证状态</th>
              <th className="text-left p-3">公开判定</th>
              <th className="text-left p-3">会员等级</th>
              <th className="text-left p-3">操作</th>
            </tr>
          </thead>
          <tbody>
            {suppliers.map((s) => {
              const summary = summarizePublicity(
                supplierPublicityChecks({
                  verifiedStatus: s.verifiedStatus,
                  approvedAt: s.approvedAt,
                  approvedBy: s.approvedBy,
                  businessLicense: s.businessLicense,
                  disabledUsers: s.users.length,
                  publicProductCount: s.products.length,
                })
              );
              return (
                <tr key={s.id} className="border-b hover:bg-gray-50">
                  <td className="p-3">{s.id}</td>
                  <td className="p-3 font-medium">{s.name}</td>
                  <td className="p-3">{s.province || "-"}</td>
                  <td className="p-3">{s._count.products}</td>
                  <td className="p-3">
                    <StatusBadge domain="supplierVerification" value={s.verifiedStatus} showRawValue />
                  </td>
                  <td className="p-3">
                    {summary.ok ? (
                      <span className="px-2 py-0.5 rounded text-xs bg-green-100 text-green-700">公开</span>
                    ) : (
                      <div>
                        <span className="px-2 py-0.5 rounded text-xs bg-amber-100 text-amber-800">未公开</span>
                        <div className="text-xs text-gray-600 mt-1">
                          {summary.firstFailure?.label}：{summary.firstFailure?.detail}
                        </div>
                        {summary.failures.length > 1 && (
                          <div className="text-[11px] text-gray-400">另有 {summary.failures.length - 1} 项不满足</div>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="p-3">{MEMBER[s.memberLevel] || s.memberLevel}</td>
                  <td className="p-3">
                    <div className="flex gap-2">
                      <a href={`/admin/suppliers/${s.id}`} className="text-blue-600 hover:underline text-xs">查看</a>
                      <a href={`/admin/suppliers/${s.id}/review`} className="text-blue-600 hover:underline text-xs">
                        {s.verifiedStatus === "VERIFIED" ? "复核" : "审核"}
                      </a>
                      <a href={`/admin/suppliers/${s.id}/edit`} className="text-blue-600 hover:underline text-xs">编辑</a>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
