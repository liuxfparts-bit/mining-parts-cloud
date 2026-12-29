import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

type SessionWithUserId = {
  user?: {
    id?: unknown;
  } | null;
} | null;

/**
 * Auth.js JWT 回调已把数据库 user.id 写入 token/session。
 * 业务查库只接受该服务端签发的正整数 ID，不再使用可能存在大小写历史差异的 email。
 */
export function sessionUserId(session: SessionWithUserId): number | null {
  const raw = session?.user?.id;
  const id = typeof raw === "number" ? raw : Number(raw);
  return Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

export async function findSessionUser<T extends Prisma.UserSelect>(
  session: SessionWithUserId,
  select: T
) {
  const id = sessionUserId(session);
  if (id === null) return null;
  return prisma.user.findUnique({ where: { id }, select });
}
