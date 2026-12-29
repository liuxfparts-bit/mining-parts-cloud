import { latestQuoteVersions } from "@/lib/quote-lifecycle";
export const dynamic = "force-dynamic";

import Link from "next/link";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { findSessionUser } from "@/lib/session-user";
import { redirect, notFound } from "next/navigation";
import { closeMyRfq, deleteMyRfq } from "../actions";
import { RfqDangerActions } from "./RfqDangerActions";
import InvitationSection from "./InvitationSection";
import RfqItemsBoard from "./RfqItemsBoard";
import { getRfqEditPolicy } from "@/lib/rfq-edit-policy";
import {
  pendingItemCount,
  summarizeQuoteParticipation,
  type ComparisonItem,
  type ComparisonQuote,
} from "@/lib/rfq-comparison";
import StatusBadge from "@/components/StatusBadge";
import { formatRfqDeadline } from "@/lib/rfq-deadline";

function supplierRfqLink(
  rfq: {
    id: number;
    visibility: string;
    businessAuthenticity: string;
    matchedSuppliers: string | null;
  }
): { url: string; note: string } | null {
  if (rfq.businessAuthenticity !== "REAL") return null;

  let matchedCount = 0;
  if (rfq.visibility === "MATCHED_SUPPLIERS") {
    try {
      const parsed: unknown = JSON.parse(rfq.matchedSuppliers || "[]");
      if (Array.isArray(parsed)) {
        matchedCount = parsed.filter(
          (v) => typeof v === "number" && Number.isInteger(v) && v > 0
        ).length;
      }
    } catch {
      matchedCount = 0;
    }
  }

  if (rfq.visibility !== "PUBLIC" && !(rfq.visibility === "MATCHED_SUPPLIERS" && matchedCount > 0)) {
    return null;
  }

  const base = (process.env.NEXT_PUBLIC_SITE_URL || process.env.APP_URL || "https://www.kuangpeiyun.com").replace(
    /\/$/,
    ""
  );
  return {
    url: `${base}/rfq/${rfq.id}`,
    note:
      rfq.visibility === "PUBLIC"
        ? "公开询价链接：获得链接的人可查看公开询价页，仍需遵守登录、认证和门禁规则。"
        : "定向询价链接：仅已匹配供应商登录后可查看，不绕过登录、企业认证或 G4 门禁。",
  };
}

export default async function BuyerRfqDetail({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: { invPage?: string; invPageSize?: string; edit?: string };
}) {
  const id = parseInt(params.id);
  if (isNaN(id)) notFound();

  const s = await auth();
  if (!s) redirect("/login");
  const user = await findSessionUser(s, {
    id: true, role: true, status: true, buyerCompanyId: true,
  });
  if (!user || user.status !== "ACTIVE") redirect("/login");

  // 服务端归属校验：发布者本人 或 同企业成员（主子账号共享）可查看；编辑再按独立策略收紧。
  const rfqBase = await prisma.rFQ.findUnique({
    where: { id },
    select: {
      id: true,
      title: true,
      rfqNo: true,
      status: true,
      createdAt: true,
      userID: true,
      companyID: true,
      visibility: true,
      businessAuthenticity: true,
      matchedSuppliers: true,
      contactName: true,
      contactPhone: true,
      deliveryLocation: true,
      deliveryDate: true,
      incoterm: true,
      expiresAt: true,
      deadlineSource: true,
      deadlineTimeZone: true,
      deadlineLocalValue: true,
      deadlineRecordedAt: true,
    },
  });
  if (!rfqBase) notFound();
  const sameCompany =
    rfqBase.companyID != null && user.buyerCompanyId != null && rfqBase.companyID === user.buyerCompanyId;
  if (rfqBase.userID !== user.id && !sameCompany) notFound();

  const editPolicy = await getRfqEditPolicy(id, {
    id: user.id,
    role: user.role,
    buyerCompanyId: user.buyerCompanyId,
  });

  // 采购明细固定一级结构：一次读取全部 Item，不再因分页或无报价而隐藏。
  const items = (await prisma.rFQItem.findMany({
    where: { rfqId: id },
    include: { partNumber: true },
    orderBy: { seq: "asc" },
  })) as ComparisonItem[];

  // 供应商报价全量读取；分项归属只认 QuoteItem.rfqItemId。
  const quotes = (await prisma.quote.findMany({
    where: { rfqId: id },
    include: { supplier: true, items: true },
    orderBy: { createdAt: "asc" },
  })) as ComparisonQuote[];

  const totalItems = items.length;
  const operatingQuotes = rfqBase.businessAuthenticity === "REAL" ? quotes.filter(q => q.businessAuthenticity === "REAL") : [];
  const quoteOpen = ["COLLECTING", "QUOTED"].includes(rfqBase.status);
  const terminalMode = ["SELECTED", "CLOSED", "EXPIRED"].includes(rfqBase.status);
  const comparisonQuotes = rfqBase.businessAuthenticity === "REAL" && quoteOpen ? latestQuoteVersions(quotes).filter(q => q.businessAuthenticity === "REAL" && q.status === "PENDING") : [];
  const selectedQuotes = terminalMode
    ? latestQuoteVersions(quotes).filter(q => q.businessAuthenticity === "REAL" && q.status === "ACCEPTED")
    : [];
  const boardQuotes = terminalMode ? selectedQuotes : comparisonQuotes;
  const pendingItems = pendingItemCount(
    items,
    boardQuotes,
    terminalMode ? { acceptedOnly: true } : undefined
  );
  const participation = summarizeQuoteParticipation(rfqBase, quotes);
  const shareLink = supplierRfqLink(rfqBase);

  return (
    <div className="p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link href="/dashboard/rfqs" className="text-sm text-gray-500 hover:text-blue-600">
            ← 返回我的询价
          </Link>
          <h1 className="mt-1 flex flex-wrap items-center gap-2 text-xl font-bold">
            <span className="break-words">{rfqBase.title}</span>
            <StatusBadge domain="rfqStatus" value={rfqBase.status} showRawValue />
          </h1>
          {rfqBase.rfqNo && <p className="mt-0.5 font-mono text-xs text-gray-400">{rfqBase.rfqNo}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {quotes.length > 0 && (
            <a
              href={`/api/rfq/${rfqBase.id}/export`}
              className="inline-block rounded bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700"
            >
              导出报价 (Excel)
            </a>
          )}
          {quoteOpen && (
            <Link
              href={`/dashboard/rfqs/${rfqBase.id}/invite`}
              className="inline-block rounded border border-blue-600 px-4 py-2 text-sm text-blue-600 hover:bg-blue-50"
            >
              邀请供应商报价
            </Link>
          )}
          {editPolicy.canEdit ? (
            <Link
              href={`/dashboard/rfqs/${rfqBase.id}/edit`}
              className="inline-block rounded border border-gray-300 bg-white px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
            >
              编辑询价
            </Link>
          ) : (
            <button
              type="button"
              disabled
              title={editPolicy.reason || "当前不可编辑"}
              className="inline-block cursor-not-allowed rounded border border-gray-200 bg-gray-100 px-4 py-2 text-sm text-gray-400"
            >
              编辑询价
            </button>
          )}
          <RfqDangerActions
            rfqId={rfqBase.id}
            canClose={rfqBase.status === "COLLECTING" || rfqBase.status === "QUOTED" || rfqBase.status === "SELECTED"}
            hasQuotes={quotes.length > 0}
            closeAction={closeMyRfq.bind(null, rfqBase.id)}
            deleteAction={deleteMyRfq.bind(null, rfqBase.id)}
          />
        </div>
      </div>

      {searchParams.edit === "1" && (
        <div className="mb-4 rounded border border-green-200 bg-green-50 px-4 py-2.5 text-sm text-green-700">
          采购明细已更新，供应商看到的是更新后的询价条件。
        </div>
      )}

      {/* 顶部摘要 */}
      <div className="mb-4 rounded-lg border bg-white p-4 sm:p-5">
        <div className="grid grid-cols-2 gap-4 text-sm md:grid-cols-3 lg:grid-cols-6">
          <div>
            <span className="block text-xs text-gray-400">总采购明细</span>
            <span className="font-semibold text-gray-900">{totalItems} 项</span>
          </div>
          <div>
            <span className="block text-xs text-gray-400">当前参与比价供应商</span>
            <span className="font-semibold text-gray-900">{participation.current} 家</span>
            <p className="text-xs text-gray-500">曾报价 {participation.historical} 家 · 已选定 {participation.selected} 家</p>
          </div>
          <div>
            <span className="block text-xs text-gray-400">{terminalMode ? "未覆盖明细" : "待报价明细"}</span>
            <span className={pendingItems > 0 ? "font-semibold text-amber-700" : "font-semibold text-green-700"}>
              {pendingItems} 项
            </span>
          </div>
          <div className="min-w-0">
            <span className="block text-xs text-gray-400">联系人</span>
            <span className="break-words text-gray-700">
              {rfqBase.contactName} {rfqBase.contactPhone}
            </span>
          </div>
          <div>
            <span className="block text-xs text-gray-400">发布时间</span>
            <span className="text-gray-700">{new Date(rfqBase.createdAt).toLocaleDateString("zh-CN")}</span>
          </div>
          {rfqBase.deliveryLocation && (
            <div className="min-w-0">
              <span className="block text-xs text-gray-400">交货地点</span>
              <span className="break-words text-gray-700">{rfqBase.deliveryLocation}</span>
            </div>
          )}
          {rfqBase.deliveryDate && (
            <div>
              <span className="block text-xs text-gray-400">期望交期</span>
              <span className="text-gray-700">{new Date(rfqBase.deliveryDate).toLocaleDateString("zh-CN")}</span>
            </div>
          )}
          {rfqBase.incoterm && (
            <div>
              <span className="block text-xs text-gray-400">贸易条款</span>
              <span className="text-gray-700">{rfqBase.incoterm}</span>
            </div>
          )}
          <div>
            <span className="block text-xs text-gray-400">报价截止</span>
            <span className="text-gray-700">{formatRfqDeadline(rfqBase)}</span>
          </div>
        </div>
        <p className="mt-3 text-[11px] leading-5 text-gray-400">
          当前参与比价按 REAL、待处理且有报价的供应商去重，不表示有效期已核验；曾报价含历史终态，已选定单独计数。
        </p>
        {!editPolicy.canEdit && (
          <p className="mt-2 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">
            编辑受限：{editPolicy.reason}
            {editPolicy.quoteCount > 0
              ? "。本轮不扩充变更版本和供应商通知机制，收到报价后不直接改写实质采购条件。"
              : "。"}
          </p>
        )}
      </div>

      <RfqItemsBoard
        items={items}
        quotes={boardQuotes}
        rfqStatus={rfqBase.status}
        shareUrl={shareLink?.url || null}
        shareNote={shareLink?.note || null}
        terminalMode={terminalMode}
      />

      {operatingQuotes.length > 0 && <div className="mb-4 rounded-lg border bg-white p-4">
        <h2 className="font-bold mb-2">历史报价记录（{quotes.length} 个版本）</h2>
        {operatingQuotes.map(q => <div key={q.id} className="flex flex-wrap gap-2 text-sm py-1">
          <Link href={`/dashboard/quotes/${q.id}`} className="text-blue-600 underline">{q.supplier.shortName || q.supplier.name} · V{q.versionNo}</Link>
          <StatusBadge domain="quoteStatus" value={q.status} showRawValue />
        </div>)}
      </div>}
      {/* 询价邀请仅在仍可报价阶段展示；SELECTED/CLOSED/EXPIRED 不再显示继续邀请入口。 */}
      {quoteOpen && (
        <div id="rfq-invitations" className="scroll-mt-4">
          <InvitationSection
            rfqId={rfqBase.id}
            page={parseInt(searchParams.invPage || "1") || 1}
            pageSize={parseInt(searchParams.invPageSize || "10") || 10}
          />
        </div>
      )}
    </div>
  );
}
