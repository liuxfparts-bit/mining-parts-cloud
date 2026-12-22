export const dynamic = "force-dynamic";

import { prisma } from "@/lib/prisma";
import { PUBLIC_SUPPLIER_IDENTITY_WHERE } from "@/lib/public-product";
import { PUBLIC_PRODUCT_WHERE } from "@/lib/public-product";
import { PUBLIC_PN_WHERE, PUBLIC_FITMENT_WHERE } from "@/lib/part-number";

/**
 * V2.2 第二批 WP3-02｜数据质量看板
 * 全部指标为只读统计，口径与公开规则 / 审核字段同源，不做任何写入。
 */
const pct = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 1000) / 10}%` : "-");

export default async function AdminQualityPage() {
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);

  const [
    suppliersTotal, suppliersPublic,
    productsTotal, productsPublic,
    pnTotal, pnPublic,
    pnMissingNormalized, pnVerifiedNoEvidence,
    fitmentTotal, fitmentPublic, fitmentVerifiedNoEvidence,
    xrefTotal, xrefVerified, xrefCandidate,
    searchMiss30d, audit30d, pnAudit30d,
  ] = await Promise.all([
    prisma.supplier.count(),
    prisma.supplier.count({ where: PUBLIC_SUPPLIER_IDENTITY_WHERE }),
    prisma.product.count(),
    prisma.product.count({ where: PUBLIC_PRODUCT_WHERE }),
    prisma.partNumber.count(),
    prisma.partNumber.count({ where: PUBLIC_PN_WHERE }),
    prisma.partNumber.count({ where: { OR: [{ normalizedPartNumber: null }, { normalizedPartNumber: "" }] } }),
    prisma.partNumber.count({
      where: { verificationStatus: "VERIFIED", OR: [{ sourceFiles: null }, { sourceFiles: "" }, { evidenceSummary: null }, { evidenceSummary: "" }] },
    }),
    prisma.partNumberEquipment.count(),
    prisma.partNumberEquipment.count({ where: PUBLIC_FITMENT_WHERE }),
    prisma.partNumberEquipment.count({
      where: { verificationStatus: "VERIFIED", OR: [{ evidenceSummary: null }, { evidenceSummary: "" }, { sourceReference: null }, { sourceReference: "" }] },
    }),
    prisma.partNumberCrossReference.count(),
    prisma.partNumberCrossReference.count({ where: { verificationStatus: "VERIFIED" } }),
    prisma.partNumberCrossReference.count({ where: { verificationStatus: "CANDIDATE" } }),
    prisma.analyticsEvent.count({ where: { eventType: "SEARCH_NO_RESULT", createdAt: { gte: since } } }),
    prisma.securityAuditLog.count({ where: { createdAt: { gte: since } } }),
    prisma.partNumberAuditLog.count({ where: { createdAt: { gte: since } } }),
  ]);

  const groups: { title: string; rows: { label: string; value: string; note?: string }[] }[] = [
    {
      title: "供应商",
      rows: [
        { label: "企业总数", value: String(suppliersTotal) },
        { label: "满足公开身份条件", value: `${suppliersPublic}（${pct(suppliersPublic, suppliersTotal)}）`, note: "VERIFIED + approvedAt/By + 无禁用账号" },
      ],
    },
    {
      title: "产品",
      rows: [
        { label: "产品总数", value: String(productsTotal) },
        { label: "公开产品", value: `${productsPublic}（${pct(productsPublic, productsTotal)}）`, note: "PUBLISHED + VERIFIED + 公开件号 + 公开供应商" },
      ],
    },
    {
      title: "件号",
      rows: [
        { label: "件号总数", value: String(pnTotal) },
        { label: "公开件号", value: `${pnPublic}（${pct(pnPublic, pnTotal)}）`, note: "VERIFIED + READY" },
        { label: "缺 normalizedPartNumber", value: String(pnMissingNormalized), note: "影响规范化精确匹配覆盖率" },
        { label: "已 VERIFIED 但缺来源/证据摘要", value: String(pnVerifiedNoEvidence), note: "应补齐证据" },
      ],
    },
    {
      title: "设备适配关系",
      rows: [
        { label: "适配关系总数", value: String(fitmentTotal) },
        { label: "公开适配关系", value: `${fitmentPublic}（${pct(fitmentPublic, fitmentTotal)}）`, note: "关系 VERIFIED + 设备 ACTIVE" },
        { label: "已 VERIFIED 但缺关系证据", value: String(fitmentVerifiedNoEvidence), note: "WP1-05 复核对象" },
      ],
    },
    {
      title: "交叉引用",
      rows: [
        { label: "总数", value: String(xrefTotal) },
        { label: "已验证", value: `${xrefVerified}（${pct(xrefVerified, xrefTotal)}）`, note: "仅已验证关系对外展示" },
        { label: "待核实", value: String(xrefCandidate) },
      ],
    },
    {
      title: "运营记录（近 30 天）",
      rows: [
        { label: "搜索无结果次数", value: String(searchMiss30d) },
        { label: "安全审计事件", value: String(audit30d) },
        { label: "件号审核日志", value: String(pnAudit30d) },
      ],
    },
  ];

  return (
    <div className="p-6 space-y-5 max-w-5xl">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">数据质量看板</h1>
          <p className="text-xs text-gray-500 mt-1">指标口径与公开规则同源；本页只读，不修改任何数据。</p>
        </div>
        <a
          href="/admin/quality/readiness"
          className="text-sm border border-blue-200 bg-blue-50 text-blue-700 rounded px-3 py-1.5 hover:bg-blue-100"
        >
          查看设备与供应产品就绪度 →
        </a>
      </div>
      {groups.map((g) => (
        <section key={g.title} className="bg-white border rounded-lg p-5">
          <h2 className="font-semibold mb-3">{g.title}</h2>
          <table className="w-full text-sm">
            <tbody>
              {g.rows.map((r) => (
                <tr key={r.label} className="border-t">
                  <td className="py-2 pr-4 text-gray-600">{r.label}</td>
                  <td className="py-2 pr-4 font-medium">{r.value}</td>
                  <td className="py-2 text-xs text-gray-400">{r.note || ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </div>
  );
}
