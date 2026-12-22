"use client";

import { useRouter } from "next/navigation";
import {
  markNotificationRead,
  markNotificationReadAndGo,
  markNotificationsRead,
} from "@/app/dashboard/notifications/actions";

/**
 * 通知已读按钮（KPY-OPS-03）
 * 服务端动作只负责写 readAt；这里在动作完成后强制 router.refresh()，
 * 让顶栏铃铛未读数与当前列表一起重新取数，不依赖客户端路由缓存。
 */

const BTN = "text-[11px] px-2 py-0.5 rounded border border-slate-200 text-slate-600 hover:bg-slate-100 whitespace-nowrap";

export function NotificationReadAllButton({ className = BTN }: { className?: string }) {
  const router = useRouter();
  return (
    <button
      type="button"
      data-testid="notification-read-all"
      className={className}
      onClick={async () => {
        await markNotificationsRead();
        router.refresh();
      }}
    >
      全部标记为已读
    </button>
  );
}

export function NotificationReadButton({ id, hasLink }: { id: number; hasLink: boolean }) {
  const router = useRouter();
  return (
    <button
      type="button"
      data-testid={`notification-read-${id}`}
      className={BTN}
      onClick={async () => {
        await markNotificationRead(id);
        router.refresh();
      }}
    >
      {hasLink ? "已读并查看" : "标为已读"}
    </button>
  );
}

export function NotificationOpenLink({
  id,
  link,
  children,
  className,
}: {
  id: number;
  link: string;
  children: React.ReactNode;
  className?: string;
}) {
  const router = useRouter();
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        await markNotificationReadAndGo(id, link);
        router.refresh();
      }}
    >
      {children}
    </button>
  );
}
