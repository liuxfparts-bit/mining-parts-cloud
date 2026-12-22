"use server";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

/**
 * V2.2 第三批 WP3-05 / WP4-03｜用户纠错与无结果反馈
 * 复用 AnalyticsEvent（不新增表）；metadata 不保存任何联系方式等个人信息。
 * 防重复：同一用户 + 同一对象 + 同一内容 5 分钟内只记一条。
 */
async function currentUserId(): Promise<number | null> {
  const session = await auth();
  if (!session?.user) return null;
  const email = String((session.user as any).email || "").toLowerCase();
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  return user?.id ?? null;
}

async function isDuplicate(eventType: string, userId: number, targetKey: string, message: string): Promise<boolean> {
  const since = new Date(Date.now() - 5 * 60 * 1000);
  const rows = await prisma.analyticsEvent.findMany({
    where: { eventType, createdAt: { gte: since } },
    select: { metadata: true },
    take: 50,
  });
  return rows.some((r) => {
    const m = (r.metadata || {}) as Record<string, any>;
    return m.userId === userId && m.targetKey === targetKey && m.message === message;
  });
}

export async function submitPartNumberCorrection(partNumberId: number, number: string, returnPath: string, formData: FormData) {
  const userId = await currentUserId();
  if (!userId) redirect(`/login?next=${encodeURIComponent(returnPath)}`);
  const message = String(formData.get("message") || "").trim();
  if (message.length < 5 || message.length > 500) {
    redirect(`${returnPath}?feedbackError=${encodeURIComponent("纠错内容需 5-500 字")}#correction`);
  }
  const targetKey = `PN:${partNumberId}`;
  if (await isDuplicate("PN_CORRECTION", userId, targetKey, message)) {
    redirect(`${returnPath}?feedbackError=${encodeURIComponent("该纠错刚刚已提交，请勿重复提交")}#correction`);
  }
  await prisma.analyticsEvent.create({
    data: {
      eventType: "PN_CORRECTION",
      path: returnPath,
      entityType: "PART_NUMBER",
      entityId: partNumberId,
      searchQuery: number,
      metadata: { message, handled: false, userId, targetKey },
    },
  });
  revalidatePath("/admin/feedback");
  redirect(`${returnPath}?feedback=ok#correction`);
}

export async function submitSearchFeedback(formData: FormData) {
  const userId = await currentUserId();
  if (!userId) redirect(`/login?next=${encodeURIComponent("/search")}`);
  const q = String(formData.get("q") || "").trim().slice(0, 200);
  const message = String(formData.get("message") || "").trim();
  if (message.length < 2 || message.length > 500) {
    redirect(`/search?q=${encodeURIComponent(q)}&feedbackError=${encodeURIComponent("请填写 2-500 字反馈内容")}`);
  }
  const targetKey = `Q:${q.toLowerCase()}`;
  if (await isDuplicate("SEARCH_FEEDBACK", userId, targetKey, message)) {
    redirect(`/search?q=${encodeURIComponent(q)}&feedbackError=${encodeURIComponent("该反馈刚刚已提交，请勿重复提交")}`);
  }
  await prisma.analyticsEvent.create({
    data: {
      eventType: "SEARCH_FEEDBACK",
      path: "/search",
      searchQuery: q,
      resultCount: 0,
      metadata: { message, handled: false, userId, targetKey },
    },
  });
  revalidatePath("/admin/feedback");
  redirect(`/search?q=${encodeURIComponent(q)}&feedback=ok`);
}
