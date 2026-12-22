export const dynamic = "force-dynamic";

import { prisma } from "@/lib/prisma";
import { notFound } from "next/navigation";
import Link from "next/link";
import { reviewFitment, reviewPartNumberStatus, savePartNumberEvidence, updatePartNumber, publishPartNumberWeb, adoptPartNumberEvidenceWeb, backfillNormalizedPartNumber } from "../../actions";
import { listReusableRealEvidence } from "@/lib/s1-web-publish";
import { GOLDEN_PRIORITY_BY_NUMBER } from "@/lib/part-number-review-golden";
import { partNumberApprovalErrors } from "@/lib/review-guards";
import StatusBadge from "@/components/StatusBadge";

export default async function PartNumberReviewPage({ params, searchParams }: { params: { id: string }; searchParams: { error?: string; ok?: string } }) {
  const id = parseInt(params.id);
  const p = await prisma.partNumber.findUnique({
    where: { id },
    include: {
      brand: true,
      equipmentRelations: { include: { equipmentModel: { include: { brand: true } } }, orderBy: { id: "asc" } },
      auditLogs: { orderBy: { createdAt: "desc" }, take: 30 },
      crossReferencesAsSource: { include: { targetPartNumber: true }, orderBy: { updatedAt: "desc" } },
      crossReferencesAsTarget: { include: { sourcePartNumber: true }, orderBy: { updatedAt: "desc" } },
    },
  });
  if (!p) notFound();

  // R02-FIX01: show the real S1 state so the admin can see whether the record
  // has facts / approved projections (the single public qualification source).
  const [activeFacts, activeProjections] = await Promise.all([
    prisma.s1FactVersion.count({ where: { subjectType: "PART_NUMBER", subjectRef: String(id), active: true } }),
    prisma.s1PublicProjection.findMany({ where: { entityType: "PART_NUMBER", entityId: id, active: true }, select: { scene: true } }),
  ]);
  const activeScenes = [...new Set(activeProjections.map((x) => x.scene))].sort();
  // 第 1 项：可选证据只来自冻结授权表（不暴露 locator/正文），用于存量件号补写事实。
  const evidenceOptions = listReusableRealEvidence();

  const f = "border rounded px-3 py-2 text-sm w-full";
  const priority = GOLDEN_PRIORITY_BY_NUMBER.get(p.number) || "-";
  // V2.2 WP1-04：证据前置检查（与 reviewPartNumberStatus 内的服务端守卫同源）
  const evidenceErrors = partNumberApprovalErrors({
    targetVerification: "VERIFIED",
    sourceFiles: p.sourceFiles,
    evidenceSummary: p.evidenceSummary,
  });
  const allowedSourceTypes = ["历史商业及采购凭证", "原厂手册/图纸", "供应商提供资料", "其他"];
  const sourceTypeMatch = String(p.sourceFiles || "").match(/^来源类型：([^\n]+)/);
  const evidenceSourceType = sourceTypeMatch && allowedSourceTypes.includes(sourceTypeMatch[1].trim())
    ? sourceTypeMatch[1].trim()
    : "历史商业及采购凭证";
  const evidenceSourceBody = String(p.sourceFiles || "").replace(/^来源类型：[^\n]*\n?/, "").trim();

  return (
    <div className="p-6 max-w-6xl space-y-5">
      <div>
        <Link href="/admin/part-numbers?golden=1" className="text-sm text-blue-600 hover:underline">← 返回件号审核台</Link>
        <div className="flex items-start justify-between gap-4 flex-wrap mt-3">
          <div>
            <h1 className="text-2xl font-bold font-mono">{p.number}</h1>
            <div className="text-gray-600">{p.name}{p.nameEn ? ` / ${p.nameEn}` : ""}</div>
          </div>
          <div className="text-sm flex gap-2 flex-wrap">
            <span className="border rounded px-2 py-1">审核优先级 {priority}</span>
            <span className="border rounded px-2 py-1">编号归属 {{ OEM: "原厂编号", NON_OEM: "非原厂编号", UNCONFIRMED: "编号归属待确认" }[p.numberOwnerType || "UNCONFIRMED"] || p.numberOwnerType}</span>
            <span className="inline-flex items-center gap-1 border rounded px-2 py-1">核验状态 <StatusBadge domain="partNumberVerification" value={p.verificationStatus} showRawValue /></span>
            <span className="inline-flex items-center gap-1 border rounded px-2 py-1">公开状态 <StatusBadge domain="partNumberPublish" value={p.publishStatus} showRawValue /></span>
            <span className="inline-flex items-center gap-1 border rounded px-2 py-1">证据可信度 <StatusBadge domain="partNumberConfidence" value={p.confidence} showRawValue /></span>
          </div>
        </div>
      </div>
      {searchParams.error && <div className="rounded border border-red-300 bg-red-50 text-red-700 text-sm px-4 py-2">操作未完成：{searchParams.error}</div>}
      {searchParams.ok && <div className="rounded border border-green-300 bg-green-50 text-green-700 text-sm px-4 py-2">{searchParams.ok}</div>}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <section className="lg:col-span-2 bg-white border rounded-lg p-5 space-y-3">
          <h2 className="font-semibold text-lg">数据与证据</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
            <div>
              <span className="text-gray-500">Normalized PN</span>
              <div className="font-mono">{p.normalizedPartNumber || "-"}</div>
              {!p.normalizedPartNumber && (
                <form action={async () => { "use server"; await backfillNormalizedPartNumber(p.id); }} className="mt-1">
                  <button type="submit" className="rounded border border-blue-600 px-2 py-1 text-xs text-blue-600 hover:bg-blue-50">
                    按服务端规则补齐 Normalized PN
                  </button>
                </form>
              )}
            </div>
            <div><span className="text-gray-500">Brand</span><div>{p.brand?.name || "-"}</div></div>
            <div><span className="text-gray-500">Category</span><div>{p.category || "-"}</div></div>
            <div><span className="text-gray-500">Model Evidence</span><div>{p.modelEvidence}</div></div>
            <div><span className="text-gray-500">Original EN</span><div>{p.originalDescriptionEn || "-"}</div></div>
            <div><span className="text-gray-500">Original CN</span><div>{p.originalDescriptionCn || "-"}</div></div>
          </div>
          <div className="text-sm">
            <div className="text-gray-500 mb-1">Evidence Summary</div>
            <div className="whitespace-pre-wrap border rounded bg-gray-50 p-3">{p.evidenceSummary || "暂无证据摘要"}</div>
          </div>
          <div className="text-sm">
            <div className="text-gray-500 mb-1">Source Files</div>
            <div className="whitespace-pre-wrap break-all border rounded bg-gray-50 p-3">{p.sourceFiles || "-"}</div>
          </div>
          <div className="text-xs text-gray-500">最近验证：{p.lastVerifiedAt ? p.lastVerifiedAt.toLocaleString("zh-CN") : "-"} / verifiedById: {p.verifiedById ?? "-"}</div>
        </section>

        <section className="bg-white border rounded-lg p-5">
          <h2 className="font-semibold text-lg mb-3">审核操作</h2>
          {evidenceErrors.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 text-amber-800 text-sm rounded p-3 mb-3">
              <div className="font-medium">证据不足，不能确认“已核验（VERIFIED）”：</div>
              <ul className="list-disc pl-5 mt-1">
                {evidenceErrors.map((e) => <li key={e}>{e}</li>)}
              </ul>
              <div className="text-xs mt-1">补齐来源文件与证据摘要后，服务端才会允许选择“已核验（VERIFIED）”。</div>
            </div>
          )}
          <form action={async (fd) => { "use server"; await reviewPartNumberStatus(p.id, fd); }} className="space-y-3">
            <div>
              <label className="block text-sm mb-1">审核结论</label>
              <select name="verificationStatus" defaultValue={p.verificationStatus} className={f}>
                <option value="VERIFIED" disabled={evidenceErrors.length > 0}>
                  已核验（VERIFIED）{evidenceErrors.length > 0 ? "（证据不足，服务端将拒绝）" : ""}
                </option>
                <option value="UNVERIFIED">未核验（UNVERIFIED）</option>
                <option value="CONFLICT">冲突（CONFLICT）</option>
                <option value="REJECTED">已驳回（REJECTED）</option>
              </select>
            </div>
            {/* KPY-OPS-04A：编号归属与件号身份核验分别表达；历史默认值不等于已核验结论 */}
            <div>
              <label className="block text-sm mb-1">编号归属</label>
              <select name="numberOwnerType" defaultValue={p.numberOwnerType || "UNCONFIRMED"} className={f} data-testid="number-owner-type">
                <option value="OEM">原厂编号</option>
                <option value="NON_OEM">非原厂编号</option>
                <option value="UNCONFIRMED">编号归属待确认</option>
              </select>
              <div className="text-xs mt-1">
                {(p.numberOwnerType || "UNCONFIRMED") === "OEM" && p.verificationStatus === "VERIFIED" && p.publishStatus === "READY"
                  ? <span className="text-green-700">当前为已核验原厂参考件号：供应商建产品时可自动关联（原厂产品与替代件产品均可）。</span>
                  : <span className="text-gray-500">
                      件号归属：待核实（需：编号归属 + 核验状态 + 公开状态三者齐备）。历史属性 {p.oemStatus || "-"} 仅存档，不得渲染为已核实的原厂或非原厂件号。
                    </span>}
              </div>
            </div>
            <div>
              <label className="block text-sm mb-1">公开状态</label>
              <select name="publishStatus" defaultValue={p.publishStatus === "HIDDEN" ? "HOLD" : p.publishStatus} className={f}>
                <option value="HOLD">暂不公开（HOLD）</option>
                <option value="READY">可公开（READY：已核验显示“已核验”；未核验显示“待核实”）</option>
              </select>
            </div>
            <div>
              <label className="block text-sm mb-1">审核备注 / 证据说明（必填）</label>
              <textarea name="reason" required minLength={2} maxLength={2000} rows={6} className={f} placeholder="说明为什么确认、待核实、冲突或驳回；必要时写明证据来源。" />
            </div>
            <button className="w-full bg-blue-600 text-white px-4 py-2 rounded">保存审核结果</button>
            <p className="text-xs text-gray-500">规则：VERIFIED 与 UNVERIFIED 均可设 READY；UNVERIFIED 前台标注“待核实”，不得显示“已核验”；CONFLICT/REJECTED 只能 HOLD；每次操作都会写 PartNumberAuditLog。</p>
          </form>
          <div className="mt-4 border-t pt-3 text-xs">
            <div className="font-medium text-sm mb-1">S1 可信发布状态</div>
            <div>active 事实版本：{activeFacts}；已核准公开投影场景：{activeScenes.length ? activeScenes.join(", ") : "无"}</div>
            {/* 第 2 项：五个阶段必须分开表达，系统自动读取的摘要不得等同人工审批 */}
            <ol className="mt-2 mb-3 space-y-0.5 text-gray-600 list-decimal pl-4">
              <li>管理员提交（本表单）——只提交件号/名称/品牌/型号与所选证据</li>
              <li>系统预览（precheck）——行分类、依赖快照与计划摘要，不写业务数据</li>
              <li>计划确认（authorize）——批准摘要绑定并消费，才可执行写入</li>
              <li>事实核验（S1 事实）——按已注册证据身份/版本/哈希/范围绑定，状态为 VERIFIED_TO_SCOPE</li>
              <li>公开发布（受控投影）——仅 VERIFIED + READY 记录可生成逐场景公开投影</li>
            </ol>
            <p className="text-gray-500 mb-2">系统自动读取的证据摘要只作为待审材料；核验状态与公开状态必须由管理员审核操作显式给出。</p>
            {activeFacts === 0 && (
              <div className="border rounded p-3 mb-3">
                <div className="font-medium text-sm mb-1">存量件号：关联已注册证据并补写 S1 事实</div>
                <p className="text-gray-500 mb-2">
                  该记录已存在且已通过审核，但还没有 S1 事实版本与公开投影。选择已注册证据与型号后提交，
                  由受控任务在锁内补写事实并<b>保留原记录 ID</b>（不新建、不删除重建、不覆盖既有字段）。
                </p>
                <form
                  action={async (fd) => { "use server"; await adoptPartNumberEvidenceWeb(p.id, fd); }}
                  className="space-y-2"
                >
                  <div>
                    <label className="block mb-1">设备型号（证据授权范围的一部分）</label>
                    <select name="equipmentId" defaultValue={String(p.equipmentRelations[0]?.equipmentModel?.id ?? "")} className={f}>
                      <option value="">（不指定型号）</option>
                      {p.equipmentRelations.map((r) => (
                        <option key={r.id} value={r.equipmentModel.id}>{r.equipmentModel.model}</option>
                      ))}
                    </select>
                    <input
                      name="modelName"
                      placeholder="或直接输入型号（须为本品牌 ACTIVE 设备，例如 FBL-10）"
                      className={f + " mt-1"}
                    />
                  </div>
                  <div>
                    <label className="block mb-1">已注册真实证据（只可选冻结授权表内条目）</label>
                    <div className="border rounded p-2 max-h-40 overflow-auto space-y-1">
                      {evidenceOptions.length === 0 && <div className="text-gray-500">未读到冻结证据授权表，无法关联证据。</div>}
                      {evidenceOptions.map((e) => (
                        <label key={e.key} className="flex items-start gap-2">
                          <input type="checkbox" name="evidenceKeys" value={e.key} className="mt-0.5" />
                          <span>
                            <span className="font-mono">{e.key}</span>
                            <span className="text-gray-500"> · 品牌 {e.allowedBrands.join("/") || "-"} · 型号 {e.allowedModels.join("/") || "-"}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="block mb-1">证据摘要（写明能证明什么、不能证明什么）</label>
                    <textarea name="evidenceSummary" rows={3} className={f} defaultValue={p.evidenceSummary || ""} />
                  </div>
                  <button className="bg-amber-700 text-white px-4 py-2 rounded text-sm">关联证据并生成 S1 事实</button>
                </form>
              </div>
            )}
            {activeFacts > 0 && (
              <form action={async (fd) => { "use server"; await publishPartNumberWeb(p.id, fd); }} className="mt-2">
                <button className="bg-green-700 text-white px-4 py-2 rounded text-sm">公开发布（生成受控公开投影）</button>
              </form>
            )}
            <p className="text-gray-500 mt-1">发布复用 publishControlled：校验证据身份/版本/哈希/授权范围与事实依赖后，才生成逐场景核准投影；首页、搜索、详情共用该判定。</p>
          </div>
        </section>
      </div>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold text-lg mb-1">审核证据录入</h2>
        <p className="text-xs text-gray-500 mb-3">
          仅管理员可编辑。保存证据不会改变核验状态；“已核验（VERIFIED）”仍需通过审核操作的服务端证据守卫。
          历史商业及采购凭证不得描述为原厂手册/图纸证明，也不得据此建立等效件关系。
        </p>
        <form
          action={async (fd) => { "use server"; await savePartNumberEvidence(p.id, fd); }}
          className="grid grid-cols-1 md:grid-cols-2 gap-3"
        >
          <div>
            <label className="block text-sm mb-1">证据来源类型</label>
            <select name="sourceType" defaultValue={evidenceSourceType} className={f}>
              {allowedSourceTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-sm mb-1">来源文件校验 SHA256（可选，64 位）</label>
            <input name="sourceChecksum" maxLength={64} className={f} placeholder="例如 09383AAE…（可留空）" />
          </div>
          <div className="md:col-span-2">
            <label className="block text-sm mb-1">来源文件（名称 / 位置 / 链接；一行一个）</label>
            <textarea
              name="sourceFiles"
              required
              minLength={2}
              maxLength={6000}
              rows={5}
              defaultValue={evidenceSourceBody}
              className={f}
              placeholder="示例：公司采购价.xls / 外购入库序时簿第 5260 行 / 利星行机械（济南）有限公司青岛分公司"
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-sm mb-1">证据摘要（必填）</label>
            <textarea
              name="evidenceSummary"
              required
              minLength={2}
              maxLength={4000}
              rows={4}
              defaultValue={p.evidenceSummary || ""}
              className={f}
              placeholder="写明证据能证明什么、不能证明什么；不要写成原厂手册证明。"
            />
          </div>
          <div className="md:col-span-2 flex items-center gap-3">
            <button className="bg-gray-800 text-white px-6 py-2 rounded">保存审核证据</button>
            <span className="text-xs text-gray-500">保存后会写入 PARTNUMBER_EVIDENCE_UPDATED 安全审计。</span>
          </div>
        </form>
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold text-lg mb-1">设备适配关系审核</h2>
        <p className="text-xs text-gray-500 mb-3">
          适配关系独立于件号主数据审核。确认“已核验（VERIFIED）”需要该关系自身具备证据摘要 + 来源引用；证据等级（明确/推断/无明确）仅描述依据性质，不自动代表已审核。
        </p>
        {p.equipmentRelations.length === 0 ? <p className="text-sm text-gray-500">暂无正式设备关系。</p> : (
          <div className="space-y-3">
            {p.equipmentRelations.map((r) => {
              const missing: string[] = [];
              if (!String(r.evidenceSummary || "").trim()) missing.push("证据摘要");
              if (!String(r.sourceReference || "").trim()) missing.push("来源引用");
              return (
                <div key={r.id} className="border rounded p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium">{r.equipmentModel.brand?.name || "-"} / {r.equipmentModel.model}</div>
                    <div className="text-xs text-gray-600 flex items-center gap-2 flex-wrap">
                      <span>证据等级</span><StatusBadge domain="fitmentEvidence" value={r.evidenceStatus} showRawValue />
                      <span>适配核验</span><StatusBadge domain="fitmentVerification" value={r.verificationStatus} showRawValue />
                    </div>
                  </div>
                  <div className="mt-1 whitespace-pre-wrap">{r.evidenceSummary || "-"}</div>
                  <div className="text-xs text-gray-500 break-all">{r.sourceReference || ""}</div>
                  {missing.length > 0 && (
                    <div className="mt-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                      缺少{missing.join("、")}：服务端将拒绝该关系的“已核验（VERIFIED）”。
                    </div>
                  )}
                  <form
                    action={async (fd) => { "use server"; await reviewFitment(p.id, r.id, fd); }}
                    className="mt-2 flex flex-wrap items-end gap-2"
                  >
                    <select name="verificationStatus" defaultValue={r.verificationStatus} className="border rounded px-2 py-1 text-xs">
                      <option value="VERIFIED" disabled={missing.length > 0}>已核验（VERIFIED）</option>
                      <option value="UNVERIFIED">未核验（UNVERIFIED）</option>
                      <option value="CONFLICT">冲突（CONFLICT）</option>
                      <option value="REJECTED">已驳回（REJECTED）</option>
                    </select>
                    <select name="evidenceStatus" defaultValue={r.evidenceStatus} className="border rounded px-2 py-1 text-xs">
                      <option value="EXPLICIT">明确（EXPLICIT）</option>
                      <option value="INFERRED">推断（INFERRED）</option>
                      <option value="NOT_EXPLICIT">无明确（NOT_EXPLICIT）</option>
                    </select>
                    <input name="reason" placeholder="审核说明（必填 2-2000 字）" className="border rounded px-2 py-1 text-xs flex-1 min-w-[180px]" />
                    <button className="text-xs bg-blue-600 text-white px-3 py-1 rounded">保存适配审核</button>
                  </form>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold text-lg mb-3">Cross Reference</h2>
        {p.crossReferencesAsSource.length + p.crossReferencesAsTarget.length === 0 ? <p className="text-sm text-gray-500">暂无 Cross Reference。</p> : (
          <div className="space-y-2 text-sm">
            {p.crossReferencesAsSource.map((r) => <div key={`s-${r.id}`} className="border rounded p-3"><span className="font-mono">{p.number}</span> → <span className="font-mono">{r.targetPartNumber.number}</span> · <span className="text-gray-500">{r.relationType}</span> · <StatusBadge domain="crossReferenceVerification" value={r.verificationStatus} showRawValue /> · 可信度 <StatusBadge domain="partNumberConfidence" value={r.confidence} showRawValue /><div className="text-gray-500 mt-1">{r.evidenceSummary || "-"}</div></div>)}
            {p.crossReferencesAsTarget.map((r) => <div key={`t-${r.id}`} className="border rounded p-3"><span className="font-mono">{r.sourcePartNumber.number}</span> → <span className="font-mono">{p.number}</span> · <span className="text-gray-500">{r.relationType}</span> · <StatusBadge domain="crossReferenceVerification" value={r.verificationStatus} showRawValue /> · 可信度 <StatusBadge domain="partNumberConfidence" value={r.confidence} showRawValue /><div className="text-gray-500 mt-1">{r.evidenceSummary || "-"}</div></div>)}
          </div>
        )}
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold text-lg mb-3">审核日志</h2>
        {p.auditLogs.length === 0 ? <p className="text-sm text-gray-500">暂无审核日志。</p> : (
          <div className="space-y-2">{p.auditLogs.map((log) => (
            <div key={log.id} className="border rounded p-3 text-sm">
              <div className="font-medium">{log.action} · {log.createdAt.toLocaleString("zh-CN")}</div>
              <div className="text-gray-600 flex flex-wrap items-center gap-1">
                <span>核验状态</span>
                {log.oldVerification ? <StatusBadge domain="partNumberVerification" value={log.oldVerification} /> : <span>-</span>}
                <span>→</span>
                {log.newVerification ? <StatusBadge domain="partNumberVerification" value={log.newVerification} /> : <span>-</span>}
                <span className="mx-1">/</span>
                <span>公开状态</span>
                {log.oldPublishStatus ? <StatusBadge domain="partNumberPublish" value={log.oldPublishStatus} /> : <span>-</span>}
                <span>→</span>
                {log.newPublishStatus ? <StatusBadge domain="partNumberPublish" value={log.newPublishStatus} /> : <span>-</span>}
              </div>
              <div className="whitespace-pre-wrap mt-1">{log.reason || "-"}</div>
              <div className="text-xs text-gray-500">changedById: {log.changedById ?? "-"}</div>
            </div>
          ))}</div>
        )}
      </section>

      <section className="bg-white border rounded-lg p-5">
        <h2 className="font-semibold text-lg mb-3">基础字段编辑</h2>
        <form action={async (fd) => { "use server"; await updatePartNumber(p.id, fd); }} className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div><label className="block text-sm mb-1">件号</label><input defaultValue={p.number} readOnly className={f + " bg-gray-50"} /></div>
          <div><label className="block text-sm mb-1">名称</label><input name="name" defaultValue={p.name} required className={f} /></div>
          <div><label className="block text-sm mb-1">规格</label><input name="specification" defaultValue={p.specification || ""} className={f} /></div>
          <div><label className="block text-sm mb-1">应用</label><input name="application" defaultValue={p.application || ""} className={f} /></div>
          <div className="md:col-span-2"><button className="bg-gray-800 text-white px-6 py-2 rounded">保存基础字段</button></div>
        </form>
      </section>
    </div>
  );
}
