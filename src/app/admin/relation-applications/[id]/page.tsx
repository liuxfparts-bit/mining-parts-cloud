export const dynamic = "force-dynamic";

import Link from "next/link";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect, notFound } from "next/navigation";
import {
  INTERCHANGEABILITY_LABEL,
  RELATION_STATUS_LABEL,
  readReviewHistory,
} from "@/lib/relation-applications";
import { reviewCrossReference, reviewFitment } from "../actions";

const f = "border rounded px-3 py-2 text-sm w-full bg-white";
const label = "block text-sm font-medium mb-1";

function fmt(date: Date | null | undefined) {
  return date ? new Date(date).toLocaleString("zh-CN", { hour12: false }) : "-";
}

function files(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is { url: string; name: string; size: number; type: string } => {
    if (!v || typeof v !== "object") return false;
    const o = v as Record<string, unknown>;
    return typeof o.url === "string" && typeof o.name === "string";
  });
}

function formatSize(size: unknown) {
  const n = typeof size === "number" && Number.isFinite(size) ? size : 0;
  if (!n) return "";
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function parseReviewNote(text: string) {
  const match = text.match(/^【核对结论】([\s\S]*?)\n【审核说明】([\s\S]*)$/);
  return match ? { conclusion: match[1].trim(), explanation: match[2].trim() } : null;
}

function ReviewNote({ text }: { text: string }) {
  const parts = parseReviewNote(text);
  return (
    <div className="rounded border border-green-200 bg-green-50 p-3 text-sm">
      <div className="font-medium text-green-900">5. 审核员的核对结论与审核说明</div>
      {parts ? (
        <div className="mt-2 space-y-2 text-green-900">
          <div><span className="font-medium">核对结论：</span><span className="whitespace-pre-wrap">{parts.conclusion}</span></div>
          <div><span className="font-medium">审核说明：</span><span className="whitespace-pre-wrap">{parts.explanation}</span></div>
        </div>
      ) : (
        <div className="mt-2 whitespace-pre-wrap text-green-900">{text}</div>
      )}
    </div>
  );
}

export default async function AdminRelationApplicationDetail({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: { kind?: string; ok?: string; error?: string };
}) {
  const session = await auth();
  if (!session?.user || (session.user as any).role !== "ADMIN") redirect("/login");
  const id = Number(params.id);
  if (!Number.isSafeInteger(id) || id <= 0) notFound();

  const fitment = searchParams.kind === "crossref" ? null : await prisma.partNumberFitmentApplication.findUnique({
    where: { id },
    include: {
      partNumber: { select: { number: true, name: true, slug: true, verificationStatus: true, publishStatus: true } },
      supplier: { select: { name: true, slug: true, verifiedStatus: true } },
      submittedBy: { select: { name: true, email: true } },
      reviewedBy: { select: { name: true, email: true } },
      equipmentModel: { select: { model: true, name: true, status: true, brand: { select: { name: true } } } },
      canonicalFitment: { select: { id: true, verificationStatus: true, evidenceStatus: true, evidenceSummary: true } },
    },
  });
  const crossRef = fitment ? null : await prisma.partNumberCrossReferenceApplication.findUnique({
    where: { id },
    include: {
      sourcePartNumber: { select: { number: true, name: true, slug: true, verificationStatus: true, publishStatus: true } },
      targetPartNumber: { select: { number: true, name: true, slug: true, verificationStatus: true, publishStatus: true } },
      supplier: { select: { name: true, slug: true, verifiedStatus: true } },
      submittedBy: { select: { name: true, email: true } },
      reviewedBy: { select: { name: true, email: true } },
      canonicalCrossReference: { select: { id: true, verificationStatus: true, confidence: true, interchangeability: true, evidenceSummary: true } },
    },
  });
  if (!fitment && !crossRef) notFound();

  const sameRelationFitments = fitment
    ? await prisma.partNumberFitmentApplication.findMany({
        where: { relationKey: fitment.relationKey, id: { not: fitment.id } },
        select: { id: true, supplierId: true, supplier: { select: { name: true } }, status: true, revisionNumber: true, submittedAt: true },
        orderBy: { submittedAt: "desc" },
        take: 20,
      })
    : [];
  const sameRelationCrossRefs = crossRef
    ? await prisma.partNumberCrossReferenceApplication.findMany({
        where: { relationKey: crossRef.relationKey, id: { not: crossRef.id } },
        select: { id: true, supplierId: true, supplier: { select: { name: true } }, status: true, revisionNumber: true, submittedAt: true },
        orderBy: { submittedAt: "desc" },
        take: 20,
      })
    : [];

  const canReview = fitment
    ? ["PENDING", "NEEDS_INFO"].includes(fitment.status)
    : crossRef
      ? ["PENDING", "NEEDS_INFO"].includes(crossRef.status)
      : false;
  const evidenceFiles = files(fitment?.evidenceFiles || crossRef?.evidenceFiles);
  const reviewText = fitment?.reviewReason || crossRef?.reviewReason;
  const claim = fitment
    ? `申请件号 ${fitment.partNumber.number} 适配设备 ${fitment.equipmentModel ? `${fitment.equipmentModel.brand?.name || ""} / ${fitment.equipmentModel.model} · ${fitment.equipmentModel.name}` : fitment.equipmentNameSnapshot || "-"}（申报证据等级：${fitment.evidenceStatus}）。`
    : `申请 ${crossRef!.sourcePartNumber.number} 与 ${crossRef!.targetPartNumber.number} 构成 ${crossRef!.relationType} 关系，申报替代级别为 ${crossRef!.requestedInterchangeability}，证据可信度 ${crossRef!.confidence}。`;

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <Link href="/admin/relation-applications" className="text-sm text-blue-600 hover:underline">← 返回审核队列</Link>
      {searchParams.ok && <div className="rounded border border-green-300 bg-green-50 px-4 py-2 text-sm text-green-700">{searchParams.ok}</div>}
      {searchParams.error && <div className="rounded border border-red-300 bg-red-50 px-4 py-2 text-sm text-red-700">{searchParams.error}</div>}

      <section className="rounded-lg border bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold">{fitment ? "设备适配申请" : "替代件关系申请"} #{id}</h1>
            <p className="mt-1 text-sm text-gray-500">
              {fitment ? `${fitment.partNumber.number} · ${fitment.partNumber.name}` : `${crossRef!.sourcePartNumber.number} → ${crossRef!.targetPartNumber.number}`}
            </p>
          </div>
          <span className="rounded border bg-gray-50 px-3 py-1 text-sm">{RELATION_STATUS_LABEL[fitment?.status || crossRef!.status] || (fitment?.status || crossRef!.status)}</span>
        </div>
        <dl className="mt-4 grid gap-3 text-sm md:grid-cols-2">
          <div><dt className="text-gray-500">供应商</dt><dd>{fitment?.supplier.name || crossRef?.supplier.name} · {fitment?.supplier.verifiedStatus || crossRef?.supplier.verifiedStatus}</dd></div>
          <div><dt className="text-gray-500">提交人</dt><dd>{fitment?.submittedBy.name || crossRef?.submittedBy.name}（{fitment?.submittedBy.email || crossRef?.submittedBy.email}）</dd></div>
          <div><dt className="text-gray-500">提交 / 更新</dt><dd>{fmt(fitment?.submittedAt || crossRef?.submittedAt)} / {fmt(fitment?.updatedAt || crossRef?.updatedAt)}</dd></div>
          <div><dt className="text-gray-500">修订</dt><dd>第 {fitment?.revisionNumber || crossRef?.revisionNumber} 版{fitment?.supersedesApplicationId || crossRef?.supersedesApplicationId ? ` · 代替 #${fitment?.supersedesApplicationId || crossRef?.supersedesApplicationId}` : ""}</dd></div>
          <div><dt className="text-gray-500">件号状态</dt><dd>{fitment ? `${fitment.partNumber.number}：${fitment.partNumber.verificationStatus}/${fitment.partNumber.publishStatus}` : `${crossRef!.sourcePartNumber.number}：${crossRef!.sourcePartNumber.verificationStatus}/${crossRef!.sourcePartNumber.publishStatus}；${crossRef!.targetPartNumber.number}：${crossRef!.targetPartNumber.verificationStatus}/${crossRef!.targetPartNumber.publishStatus}`}</dd></div>
          <div><dt className="text-gray-500">证据等级 / 可信度</dt><dd>{fitment ? fitment.evidenceStatus : `${crossRef!.confidence} / 申报 ${crossRef!.requestedInterchangeability}`}</dd></div>
          {fitment && <div className="md:col-span-2"><dt className="text-gray-500">设备型号</dt><dd>{fitment.equipmentModel ? `${fitment.equipmentModel.brand?.name || ""} / ${fitment.equipmentModel.model} · ${fitment.equipmentModel.name}（${fitment.equipmentModel.status}）` : fitment.equipmentNameSnapshot || "-"}</dd></div>}
        </dl>

        <div className="mt-4 space-y-3 text-sm">
          <div className="rounded border-l-4 border-blue-400 bg-blue-50 p-3">
            <div className="font-medium text-blue-900">1. 申请者提出的技术主张</div>
            <div className="mt-1 text-blue-900">{claim}</div>
            <div className="mt-2 rounded bg-white/70 p-2">
              <span className="font-medium">申请者自述（证据摘要）：</span>
              <span className="whitespace-pre-wrap">{(fitment?.evidenceSummary || crossRef?.evidenceSummary) || "-"}</span>
            </div>
            <div className="mt-2 text-xs text-blue-800">
              {fitment ? "设备适配只表示该件号可用于该设备，不等于可直接互换其他件号。" : "替代件关系不等于可直接互换；只有管理员核对确认“可直接互换”后才能公开该级别。"}
            </div>
          </div>

          <div>
            <div className="font-medium text-gray-700">2. 来源引用（申请者填写）</div>
            <div className="mt-1 whitespace-pre-wrap rounded bg-gray-50 p-3">{(fitment?.sourceReference || crossRef?.sourceReference) || "-"}</div>
          </div>

          <div>
            <div className="font-medium text-gray-700">3. 原始证据附件{evidenceFiles.length > 0 ? `（${evidenceFiles.length}）` : ""}</div>
            {evidenceFiles.length > 0 ? (
              <ul className="mt-1 space-y-1">
                {evidenceFiles.map((file) => (
                  <li key={file.url} className="flex flex-wrap items-center justify-between gap-2 rounded border bg-gray-50 px-3 py-2">
                    <a href={file.url} target="_blank" rel="noreferrer" className="min-w-0 break-all text-blue-600 hover:underline">{file.name}</a>
                    <span className="shrink-0 text-xs text-gray-400">{formatSize(file.size)}</span>
                    <a href={file.url} target="_blank" rel="noreferrer" download={file.name} className="shrink-0 text-xs text-blue-600 hover:underline">打开 / 下载附件</a>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="mt-1 rounded border border-amber-300 bg-amber-50 p-3 text-amber-900">
                未上传原始证据附件。只能依据可定位的来源引用核对；如果无法核对来源、件号或适用条件，请使用“要求补充材料”或“驳回”，不得仅凭申请者自述批准。
              </div>
            )}
          </div>

          <div>
            <div className="font-medium text-gray-700">4. 适用条件及限制</div>
            <div className="mt-1 whitespace-pre-wrap rounded border border-blue-200 bg-blue-50 p-3">{(fitment?.applicableConditions || crossRef?.applicableConditions) || "未填写"}</div>
          </div>
        </div>

        {fitment?.canonicalFitment && <div className="mt-3 rounded border border-green-200 bg-green-50 p-3 text-sm text-green-800">正式关系 #{fitment.canonicalFitment.id} · {fitment.canonicalFitment.verificationStatus} · 证据 {fitment.canonicalFitment.evidenceStatus}</div>}
        {crossRef?.canonicalCrossReference && <div className="mt-3 rounded border border-green-200 bg-green-50 p-3 text-sm text-green-800">正式关系 #{crossRef.canonicalCrossReference.id} · {crossRef.canonicalCrossReference.verificationStatus} · {crossRef.canonicalCrossReference.interchangeability}（{INTERCHANGEABILITY_LABEL[crossRef.canonicalCrossReference.interchangeability] || ""}）</div>}
        <div className="mt-4">
          {reviewText ? <ReviewNote text={reviewText} /> : <div className="rounded border border-dashed bg-gray-50 p-3 text-sm text-gray-500">尚未形成审核结论。</div>}
        </div>
      </section>

      <section className="rounded-lg border bg-white p-5 text-sm">
        <h2 className="font-bold">跨供应商重复关系识别</h2>
        <p className="mt-1 text-xs text-gray-500">同一条正式关系可能有多家供应商分别提交证据。审核时请对照，不要因为另一家已通过就直接拒绝；也不要在未核对时重复覆盖证据。</p>
        {(() => {
          const others = fitment ? sameRelationFitments : sameRelationCrossRefs;
          if (!others.length) return <p className="mt-2 text-gray-500">未发现其他供应商/历史申请。</p>;
          return (
            <ul className="mt-2 space-y-1">
              {others.map((o) => (
                <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-gray-50 px-2 py-1.5">
                  <span>#{o.id} · {o.supplier.name} · 第 {o.revisionNumber} 版 · {RELATION_STATUS_LABEL[o.status] || o.status}</span>
                  <Link href={`/admin/relation-applications/${o.id}?kind=${fitment ? "fitment" : "crossref"}`} className="text-blue-600 hover:underline">查看</Link>
                </li>
              ))}
            </ul>
          );
        })()}
      </section>

      {canReview && (
        <section className="rounded-lg border bg-white p-5">
          <h2 className="text-lg font-bold">审核操作（同一事务写入审核轨迹与正式关系）</h2>
          <p className="mt-1 text-xs text-gray-500">通过时如果写入正式关系失败，申请状态和审核轨迹会一起回滚，不会出现“申请已通过但关系未写入”。</p>
          <div className="h-2" />
          <form action={fitment ? reviewFitment : reviewCrossReference} className="space-y-3">
            <input type="hidden" name="id" value={id} />
            {fitment ? (
              <div className="grid gap-3 md:grid-cols-2">
                <div>
                  <label className={label} htmlFor="review-evidence">正式关系证据等级</label>
                  <select id="review-evidence" name="evidenceStatus" defaultValue={fitment.evidenceStatus} className={f}>
                    <option value="EXPLICIT">明确</option>
                    <option value="INFERRED">推断</option>
                    <option value="NOT_EXPLICIT">无明确证据</option>
                  </select>
                </div>
                <div>
                  <label className={label} htmlFor="review-conditions">适用条件 / 限制说明（审核后公开展示）</label>
                  <input id="review-conditions" name="applicableConditions" maxLength={2000} defaultValue={fitment.applicableConditions || ""} className={f} />
                </div>
              </div>
            ) : (
              <div className="grid gap-3 md:grid-cols-3">
                <div>
                  <label className={label} htmlFor="review-confidence">正式关系可信度</label>
                  <select id="review-confidence" name="confidence" defaultValue={crossRef!.confidence} className={f}>
                    <option value="HIGH">高</option>
                    <option value="MEDIUM">中</option>
                    <option value="LOW">低</option>
                  </select>
                </div>
                <div>
                  <label className={label} htmlFor="review-level">最终可互换级别</label>
                  <select id="review-level" name="interchangeability" defaultValue={crossRef!.requestedInterchangeability} className={f}>
                    <option value="NONE">仅对应关系，不可直接互换</option>
                    <option value="CONDITIONAL">有条件替代</option>
                    <option value="DIRECT">可直接互换（管理员确认）</option>
                  </select>
                </div>
                <div>
                  <label className={label} htmlFor="review-conditions-x">适用条件 / 限制说明（公开展示）</label>
                  <input id="review-conditions-x" name="applicableConditions" maxLength={2000} defaultValue={crossRef!.applicableConditions || ""} className={f} />
                </div>
              </div>
            )}
            <div className="rounded border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              审核通过前，必须能取得足以支持拟批准结论的证据。如果无法核对来源、件号或适用条件，请使用“要求补充材料”或“驳回”，不得仅凭申请者自述批准为已核验。通过时不能只写“同意”“通过”等没有实质内容的结论。
            </div>
            <div>
              <label className={label} htmlFor="review-conclusion">核对结论 *（仅审核通过时必填，至少 12 字）</label>
              <textarea id="review-conclusion" name="verificationConclusion" maxLength={1000} rows={3} className={f} placeholder="示例：已核对《JOY 7LS-6 备件手册》第 3 章第 12 页适用机型表第 5 行，件号 501056 与 7LS-6 对应；附件为该页节选。" />
            </div>
            <div>
              <label className={label} htmlFor="review-reason">审核说明 *（通过时至少 8 字；要求补充/驳回时写具体原因）</label>
              <textarea id="review-reason" name="reason" required minLength={2} maxLength={2000} rows={3} className={f} placeholder="示例：来源可定位，件号与设备型号一致；适用条件按申请内容保留。若无法核对某项，请不要选择通过。" />
            </div>
            <label className="flex items-start gap-2 rounded border bg-gray-50 p-3 text-xs text-gray-700">
              <input type="checkbox" name="evidenceChecked" value="yes" className="mt-0.5" />
              <span>我已打开或核对来源引用与原始附件（无附件时为可定位来源），并确认件号、适用条件与拟批准结论一致。</span>
            </label>
            <div className="flex flex-wrap gap-2">
              <button name="action" value="APPROVED" className="rounded bg-green-600 px-5 py-2 text-white hover:bg-green-700">审核通过并写入正式关系</button>
              <button name="action" value="NEEDS_INFO" className="rounded border border-orange-300 bg-orange-50 px-4 py-2 text-orange-700 hover:bg-orange-100">要求补充材料</button>
              <button name="action" value="REJECTED" className="rounded border border-red-300 bg-red-50 px-4 py-2 text-red-700 hover:bg-red-100">驳回</button>
            </div>
          </form>
        </section>
      )}

      <section className="rounded-lg border bg-white p-5 text-sm">
        <h2 className="font-bold">审核轨迹（追加式，不删除）</h2>
        {(() => {
          const history = readReviewHistory(fitment?.reviewHistory || crossRef?.reviewHistory);
          if (!history.length) return <p className="mt-2 text-gray-500">暂无轨迹。</p>;
          return (
            <ol className="mt-3 space-y-2">
              {history.map((event, idx) => (
                <li key={`${event.at}-${idx}`} className="rounded border-l-2 border-blue-300 bg-gray-50 px-3 py-2">
                  <div className="font-medium">{event.actor} · {event.action} · {event.from || "-"} → {event.to || "-"}</div>
                  <div className="mt-1 text-xs text-gray-500">{fmt(new Date(event.at))}{event.byId ? ` · 操作人 #${event.byId}` : ""}{event.canonicalId ? ` · 正式关系 #${event.canonicalId}` : ""}</div>
                  {event.reason && <div className="mt-1 whitespace-pre-wrap">{event.reason}</div>}
                </li>
              ))}
            </ol>
          );
        })()}
      </section>
    </div>
  );
}

