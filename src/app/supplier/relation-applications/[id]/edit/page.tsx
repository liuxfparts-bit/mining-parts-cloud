export const dynamic = "force-dynamic";

import Link from "next/link";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect, notFound } from "next/navigation";
import { resubmitCrossReference, resubmitFitment } from "../../actions";
import RelationEvidenceUploader, { type EvidenceUploadFile } from "../../RelationEvidenceUploader";
import RelationEvidenceGuidance from "../../RelationEvidenceGuidance";

const f = "border rounded px-3 py-2 text-sm w-full bg-white";
const label = "block text-sm font-medium mb-1";

function files(value: unknown): EvidenceUploadFile[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is EvidenceUploadFile => {
    if (!v || typeof v !== "object") return false;
    const o = v as Record<string, unknown>;
    return typeof o.url === "string" && typeof o.name === "string" && typeof o.size === "number" && typeof o.type === "string";
  });
}

export default async function EditRelationApplication({ params }: { params: { id: string } }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const user = await prisma.user.findUnique({ where: { email: (session.user as any).email }, select: { supplierId: true } });
  if (!user?.supplierId) redirect("/supplier");
  const id = Number(params.id);
  if (!Number.isSafeInteger(id) || id <= 0) notFound();

  const fitment = await prisma.partNumberFitmentApplication.findFirst({
    where: { id, supplierId: user.supplierId, status: "NEEDS_INFO" },
    include: {
      partNumber: { select: { number: true, name: true } },
      equipmentModel: { select: { model: true, name: true, brand: { select: { name: true } } } },
    },
  });
  const crossRef = fitment ? null : await prisma.partNumberCrossReferenceApplication.findFirst({
    where: { id, supplierId: user.supplierId, status: "NEEDS_INFO" },
    include: {
      sourcePartNumber: { select: { number: true, name: true } },
      targetPartNumber: { select: { number: true, name: true } },
    },
  });
  if (!fitment && !crossRef) notFound();

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Link href="/supplier/relation-applications" className="text-sm text-blue-600 hover:underline">← 返回我的关系申请</Link>
      <div className="rounded-lg border bg-white p-5">
        <h1 className="text-xl font-bold">补充材料并重新提交 #{id}</h1>
        <p className="mt-1 text-sm text-gray-600">仅补充证据，不更换件号、设备或关系类型。重新提交后状态回到“待审核”。</p>
        {(fitment?.reviewReason || crossRef?.reviewReason) && (
          <div className="mt-3 rounded border border-orange-200 bg-orange-50 p-3 text-sm text-orange-800">
            <div className="font-medium">管理员要求补充</div>
            <div className="mt-1 whitespace-pre-wrap">{fitment?.reviewReason || crossRef?.reviewReason}</div>
          </div>
        )}
      </div>

      {fitment && (
        <form action={resubmitFitment} className="space-y-3 rounded-lg border bg-white p-5">
          <input type="hidden" name="id" value={fitment.id} />
          <input type="hidden" name="partNumberId" value={fitment.partNumberId} />
          <input type="hidden" name="equipmentModelId" value={fitment.equipmentModelId || ""} />
          <RelationEvidenceGuidance kind="fitment" />
          <div className="grid gap-3 md:grid-cols-2">
            <div><span className="text-xs text-gray-500">件号</span><div className="font-mono font-bold">{fitment.partNumber.number}</div><div className="text-sm text-gray-600">{fitment.partNumber.name}</div></div>
            <div><span className="text-xs text-gray-500">设备型号</span><div className="font-medium">{fitment.equipmentModel ? `${fitment.equipmentModel.brand?.name || ""} / ${fitment.equipmentModel.model}` : fitment.equipmentNameSnapshot || "-"}</div></div>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <label className={label} htmlFor="edit-fitment-level">型号证据等级</label>
              <select id="edit-fitment-level" name="evidenceStatus" defaultValue={fitment.evidenceStatus} className={f}>
                <option value="EXPLICIT">明确</option>
                <option value="INFERRED">推断</option>
                <option value="NOT_EXPLICIT">无明确证据</option>
              </select>
            </div>
            <div>
              <label className={label} htmlFor="edit-fitment-conditions">适用条件 / 限制说明</label>
              <input id="edit-fitment-conditions" name="applicableConditions" maxLength={2000} defaultValue={fitment.applicableConditions || ""} className={f} />
            </div>
          </div>
          <div>
            <label className={label} htmlFor="edit-fitment-summary">证据摘要 *（至少 10 字）</label>
            <textarea id="edit-fitment-summary" name="evidenceSummary" required minLength={10} maxLength={4000} rows={4} defaultValue={fitment.evidenceSummary || ""} className={f} placeholder="请说明这份资料证明了什么设备适配关系；同时写明不能证明的部分。" />
          </div>
          <div>
            <label className={label} htmlFor="edit-fitment-source">来源引用 *（至少 5 字）</label>
            <textarea id="edit-fitment-source" name="sourceReference" required minLength={5} maxLength={2000} rows={3} defaultValue={fitment.sourceReference || ""} className={f} placeholder="资料名称 + 来源 + 可定位位置；有编号/版本/页码/图号请一并写明，没有则如实说明。" />
          </div>
          <RelationEvidenceUploader initialFiles={files(fitment.evidenceFiles)} />
          <button className="rounded bg-orange-600 px-5 py-2 text-white hover:bg-orange-700">重新提交审核</button>
        </form>
      )}

      {crossRef && (
        <form action={resubmitCrossReference} className="space-y-3 rounded-lg border bg-white p-5">
          <input type="hidden" name="id" value={crossRef.id} />
          <input type="hidden" name="sourcePartNumberId" value={crossRef.sourcePartNumberId} />
          <input type="hidden" name="targetPartNumberId" value={crossRef.targetPartNumberId} />
          <input type="hidden" name="relationType" value={crossRef.relationType} />
          <RelationEvidenceGuidance kind="xref" />
          <div className="grid gap-3 md:grid-cols-2">
            <div><span className="text-xs text-gray-500">主件号</span><div className="font-mono font-bold">{crossRef.sourcePartNumber.number}</div><div className="text-sm text-gray-600">{crossRef.sourcePartNumber.name}</div></div>
            <div><span className="text-xs text-gray-500">对照 / 被替代件号</span><div className="font-mono font-bold">{crossRef.targetPartNumber.number}</div><div className="text-sm text-gray-600">{crossRef.targetPartNumber.name}</div></div>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className={label} htmlFor="edit-xref-confidence">证据可信度</label>
              <select id="edit-xref-confidence" name="confidence" defaultValue={crossRef.confidence} className={f}>
                <option value="HIGH">高</option>
                <option value="MEDIUM">中</option>
                <option value="LOW">低</option>
              </select>
            </div>
            <div>
              <label className={label} htmlFor="edit-xref-level">申报可互换级别</label>
              <select id="edit-xref-level" name="requestedInterchangeability" defaultValue={crossRef.requestedInterchangeability} className={f}>
                <option value="NONE">仅对应关系</option>
                <option value="CONDITIONAL">有条件替代</option>
              </select>
            </div>
            <div>
              <label className={label} htmlFor="edit-xref-conditions">适用条件 / 限制说明</label>
              <input id="edit-xref-conditions" name="applicableConditions" maxLength={2000} defaultValue={crossRef.applicableConditions || ""} className={f} />
            </div>
          </div>
          <div>
            <label className={label} htmlFor="edit-xref-summary">证据摘要 *（至少 10 字）</label>
            <textarea id="edit-xref-summary" name="evidenceSummary" required minLength={10} maxLength={4000} rows={4} defaultValue={crossRef.evidenceSummary || ""} className={f} placeholder="请说明这份资料证明了什么件号对应/替代关系；写明仍不能证明的部分。" />
          </div>
          <div>
            <label className={label} htmlFor="edit-xref-source">来源引用 *（至少 5 字）</label>
            <textarea id="edit-xref-source" name="sourceReference" required minLength={5} maxLength={2000} rows={3} defaultValue={crossRef.sourceReference || ""} className={f} placeholder="资料名称 + 来源 + 可定位位置；有编号/版本/页码/图号请一并写明，没有则如实说明。" />
          </div>
          <RelationEvidenceUploader initialFiles={files(crossRef.evidenceFiles)} />
          <button className="rounded bg-orange-600 px-5 py-2 text-white hover:bg-orange-700">重新提交审核</button>
        </form>
      )}
    </div>
  );
}
