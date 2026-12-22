"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";

/**
 * 通知已读（KPY-OPS-03）
 * 只写 Notification.readAt，不触碰产品状态与审核记录；产品待办与通知已读相互独立。
 * 供应商端与采购商端共用本文件，因此两个端的路径全部失效缓存。
 */

async function currentUserId(): Promise<number> {
  const session = await auth();
  const email = (session?.user as any)?.email;
  if (!email) redirect("/login");
  const user = await prisma.user.findUnique({
    where: { email: String(email).toLowerCase() },
    select: { id: true },
  });
  if (!user) redirect("/login");
  return user.id;
}

function revalidateNotificationSurfaces() {
  revalidatePath("/supplier/notifications");
  revalidatePath("/supplier");
  revalidatePath("/supplier/products");
  revalidatePath("/dashboard/notifications");
  revalidatePath("/dashboard");
}

export async function markNotificationsRead() {
  const userId = await currentUserId();
  await prisma.notification.updateMany({
    where: { userId, readAt: null },
    data: { readAt: new Date() },
  });
  revalidateNotificationSurfaces();
}

/** 单条标记已读；只能改当前登录用户自己的通知。 */
export async function markNotificationRead(id: number) {
  const userId = await currentUserId();
  await prisma.notification.updateMany({
    where: { id, userId, readAt: null },
    data: { readAt: new Date() },
  });
  revalidateNotificationSurfaces();
}

/** 点“查看详情”：先标记该条已读，再跳转。链接只允许站内相对路径。 */
export async function markNotificationReadAndGo(id: number, link: string | null) {
  await markNotificationRead(id);
  const safe = link && /^\/(?!\/)[^\s]*$/.test(link) ? link : null;
  if (safe) redirect(safe);
}
