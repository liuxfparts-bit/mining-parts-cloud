import { mayOfferResubmission } from "@/lib/quote-write";
import { Suspense } from "react";
import QuoteForm from "@/components/QuoteForm";
import { prisma } from "@/lib/db";
import { auth } from "@/lib/auth";
import { canSupplierOperateRfq } from "@/lib/rfq-operating";
import { notFound, redirect } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { statusLabel } from "@/lib/status-labels";
import { supplierG1Errors } from "@/lib/public-qualification";
import { quoteEditBlock } from "@/lib/quote-lifecycle";
import { evaluateSupplierQuoteQualification } from "@/lib/quote-qualification";

export const dynamic = "force-dynamic";

export default async function QuotePage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: { resubmit?: string; inv?: string };
}) {
  const id = parseInt(params.id);
  if (isNaN(id)) notFound();

  const s = await auth();
  if (!s?.user) redirect(`/login?token=${encodeURIComponent(searchParams.inv || "")}&redirect=/rfq/${id}/quote`);
  const role = (s.user as any).role;
  if (role !== "SUPPLIER") {
    return (
      <div className="container py-[42px]">
        <div className="max-w-[500px] mx-auto bg-white border border-line rounded-lg p-8 text-center">
          <p className="text-lg font-bold mb-2">仅供应商可提交报价</p>
          <p className="text-sm text-muted">请使用供应商账号登录后再报价。</p>
        </div>
      </div>
    );
  }

  const uid = parseInt(String((s.user as any).id));
  const user = await prisma.user.findUnique({
    where: { id: uid },
    select: {
      id: true,
      supplierId: true,
      role: true,
      status: true,
      supplier: {
        select: {
          id: true,
          name: true,
          shortName: true,
          verifiedStatus: true,
          approvedAt: true,
          approvedBy: true,
          businessLicense: true,
        },
      },
    },
  });
  if (!user || user.role !== "SUPPLIER" || user.status !== "ACTIVE" || !user.supplierId || !user.supplier) {
    return (
      <div className="container py-[42px]">
        <div className="max-w-[500px] mx-auto bg-white border border-line rounded-lg p-8 text-center">
          <p className="text-lg font-bold mb-2">尚未关联供应商档案</p>
          <p className="text-sm text-muted">您的账号未绑定供应商资料，请联系管理员完善后再报价。</p>
        </div>
      </div>
    );
  }

  const rfq = await prisma.rFQ.findUnique({
    where: { id },
    select: {
      id: true,
      rfqNo: true,
      title: true,
      status: true,
      visibility: true,
      businessAuthenticity: true,
      userID: true,
      companyID: true,
      matchedSuppliers: true,
      expiresAt: true,
      deliveryLocation: true,
      incoterm: true,
      items: {
        select: {
          id: true,
          seq: true,
          brandName: true,
          equipmentModel: true,
          productName: true,
          partNumberStr: true,
          quantity: true,
          unit: true,
          description: true,
          partNumber: { select: { number: true, slug: true } },
        },
        orderBy: { seq: "asc" },
      },
      quotes: {
        where: { supplierId: user.supplierId },
        orderBy: { versionNo: "desc" },
        take: 1,
        select: {
          id: true,
          status: true,
          versionNo: true, businessAuthenticity: true,
          quotedCount: true,
          attachments: true,
          items: {
            select: {
              rfqItemId: true,
              unitPrice: true,
              currency: true,
              leadTime: true,
              quality: true,
              quantity: true,
              remarks: true,
            },
          },
        },
      },
    },
  });
  if (!rfq) notFound();
  // C-F02：报价属经营入口，历史/未确认记录不进入报价流程。
  if (!canSupplierOperateRfq(rfq, user.supplierId)) notFound();

  // Phase 1-E / D13: PUBLIC RFQ requires G1-plus; MATCHED/invited keeps the
  // existing invitation permission but shows the supplier's real status.
  const disabledUsers = await prisma.user.count({ where: { supplierId: user.supplierId, status: "DISABLED" } });
  const g1Errors = supplierG1Errors({
    verifiedStatus: user.supplier.verifiedStatus,
    approvedAt: user.supplier.approvedAt,
    approvedBy: user.supplier.approvedBy,
    businessLicense: user.supplier.businessLicense,
    disabledUserCount: disabledUsers,
  });
  const isPublicRfq = rfq.visibility === "PUBLIC";
  const qualification = await evaluateSupplierQuoteQualification({ supplierId: user.supplierId, rfq });
  const target = rfq.quotes[0] ?? null;
  const offer = qualification.ok && await mayOfferResubmission(rfq, target, user.supplierId);
  const resubmit = offer && searchParams.resubmit === String(target!.id);
  const blocked = searchParams.resubmit && !resubmit
    ? { error: "重新报价目标或资格已变化，请刷新" } : resubmit ? null : quoteEditBlock(target);
  const templateHref = `/api/bulk/quotes?rfqId=${rfq.id}`;
  if (isPublicRfq && g1Errors.length > 0 && !qualification.ok && qualification.code === "SUPPLIER_NOT_PUBLICLY_QUALIFIED") {
    return (
      <div className="container py-[42px]">
        <div className="max-w-[560px] mx-auto bg-white border border-line rounded-lg p-8 text-center">
          <p className="text-lg font-bold mb-2">企业认证未满足公开报价条件</p>
          <p className="text-sm text-muted mb-3">
            公开询价要求企业认证完整（营业执照、审批链、无禁用账号）。请先完善企业认证，或通过受邀询价报价。
          </p>
          <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2 text-left">
            {g1Errors.join("；")}
          </p>
          <a href={templateHref} className="text-blue-600 underline">下载报价 Excel 模板（仅供参考）</a>
        </div>
      </div>
    );
  }

  // 校验该 RFQ 是否允许报价（供应商可见性）
  if (!["COLLECTING", "QUOTED"].includes(rfq.status)) {
    return (
      <div className="container py-[42px]">
        <div className="max-w-[500px] mx-auto bg-white border border-line rounded-lg p-8 text-center">
          <p className="text-lg font-bold mb-2">该询价已关闭</p>
          <p className="text-sm text-muted">当前状态：{statusLabel("rfqStatus", rfq.status)}，无法继续报价。</p>
          <a href={templateHref} className="text-blue-600 underline">下载报价 Excel 模板（仅供参考）</a>
        </div>
      </div>
    );
  }

  const existing = rfq.quotes[0] || null;
  if (!qualification.ok || blocked) return (
    <div className="container py-[42px]">
      <p>{!qualification.ok ? qualification.error : blocked?.error}</p>
      <a href={templateHref} className="text-blue-600 underline">下载报价 Excel 模板（仅供参考）</a>
      {offer && !resubmit && <a className="text-blue-600 underline" href={`/rfq/${rfq.id}/quote?resubmit=${target!.id}`}>重新报价</a>}
      {existing && <a href={`/supplier/quotes/${existing.id}`} className="ml-3 text-blue-600 underline">查看历史报价与附件</a>}
    </div>
  );

  // 校验邀请 token 属于本 RFQ（防止用他人 token 提交报价），无效则忽略
  let invitationToken: string | undefined;
  if (searchParams.inv) {
    const inv = await prisma.rFQInvitation.findUnique({
      where: { token: searchParams.inv },
      select: { rfqId: true, supplierId: true },
    });
    if (inv && inv.rfqId === id && (inv.supplierId === null || inv.supplierId === user.supplierId)) {
      invitationToken = searchParams.inv;
    }
  }

  return (
    <div className="container py-[42px]">
      <div className="max-w-[900px] mx-auto">
        <h1 className="text-3xl font-bold mb-2">提交报价</h1>
        <p className="text-muted mb-6">
          询价单 {rfq.rfqNo ? `#${rfq.rfqNo}` : `#${rfq.id}`}: {rfq.title}
          {resubmit ? "（重新报价，请重新填写）" : existing ? "（修改已有报价）" : ""}
        </p>

        {/* RFQ 摘要 */}
        <div className="bg-white border border-line rounded-lg p-5 mb-6 text-sm">
          <div className="flex gap-2 flex-wrap mb-2">
            {rfq.rfqNo && <Badge className="font-mono">{rfq.rfqNo}</Badge>}
            {rfq.items.length > 0 && <Badge variant="secondary">共 {rfq.items.length} 项</Badge>}
            {rfq.deliveryLocation && <Badge variant="outline">交货地: {rfq.deliveryLocation}</Badge>}
            {rfq.incoterm && <Badge variant="outline">{rfq.incoterm}</Badge>}
          </div>
          <p className="text-muted">
            供应商：<b>{user.supplier.shortName || user.supplier.name}</b>
            {existing && <> · 已报价 {existing.quotedCount}/{rfq.items.length} 项</>}
          </p>
          {!isPublicRfq && (
            <p className={`mt-2 text-xs rounded border px-3 py-2 ${g1Errors.length === 0 ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-300 bg-amber-50 text-amber-800"}`}>
              企业认证状态：{user.supplier.verifiedStatus}
              {g1Errors.length === 0 ? "（已满足公开报价条件）" : `（受邀报价可用；未满足公开报价条件：${g1Errors.join("；")}）`}
            </p>
          )}
        </div>

        <a href={templateHref} className="text-blue-600 underline">下载报价 Excel 模板</a>
        <a href={`/supplier/quotes/bulk?rfqId=${rfq.id}${resubmit ? "&resubmit=" + target!.id : ""}`} className="ml-3 text-blue-600 underline">报价 Excel 批量导入（含有效期）</a>
        <Suspense>
          <QuoteForm rfqId={rfq.id} supplierId={user.supplierId} items={rfq.items} key={`${target?.id ?? 0}-${resubmit}`} resubmitTarget={resubmit ? target! : undefined} existing={resubmit ? null : existing} invitationToken={invitationToken} />
        </Suspense>
      </div>
    </div>
  );
}
