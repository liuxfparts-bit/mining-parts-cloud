"use server";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";

/** V2.2 第三批 WP3-05 + Phase 1｜把用户反馈标记为已处理，并写安全审计（事务 + 幂等） */
export async function resolveFeedback(id: bigint) {
  const session = await auth();
  if (!session?.user || (session.user as any).role !== "ADMIN") throw new Error("Forbidden");
  const adminIdRaw = (session.user as any).id;
  const adminId = Number.isNaN(Number(adminIdRaw)) ? null : Number(adminIdRaw);

  await prisma.$transaction(async (tx) => {
    const event = await tx.analyticsEvent.findUnique({ where: { id } });
    if (!event) throw new Error("反馈记录不存在");
    const prev = (event.metadata || {}) as Record<string, any>;
    // 已处理：并发/重放请求直接返回，不重复写审计。
    if (prev.handled === true) return false;

    // 条件更新：只有 metadata.handled 仍为 false 的请求才能赢得本次处理。
    const update = await tx.analyticsEvent.updateMany({
      where: { id, metadata: { path: ["handled"], equals: false } },
      data: { metadata: { ...prev, handled: true, handledBy: adminId, handledAt: new Date().toISOString() } },
    });
    if (update.count !== 1) return false;

    await tx.securityAuditLog.create({
      data: {
        actorUserId: adminId,
        action: "FEEDBACK_HANDLED",
        targetType: "FEEDBACK",
        targetId: String(event.id),
        metadata: { eventType: event.eventType, searchQuery: event.searchQuery },
      },
    });
    return true;
  });

  revalidatePath("/admin/feedback");
  revalidatePath("/admin/queue");
}
