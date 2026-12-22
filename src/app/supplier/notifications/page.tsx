export const dynamic = "force-dynamic";

import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import StatusBadge from "@/components/StatusBadge";
import { NotificationOpenLink, NotificationReadAllButton, NotificationReadButton } from "@/components/NotificationActions";
import { Bell } from "lucide-react";

/**
 * B3-FIX01-02｜供应商站内通知
 * 复用 Notification 表；仅展示当前登录用户的通知，不跨企业共享。
 */
export default async function SupplierNotificationsPage({
  searchParams,
}: {
  searchParams: { page?: string };
}) {
  const s = await auth();
  if (!s) redirect("/login");
  const user = await prisma.user.findUnique({
    where: { email: String((s.user as any).email).toLowerCase() },
    select: { id: true },
  });
  if (!user) redirect("/login");

  const pageSize = 20;
  const page = Math.max(1, parseInt(searchParams.page || "1") || 1);
  const total = await prisma.notification.count({ where: { userId: user.id } });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const notifications = await prisma.notification.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  const hasUnread = notifications.some((n) => !n.readAt);

  return (
    <div className="p-6 max-w-3xl space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-800">消息通知</h1>
          <p className="text-sm text-slate-500 mt-0.5">共 {total} 条通知</p>
        </div>
        {hasUnread ? (
          <NotificationReadAllButton className="text-xs bg-blue-600 text-white rounded-lg px-3 py-1.5 hover:bg-blue-700" />
        ) : (
          <span className="text-xs text-slate-400" data-testid="notifications-all-read">全部已读</span>
        )}
      </div>

      {notifications.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200/80 shadow-sm p-12 text-center text-sm text-slate-400">
          <Bell className="w-8 h-8 mx-auto mb-2 text-slate-300" />
          暂无通知
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-slate-200/80 shadow-sm divide-y divide-slate-100">
          {notifications.map((n) => (
            <div key={n.id.toString()} className={`px-4 py-3 flex gap-3 ${n.readAt ? "opacity-60" : "bg-blue-50/30"}`}>
              <span className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${n.readAt ? "bg-slate-200" : "bg-blue-500"}`} />
              <div className="min-w-0">
                <div className="text-sm font-medium text-slate-800">{n.title}</div>
                {n.content && <div className="text-xs text-slate-500 mt-0.5">{n.content}</div>}
                <div className="text-[11px] text-slate-400 mt-1 flex items-center gap-1 flex-wrap">
                  <span>{new Date(n.createdAt).toLocaleString("zh-CN")}</span>
                  <span>·</span>
                  <StatusBadge domain="notificationType" value={n.type} />
                </div>
                {n.link ? (
                  <NotificationOpenLink
                    id={n.id}
                    link={n.link}
                    className="text-xs text-blue-600 hover:underline mt-1 inline-block"
                  >
                    查看详情 →
                  </NotificationOpenLink>
                ) : (
                  !n.readAt && <NotificationReadButton id={n.id} hasLink={false} />
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <span className="text-slate-500">第 {page} / {totalPages} 页</span>
          <div className="flex gap-2">
            {page > 1 && (
              <a href={`/supplier/notifications?page=${page - 1}`} className="px-3 py-1.5 rounded border border-slate-200 bg-white text-slate-700">
                上一页
              </a>
            )}
            {page < totalPages && (
              <a href={`/supplier/notifications?page=${page + 1}`} className="px-3 py-1.5 rounded border border-slate-200 bg-white text-slate-700">
                下一页
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
