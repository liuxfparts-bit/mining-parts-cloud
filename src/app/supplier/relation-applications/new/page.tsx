export const dynamic = "force-dynamic";

import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { SUPPLIER_SELECTABLE_PN_WHERE } from "@/lib/part-number";
import { submitCrossReferenceApplication, submitFitmentApplication } from "../actions";
import RelationEvidenceUploader from "../RelationEvidenceUploader";
import RelationEvidenceGuidance from "../RelationEvidenceGuidance";

const f = "border rounded px-3 py-2 text-sm w-full bg-white";
const label = "block text-sm font-medium mb-1";

export default async function NewRelationApplication({
  searchParams,
}: {
  searchParams: { error?: string; partNumberId?: string; targetPartNumberId?: string; relationType?: string; equipmentModelId?: string };
}) {
  const [partNumbers, equipment] = await Promise.all([
    prisma.partNumber.findMany({
      where: SUPPLIER_SELECTABLE_PN_WHERE,
      select: { id: true, number: true, name: true, brand: { select: { name: true } } },
      orderBy: [{ number: "asc" }],
      take: 500,
    }),
    prisma.equipment.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, model: true, name: true, brand: { select: { name: true } } },
      orderBy: [{ brand: { name: "asc" } }, { model: "asc" }],
      take: 500,
    }),
  ]);

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link href="/supplier/relation-applications" className="text-sm text-blue-600 hover:underline">← 返回我的关系申请</Link>
          <h1 className="mt-2 text-2xl font-bold">提交设备适配 / 替代件候选关系</h1>
          <p className="mt-1 text-sm text-gray-600">申请只进入候选队列，不会直接改变公开关系。管理员审核通过后才写入正式关系并公开。</p>
        </div>
      </div>

      {searchParams.error && <div className="rounded border border-red-300 bg-red-50 px-4 py-2 text-sm text-red-700">{searchParams.error}</div>}

      <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">
        <div className="font-medium">提交前请确认</div>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>同一供应商对同一“件号 + 设备型号”只能有一条待审核/待补充申请；不同供应商可分别提交，不会互相阻塞。</li>
          <li>已通过的关系可以基于新证据再次提交修订；系统会自动关联上一版已通过申请。</li>
          <li>适用条件/限制说明会随审核结果保留，并在公开页展示。未填写条件的“有条件替代”不能通过审核。</li>
        </ul>
      </div>

      <section className="rounded-lg border bg-white p-5">
        <h2 className="text-lg font-bold">一、设备适配候选关系</h2>
        <p className="mb-4 mt-1 text-xs text-gray-500">件号 ↔ 设备型号。证据必须能支持该型号适配；仅有“可能适用”的推断请选择“推断”或“无明确”。</p>
        <div className="mb-4"><RelationEvidenceGuidance kind="fitment" /></div>
        <form action={submitFitmentApplication} className="space-y-3">
          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <label className={label} htmlFor="fitment-pn">件号 *</label>
              <select id="fitment-pn" name="partNumberId" required defaultValue={searchParams.partNumberId || ""} className={f}>
                <option value="">选择已收录件号</option>
                {partNumbers.map((pn) => (
                  <option key={pn.id} value={pn.id}>{pn.number} · {pn.name}{pn.brand?.name ? ` · ${pn.brand.name}` : ""}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={label} htmlFor="fitment-equipment">设备型号 *</label>
              <select id="fitment-equipment" name="equipmentModelId" required defaultValue={searchParams.equipmentModelId || ""} className={f}>
                <option value="">选择已启用设备型号</option>
                {equipment.map((eq) => (
                  <option key={eq.id} value={eq.id}>{eq.brand?.name ? `${eq.brand.name} / ` : ""}{eq.model} · {eq.name}</option>
                ))}
              </select>
              <p className="mt-1 text-xs text-gray-500">型号不在列表中？<Link href="/equipment/request" className="text-blue-600 hover:underline">先提交设备新增申请</Link>，通过后再申请适配关系。</p>
            </div>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <label className={label} htmlFor="fitment-evidence-level">型号证据等级 *</label>
              <select id="fitment-evidence-level" name="evidenceStatus" defaultValue="NOT_EXPLICIT" className={f}>
                <option value="EXPLICIT">明确（原厂手册/图纸/官方适配表）</option>
                <option value="INFERRED">推断（相似件号、命名规则等）</option>
                <option value="NOT_EXPLICIT">无明确证据</option>
              </select>
            </div>
            <div>
              <label className={label} htmlFor="fitment-conditions">适用条件 / 限制说明（选填）</label>
              <input id="fitment-conditions" name="applicableConditions" maxLength={2000} className={f} placeholder="如：仅适用于某批次、某安装位置、需同时更换密封件" />
            </div>
          </div>
          <div>
            <label className={label} htmlFor="fitment-summary">证据摘要 *（至少 10 字）</label>
            <textarea id="fitment-summary" name="evidenceSummary" required minLength={10} maxLength={4000} rows={4} className={f} placeholder="请说明这份资料证明了什么设备适配关系：哪个件号、哪个设备型号、哪一页/哪一行这样写；同时写明不能证明的部分。" />
          </div>
          <div>
            <label className={label} htmlFor="fitment-source">来源引用 *（至少 5 字）</label>
            <textarea id="fitment-source" name="sourceReference" required minLength={5} maxLength={2000} rows={3} className={f} placeholder="资料名称 + 来源 + 可定位位置。示例：《XX 设备备件手册》第 3 章第 12 页，适用机型表第 5 行；有编号/版本/图号请一并写明，没有则如实说明。" />
          </div>
          <RelationEvidenceUploader />
          <button className="rounded bg-blue-600 px-5 py-2 text-white hover:bg-blue-700">提交设备适配申请</button>
        </form>
      </section>

      <section className="rounded-lg border bg-white p-5">
        <h2 className="text-lg font-bold">二、原厂件号 / 替代件候选关系</h2>
        <p className="mb-4 mt-1 text-xs text-gray-500">用于表达相同件、交叉引用、候选匹配或有向替代。供应商只能申报“仅对应关系”或“有条件替代”；“可直接互换”只能由管理员审核确认。</p>
        <div className="mb-4"><RelationEvidenceGuidance kind="xref" /></div>
        <form action={submitCrossReferenceApplication} className="space-y-3">
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className={label} htmlFor="xref-source">主件号 *</label>
              <select id="xref-source" name="sourcePartNumberId" required defaultValue={searchParams.partNumberId || ""} className={f}>
                <option value="">选择件号</option>
                {partNumbers.map((pn) => <option key={pn.id} value={pn.id}>{pn.number} · {pn.name}</option>)}
              </select>
            </div>
            <div>
              <label className={label} htmlFor="xref-target">对照 / 被替代件号 *</label>
              <select id="xref-target" name="targetPartNumberId" required defaultValue={searchParams.targetPartNumberId || ""} className={f}>
                <option value="">选择件号</option>
                {partNumbers.map((pn) => <option key={pn.id} value={pn.id}>{pn.number} · {pn.name}</option>)}
              </select>
            </div>
            <div>
              <label className={label} htmlFor="xref-type">关系类型 *</label>
              <select id="xref-type" name="relationType" defaultValue={searchParams.relationType || "CROSS_REFERENCE"} className={f}>
                <option value="SAME_PART">相同件 SAME_PART</option>
                <option value="CROSS_REFERENCE">交叉引用 CROSS_REFERENCE</option>
                <option value="POSSIBLE_MATCH">候选匹配 POSSIBLE_MATCH</option>
                <option value="SUPERSEDES">替代关系 SUPERSEDES（主件号替代对照件号）</option>
              </select>
            </div>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className={label} htmlFor="xref-confidence">证据可信度 *</label>
              <select id="xref-confidence" name="confidence" defaultValue="MEDIUM" className={f}>
                <option value="HIGH">高</option>
                <option value="MEDIUM">中</option>
                <option value="LOW">低</option>
              </select>
            </div>
            <div>
              <label className={label} htmlFor="xref-level">申报可互换级别 *</label>
              <select id="xref-level" name="requestedInterchangeability" defaultValue="NONE" className={f}>
                <option value="NONE">仅对应关系，不主张可互换</option>
                <option value="CONDITIONAL">有条件替代（必须填写适用条件）</option>
              </select>
            </div>
            <div>
              <label className={label} htmlFor="xref-conditions">适用条件 / 限制说明</label>
              <input id="xref-conditions" name="applicableConditions" maxLength={2000} className={f} placeholder="型号、批次、尺寸、安装方向、必须成套更换等" />
            </div>
          </div>
          <div>
            <label className={label} htmlFor="xref-summary">证据摘要 *（至少 10 字）</label>
            <textarea id="xref-summary" name="evidenceSummary" required minLength={10} maxLength={4000} rows={4} className={f} placeholder="请说明这份资料证明了什么件号对应/替代关系：A 与 B 在何处被列为替代或交叉引用，哪些尺寸、方向、批次不同；不主张直接互换时也要写明。" />
          </div>
          <div>
            <label className={label} htmlFor="xref-source-ref">来源引用 *（至少 5 字）</label>
            <textarea id="xref-source-ref" name="sourceReference" required minLength={5} maxLength={2000} rows={3} className={f} placeholder="资料名称 + 来源 + 可定位位置。示例：《XX 交叉引用表》2026 版第 5 页第 18 行，图号 XX-03；有编号/版本/页码/图号请一并写明，没有则如实说明。" />
          </div>
          <RelationEvidenceUploader />
          <button className="rounded bg-slate-800 px-5 py-2 text-white hover:bg-slate-700">提交替代件关系申请</button>
        </form>
      </section>
    </div>
  );
}
