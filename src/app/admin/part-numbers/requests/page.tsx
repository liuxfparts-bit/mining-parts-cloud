import { prisma } from "@/lib/db";
import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import Link from "next/link";
import { approvePartNumberRequest, rejectPartNumberRequest } from "./actions";
import StatusBadge from "@/components/StatusBadge";
import {
  partNumberRequestPublicityChecks,
  summarizePublicity,
} from "@/lib/publicity-diagnostics";
import { PUBLIC_PRODUCT_WHERE } from "@/lib/public-product";

export const dynamic = "force-dynamic";

function auditMetadata(row: { metadata: unknown }): Record<string, any> {
  const value = row.metadata;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

export default async function AdminPartNumberRequestsPage() {
  const session = await auth();
  if (!session?.user || (session.user as any).role !== "ADMIN") redirect("/login");

  const requests = await prisma.partNumberRequest.findMany({
    include: { supplier: true, category: true },
    orderBy: { createdAt: "desc" },
  });

  const requestIds = requests.map((r) => String(r.id));
  const auditLogs = requestIds.length
    ? await prisma.securityAuditLog.findMany({
        where: {
          targetType: "PARTNUMBER_REQUEST",
          targetId: { in: requestIds },
          action: { in: ["PARTNUMBER_REQUEST_APPROVED", "PARTNUMBER_REQUEST_REJECTED"] },
        },
        orderBy: { createdAt: "desc" },
      })
    : [];

  const latestAudit = new Map<string, (typeof auditLogs)[number]>();
  for (const log of auditLogs) {
    const key = String(log.targetId || "");
    if (key && !latestAudit.has(key)) latestAudit.set(key, log);
  }
  const reviewerIds = auditLogs
    .map((log) => log.actorUserId)
    .filter((id): id is number => typeof id === "number");
  const reviewers = reviewerIds.length
    ? await prisma.user.findMany({
        where: { id: { in: reviewerIds } },
        select: { id: true, name: true, email: true },
      })
    : [];
  const reviewerMap = new Map(reviewers.map((u) => [u.id, u]));

  const partNumbers = requests.length
    ? await prisma.partNumber.findMany({
        where: { number: { in: requests.map((r) => r.partNumber) } },
        select: {
          id: true,
          number: true,
          name: true,
          verificationStatus: true,
          publishStatus: true,
        },
      })
    : [];
  const partNumberMap = new Map(partNumbers.map((p) => [p.number, p]));

  const supplierIds = Array.from(new Set(requests.map((r) => r.supplierId)));
  const partNumberIds = partNumbers.map((p) => p.id);
  const products =
    supplierIds.length && partNumberIds.length
      ? await prisma.product.findMany({
          where: { supplierId: { in: supplierIds }, partNumberId: { in: partNumberIds } },
          select: {
            id: true,
            name: true,
            supplierId: true,
            partNumberId: true,
            status: true,
            verificationStatus: true,
          },
        })
      : [];

  const supplierStats = new Map<number, { disabledUsers: number; publicProducts: number }>();
  for (const supplierId of supplierIds) {
    const [disabledUsers, publicProducts] = await Promise.all([
      prisma.user.count({ where: { supplierId, status: "DISABLED" } }),
      prisma.product.count({ where: { supplierId, ...PUBLIC_PRODUCT_WHERE } as any }),
    ]);
    supplierStats.set(supplierId, { disabledUsers, publicProducts });
  }

  const parents = await prisma.category.findMany({
    where: { parentId: null },
    orderBy: { sortOrder: "asc" },
    include: { children: { orderBy: { sortOrder: "asc" } } },
  });

  return (
    <div className="p-6">
      <h1 className="text-2xl font-bold mb-4">件号申请审核</h1>
      <p className="mb-3 text-xs text-muted">
        申请审核通过只代表申请本身通过；件号技术核验、公开状态、设备适配、关联产品审核仍分别独立判定。
      </p>
      <div className="overflow-x-auto">
      <table className="w-full min-w-[1100px] bg-white border rounded text-sm">
        <thead className="bg-slate-50">
          <tr>
            <th className="text-left p-2">件号 / 配件</th>
            <th className="text-left p-2">申请企业</th>
            <th className="text-left p-2">申请状态</th>
            <th className="text-left p-2">审核记录</th>
            <th className="text-left p-2">关联件号</th>
            <th className="text-left p-2">关联产品</th>
            <th className="text-left p-2">公开诊断</th>
            <th className="text-left p-2">操作</th>
          </tr>
        </thead>
        <tbody>
          {requests.map((r) => {
            const log = latestAudit.get(String(r.id));
            const meta = log ? auditMetadata(log) : {};
            const reviewerId = typeof log?.actorUserId === "number" ? log.actorUserId : null;
            const reviewer = reviewerId ? reviewerMap.get(reviewerId) : null;
            const pnFromMeta = Number(meta.partNumberId);
            const pn = partNumberMap.get(r.partNumber);
            const linkedPartNumberId = Number.isSafeInteger(pnFromMeta) && pnFromMeta > 0
              ? pnFromMeta
              : pn?.id;
            const product = pn
              ? products.find((p) => p.supplierId === r.supplierId && p.partNumberId === pn.id)
              : undefined;
            const stats = supplierStats.get(r.supplierId) || { disabledUsers: 0, publicProducts: 0 };
            const checks = partNumberRequestPublicityChecks({
              requestStatus: r.status,
              partNumberExists: Boolean(pn || linkedPartNumberId),
              pnVerificationStatus: pn?.verificationStatus || null,
              pnPublishStatus: pn?.publishStatus || null,
              supplier: {
                verifiedStatus: r.supplier.verifiedStatus,
                approvedAt: r.supplier.approvedAt,
                approvedBy: r.supplier.approvedBy,
                businessLicense: r.supplier.businessLicense,
                disabledUserCount: stats.disabledUsers,
              },
              productExists: Boolean(product),
              productStatus: product?.status || null,
              productVerificationStatus: product?.verificationStatus || null,
              publicProductCount: stats.publicProducts,
            });
            const summary = summarizePublicity(checks);

            return (
              <tr key={r.id} className="border-t align-top">
                <td className="p-2">
                  <div className="font-mono font-bold">{r.partNumber}</div>
                  <div>{r.partName}</div>
                  <div className="text-xs text-muted">{r.brandName || "-"} / {r.equipmentModel || "-"}</div>
                </td>
                <td className="p-2">{r.supplier.shortName || r.supplier.name}</td>
                <td className="p-2">
                  <StatusBadge domain="partNumberRequestStatus" value={r.status} showRawValue />
                  {r.reviewReason && <div className="text-xs text-muted mt-1">{r.reviewReason}</div>}
                </td>
                <td className="p-2 text-xs">
                  {log ? (
                    <>
                      <div>审核人：{reviewer?.name || `管理员 #${reviewerId}`}</div>
                      <div className="text-muted">
                        {log.createdAt.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}
                      </div>
                      <div className="text-muted">{log.action === "PARTNUMBER_REQUEST_APPROVED" ? "审核通过" : "审核驳回"}</div>
                    </>
                  ) : (
                    <div className="text-amber-700">审核人/时间未记录（NOT_VERIFIED）</div>
                  )}
                </td>
                <td className="p-2 text-xs">
                  {linkedPartNumberId ? (
                    <Link className="text-blue-600" href={`/admin/part-numbers/${linkedPartNumberId}`}>
                      #{linkedPartNumberId} {r.partNumber}
                    </Link>
                  ) : (
                    <span className="text-muted">尚未创建</span>
                  )}
                  {pn && (
                    <div className="mt-1 text-muted">
                      技术核验 {pn.verificationStatus} / 公开 {pn.publishStatus}
                    </div>
                  )}
                </td>
                <td className="p-2 text-xs">
                  {product ? (
                    <>
                      <Link className="text-blue-600" href={`/admin/products?q=${encodeURIComponent(r.partNumber)}`}>
                        #{product.id} {product.name}
                      </Link>
                      <div className="mt-1 text-muted">
                        {product.status} / {product.verificationStatus}
                      </div>
                    </>
                  ) : (
                    <span className="text-muted">尚未创建</span>
                  )}
                </td>
                <td className="p-2 text-xs">
                  {summary.ok ? (
                    <div className="text-green-700">已满足公开条件</div>
                  ) : (
                    <>
                      <div className="text-amber-800">
                        首要阻塞：{summary.firstFailure?.label}：{summary.firstFailure?.detail}
                      </div>
                      {summary.failures.length > 1 && (
                        <div className="mt-1 text-muted">
                          另 {summary.failures.length - 1} 项未满足
                        </div>
                      )}
                    </>
                  )}
                  <div className="mt-1 text-muted">
                    件号：{pn?.verificationStatus || "未创建"} / {pn?.publishStatus || "未创建"}
                    {" "}· 供应商G1：{checks.find((c) => c.key === "supplierG1")?.ok ? "通过" : "未通过"}
                  </div>
                </td>
                <td className="p-2">
                  {r.status === "PENDING" && (
                    <form action={async (fd: FormData) => {
                      "use server";
                      const value = fd.get("categoryId") as string;
                      const categoryId = value ? Number(value) : null;
                      await approvePartNumberRequest(r.id, categoryId);
                    }} className="inline-flex items-center gap-1 mr-1 mb-1">
                      <select name="categoryId" defaultValue={r.categoryId || ""} className="border rounded text-xs px-1 py-1">
                        <option value="">未分类</option>
                        {parents.map((p) => (
                          <optgroup key={p.id} label={p.name}>
                            <option value={p.id}>{p.name}</option>
                            {p.children.map((c) => <option key={c.id} value={c.id}>└ {c.name}</option>)}
                          </optgroup>
                        ))}
                      </select>
                      <button className="bg-green-600 text-white px-2 py-1 rounded text-xs">通过</button>
                    </form>
                  )}
                  {r.status === "PENDING" && (
                    <form action={async (fd: FormData) => {
                      "use server";
                      await rejectPartNumberRequest(r.id, fd.get("reason") as string);
                    }} className="inline">
                      <input name="reason" placeholder="驳回原因" className="border rounded text-xs px-2 py-1" />
                      <button className="bg-red-600 text-white px-2 py-1 rounded text-xs ml-1">驳回</button>
                    </form>
                  )}
                  {r.status === "APPROVED" && (
                    <div className="flex flex-wrap gap-2 text-xs">
                      {linkedPartNumberId ? (
                        <Link className="text-blue-600" href={`/admin/part-numbers/${linkedPartNumberId}`}>查看件号</Link>
                      ) : (
                        <span className="text-muted">件号未创建</span>
                      )}
                      <Link className="text-blue-600" href={`/admin/products?q=${encodeURIComponent(r.partNumber)}`}>查看关联产品</Link>
                    </div>
                  )}
                </td>
              </tr>
            );
          })}
          {requests.length === 0 && <tr><td colSpan={8} className="p-4 text-center text-muted">暂无申请</td></tr>}
        </tbody>
      </table>
      </div>
    </div>
  );
}
