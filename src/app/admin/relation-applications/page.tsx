export const dynamic = "force-dynamic";

import Link from "next/link";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import { RELATION_STATUS_LABEL, getRelationReviewCounts } from "@/lib/relation-applications";

const STATUS_CLASS: Record<string, string> = {
  PENDING: "bg-amber-50 text-amber-700 border-amber-200",
  NEEDS_INFO: "bg-orange-50 text-orange-700 border-orange-200",
  APPROVED: "bg-green-50 text-green-700 border-green-200",
  REJECTED: "bg-red-50 text-red-700 border-red-200",
  WITHDRAWN: "bg-gray-100 text-gray-600 border-gray-200",
};

export default async function AdminRelationApplicationsPage({
  searchParams,
}: {
  searchParams: { status?: string; type?: string };
}) {
  const session = await auth();
  if (!session?.user || (session.user as any).role !== "ADMIN") redirect("/login");
  const status = ["PENDING", "NEEDS_INFO", "APPROVED", "REJECTED", "WITHDRAWN"].includes(searchParams.status || "")
    ? searchParams.status
    : "PENDING";

  const [fitments, crossRefs] = await Promise.all([
    searchParams.type === "crossref" ? [] : prisma.partNumberFitmentApplication.findMany({
      where: status === "ALL" ? {} : { status: status as any },
      include: {
        partNumber: { select: { number: true, name: true } },
        supplier: { select: { name: true, slug: true } },
        equipmentModel: { select: { model: true, name: true, brand: { select: { name: true } } } },
        canonicalFitment: { select: { id: true, verificationStatus: true } },
      },
      orderBy: [{ submittedAt: "desc" }],
      take: 100,
    }),
    searchParams.type === "fitment" ? [] : prisma.partNumberCrossReferenceApplication.findMany({
      where: status === "ALL" ? {} : { status: status as any },
      include: {
        sourcePartNumber: { select: { number: true, name: true } },
        targetPartNumber: { select: { number: true, name: true } },
        supplier: { select: { name: true, slug: true } },
        canonicalCrossReference: { select: { id: true, verificationStatus: true, interchangeability: true } },
      },
      orderBy: [{ submittedAt: "desc" }],
      take: 100,
    }),
  ]);

  const pendingCount = await getRelationReviewCounts();

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">设备/替代件关系审核</h1>
          <p className="mt-1 text-sm text-gray-600">只审核候选申请；通过后才写入正式关系并公开。申请与审核记录不会随版本回滚删除。</p>
        </div>
        <div className="flex flex-wrap gap-2 text-sm">
          <Link href="/admin/relation-applications?status=PENDING" title="查看全部待审核关系申请" className="rounded border border-amber-200 bg-amber-50 px-3 py-1.5 text-amber-700 hover:border-amber-400 hover:bg-amber-100">待审核 {pendingCount.pending}</Link>
          <Link href="/admin/relation-applications?status=NEEDS_INFO" title="查看等待供应商补充材料的关系申请" className="rounded border border-orange-200 bg-orange-50 px-3 py-1.5 text-orange-700 hover:border-orange-400 hover:bg-orange-100">待补充 {pendingCount.needsInfo}</Link>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        {["PENDING", "NEEDS_INFO", "APPROVED", "REJECTED", "WITHDRAWN", "ALL"].map((s) => (
          <Link key={s} href={`/admin/relation-applications?status=${s}${searchParams.type ? `&type=${searchParams.type}` : ""}`} className={`rounded border px-3 py-1.5 ${status === s ? "bg-slate-900 text-white" : "bg-white hover:bg-gray-50"}`}>
            {s === "ALL" ? "全部" : RELATION_STATUS_LABEL[s]}
          </Link>
        ))}
        <span className="mx-1 text-gray-300">|</span>
        {[["", "全部类型"], ["fitment", "设备适配"], ["crossref", "替代件"]].map(([value, text]) => (
          <Link key={value} href={`/admin/relation-applications?status=${status}${value ? `&type=${value}` : ""}`} className={`rounded border px-3 py-1.5 ${searchParams.type === value || (!searchParams.type && !value) ? "bg-blue-600 text-white" : "bg-white hover:bg-gray-50"}`}>{text}</Link>
        ))}
      </div>

      {searchParams.type !== "crossref" && (
        <section className="space-y-3">
          <h2 className="text-lg font-bold">设备适配申请（{fitments.length}）</h2>
          {fitments.length === 0 ? <div className="rounded border border-dashed bg-white p-5 text-sm text-gray-500">当前筛选下无设备适配申请。</div> : fitments.map((app) => (
            <Link key={app.id} href={`/admin/relation-applications/${app.id}?kind=fitment`} className="block rounded-lg border bg-white p-4 hover:border-blue-300 hover:shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="font-mono text-base font-bold text-blue-700">{app.partNumber.number}</div>
                  <div className="text-sm text-gray-600">{app.partNumber.name} · {app.equipmentModel ? `${app.equipmentModel.brand?.name || ""} / ${app.equipmentModel.model}` : app.equipmentNameSnapshot || "-"}</div>
                  <div className="mt-1 text-xs text-gray-500">供应商：{app.supplier.name} · 第 {app.revisionNumber} 版 · {new Date(app.submittedAt).toLocaleString("zh-CN", { hour12: false })}</div>
                </div>
                <span className={`rounded border px-2 py-1 text-xs ${STATUS_CLASS[app.status] || ""}`}>{RELATION_STATUS_LABEL[app.status] || app.status}</span>
              </div>
              {app.reviewReason && <p className="mt-2 line-clamp-2 text-xs text-gray-600">{app.status === "NEEDS_INFO" ? "补充材料要求：" : "审核结论 / 说明："}{app.reviewReason}</p>}
            </Link>
          ))}
        </section>
      )}

      {searchParams.type !== "fitment" && (
        <section className="space-y-3">
          <h2 className="text-lg font-bold">替代件 / 交叉引用申请（{crossRefs.length}）</h2>
          {crossRefs.length === 0 ? <div className="rounded border border-dashed bg-white p-5 text-sm text-gray-500">当前筛选下无替代件申请。</div> : crossRefs.map((app) => (
            <Link key={app.id} href={`/admin/relation-applications/${app.id}?kind=crossref`} className="block rounded-lg border bg-white p-4 hover:border-blue-300 hover:shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="text-base"><span className="font-mono font-bold text-blue-700">{app.sourcePartNumber.number}</span> <span className="text-gray-400">→</span> <span className="font-mono font-bold text-blue-700">{app.targetPartNumber.number}</span></div>
                  <div className="text-sm text-gray-600">{app.relationType} · 申报 {app.requestedInterchangeability} · 可信度 {app.confidence}</div>
                  <div className="mt-1 text-xs text-gray-500">供应商：{app.supplier.name} · 第 {app.revisionNumber} 版 · {new Date(app.submittedAt).toLocaleString("zh-CN", { hour12: false })}</div>
                </div>
                <span className={`rounded border px-2 py-1 text-xs ${STATUS_CLASS[app.status] || ""}`}>{RELATION_STATUS_LABEL[app.status] || app.status}</span>
              </div>
              {app.reviewReason && <p className="mt-2 line-clamp-2 text-xs text-gray-600">{app.status === "NEEDS_INFO" ? "补充材料要求：" : "审核结论 / 说明："}{app.reviewReason}</p>}
            </Link>
          ))}
        </section>
      )}
    </div>
  );
}

