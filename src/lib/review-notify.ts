import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

type NotificationClient = Pick<Prisma.TransactionClient, "user" | "notification">;

/**
 * V2.2 第三批 WP1-08｜审核结果站内通知（Phase 1 事务化）
 * 复用既有 Notification 表，向企业下所有账号写入一条审核结果通知，不做额外模型。
 * 传入事务客户端时，状态变更、审计与通知在同一事务提交；通知失败会回滚状态变更。
 * 幂等由调用方的状态守卫 / 条件更新保证：同一状态只成功转换一次，不重复通知。
 */
export async function notifySupplierUsers(
  supplierId: number,
  input: { type?: string; title: string; content?: string; link?: string },
  client: NotificationClient = prisma
): Promise<number> {
  const users = await client.user.findMany({ where: { supplierId }, select: { id: true } });
  if (users.length === 0) return 0;
  await client.notification.createMany({
    data: users.map((u) => ({
      userId: u.id,
      type: input.type || "REVIEW_RESULT",
      title: input.title,
      content: input.content || null,
      link: input.link || null,
    })),
  });
  return users.length;
}
