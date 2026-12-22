import { NextResponse } from "next/server";
import { stat } from "fs/promises";
import path from "path";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { isOwnedUploadUrl, uploadPrincipal } from "@/lib/upload-policy";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";
import { writeSecurityAudit } from "@/lib/security-audit";
import { uploadRoot } from "@/lib/upload-root";

/**
 * 供应商营业执照保存入口。
 * - SUPPLIER：只能把本人上传的 supplier-license 文件写入本企业；
 * - ADMIN：只能把本人上传的 supplier-license 文件写入指定企业；
 * - 不接收外部 URL，不接受跨 scope、跨主体的路径。
 */
export async function POST(req: Request) {
  const session = await auth();
  const userId = Number((session?.user as any)?.id);
  if (!session?.user || !Number.isInteger(userId) || userId <= 0) {
    return NextResponse.json({ success: false, message: "登录凭证已过期，请重新登录" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const url = typeof body?.url === "string" ? body.url.trim() : "";
  if (!url || url.length > 500) {
    return NextResponse.json({ success: false, message: "证照地址无效" }, { status: 400 });
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, status: true, supplierId: true },
  });
  if (!user || user.status !== "ACTIVE") {
    return NextResponse.json({ success: false, message: "账号当前不可执行此操作" }, { status: 403 });
  }

  let targetSupplierId: number;
  let principal: string;
  if (user.role === "ADMIN") {
    const requestedId = Number(body?.supplierId);
    if (!Number.isInteger(requestedId) || requestedId <= 0) {
      return NextResponse.json({ success: false, message: "目标企业 ID 无效" }, { status: 400 });
    }
    const target = await prisma.supplier.findUnique({ where: { id: requestedId }, select: { id: true } });
    if (!target) {
      return NextResponse.json({ success: false, message: "目标企业不存在" }, { status: 404 });
    }
    targetSupplierId = target.id;
    principal = uploadPrincipal("ADMIN", userId);
  } else {
    const access = await resolveSupplierWriteAccess("BUSINESS");
    if (!access.ok) {
      return NextResponse.json({ success: false, code: access.code, message: access.message }, { status: access.status });
    }
    targetSupplierId = access.supplierId;
    principal = uploadPrincipal("SUPPLIER", access.supplierId);
  }

  if (!isOwnedUploadUrl(url, "supplier-license", principal)) {
    return NextResponse.json({ success: false, message: "证照地址不属于当前上传主体" }, { status: 403 });
  }

  const relative = url.replace(/^\/uploads\//, "").split("/");
  const filePath = path.join(uploadRoot(), ...relative);
  const fileStat = await stat(filePath).catch(() => null);
  if (!fileStat?.isFile()) {
    return NextResponse.json({ success: false, message: "证照文件不存在，请重新上传" }, { status: 400 });
  }

  const updated = await prisma.$transaction(async (tx) => {
    const supplier = await tx.supplier.update({
      where: { id: targetSupplierId },
      data: { businessLicense: url },
      select: { id: true, name: true, businessLicense: true, verifiedStatus: true },
    });
    await writeSecurityAudit(
      {
        actorUserId: userId,
        action: "SUPPLIER_LICENSE_UPDATED",
        targetType: "SUPPLIER",
        targetId: targetSupplierId,
        summary: "企业营业执照已更新",
        metadata: {
          businessLicense: url,
          actorRole: user.role,
          result: "UPDATED",
        },
      },
      tx
    );
    return supplier;
  });

  return NextResponse.json({ success: true, message: "营业执照已保存", supplier: updated });
}
