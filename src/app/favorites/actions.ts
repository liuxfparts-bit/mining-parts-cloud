"use server";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

/**
 * V2.2 第三批 WP4-01｜件号收藏（登录用户）
 * 复用 Favorite 表；未登录跳转登录并回跳原页面。
 * B3-FIX01-01：写入/删除失败必须回显明确错误，不静默假装成功。
 */
export async function toggleFavorite(partNumberId: number, returnPath: string) {
  const session = await auth();
  if (!session?.user) redirect(`/login?next=${encodeURIComponent(returnPath)}`);
  const email = String((session.user as any).email || "").toLowerCase();
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) redirect(`/login?next=${encodeURIComponent(returnPath)}`);

  try {
    const existing = await prisma.favorite.findUnique({
      where: { userId_partNumberId: { userId: user.id, partNumberId } },
    });
    if (existing) {
      await prisma.favorite.delete({ where: { id: existing.id } });
    } else {
      await prisma.favorite.create({ data: { userId: user.id, partNumberId } });
    }
  } catch (e: any) {
    console.error("[favorite] toggle failed", e?.code || e?.message || e);
    const msg = "收藏操作未完成，请稍后重试";
    redirect(`${returnPath}?favoriteError=${encodeURIComponent(msg)}`);
  }

  revalidatePath(returnPath);
  revalidatePath("/dashboard/favorites");
  redirect(returnPath);
}
