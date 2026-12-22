export const dynamic = "force-dynamic";

import { prisma } from "@/lib/prisma";

/**
 * V2.2 第二批 WP3-03｜审计日志联合检索
 * 统一检索 SecurityAuditLog（企业/产品/适配/账号）与 PartNumberAuditLog（件号审核），只读展示。
 */
type Row = {
  id: string;
  at: Date;
  source: "SECURITY" | "PART_NUMBER";
  action: string;
  target: string;
  actor: string;
  detail: string;
};

export default async function AdminAuditPage({
  searchParams,
}: {
  searchParams: { q?: string; source?: string; days?: string };
}) {
  const q = (searchParams.q || "").trim();
  const source = ["ALL", "SECURITY", "PART_NUMBER"].includes(searchParams.source || "ALL") ? (searchParams.source || "ALL") : "ALL";
  const days = Math.min(365, Math.max(1, parseInt(searchParams.days || "30")));
  const since = new Date(Date.now() - days * 24 * 3600 * 1000);

  const security = source === "PART_NUMBER" ? [] : await prisma.securityAuditLog.findMany({
    where: {
      createdAt: { gte: since },
      ...(q ? { OR: [
        { action: { contains: q, mode: "insensitive" as const } },
        { targetId: { contains: q, mode: "insensitive" as const } },
        { summary: { contains: q, mode: "insensitive" as const } },
      ] } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  const partNumber = source === "SECURITY" ? [] : await prisma.partNumberAuditLog.findMany({
    where: {
      createdAt: { gte: since },
      ...(q ? { OR: [
        { action: { contains: q, mode: "insensitive" as const } },
        { reason: { contains: q, mode: "insensitive" as const } },
        { partNumber: { number: { contains: q, mode: "insensitive" as const } } },
      ] } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    include: { partNumber: { select: { number: true } } },
  });

  const rows: Row[] = [
    ...security.map((s) => ({
      id: `S-${s.id}`,
      at: s.createdAt,
      source: "SECURITY" as const,
      action: s.action,
      target: `${s.targetType}${s.targetId ? `#${s.targetId}` : ""}`,
      actor: s.actorUserId != null ? `#${s.actorUserId}` : "-",
      detail: [s.summary, s.metadata ? JSON.stringify(s.metadata) : ""].filter(Boolean).join(" ").slice(0, 200),
    })),
    ...partNumber.map((p) => ({
      id: `P-${p.id}`,
      at: p.createdAt,
      source: "PART_NUMBER" as const,
      action: p.action,
      target: `${p.partNumber?.number || `#${p.partNumberId}`}${p.oldVerification ? ` ${p.oldVerification}→${p.newVerification} ${p.oldPublishStatus}→${p.newPublishStatus}` : ""}`,
      actor: p.changedById != null ? `#${p.changedById}` : "-",
      detail: (p.reason || "").slice(0, 200),
    })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 100);

  return (
    <div className="p-6 space-y-4 max-w-6xl">
      <div>
        <h1 className="text-xl font-bold">审计日志联合检索</h1>
        <p className="text-xs text-gray-500 mt-1">同时检索安全审计（企业/产品/适配/账号）与件号审核日志，最多展示最近 100 条。</p>
      </div>

      <form method="GET" className="bg-white border rounded-lg p-3 flex flex-wrap gap-2 items-center text-sm">
        <input name="q" defaultValue={q} placeholder="动作 / 对象 / 原因关键词" className="border rounded px-3 py-2 flex-1 min-w-[220px]" />
        <select name="source" defaultValue={source} className="border rounded px-3 py-2">
          <option value="ALL">全部来源</option>
          <option value="SECURITY">安全审计</option>
          <option value="PART_NUMBER">件号审核</option>
        </select>
        <select name="days" defaultValue={String(days)} className="border rounded px-3 py-2">
          {[7, 30, 90, 365].map((d) => <option key={d} value={d}>近 {d} 天</option>)}
        </select>
        <button className="bg-blue-600 text-white px-4 py-2 rounded">检索</button>
        <a href="/admin/audit" className="border px-4 py-2 rounded">重置</a>
      </form>

      <div className="text-xs text-gray-500">命中 {rows.length} 条（安全审计 {security.length} / 件号审核 {partNumber.length}）</div>

      <div className="bg-white border rounded-lg overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 border-b">
            <tr>
              <th className="text-left p-2">时间</th>
              <th className="text-left p-2">来源</th>
              <th className="text-left p-2">动作</th>
              <th className="text-left p-2">对象</th>
              <th className="text-left p-2">操作人</th>
              <th className="text-left p-2">详情</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr><td colSpan={6} className="p-6 text-center text-gray-500">无匹配记录</td></tr>
            ) : rows.map((r) => (
              <tr key={r.id} className="border-b">
                <td className="p-2 whitespace-nowrap">{r.at.toLocaleString("zh-CN")}</td>
                <td className="p-2">{r.source === "SECURITY" ? "安全审计" : "件号审核"}</td>
                <td className="p-2">{r.action}</td>
                <td className="p-2">{r.target}</td>
                <td className="p-2">{r.actor}</td>
                <td className="p-2 text-xs text-gray-600 break-all">{r.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
