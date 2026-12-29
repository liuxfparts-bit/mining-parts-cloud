import { validateRegistration } from "@/lib/registration-validation";
import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { bindInvitationToSupplier } from "@/lib/rfq-invitation";
import { writeBusinessEvent } from "@/lib/analytics";
import {
  EmailIdentityConflictError,
  isEmailUniqueConstraintError,
  lockAndAssertEmailAvailable,
} from "@/lib/email-identity";

export async function POST(req: Request) {
  try {
    let raw: unknown;
    try {
      const text = await req.text();
      if (new TextEncoder().encode(text).length > 8192) return NextResponse.json({ success: false, message: "注册信息过长", code: "INVALID_INPUT" }, { status: 413 });
      raw = JSON.parse(text);
    } catch {
      return NextResponse.json({ success: false, message: "注册信息格式错误", code: "INVALID_INPUT" }, { status: 400 });
    }
    const validation = validateRegistration(raw);
    if (!validation.ok) return NextResponse.json({ success: false, message: validation.message, code: "INVALID_INPUT" }, { status: 400 });
    const body = validation.value;
    const { contactName, phone, password, email } = body;
    const requestedRole = body.role;
    const inviteToken = body.token;

    // 邮箱查重在下方各角色创建事务内加 advisory lock 后执行，避免并发大小写注册穿透。
    const passwordHash = await bcrypt.hash(password, 10);

    if (requestedRole === "BUYER") {
      // 采购商：建 User + 默认企业（唯一主账号），企业认证资料后续在「企业认证」页完善
      const buyerName = (body.company || "").trim() || `${contactName}的企业`;
      const createdUser = await prisma.$transaction(async (tx) => {
        const normalizedEmail = await lockAndAssertEmailAvailable(tx, email);
        const user = await tx.user.create({
          data: {
            email: normalizedEmail,
            name: contactName,
            phone,
            passwordHash,
            role: "BUYER",
            status: "ACTIVE",
            isOwner: true,
            company: buyerName,
          },
        });
        const company = await tx.buyerCompany.create({
          data: {
            companyName: buyerName,
            contactName,
            contactPhone: phone,
            verifiedStatus: "UNSUBMITTED",
            level: "NORMAL",
            ownerUserId: user.id,
          },
        });
        await tx.user.update({
          where: { id: user.id },
          data: { buyerCompanyId: company.id },
        });
        return user;
      });
      await writeBusinessEvent({ eventType: "REGISTER", path: "/register", userId: createdUser.id, entityType: "User", entityId: createdUser.id, metadata: { role: "BUYER" } });
      return NextResponse.json({ success: true, message: "注册成功，请登录" });
    }

    // 供应商：必须填企业名
    const company = (body.company || "").trim();
    if (!company) {
      return NextResponse.json({ success: false, message: "供应商注册请填写企业全称" }, { status: 400 });
    }

    const createdUser = await prisma.$transaction(async (tx) => {
      const normalizedEmail = await lockAndAssertEmailAvailable(tx, email);
      const user = await tx.user.create({
        data: {
          email: normalizedEmail,
          name: contactName,
          passwordHash,
          role: "SUPPLIER",
          company,
          phone,
          // 账号状态与认证状态分离：注册即 ACTIVE 可登录，企业是否前台展示由 Supplier.verifiedStatus 控制
          status: "ACTIVE",
        },
      });

      const supplier = await tx.supplier.create({
        data: {
          name: company,
          slug: `co-${Date.now()}-${user.id}`,
          contactName,
          mobile: phone,
          email,
          verifiedStatus: "PENDING",
          memberLevel: "FREE",
          mainBusiness: "",
        },
      });

      await tx.user.update({
        where: { id: user.id },
        data: { supplierId: supplier.id },
      });

      // 外部邀请绑定：注册完成后将公开邀请关联到新供应商（不覆盖原有 supplierId 的邀请）
      if (inviteToken) {
        await bindInvitationToSupplier(inviteToken, supplier.id, tx, {
          companyName: company, contactName, email, phone,
        });
      }
      return user;
    });
    await writeBusinessEvent({ eventType: "REGISTER", path: "/register", userId: createdUser.id, entityType: "User", entityId: createdUser.id, metadata: { role: "SUPPLIER", invited: Boolean(inviteToken) } });

    return NextResponse.json({
      success: true,
      message: "注册成功，请等待管理员审核企业",
      inviteToken: inviteToken || null,
    });
  } catch (e: any) {
    if (e instanceof EmailIdentityConflictError || isEmailUniqueConstraintError(e)) {
      return NextResponse.json({ success: false, message: "该邮箱已注册，请直接登录", code: "EMAIL_EXISTS" }, { status: 409 });
    }
    console.error("register failed", { code: typeof e?.code === "string" ? e.code : "INTERNAL" });
    return NextResponse.json({ success: false, message: "服务器错误，请稍后重试" }, { status: 500 });
  }
}
