import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { adminDisableGuard } from "@/lib/admin-account-guards";

class AdminDisableError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if ((session?.user as any)?.role !== "ADMIN") {
    return NextResponse.json({ ok: false, message: "无权限" }, { status: 403 });
  }

  const actorUserId = Number((session?.user as any)?.id);
  const body = await req.json().catch(() => ({}));
  const userId = Number(body.userId);
  const reason = String(body.reason || "").trim();

  if (!Number.isInteger(actorUserId) || actorUserId <= 0) {
    return NextResponse.json({ ok: false, message: "当前管理员身份无效" }, { status: 403 });
  }
  if (!Number.isInteger(userId) || userId <= 0) {
    return NextResponse.json({ ok: false, message: "用户参数无效" }, { status: 400 });
  }
  if (!reason) {
    return NextResponse.json({ ok: false, message: "禁用原因必填" }, { status: 400 });
  }
  if (reason.length > 500) {
    return NextResponse.json({ ok: false, message: "禁用原因不能超过 500 字" }, { status: 400 });
  }
  if (userId === actorUserId) {
    return NextResponse.json({ ok: false, message: "管理员不能禁用自己的当前登录账号" }, { status: 400 });
  }

  try {
    const result = await prisma.$transaction(
      async (tx) => {
        const target = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, role: true, status: true },
        });
        if (!target) throw new AdminDisableError(404, "用户不存在");

        const activeAdminCount = await tx.user.count({
          where: { role: "ADMIN", status: "ACTIVE" },
        });
        const guard = adminDisableGuard({
          actorUserId,
          targetUserId: target.id,
          targetRole: target.role,
          targetStatus: target.status,
          activeAdminCount,
        });
        if (!guard.ok) throw new AdminDisableError(guard.code === "INVALID_TARGET" ? 400 : 409, guard.message);

        const update = await tx.user.updateMany({
          where: { id: userId, role: "ADMIN", status: "ACTIVE" },
          data: { status: "DISABLED", sessionVersion: { increment: 1 } },
        });
        if (update.count !== 1) {
          throw new AdminDisableError(409, "账号状态已发生变化，请刷新后重试");
        }

        const disabled = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, status: true, sessionVersion: true },
        });
        if (!disabled) throw new AdminDisableError(409, "账号状态更新失败");

        await tx.securityAuditLog.create({
          data: {
            actorUserId,
            action: "ADMIN_ACCOUNT_DISABLED",
            targetType: "USER",
            targetId: String(userId),
            summary: `管理员账号已禁用：${reason}`,
            metadata: {
              targetEmail: disabled.email,
              targetRole: target.role,
              fromStatus: target.status,
              toStatus: disabled.status,
              reason,
              actorUserId,
              operatedAt: new Date().toISOString(),
              sessionVersion: disabled.sessionVersion,
            },
          },
        });

        return disabled;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    return NextResponse.json({ ok: true, userId: result.id, status: result.status });
  } catch (error) {
    if (error instanceof AdminDisableError) {
      return NextResponse.json({ ok: false, message: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, message: "禁用失败，请刷新后重试" }, { status: 500 });
  }
}
