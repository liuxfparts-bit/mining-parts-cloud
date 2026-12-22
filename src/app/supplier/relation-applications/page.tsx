export const dynamic = "force-dynamic";

import Link from "next/link";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import { RELATION_STATUS_LABEL, RelationStatus, getSupplierRelationStatusOverview, readReviewHistory } from "@/lib/relation-applications";
import { withdrawCrossReference, withdrawFitment } from "./actions";

const FILTER_STATUSES: RelationStatus[] = ["PENDING", "NEEDS_INFO", "APPROVED", "REJECTED"];
const FILTER_LABEL: Record<string, string> = {
  PENDING: "审核中",
  NEEDS_INFO: "待补充材料",
  APPROVED: "已通过",
  REJECTED: "已驳回",
};

function fmt(date: Date | null | undefined) {
  return date ? new Date(date).toLocaleString("zh-CN", { hour12: false }) : "-";
}

const STATUS_CLASS: Record<string, string> = {
  PENDING: "bg-amber-50 text-amber-700 border-amber-200",
  NEEDS_INFO: "bg-orange-50 text-orange-700 border-orange-200",
  APPROVED: "bg-green-50 text-green-700 border-green-200",
  REJECTED: "bg-red-50 text-red-700 border-red-200",
  WITHDRAWN: "bg-gray-100 text-gray-600 border-gray-200",
};

export default async function RelationApplicationsPage({ searchParams }: { searchParams: { ok?: string; error?: string; status?: string } }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const user = await prisma.user.findUnique({ where: { email: (session.user as any).email }, select: { supplierId: true } });
  if (!user?.supplierId) redirect("/supplier");

  const requestedStatus = typeof searchParams.status === "string" ? searchParams.status : null;
  const statusFilter = requestedStatus && FILTER_STATUSES.includes(requestedStatus as RelationStatus) ? (requestedStatus as RelationStatus) : null;
  const statusWhere = statusFilter ? { status: statusFilter } : {};
  const overview = await getSupplierRelationStatusOverview(user.supplierId);

  const [fitmentApps, crossRefApps, fitmentTotal, crossRefTotal] = await Promise.all([
    prisma.partNumberFitmentApplication.findMany({
      where: { supplierId: user.supplierId, ...statusWhere },
      include: {
        partNumber: { select: { number: true, name: true, slug: true } },
        equipmentModel: { select: { model: true, name: true, brand: { select: { name: true } } } },
        canonicalFitment: { select: { id: true, verificationStatus: true } },
      },
      orderBy: [{ submittedAt: "desc" }],
      take: 50,
    }),
    prisma.partNumberCrossReferenceApplication.findMany({
      where: { supplierId: user.supplierId, ...statusWhere },
      include: {
        sourcePartNumber: { select: { number: true, name: true, slug: true } },
        targetPartNumber: { select: { number: true, name: true } },
        canonicalCrossReference: { select: { id: true, verificationStatus: true, interchangeability: true } },
      },
      orderBy: [{ submittedAt: "desc" }],
      take: 50,
    }),
    prisma.partNumberFitmentApplication.count({ where: { supplierId: user.supplierId, ...statusWhere } }),
    prisma.partNumberCrossReferenceApplication.count({ where: { supplierId: user.supplierId, ...statusWhere } }),
  ]);

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">设备适配与替代件关系申请</h1>
          <p className="mt-1 text-sm text-gray-600">提交候选关系与证据，管理员审核通过后才会写入正式关系并公开。</p>
        </div>
        <Link href="/supplier/relation-applications/new" className="rounded bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700">+ 新建关系申请</Link>
      </div>

      {searchParams.ok && <div className="rounded border border-green-300 bg-green-50 px-4 py-2 text-sm text-green-700">{searchParams.ok}</div>}
      {searchParams.error && <div className="rounded border border-red-300 bg-red-50 px-4 py-2 text-sm text-red-700">{searchParams.error}</div>}

      <section className="rounded-lg border bg-white p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-700">按状态筛选</h2>
          <span className="text-xs text-gray-500">
            当前：{statusFilter ? FILTER_LABEL[statusFilter] : "全部状态"} · 共 {statusFilter ? fitmentTotal + crossRefTotal : overview.counts.total} 条
          </span>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Link
            href="/supplier/relation-applications"
            className={`rounded border px-3 py-1.5 text-xs ${statusFilter ? "bg-white text-gray-700 hover:bg-gray-50" : "border-blue-300 bg-blue-50 text-blue-700 font-medium"}`}
          >
            全部（{overview.counts.total}）
          </Link>
          {FILTER_STATUSES.map((status) => {
            const count = status === "PENDING"
              ? overview.counts.pending
              : status === "NEEDS_INFO"
                ? overview.counts.needsInfo
                : status === "APPROVED"
                  ? overview.counts.approved
                  : overview.counts.rejected;
            const active = statusFilter === status;
            return (
              <Link
                key={status}
                href={`/supplier/relation-applications?status=${status}`}
                className={`rounded border px-3 py-1.5 text-xs ${
                  active
                    ? "border-blue-300 bg-blue-50 text-blue-700 font-medium"
                    : status === "NEEDS_INFO" && count > 0
                      ? "border-orange-300 bg-orange-50 text-orange-700"
                      : "bg-white text-gray-700 hover:bg-gray-50"
                }`}
              >
                {FILTER_LABEL[status]}（{count}）
              </Link>
            );
          })}
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-bold">设备适配申请（{fitmentTotal}）</h2>
          <span className="text-xs text-gray-500">同一供应商同一“件号+设备”只允许一条待审/待补充申请</span>
        </div>
        {fitmentApps.length === 0 ? (
          <div className="rounded border border-dashed bg-white p-5 text-sm text-gray-500">暂无设备适配申请。</div>
        ) : (
          <div className="space-y-3">
            {fitmentApps.map((app) => (
              <article key={app.id} className="rounded-lg border bg-white p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-mono text-base font-bold text-blue-700">{app.partNumber.number}</div>
                    <div className="text-sm text-gray-600">{app.partNumber.name}</div>
                    <div className="mt-1 text-sm">
                      适配设备：{app.equipmentModel ? `${app.equipmentModel.brand?.name || ""} / ${app.equipmentModel.model} · ${app.equipmentModel.name}` : app.equipmentNameSnapshot || "-"}
                    </div>
                  </div>
                  <span className={`rounded border px-2 py-1 text-xs ${STATUS_CLASS[app.status] || STATUS_CLASS.WITHDRAWN}`}>
                    {RELATION_STATUS_LABEL[app.status] || app.status} · 第 {app.revisionNumber} 版
                  </span>
                </div>
                {app.status === "NEEDS_INFO" && (
                  <div className="mt-3 rounded-lg border border-orange-300 bg-orange-50 p-3 text-sm">
                    <div className="font-medium text-orange-800">管理员要求补充材料</div>
                    <div className="mt-1 whitespace-pre-wrap text-orange-900">{app.reviewReason || "请按管理员审核说明补充材料；可查看下方审核轨迹。"}</div>
                    <p className="mt-1 text-xs text-orange-800">请补充证据摘要、来源引用、附件或适用条件后重新提交；重新提交后状态回到“待审核”。</p>
                  </div>
                )}
                <dl className="mt-3 grid gap-2 text-sm md:grid-cols-2">
                  <div><dt className="text-gray-500">证据等级</dt><dd>{app.evidenceStatus}</dd></div>
                  <div><dt className="text-gray-500">提交 / 更新</dt><dd>{fmt(app.submittedAt)} / {fmt(app.updatedAt)}</dd></div>
                  <div className="md:col-span-2"><dt className="text-gray-500">适用条件 / 限制</dt><dd className="whitespace-pre-wrap">{app.applicableConditions || "未填写"}</dd></div>
                  {app.reviewReason && app.status !== "NEEDS_INFO" && <div className="md:col-span-2"><dt className="text-gray-500">审核结论 / 说明</dt><dd className="whitespace-pre-wrap">{app.reviewReason}</dd></div>}
                </dl>
                <div className="mt-3 flex flex-wrap gap-2">
                  {app.status === "NEEDS_INFO" && <Link href={`/supplier/relation-applications/${app.id}/edit`} className="rounded border border-orange-300 bg-orange-50 px-3 py-1.5 text-xs text-orange-700">补充材料并重新提交</Link>}
                  {app.status === "APPROVED" && <Link href={`/supplier/relation-applications/new?partNumberId=${app.partNumberId}&equipmentModelId=${app.equipmentModelId || ""}`} className="rounded border px-3 py-1.5 text-xs text-blue-700">基于新证据提交修订</Link>}
                  {(app.status === "REJECTED" || app.status === "WITHDRAWN") && <Link href={`/supplier/relation-applications/new?partNumberId=${app.partNumberId}&equipmentModelId=${app.equipmentModelId || ""}`} className="rounded border px-3 py-1.5 text-xs text-gray-700">重新申请</Link>}
                  {app.status === "APPROVED" && app.canonicalFitmentId && (
                    <>
                      <span className="text-xs text-green-700">正式关系 #{app.canonicalFitmentId} 已发布</span>
                      <Link href={`/part-number/${app.partNumber.slug}`} className="rounded border border-green-300 bg-green-50 px-3 py-1.5 text-xs text-green-700">查看公开正式关系 →</Link>
                    </>
                  )}
                  {["PENDING", "NEEDS_INFO"].includes(app.status) && (
                    <form action={withdrawFitment}>
                      <input type="hidden" name="id" value={app.id} />
                      <button className="rounded border px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-50">撤回申请</button>
                    </form>
                  )}
                </div>
                {readReviewHistory(app.reviewHistory).length > 0 && (
                  <details className="mt-3 text-xs text-gray-600">
                    <summary className="cursor-pointer">审核轨迹（{readReviewHistory(app.reviewHistory).length}）</summary>
                    <ul className="mt-2 space-y-1">
                      {readReviewHistory(app.reviewHistory).slice(-6).reverse().map((event, idx) => (
                        <li key={`${event.at}-${idx}`} className="rounded bg-gray-50 px-2 py-1">
                          {fmt(new Date(event.at))} · {event.actor} · {event.action}{event.from || event.to ? `（${event.from || "-"} → ${event.to || "-"}）` : ""}{event.reason ? ` · ${event.reason}` : ""}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-bold">替代件 / 交叉引用申请（{crossRefTotal}）</h2>
          <span className="text-xs text-gray-500">供应商只能申报“仅对应”或“有条件替代”</span>
        </div>
        {crossRefApps.length === 0 ? (
          <div className="rounded border border-dashed bg-white p-5 text-sm text-gray-500">暂无替代件关系申请。</div>
        ) : (
          <div className="space-y-3">
            {crossRefApps.map((app) => (
              <article key={app.id} className="rounded-lg border bg-white p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-base"><span className="font-mono font-bold text-blue-700">{app.sourcePartNumber.number}</span> <span className="text-gray-400">→</span> <span className="font-mono font-bold text-blue-700">{app.targetPartNumber.number}</span></div>
                    <div className="mt-1 text-sm text-gray-600">{app.relationType} · 申报级别 {app.requestedInterchangeability}</div>
                  </div>
                  <span className={`rounded border px-2 py-1 text-xs ${STATUS_CLASS[app.status] || STATUS_CLASS.WITHDRAWN}`}>
                    {RELATION_STATUS_LABEL[app.status] || app.status} · 第 {app.revisionNumber} 版
                  </span>
                </div>
                {app.status === "NEEDS_INFO" && (
                  <div className="mt-3 rounded-lg border border-orange-300 bg-orange-50 p-3 text-sm">
                    <div className="font-medium text-orange-800">管理员要求补充材料</div>
                    <div className="mt-1 whitespace-pre-wrap text-orange-900">{app.reviewReason || "请按管理员审核说明补充材料；可查看下方审核轨迹。"}</div>
                    <p className="mt-1 text-xs text-orange-800">请补充证据摘要、来源引用、附件或适用条件后重新提交；重新提交后状态回到“待审核”。</p>
                  </div>
                )}
                <dl className="mt-3 grid gap-2 text-sm md:grid-cols-2">
                  <div><dt className="text-gray-500">证据可信度</dt><dd>{app.confidence}</dd></div>
                  <div><dt className="text-gray-500">提交 / 更新</dt><dd>{fmt(app.submittedAt)} / {fmt(app.updatedAt)}</dd></div>
                  <div className="md:col-span-2"><dt className="text-gray-500">适用条件 / 限制</dt><dd className="whitespace-pre-wrap">{app.applicableConditions || "未填写"}</dd></div>
                  {app.reviewReason && app.status !== "NEEDS_INFO" && <div className="md:col-span-2"><dt className="text-gray-500">审核结论 / 说明</dt><dd className="whitespace-pre-wrap">{app.reviewReason}</dd></div>}
                </dl>
                <div className="mt-3 flex flex-wrap gap-2">
                  {app.status === "NEEDS_INFO" && <Link href={`/supplier/relation-applications/${app.id}/edit`} className="rounded border border-orange-300 bg-orange-50 px-3 py-1.5 text-xs text-orange-700">补充材料并重新提交</Link>}
                  {app.status === "APPROVED" && <Link href={`/supplier/relation-applications/new?partNumberId=${app.sourcePartNumberId}&targetPartNumberId=${app.targetPartNumberId}&relationType=${app.relationType}`} className="rounded border px-3 py-1.5 text-xs text-blue-700">基于新证据提交修订</Link>}
                  {(app.status === "REJECTED" || app.status === "WITHDRAWN") && <Link href={`/supplier/relation-applications/new?partNumberId=${app.sourcePartNumberId}&targetPartNumberId=${app.targetPartNumberId}&relationType=${app.relationType}`} className="rounded border px-3 py-1.5 text-xs text-gray-700">重新申请</Link>}
                  {app.status === "APPROVED" && app.canonicalCrossReferenceId && (
                    <>
                      <span className="text-xs text-green-700">正式关系 #{app.canonicalCrossReferenceId} 已发布 · {app.canonicalCrossReference?.interchangeability || "NONE"}</span>
                      <Link href={`/part-number/${app.sourcePartNumber.slug}`} className="rounded border border-green-300 bg-green-50 px-3 py-1.5 text-xs text-green-700">查看公开正式关系 →</Link>
                    </>
                  )}
                  {["PENDING", "NEEDS_INFO"].includes(app.status) && (
                    <form action={withdrawCrossReference}>
                      <input type="hidden" name="id" value={app.id} />
                      <button className="rounded border px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-50">撤回申请</button>
                    </form>
                  )}
                </div>
                {readReviewHistory(app.reviewHistory).length > 0 && (
                  <details className="mt-3 text-xs text-gray-600">
                    <summary className="cursor-pointer">审核轨迹（{readReviewHistory(app.reviewHistory).length}）</summary>
                    <ul className="mt-2 space-y-1">
                      {readReviewHistory(app.reviewHistory).slice(-6).reverse().map((event, idx) => (
                        <li key={`${event.at}-${idx}`} className="rounded bg-gray-50 px-2 py-1">
                          {fmt(new Date(event.at))} · {event.actor} · {event.action}{event.from || event.to ? `（${event.from || "-"} → ${event.to || "-"}）` : ""}{event.reason ? ` · ${event.reason}` : ""}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
