import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { auth } from "@/lib/auth";
import { findSessionUser } from "@/lib/session-user";
import {
  EmailIdentityConflictError,
  isEmailUniqueConstraintError,
  lockAndAssertEmailAvailable,
  normalizeAccountEmail,
} from "@/lib/email-identity";
import { prisma } from "@/lib/prisma";

export async function POST(req: NextRequest) {
  const session = await auth();
  const actor = await findSessionUser(session, { id: true, role: true, status: true });
  if (!actor || actor.status !== "ACTIVE" || actor.role !== "ADMIN") {
    return NextResponse.json({ ok: false, message: "无权限" }, { status: 403 });
  }
  const actorUserId = actor.id;
  const body = await req.json().catch(() => ({}));
  const email = normalizeAccountEmail(body.email);
  const name = String(body.name || "").trim();
  const password = String(body.password || "");

  if (!email || !email.includes("@") || name.length < 2) {
    return NextResponse.json({ ok: false, message: "请填写有效邮箱和管理员姓名" }, { status: 400 });
  }
  if (password.length < 12 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    return NextResponse.json({ ok: false, message: "密码至少 12 位，并包含大小写字母和数字" }, { status: 400 });
  }

  const passwordHash = await bcrypt.hash(password, 12);
  try {
    const created = await prisma.$transaction(async (tx) => {
      const normalizedEmail = await lockAndAssertEmailAvailable(tx, email);
      const user = await tx.user.create({
        data: { email: normalizedEmail, name, passwordHash, role: "ADMIN", status: "ACTIVE", emailVerified: new Date() },
      select: { id: true, email: true },
    });
    await tx.securityAuditLog.create({
      data: {
        actorUserId,
        action: "ADMIN_ACCOUNT_CREATED",
        targetType: "USER",
        targetId: String(user.id),
        summary: "Backup administrator account created.",
      },
    });
    return user;
  });

    return NextResponse.json({ ok: true, userId: created.id, email: created.email });
  } catch (error) {
    if (error instanceof EmailIdentityConflictError || isEmailUniqueConstraintError(error)) {
      return NextResponse.json(
        { ok: false, message: "该邮箱已存在，请使用独立的备用管理员邮箱" },
        { status: 409 },
      );
    }
    console.error("create-admin failed", {
      code: error instanceof Error ? error.name : "UNKNOWN",
    });
    return NextResponse.json({ ok: false, message: "服务器错误，请稍后重试" }, { status: 500 });
  }
}
