export const dynamic = "force-dynamic";

import { prisma } from "@/lib/prisma";
import { approveProductReview, publishProduct, rejectProduct, returnProductForRevision, setProductStatus, toggleFeaturedProduct, withdrawProductToDraft } from "../actions";
import Pagination from "@/components/Pagination";
import StatusBadge from "@/components/StatusBadge";
import { statusLabel } from "@/lib/status-labels";
import { productApprovalDependencyErrors } from "@/lib/product-verification";
import { productReviewErrors, productReviewWarnings } from "@/lib/product-review";
import { productG3bErrors, resolveSupply } from "@/lib/supply-contract";
import EvidenceToggle from "./EvidenceToggle";
import { Fragment } from "react";

function formatDateTime(value: Date | string | null | undefined) {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "-";
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

function metaText(metadata: unknown, key: string) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "";
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function submissionKind(audit: any) {
  const source = metaText(audit?.metadata, "source");
  if (source === "SUPPLIER_PRODUCT_CREATE") return "新建提交";
  if (source === "SUPPLIER_PRODUCT_RESUBMIT") return "重新提交";
  return "提交审核";
}

function productImages(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((item) => String(item || "").trim());
  } catch {
    // 兼容历史逗号分隔格式
  }
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

export default async function AdminProductsPage({ searchParams }: { searchParams: { q?: string; status?: string; page?: string; pageSize?: string; error?: string; ok?: string; evidence?: string } }) {
  const errMsg = searchParams.error;
  const okMsg = searchParams.ok;
  const q = (searchParams.q || "").trim();
  const page = Math.max(1, parseInt(searchParams.page || "1"));
  const pageSize = [20, 50, 100].includes(parseInt(searchParams.pageSize || "20")) ? parseInt(searchParams.pageSize || "20") : 20;
  const where: any = {};
  if (q) where.OR = [
    { name: { contains: q, mode: "insensitive" as const } },
    { partNumber: { number: { contains: q, mode: "insensitive" as const } } },
    { supplier: { name: { contains: q, mode: "insensitive" as const } } },
  ];
  if (searchParams.status) where.status = searchParams.status;

  const [items, total, pendingTotal] = await Promise.all([
    prisma.product.findMany({
      where,
      include: {
        partNumber: true,
        supplier: { include: { users: { where: { status: "DISABLED" }, select: { id: true } } } },
        oemReferencePartNumber: { select: { id: true, number: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.product.count({ where }),
    prisma.product.count({ where: { status: "PENDING" } }),
  ]);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const productIds = items.map((p) => String(p.id));
  let submitAudits: any[] = [];
  let returnAudits: any[] = [];
  if (productIds.length > 0) {
    [submitAudits, returnAudits] = await Promise.all([
      prisma.securityAuditLog.findMany({
        where: { targetType: "PRODUCT", targetId: { in: productIds }, action: "PRODUCT_SUBMITTED_FOR_REVIEW" },
        orderBy: { createdAt: "desc" },
        select: { targetId: true, createdAt: true, metadata: true, summary: true },
      }),
      prisma.securityAuditLog.findMany({
        where: { targetType: "PRODUCT", targetId: { in: productIds }, action: "PRODUCT_RETURNED_FOR_REVISION" },
        orderBy: { createdAt: "desc" },
        select: { targetId: true, createdAt: true, metadata: true, summary: true },
      }),
    ]);
  }
  const latestSubmit = new Map<string, any>();
  for (const audit of submitAudits) {
    if (!latestSubmit.has(audit.targetId)) latestSubmit.set(audit.targetId, audit);
  }
  const latestReturn = new Map<string, any>();
  for (const audit of returnAudits) {
    if (!latestReturn.has(audit.targetId)) latestReturn.set(audit.targetId, audit);
  }
  const filters = [
    { k: "", label: "全部" },
    { k: "PENDING", label: statusLabel("productStatus", "PENDING") },
    { k: "APPROVED", label: statusLabel("productStatus", "APPROVED") },
    { k: "PUBLISHED", label: statusLabel("productStatus", "PUBLISHED") },
    { k: "ACTIVE", label: statusLabel("productStatus", "ACTIVE") },
    { k: "INACTIVE", label: statusLabel("productStatus", "INACTIVE") },
    { k: "REJECTED", label: statusLabel("productStatus", "REJECTED") },
    { k: "DRAFT", label: statusLabel("productStatus", "DRAFT") },
    { k: "OFFLINE", label: statusLabel("productStatus", "OFFLINE") },
  ];

  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-4">
        <h1 className="text-xl font-bold">产品管理</h1>
        <a href="/admin/products?status=PENDING" className={`text-sm rounded border px-3 py-1.5 ${pendingTotal > 0 ? "bg-amber-50 border-amber-300 text-amber-800" : "bg-white text-gray-500"}`}>
          待审核产品 {pendingTotal}
        </a>
      </div>
      {errMsg && <div className="mb-4 rounded border border-red-300 bg-red-50 text-red-700 text-sm px-4 py-2">操作未完成：{errMsg}</div>}
      {okMsg && <div className="mb-4 rounded border border-green-300 bg-green-50 text-green-700 text-sm px-4 py-2">{okMsg}</div>}
      <form method="GET" className="bg-white rounded-lg border p-3 mb-4 flex gap-2 flex-wrap">
        <input name="q" defaultValue={q} placeholder="产品名 / 件号 / 供应商" className="border rounded px-3 py-2 text-sm flex-1 min-w-[200px]" />
        <button className="bg-blue-600 text-white px-4 py-2 rounded text-sm">搜索</button>
        <a href="/admin/products" className="border px-4 py-2 rounded text-sm">重置</a>
      </form>
      <div className="flex flex-wrap gap-2 mb-4">
        {filters.map((f) => (
          <a key={f.k} href={f.k ? `/admin/products?status=${f.k}` : "/admin/products"}
            className={`whitespace-nowrap text-xs px-3 py-1.5 rounded ${(!searchParams.status && !f.k) || searchParams.status === f.k ? "bg-blue-600 text-white" : "bg-gray-100"}`}>
            {f.label}
          </a>
        ))}
      </div>
      {/* KPY-OPS-03 A：固定列宽 + 表格最小宽度。窄屏时由外层容器横向滚动，不再把列压到单字竖排。 */}
      <div className="bg-white rounded-lg border overflow-x-auto" data-testid="admin-product-table-scroll">
        <table className="w-full min-w-[1530px] table-fixed text-sm">
          <colgroup>
            <col style={{ width: 210 }} /><col style={{ width: 120 }} /><col style={{ width: 185 }} /><col style={{ width: 190 }} /><col style={{ width: 120 }} /><col style={{ width: 100 }} /><col style={{ width: 165 }} /><col style={{ width: 130 }} /><col style={{ width: 120 }} /><col style={{ width: 190 }} />
          </colgroup>
          <thead className="bg-gray-50 border-b">
            <tr>
              {["产品", "件号", "供应商", "记录 / 提交", "类型", "价格", "发布状态", "核验状态", "首页推荐", "操作"].map((h) => (
                <th key={h} className="text-left p-3 whitespace-nowrap">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? <tr><td colSpan={10} className="p-6 text-center text-gray-500">暂无数据</td></tr> :
              items.map((p) => {
                const submit = latestSubmit.get(String(p.id));
                const returned = latestReturn.get(String(p.id));
                const kind = submit ? submissionKind(submit) : "";
                const images = productImages(p.images);
                const reviewErrors = productReviewErrors({
                  name: p.name,
                  productType: p.productType,
                  description: p.description,
                  specification: p.specification,
                  material: p.material,
                  application: p.application,
                  images: p.images,
                  datasheet: p.datasheet,
                  drawing: p.drawing,
                  oemNumber: p.oemNumber,
                  partNumberOemStatus: p.partNumber.oemStatus,
                  contractVersion: p.contractVersion,
                  supplyNature: p.supplyNature,
                  productCondition: p.productCondition,
                  legacyPublicExempt: p.legacyPublicExempt,
                });
                const reviewWarnings = productReviewWarnings({
                  description: p.description,
                  specification: p.specification,
                  material: p.material,
                  application: p.application,
                  datasheet: p.datasheet,
                  drawing: p.drawing,
                  contractVersion: p.contractVersion,
                  productCondition: p.productCondition,
                  images: p.images,
                });
                // KPY-OPS-04A：契约发布条件（G3b），与 G1–G4 并列显示，只加不减。
                const contractErrors = productG3bErrors({
                  contractVersion: p.contractVersion,
                  supplyNature: p.supplyNature,
                  productCondition: p.productCondition,
                  sourceVerifiedAt: p.sourceVerifiedAt,
                  legacyPublicExempt: p.legacyPublicExempt,
                });
                const supply = resolveSupply(p);
                const declaresOriginalSource = p.contractVersion === 2 && p.supplyNature === "ORIGINAL";
                const publishErrors = productApprovalDependencyErrors({
                  partNumberVerificationStatus: p.partNumber.verificationStatus,
                  partNumberPublishStatus: p.partNumber.publishStatus,
                  supplierVerifiedStatus: p.supplier.verifiedStatus,
                  supplierApprovedAt: p.supplier.approvedAt,
                  supplierApprovedBy: p.supplier.approvedBy,
                  supplierBusinessLicense: p.supplier.businessLicense,
                  disabledSupplierUsers: p.supplier.users.length,
                });
                const canReview = p.status === "PENDING" && p.verificationStatus === "PENDING" && reviewErrors.length === 0;
                const canPublish = ["APPROVED", "OFFLINE"].includes(p.status) && p.verificationStatus === "VERIFIED" && publishErrors.length === 0 && contractErrors.length === 0;
                // KPY-OPS-03：首页推荐资格 = 正式公开条件（G3），与服务端 toggleFeaturedProduct 同口径。
                const canFeature = p.status === "PUBLISHED" && p.verificationStatus === "VERIFIED" && publishErrors.length === 0 && contractErrors.length === 0;
                const sourceEvidence = Array.isArray(p.sourceEvidence) ? (p.sourceEvidence as { url?: string; name?: string }[]) : [];
                const evidenceOpen = searchParams.evidence === String(p.id);
                return (
                <Fragment key={p.id}>
                <tr className="border-b hover:bg-gray-50" data-testid={`admin-product-row-${p.id}`}>
                  <td className="p-3 align-top">
                    <div className="font-medium">{p.name}</div>
                    <div className="text-[11px] text-gray-400">ID #{p.id}</div>
                    <EvidenceToggle id={p.id} active={evidenceOpen} />
                  </td>
                  <td className="p-3 font-mono whitespace-nowrap">{p.partNumber.number}</td>
                  <td className="p-3 whitespace-nowrap">{p.supplier.name}</td>
                  <td className="p-3 align-top">
                    <div className="text-xs text-gray-600 whitespace-nowrap">创建 {formatDateTime(p.createdAt)}</div>
                    {submit ? (
                      <>
                        <div className="text-xs text-gray-800 whitespace-nowrap mt-1">
                          提交 {formatDateTime(submit.createdAt)}
                          <span className={`ml-1 px-1.5 py-0.5 rounded ${kind === "重新提交" ? "bg-amber-100 text-amber-800" : "bg-blue-100 text-blue-700"}`}>{kind}</span>
                        </div>
                        {kind === "重新提交" && <div className="text-[11px] text-amber-700 mt-0.5">已有产品重新提交，非新建</div>}
                      </>
                    ) : (
                      <div className="text-xs text-gray-400 mt-1">无提交记录</div>
                    )}
                  </td>
                  <td className="p-3 whitespace-nowrap" data-testid={`admin-product-supply-${p.id}`}>
                    {supply.basis === "CONTRACT" ? (
                      <div>{supply.label}</div>
                    ) : (
                      <div className="text-amber-700">历史产品 · 供货性质未按契约确认</div>
                    )}
                    {p.contractVersion === 2 ? (
                      <div className="text-[11px] text-gray-400">{p.supplyNature} · {p.productCondition}{declaresOriginalSource ? (p.sourceVerifiedAt ? " · 来源已核实" : " · 来源未核实") : ""}</div>
                    ) : (
                      <div className="text-[11px] text-amber-700">原类型 {p.productType || "-"} 仅存档，不视为供应商已确认{p.legacyPublicExempt ? " · 过渡豁免" : ""}</div>
                    )}
                    {p.duplicateOfProductId && <div className="text-[11px] text-gray-400">历史重复（同 #${p.duplicateOfProductId}）</div>}
                  </td>
                  <td className="p-3 whitespace-nowrap">{p.price ? `${p.currency} ${p.price}` : "-"}</td>
                  <td className="p-3 align-top">
                    <div className="whitespace-nowrap"><StatusBadge domain="productStatus" value={p.status} showRawValue /></div>
                    {returned && (p.status === "PENDING" || p.status === "DRAFT") && (
                      <div className="mt-1 text-[11px] text-amber-700 break-words">
                        上次退回：{metaText(returned.metadata, "reason") || "未填写原因"}（{formatDateTime(returned.createdAt)}）
                      </div>
                    )}
                  </td>
                  <td className="p-3 whitespace-nowrap"><StatusBadge domain="productVerification" value={p.verificationStatus} showRawValue /></td>
                  <td className="p-3 whitespace-nowrap">
                    {p.isFeatured ? (
                      <form action={async () => { "use server"; await toggleFeaturedProduct(p.id); }}>
                        <button className="text-xs px-2 py-1 rounded bg-yellow-100 text-yellow-700" data-testid={`feature-cancel-${p.id}`}>★ 取消推荐</button>
                      </form>
                    ) : canFeature ? (
                      <form action={async () => { "use server"; await toggleFeaturedProduct(p.id); }}>
                        <button className="text-xs px-2 py-1 rounded bg-gray-100 hover:bg-gray-200" data-testid={`feature-set-${p.id}`}>设为推荐</button>
                      </form>
                    ) : (
                      <span className="text-[11px] text-gray-500" title="只有已满足正式公开条件（G3）的产品才能设为首页推荐" data-testid={`feature-blocked-${p.id}`}>未公开<br />不可推荐</span>
                    )}
                  </td>
                  <td className="p-3 align-top">
                    <div className="flex flex-col gap-2">
                      {p.status === "PENDING" && p.verificationStatus === "PENDING" && (
                        <>
                          {reviewErrors.length === 0 ? (
                            <form action={async (fd) => { "use server"; await approveProductReview(p.id, fd); }}>
                              {declaresOriginalSource && (
                                <label className="flex items-start gap-1 text-[11px] text-red-700 mb-1" data-testid={`source-confirm-${p.id}`}>
                                  <input type="checkbox" name="sourceConfirmed" className="mt-0.5" />
                                  <span>我已查看来源证据，确认原厂来源属实</span>
                                </label>
                              )}
                              <button className="text-xs px-2 py-1 bg-green-100 text-green-700 w-full">通过资料审核（不公开）</button>
                            </form>
                          ) : (
                            <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded p-2">
                              <div className="font-medium">资料未齐，不能通过</div>
                              {reviewErrors.map((e) => <div key={e}>· {e}</div>)}
                            </div>
                          )}
                          <details>
                            <summary className="cursor-pointer text-xs text-amber-700">退回补充</summary>
                            <form action={async (fd) => { "use server"; await returnProductForRevision(p.id, fd); }} className="mt-1 space-y-1">
                              <textarea name="reason" required minLength={10} maxLength={2000} rows={3} placeholder="写明缺少的字段、图片、证据或件号核验事项" className="text-xs border rounded px-2 py-1 w-full box-border" />
                              <button className="text-xs px-2 py-1 bg-amber-100 text-amber-700 w-full">确认退回</button>
                            </form>
                          </details>
                          <details>
                            <summary className="cursor-pointer text-xs text-red-700">驳回</summary>
                            <form action={async (fd) => { "use server"; await rejectProduct(p.id, (fd.get("reason") as string) || ""); }} className="mt-1 space-y-1">
                              <textarea name="reason" required minLength={10} maxLength={2000} rows={3} placeholder="写明驳回的具体原因" className="text-xs border rounded px-2 py-1 w-full box-border" />
                              <button className="text-xs px-2 py-1 bg-red-100 text-red-700 w-full">确认驳回</button>
                            </form>
                          </details>
                        </>
                      )}

                      {(p.status === "APPROVED" || p.status === "OFFLINE") && p.verificationStatus === "VERIFIED" && (
                        <>
                          {canPublish ? (
                            <form action={async () => { "use server"; await publishProduct(p.id); }}>
                              <button className="text-xs px-2 py-1 bg-green-100 text-green-700 w-full">
                                {p.status === "APPROVED" ? "公开发布" : "重新发布"}
                              </button>
                            </form>
                          ) : (
                            <div className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">
                              <div className="font-medium">已通过资料审核，暂不能发布</div>
                              {publishErrors.map((e) => <div key={e}>· {e}</div>)}
                              {contractErrors.map((e) => <div key={e}>· {e}</div>)}
                            </div>
                          )}
                        </>
                      )}

                      {p.status === "PUBLISHED" && p.verificationStatus === "VERIFIED" && (
                        <form action={async (fd) => { "use server"; await withdrawProductToDraft(p.id, fd); }}>
                          <textarea name="reason" required minLength={2} maxLength={2000} rows={2} placeholder="撤回原因（必填）" className="text-xs border rounded px-2 py-1 w-full box-border" />
                          <button className="text-xs px-2 py-1 bg-blue-100 text-blue-700 mt-1 w-full">撤回为草稿</button>
                        </form>
                      )}
                      {p.status === "PUBLISHED" && (
                        <form action={async () => { "use server"; await setProductStatus(p.id, "OFFLINE"); }}>
                          <button className="text-xs px-2 py-1 bg-gray-100 w-full">下架</button>
                        </form>
                      )}
                    </div>
                  </td>
                </tr>

                {/* KPY-OPS-03：审核证据整行展开，不挤压任何列 */}
                {evidenceOpen && (
                  <tr className="border-b bg-gray-50" data-testid={`evidence-row-${p.id}`}>
                    <td colSpan={10} className="p-4">
                      <div className="flex flex-wrap gap-6 text-xs text-gray-700">
                        <div className="min-w-[220px]">
                          {images.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {images.map((src) => (
                                <a key={src} href={src} target="_blank" rel="noreferrer">
                                  <img src={src} alt={`产品图片 ${p.id}`} className="h-20 w-20 object-cover rounded border bg-white" />
                                </a>
                              ))}
                            </div>
                          ) : <div className="text-gray-500">无产品图片（选填，不影响审核与发布）</div>}
                        </div>
                        <dl className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-x-10 gap-y-1 flex-1 min-w-[320px]">
                          <div className="contents"><dt className="text-gray-500">描述：</dt><dd className="break-words">{p.description || "未填写"}</dd></div>
                          <div className="contents"><dt className="text-gray-500">历史类型（仅存档）：</dt><dd>{p.legacyProductType || p.productType || "-"}</dd></div>
                          <div className="contents"><dt className="text-gray-500">供货性质 / 状态：</dt><dd>{supply.basis === "CONTRACT" ? supply.label : "未按统一数据契约确认（历史默认值仅存档，不视为供应商已确认）"}</dd></div>
                          <div className="contents"><dt className="text-gray-500">件号归属（申报）：</dt><dd className="font-mono">{p.declaredOemNumber || p.oemNumber || "未填写"}</dd></div>
                          <div className="contents"><dt className="text-gray-500">供应商自有件号：</dt><dd className="font-mono">{p.supplierPartNumber || "未填写"}</dd></div>
                          <div className="contents">
                            <dt className="text-gray-500">原厂参考件号：</dt>
                            <dd>{p.oemReferencePartNumber ? `${p.oemReferencePartNumber.number}（已核验，自动关联）` : <span className="text-gray-400">未关联</span>}</dd>
                          </div>
                          <div className="contents">
                            <dt className="text-gray-500">来源证据：</dt>
                            <dd>
                              {sourceEvidence.length === 0 ? <span className="text-gray-400">无</span> : sourceEvidence.map((ev) => (
                                <a key={ev.url} href={`/api/product-source-evidence?u=${encodeURIComponent(ev.url || "")}`} target="_blank" rel="noreferrer" className="text-blue-600 mr-2">{ev.name || ev.url}</a>
                              ))}
                              {declaresOriginalSource && <span className="ml-2">{p.sourceVerifiedAt ? `来源核实于 ${formatDateTime(p.sourceVerifiedAt)}` : "来源尚未核实"}</span>}
                            </dd>
                          </div>
                          <div className="contents"><dt className="text-gray-500">规格：</dt><dd>{p.specification || "未填写"}</dd></div>
                          <div className="contents"><dt className="text-gray-500">材质：</dt><dd>{p.material || "未填写"}</dd></div>
                          <div className="contents"><dt className="text-gray-500">适用：</dt><dd>{p.application || "未填写"}</dd></div>
                          <div className="contents"><dt className="text-gray-500">资料链接：</dt><dd className="break-all">{p.datasheet || "未填写"}</dd></div>
                          <div className="contents"><dt className="text-gray-500">图纸链接：</dt><dd className="break-all">{p.drawing || "未填写"}</dd></div>
                          <div className="contents">
                            <dt className="text-gray-500">关联件号：</dt>
                            <dd>
                              <a href={`/admin/part-numbers/${p.partNumberId}`} className="text-blue-600">
                                {p.partNumber.number}（{p.partNumber.verificationStatus}/{p.partNumber.publishStatus}）
                              </a>
                              <span className="ml-2 text-gray-500">
                                件号归属：{p.partNumber.numberOwnerType === "OEM"
                                  ? (p.partNumber.verificationStatus === "VERIFIED" ? "已核实原厂编号" : "待核实（已申报原厂编号，尚未核验）")
                                  : p.partNumber.numberOwnerType === "NON_OEM"
                                    ? (p.partNumber.verificationStatus === "VERIFIED" ? "已核实非原厂编号" : "待核实（已申报非原厂编号，尚未核验）")
                                    : `待核实（历史属性 ${p.partNumber.oemStatus || "-"} 仅存档，不作为已核实依据）`}
                              </span>
                            </dd>
                          </div>
                        </dl>
                      </div>
                      {(returned || reviewWarnings.length > 0) && (
                        <div className="mt-3 space-y-1 text-xs">
                          {returned && (
                            <div className="text-amber-700">
                              上次退回：{formatDateTime(returned.createdAt)} / {metaText(returned.metadata, "reason") || "未填写原因"}
                            </div>
                          )}
                          {reviewWarnings.length > 0 && (
                            <div className="text-amber-700">建议补充：{reviewWarnings.join("；")}</div>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                )}
                </Fragment>
                );
              })}
          </tbody>
        </table>
      </div>
      <Pagination page={page} totalPages={totalPages} total={total} pageSize={pageSize} baseQuery={new URLSearchParams(searchParams as any)} />
    </div>
  );
}
