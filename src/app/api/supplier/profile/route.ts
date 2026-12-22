import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";

export async function POST(req: Request) {
  const access = await resolveSupplierWriteAccess("PROFILE");
  if (!access.ok) return NextResponse.json({ success: false, message: access.message, code: access.code }, { status: access.status });

  let body: Record<string, unknown>;
  try {
    const raw = await req.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("INVALID");
    body = raw;
  } catch { return NextResponse.json({ success: false, message: "资料格式错误" }, { status: 400 }); }
  const limits: Record<string, number> = { name: 200, contactName: 80, mobile: 40, telephone: 40, email: 254, wechat: 80, whatsapp: 40, province: 80, city: 80, address: 500, mainBusiness: 2000, mainBrands: 2000, mainEquipment: 2000, description: 10000 };
  for (const key of Object.keys(limits)) {
    if (body[key] !== undefined && (typeof body[key] !== "string" || (body[key] as string).length > limits[key])) return NextResponse.json({ success: false, message: "资料字段类型或长度不正确" }, { status: 400 });
  }
  if (body.submitForReview !== undefined && typeof body.submitForReview !== "boolean") return NextResponse.json({ success: false, message: "提交参数错误" }, { status: 400 });
  const cur = await prisma.supplier.findUnique({ where: { id: access.supplierId } });
  if (!cur) return NextResponse.json({ success: false, message: "企业不存在" }, { status: 404 });

  const v = (k: string) => typeof body[k] === "string" ? (body[k] as string).trim() || null : null;
  const data: any = {
    contactName: v("contactName"),
    mobile: v("mobile"),
    telephone: v("telephone"),
    email: v("email"),
    wechat: v("wechat"),
    whatsapp: v("whatsapp"),
    description: v("description"),
  };

  // VERIFIED 企业不允许改基础信息
  if (cur.verifiedStatus !== "VERIFIED") {
    data.name = v("name") || cur.name;
    data.province = v("province");
    data.city = v("city");
    data.address = v("address");
    data.mainBusiness = v("mainBusiness") || "";
    data.mainBrands = v("mainBrands");
    data.mainEquipment = v("mainEquipment");
  }

  const resubmit = body.submitForReview === true;
  if (resubmit) {
    if (cur.verifiedStatus !== "REJECTED") return NextResponse.json({ success: false, message: "审核状态已变化，请刷新后重试" }, { status: 409 });
    if (!data.contactName || !data.mobile || !data.mainBusiness || !data.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) return NextResponse.json({ success: false, message: "重新提交前请完善联系人、手机、邮箱及主营业务" }, { status: 400 });
    data.verifiedStatus = "PENDING";
    // Keep rejection reason and reviewer metadata as review history until the next decision.
  }
  const result = await prisma.supplier.updateMany({ where: { id: access.supplierId, verifiedStatus: cur.verifiedStatus }, data });
  if (result.count !== 1) return NextResponse.json({ success: false, message: "审核状态已变化，请刷新后重试" }, { status: 409 });
  const status = resubmit ? "PENDING" : cur.verifiedStatus;
  const message = resubmit ? "已重新提交审核" : status === "REJECTED" ? "资料已保存，请点击重新提交审核" : status === "PENDING" ? "保存成功，待管理员审核" : "资料已保存";
  return NextResponse.json({ success: true, message, verifiedStatus: status });
}
