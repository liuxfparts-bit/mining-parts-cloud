import { Suspense } from "react";
import Link from "next/link";
import RFQForm from "@/components/RFQForm";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { requireVerifiedBuyer } from "@/lib/buyer-company";
import { resolveRfqTarget } from "@/lib/rfq-target";

export const dynamic = "force-dynamic";

export default async function NewRFQPage({
  searchParams,
}: {
  searchParams: {
    partNumber?: string;
    brandName?: string;
    equipmentModel?: string;
    productName?: string;
    supplier?: string;
    product?: string;
    pn?: string;
    source?: string;
  };
}) {
  const supplierSlug = String(searchParams.supplier || "").trim();
  const productId = Number.parseInt(String(searchParams.product || ""), 10);
  const targetResolution =
    supplierSlug || productId
      ? await resolveRfqTarget({ supplierSlug, productId })
      : ({ ok: true, target: null } as const);
  const target = targetResolution.ok ? targetResolution.target : null;
  const targetError = targetResolution.ok ? "" : targetResolution.error;

  const session = await auth();
  let accessNotice = "";
  if (!session?.user) {
    accessNotice = "发布定向询价需要先登录，并完成采购企业认证。当前供应商/产品/件号只保存在本页 URL 中，不含联系人信息。";
  } else {
    const email = String((session.user as any).email || "").trim().toLowerCase();
    const sessionUser = email
      ? await prisma.user.findUnique({
          where: { email },
          select: { id: true, role: true },
        })
      : null;
    if (!sessionUser) {
      accessNotice = "登录状态已失效，请重新登录后返回本页。";
    } else if (sessionUser.role !== "BUYER") {
      accessNotice = "当前账号不是采购商账号，不能发布询价。供应商和管理员账号不会代替采购商提交。";
    } else {
      const gate = await requireVerifiedBuyer(sessionUser.id);
      if (!gate.allowed) {
        accessNotice = `${gate.reason || "采购企业认证未通过"}。完成企业认证后可返回本页继续询价。`;
      }
    }
  }

  const defaultPart = target?.product?.partNumber.number || searchParams.partNumber || "";
  const defaultProductName = target?.product?.name || searchParams.productName || "";
  const defaultBrand = target?.product?.partNumber.brandName || searchParams.brandName || "";

  return (
    <div className="container py-6 md:py-[42px]">
      <div className="mx-auto max-w-[750px]">
        <h1 className="mb-2 text-3xl font-bold">{target ? "向供应商询价" : "发布采购询价"}</h1>
        <p className="mb-6 text-muted">
          {target
            ? "本询价只发送给下方指定供应商，不进入公开询价大厅，也不等同于平台全量匹配。"
            : "填写采购需求，平台将根据件号等信息匹配相关供应商"}
        </p>

        {targetError && (
          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm leading-6 text-red-700">
            定向询价上下文无效：{targetError}。请返回供应商页面重新选择，或移除定向参数后按普通询价发布。
          </div>
        )}

        {accessNotice && (
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm leading-6 text-amber-800">
            <p>{accessNotice}</p>
            {!session?.user ? (
              <Link href="/login" className="mt-2 inline-block font-medium text-amber-900 underline">
                去登录
              </Link>
            ) : (
              <Link href="/dashboard/company" className="mt-2 inline-block font-medium text-amber-900 underline">
                前往企业认证
              </Link>
            )}
          </div>
        )}

        {target && (
          <div className="mb-4 rounded-xl border border-blue-200 bg-blue-50 p-4">
            <p className="text-xs font-medium text-blue-600">定向询价对象</p>
            <p className="mt-1 text-base font-semibold text-slate-800">{target.supplier.name}</p>
            {target.product && (
              <p className="mt-1 text-sm text-slate-600">
                产品：<span className="font-mono font-medium">{target.product.partNumber.number}</span> · {target.product.name}
              </p>
            )}
            <p className="mt-2 text-[11px] leading-5 text-slate-500">
              服务端已重新核验该供应商与产品的公开资格；表单中的供应商和产品为只读上下文。询价只进入该供应商的待报价列表。
            </p>
          </div>
        )}

        <Suspense fallback={<div className="p-8 text-center text-muted">加载中...</div>}>
          <RFQForm
            defaultPart={defaultPart}
            defaultBrand={defaultBrand}
            defaultEquipment={searchParams.equipmentModel || ""}
            defaultProductName={defaultProductName}
            defaultTitle={target?.product ? `${target.product.partNumber.number} ${target.product.name} 询价` : ""}
            target={
              target
                ? {
                    supplierSlug: target.supplier.slug,
                    supplierName: target.supplier.name,
                    productId: target.product?.id || null,
                    partNumber: target.product?.partNumber.number || null,
                  }
                : null
            }
          />
        </Suspense>
      </div>
    </div>
  );
}
