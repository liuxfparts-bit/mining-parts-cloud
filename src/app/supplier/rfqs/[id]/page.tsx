import { mayOfferResubmission } from "@/lib/quote-write";
export const dynamic = "force-dynamic";

import { Suspense } from "react";
import { auth } from "@/lib/auth";
import { findSessionUser } from "@/lib/session-user";
import { canSupplierOperateRfq } from "@/lib/rfq-operating";
import { quoteEditBlock } from "@/lib/quote-lifecycle";
import { evaluateSupplierQuoteQualification } from "@/lib/quote-qualification";
import { prisma } from "@/lib/prisma";
import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import QuoteForm, { type QuoteItemT, type ExistingQuoteT } from "@/components/QuoteForm";
import RfqImages from "@/components/RfqImages";
import { FileText } from "lucide-react";
import StatusBadge from "@/components/StatusBadge";
import { statusLabel } from "@/lib/status-labels";
import { safeUploadList, supplierVisibleBuyerContact } from "@/lib/rfq-dto";
import { formatRfqDeadline } from "@/lib/rfq-deadline";

/** 解析 RFQ/RFQItem 的 images JSON（容错：无效返回空数组） */
function parseImageList(v: string | null): string[] {
  if (!v) return [];
  try {
    const arr = JSON.parse(v);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x) : [];
  } catch {
    return v.split(",").map((s) => s.trim()).filter(Boolean);
  }
}

export default async function SupplierQuotePage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: { resubmit?: string; inv?: string };
}) {
  const id = parseInt(params.id);
  if (isNaN(id)) notFound();

  const session = await auth();
  if (!session?.user) redirect("/login");
  if ((session.user as any).role !== "SUPPLIER") notFound();
  const user = await findSessionUser(session, {
    id: true, supplierId: true, role: true, status: true,
  });
  if (!user?.supplierId || user.role !== "SUPPLIER" || user.status !== "ACTIVE") redirect("/supplier");
  const supplierId = user.supplierId;

  const rfq = await prisma.rFQ.findUnique({
    where: { id },
    select: {
      id: true,
      rfqNo: true,
      title: true,
      status: true,
      createdAt: true,
      expiresAt: true,
      deadlineSource: true,
      deadlineTimeZone: true,
      deadlineLocalValue: true,
      deadlineRecordedAt: true,
      deliveryDate: true,
      deliveryLocation: true,
      incoterm: true,
      contactName: true,
      contactPhone: true,
      images: true,
      attachments: true,
      visibility: true,
      matchedSuppliers: true,
      businessAuthenticity: true,
      userID: true,
      companyID: true,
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
          images: true,
          partNumber: { select: { number: true, slug: true } },
        },
        orderBy: { seq: "asc" },
      },
      quotes: {
        where: { supplierId },
        orderBy: { versionNo: "desc" },
        take: 1,
        select: {
          id: true,
          status: true,
          versionNo: true, businessAuthenticity: true,
          quotedCount: true,
          validUntil: true,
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

  // C-F02：详情属经营入口，先要求 REAL，再用冻结的可见性判定。
  if (!canSupplierOperateRfq(rfq, supplierId)) notFound();

  const closed = !["COLLECTING", "QUOTED"].includes(rfq.status);
  const existing = (rfq.quotes[0] || null) as ExistingQuoteT;
  const items = rfq.items as QuoteItemT[];
  const qualification = await evaluateSupplierQuoteQualification({ supplierId, rfq });
  const target = rfq.quotes[0] ?? null;
  const offer = qualification.ok && await mayOfferResubmission(rfq, target, supplierId);
  const resubmit = offer && searchParams.resubmit === String(target!.id);
  const blocked = searchParams.resubmit && !resubmit
    ? { error: "重新报价目标或资格已变化，请刷新" } : resubmit ? null : quoteEditBlock(target);
  const editable = qualification.ok && !blocked;

  // 邀请 token 校验（属于本 RFQ 且绑定本供应商或待绑定）
  let invitationToken: string | undefined;
  if (searchParams.inv) {
    const inv = await prisma.rFQInvitation.findUnique({
      where: { token: searchParams.inv },
      select: { rfqId: true, supplierId: true },
    });
    if (inv && inv.rfqId === id && (inv.supplierId === null || inv.supplierId === supplierId)) {
      invitationToken = searchParams.inv;
    }
  }

  const rfqImages = safeUploadList(parseImageList(rfq.images), ["rfq-image", "admin-image"]);
  const itemImages = rfq.items
    .map((it) => ({
      seq: it.seq,
      urls: safeUploadList(parseImageList(it.images ?? null), ["rfq-image", "admin-image"]),
    }))
    .filter((x) => x.urls.length > 0);
  const attachments = safeUploadList(parseImageList(rfq.attachments), ["rfq-image", "admin-image"]);
  // D05：供应商默认不获取采购方联系人，走平台既有询价/报价通道。
  const buyerContact = supplierVisibleBuyerContact(rfq);

  return (
    <div className="space-y-4">
      {/* 返回 + 标题 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Link href="/supplier/rfqs" className="text-sm text-slate-500 hover:text-blue-600">← 返回待处理询价</Link>
          <h1 className="text-xl font-bold mt-1 flex items-center gap-2 flex-wrap">
            提交报价
            <StatusBadge domain="rfqStatus" value={rfq.status} showRawValue className="px-2 py-0.5" />
          </h1>
          <p className="text-xs font-mono text-slate-400 mt-0.5">
            {rfq.rfqNo || `#${rfq.id}`} · {rfq.title}
          </p>
          <a href={`/api/bulk/quotes?rfqId=${rfq.id}`} className="text-sm text-blue-600 underline">{editable ? "下载报价 Excel 模板" : "下载报价 Excel 模板（仅供参考）"}</a>
          {editable && <Link href={`/supplier/quotes/bulk?rfqId=${rfq.id}${resubmit ? "&resubmit=" + target!.id : ""}`} className="ml-3 text-sm text-blue-600 underline">报价 Excel 批量导入（含有效期）</Link>}
        </div>
      </div>

      {/* ===== 询价基本信息 ===== */}
      <div className="bg-white rounded-xl border border-slate-200/80 shadow-sm p-5">
        <h2 className="font-semibold text-sm text-slate-700 mb-3">询价基本信息</h2>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
          <div>
            <span className="text-xs text-slate-400 block">采购商</span>
            <span className="text-slate-700">{buyerContact.name || "平台内采购方"}</span>
            {buyerContact.phone && <span className="text-xs text-slate-400 block mt-0.5">{buyerContact.phone}</span>}
          </div>
          <div>
            <span className="text-xs text-slate-400 block">发布时间</span>
            <span className="text-slate-700">{new Date(rfq.createdAt).toLocaleString("zh-CN")}</span>
          </div>
          <div>
            <span className="text-xs text-slate-400 block">报价截止</span>
            <span className="text-slate-700">
              {formatRfqDeadline(rfq)}
            </span>
          </div>
          <div>
            <span className="text-xs text-slate-400 block">采购明细</span>
            <span className="text-slate-700">{items.length} 项</span>
            {existing && existing.quotedCount > 0 && (
              <span className="text-xs text-amber-600 block mt-0.5">已报价 {existing.quotedCount}/{items.length} 项</span>
            )}
          </div>
          {rfq.deliveryLocation && (
            <div>
              <span className="text-xs text-slate-400 block">交货地点</span>
              <span className="text-slate-700">{rfq.deliveryLocation}</span>
            </div>
          )}
          {rfq.incoterm && (
            <div>
              <span className="text-xs text-slate-400 block">贸易条款</span>
              <span className="text-slate-700">{rfq.incoterm}</span>
            </div>
          )}
          {rfq.deliveryDate && (
            <div>
              <span className="text-xs text-slate-400 block">期望交期</span>
              <span className="text-slate-700">{new Date(rfq.deliveryDate).toLocaleDateString("zh-CN")}</span>
            </div>
          )}
        </div>
      </div>

      {/* ===== 询价图片 / 图纸 / 附件 ===== */}
      {(rfqImages.length > 0 || itemImages.length > 0 || attachments.length > 0) && (
        <div className="bg-white rounded-xl border border-slate-200/80 shadow-sm p-5">
          <h2 className="font-semibold text-sm text-slate-700 mb-3">询价图片 / 图纸 / 附件</h2>
          {rfqImages.length > 0 && (
            <div className="mb-3">
              <div className="text-xs text-slate-400 mb-1.5">询价图片</div>
              <RfqImages urls={rfqImages} />
            </div>
          )}
          {itemImages.map((g) => (
            <div key={g.seq} className="mb-3">
              <div className="text-xs text-slate-400 mb-1.5">Item {g.seq} 图片 / 图纸</div>
              <RfqImages urls={g.urls} size="sm" />
            </div>
          ))}
          {attachments.length > 0 && (
            <div>
              <div className="text-xs text-slate-400 mb-1.5">附件</div>
              <div className="flex flex-wrap gap-2">
                {attachments.map((u) => (
                  <a
                    key={u}
                    href={u}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center gap-1 border rounded px-2 py-1 text-xs bg-slate-50 hover:bg-slate-100"
                  >
                    <FileText className="w-3 h-3 text-slate-400" />
                    <span className="max-w-[180px] truncate text-blue-600">{u.split("/").pop()}</span>
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ===== 报价表单（含完整采购明细，逐项填写报价） ===== */}
      {closed ? (
        <div className="bg-white rounded-xl border border-slate-200/80 shadow-sm p-8 text-center text-sm text-slate-400">
          该询价已关闭（{statusLabel("rfqStatus", rfq.status)}），无法继续报价。
        </div>
      ) : !editable ? (
        <div className="rounded-xl border bg-white p-6 text-sm">
          <p>{!qualification.ok ? qualification.error : blocked?.error}</p>
          {offer && !resubmit && <a className="text-blue-600 underline" href={`/rfq/${rfq.id}/quote?resubmit=${target!.id}`}>重新报价</a>}
          {rfq.quotes[0] && <Link href={`/supplier/quotes/${rfq.quotes[0].id}`} className="text-blue-600 underline">查看历史报价与附件</Link>}
        </div>
      ) : (
        <Suspense fallback={<div className="p-8 text-center text-sm text-slate-400">加载报价表单…</div>}>
          <QuoteForm
            rfqId={rfq.id}
            supplierId={supplierId}
            items={items}
            key={`${target?.id ?? 0}-${resubmit}`} resubmitTarget={resubmit ? target! : undefined} existing={resubmit ? null : existing}
            invitationToken={invitationToken}
            successRedirect="/supplier/quotes"
          />
        </Suspense>
      )}
    </div>
  );
}
