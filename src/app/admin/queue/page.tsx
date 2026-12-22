export const dynamic = "force-dynamic";

import { prisma } from "@/lib/prisma";
import Link from "next/link";
import StatusBadge from "@/components/StatusBadge";

/**
 * V2.2 第二批 WP3-01｜管理员五类待办队列
 * 只读聚合：企业待审 / 产品待审 / 件号待核实 / 历史数据重审 / 搜索无结果。
 * 所有判定复用既有状态字段，不新增表、不改变公开规则。
 */
export default async function AdminQueuePage() {
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);

  const [
    supplierPendingCount,
    productPendingCount,
    partNumberPendingCount,
    partNumberRequestPendingCount,
    legacySupplierCount,
    supplierPending,
    productPending,
    partNumberPending,
    legacySuppliers,
    searchMisses,
    searchMissTotal,
  ] = await Promise.all([
    prisma.supplier.count({ where: { verifiedStatus: "PENDING" } }),
    prisma.product.count({ where: { status: "PENDING" } }),
    prisma.partNumber.count({ where: { verificationStatus: "UNVERIFIED" } }),
    prisma.partNumberRequest.count({ where: { status: "PENDING" } }),
    prisma.supplier.count({ where: { verifiedStatus: "VERIFIED", approvedAt: null } }),
    prisma.supplier.findMany({
      where: { verifiedStatus: "PENDING" },
      orderBy: { createdAt: "asc" },
      take: 8,
      select: { id: true, name: true, createdAt: true, businessLicense: true, certificates: true },
    }),
    prisma.product.findMany({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      take: 8,
      include: { partNumber: { select: { number: true } }, supplier: { select: { name: true } } },
    }),
    prisma.partNumber.findMany({
      where: { verificationStatus: "UNVERIFIED" },
      orderBy: { id: "asc" },
      take: 8,
      select: { id: true, number: true, name: true, publishStatus: true },
    }),
    prisma.supplier.findMany({
      where: { verifiedStatus: "VERIFIED", approvedAt: null },
      orderBy: { id: "asc" },
      take: 8,
      select: { id: true, name: true },
    }),
    prisma.analyticsEvent.groupBy({
      by: ["searchQuery"],
      where: { eventType: "SEARCH_NO_RESULT", createdAt: { gte: since } },
      _count: { _all: true },
      orderBy: { _count: { searchQuery: "desc" } },
      take: 10,
    }),
    prisma.analyticsEvent.count({ where: { eventType: "SEARCH_NO_RESULT", createdAt: { gte: since } } }),
  ]);

  // V2.2 第三批 WP3 补充：适配待审（有证据但未确认）+ 用户反馈待办
  const fitmentPendingCount = await prisma.partNumberEquipment.count({
    where: {
      verificationStatus: { in: ["UNVERIFIED", "CONFLICT"] },
      OR: [{ evidenceSummary: { not: null } }, { sourceReference: { not: null } }],
    },
  });
  const fitmentPending = await prisma.partNumberEquipment.findMany({
    where: {
      verificationStatus: { in: ["UNVERIFIED", "CONFLICT"] },
      OR: [{ evidenceSummary: { not: null } }, { sourceReference: { not: null } }],
    },
    orderBy: { id: "asc" },
    take: 8,
    include: { partNumber: { select: { id: true, number: true } }, equipmentModel: { select: { model: true } } },
  });
  const feedbackEvents = await prisma.analyticsEvent.findMany({
    where: { eventType: { in: ["PN_CORRECTION", "SEARCH_FEEDBACK"] } },
    orderBy: { createdAt: "desc" },
  });
  const feedbackPending = feedbackEvents.filter((e) => ((e.metadata || {}) as any).handled !== true);
  // Independent SQL count: never under-count by filtering after a 50-row page.
  const feedbackCountRows = await prisma.$queryRaw<Array<{ count: number }>>`
    SELECT COUNT(*)::int AS count
    FROM "AnalyticsEvent"
    WHERE "eventType" IN ('PN_CORRECTION', 'SEARCH_FEEDBACK')
      AND COALESCE((metadata->>'handled')::boolean, false) = false
  `;
  const feedbackPendingCount = Number(feedbackCountRows[0]?.count || 0);
  const feedbackList = feedbackPending.slice(0, 8);

  const cards = [
    { key: "supplier", label: "企业待审核", count: supplierPendingCount, href: "/admin/verification" },
    { key: "product", label: "产品待审核", count: productPendingCount, href: "/admin/products?status=PENDING" },
    { key: "pn", label: "件号待核实", count: partNumberPendingCount, href: "/admin/part-numbers" },
    { key: "pnRequest", label: "件号申请待审核", count: partNumberRequestPendingCount, href: "/admin/part-numbers/requests" },
    { key: "fitment", label: "适配待审（有证据未确认）", count: fitmentPendingCount, href: "/admin/part-numbers" },
    { key: "feedback", label: "用户纠错 / 无结果反馈待处理", count: feedbackPendingCount, href: "/admin/feedback" },
    { key: "legacy", label: "历史数据重审（已认证无审批留痕）", count: legacySupplierCount, href: "/admin/suppliers" },
    { key: "miss", label: "近 30 天搜索无结果次数", count: searchMissTotal, href: "/admin/quality" },
  ];

  return (
    <div className="p-6 space-y-5 max-w-6xl">
      <div>
        <h1 className="text-xl font-bold">待办队列</h1>
        <p className="text-xs text-gray-500 mt-1">八类待办实时聚合；点击数字进入对应处理页。反馈数量由独立 SQL 统计，不受列表分页影响。</p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        {cards.map((c) => (
          <Link key={c.key} href={c.href} className="bg-white border rounded-lg p-4 hover:border-blue-400">
            <div className="text-3xl font-bold text-blue-600">{c.count}</div>
            <div className="text-xs text-gray-600 mt-1 leading-4">{c.label}</div>
          </Link>
        ))}
      </div>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold mb-3">企业待审核（前 8 条）</h2>
        {supplierPending.length === 0 ? <p className="text-sm text-gray-500">暂无</p> : (
          <ul className="text-sm divide-y">
            {supplierPending.map((s) => (
              <li key={s.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <span>{s.name}</span>
                <span className="text-xs text-gray-500">
                  材料 {Number(Boolean((s.businessLicense || "").trim())) + Number((s.certificates || "").trim() !== "[]" && (s.certificates || "").trim() !== "")} 项
                </span>
                <Link href={`/admin/suppliers/${s.id}/review`} className="text-xs text-blue-600 hover:underline">进入审核</Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold mb-3">产品待审核（前 8 条）</h2>
        {productPending.length === 0 ? <p className="text-sm text-gray-500">暂无</p> : (
          <ul className="text-sm divide-y">
            {productPending.map((p) => (
              <li key={p.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <span>{p.name} · <span className="font-mono">{p.partNumber?.number}</span> · {p.supplier?.name}</span>
                <Link href="/admin/products?status=PENDING" className="text-xs text-blue-600 hover:underline">处理</Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold mb-3">件号待核实（前 8 条）</h2>
        {partNumberPending.length === 0 ? <p className="text-sm text-gray-500">暂无</p> : (
          <ul className="text-sm divide-y">
            {partNumberPending.map((p) => (
              <li key={p.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <span><span className="font-mono">{p.number}</span> · {p.name}</span>
                <Link href={`/admin/part-numbers/${p.id}`} className="text-xs text-blue-600 hover:underline">进入审核</Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold mb-3">历史数据重审（已认证但无审批时间，前 8 条）</h2>
        {legacySuppliers.length === 0 ? <p className="text-sm text-gray-500">暂无</p> : (
          <ul className="text-sm divide-y">
            {legacySuppliers.map((s) => (
              <li key={s.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <span>{s.name}</span>
                <Link href={`/admin/suppliers/${s.id}/review`} className="text-xs text-blue-600 hover:underline">进入复核</Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold mb-3">搜索无结果（近 30 天，Top 10）</h2>
        {searchMisses.length === 0 ? <p className="text-sm text-gray-500">暂无记录</p> : (
          <ul className="text-sm divide-y">
            {searchMisses.map((m) => (
              <li key={m.searchQuery || "-"} className="py-2 flex items-center justify-between gap-3">
                <span className="font-mono break-all">{m.searchQuery || "（空）"}</span>
                <span className="text-xs text-gray-500">{m._count._all} 次</span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-gray-400 mt-3">记录来源：/api/part-number/search 返回 0 条时写入 AnalyticsEvent（不新建表）。</p>
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold mb-3">适配待审（有证据但未确认，前 8 条）</h2>
        {fitmentPending.length === 0 ? <p className="text-sm text-gray-500">暂无</p> : (
          <ul className="text-sm divide-y">
            {fitmentPending.map((r) => (
              <li key={r.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2 flex-wrap"><span className="font-mono">{r.partNumber.number}</span> <span>↔</span> <span>{r.equipmentModel.model}</span> <StatusBadge domain="fitmentVerification" value={r.verificationStatus} showRawValue /></span>
                <Link href={`/admin/part-numbers/${r.partNumber.id}`} className="text-xs text-blue-600 hover:underline">进入件号审核处理</Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold mb-3">用户纠错 / 无结果反馈（待处理，前 8 条）</h2>
        {feedbackList.length === 0 ? <p className="text-sm text-gray-500">暂无</p> : (
          <ul className="text-sm divide-y">
            {feedbackList.map((e) => (
              <li key={e.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex items-center gap-2 flex-wrap"><StatusBadge domain="feedbackEventType" value={e.eventType} /><span className="font-mono break-all">{e.searchQuery || "-"}</span></span>
                <Link href="/admin/feedback" className="text-xs text-blue-600 hover:underline">进入处理</Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
