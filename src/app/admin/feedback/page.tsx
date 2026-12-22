export const dynamic = "force-dynamic";

import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { resolveFeedback } from "./actions";
import StatusBadge from "@/components/StatusBadge";

/** V2.2 第三批 WP3-05｜管理员反馈待办 */
export default async function AdminFeedbackPage() {
  const events = await prisma.analyticsEvent.findMany({
    where: { eventType: { in: ["PN_CORRECTION", "SEARCH_FEEDBACK"] } },
    orderBy: { createdAt: "desc" },
    take: 60,
  });
  const rows = events.map((e) => ({ e, meta: (e.metadata || {}) as Record<string, any> }));
  const pending = rows.filter((r) => r.meta.handled !== true);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-bold text-slate-800">用户反馈与纠错</h1>
        <p className="text-sm text-slate-500 mt-0.5">共 {rows.length} 条，待处理 {pending.length} 条。来源：件号详情纠错、搜索无结果反馈。</p>
      </div>

      {[...pending, ...rows.filter((r) => r.meta.handled === true)].map(({ e, meta }) => (
        <div key={e.id} className="bg-white border rounded-xl p-4 space-y-2">
          <div className="flex items-center gap-2 flex-wrap text-xs">
            <span className={`px-2 py-0.5 rounded ${meta.handled ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700"}`}>
              {meta.handled ? "已处理" : "待处理"}
            </span>
            <span className="text-slate-500"><StatusBadge domain="feedbackEventType" value={e.eventType} /></span>
            {e.searchQuery && <span className="font-mono text-slate-700">{e.searchQuery}</span>}
            {e.entityId && <Link href={`/admin/part-numbers/${e.entityId}`} className="text-blue-600 hover:underline">查看件号 {e.entityId}</Link>}
            <span className="ml-auto text-slate-400">{e.createdAt.toISOString().replace("T", " ").slice(0, 16)}</span>
          </div>
          <p className="text-sm text-slate-700 whitespace-pre-wrap">{String(meta.message || "")}</p>
          {!meta.handled && (
            <form action={async () => { "use server"; await resolveFeedback(e.id); }}>
              <button className="text-xs bg-blue-600 text-white rounded-lg px-3 py-1.5 hover:bg-blue-700">标记为已处理</button>
            </form>
          )}
        </div>
      ))}
    </div>
  );
}
