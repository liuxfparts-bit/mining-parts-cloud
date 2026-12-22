export const dynamic = "force-dynamic";

import { prisma } from "@/lib/prisma";
import {
  G1_SUPPLIER_IDENTITY_WHERE,
  G3_PUBLIC_PRODUCT_WHERE,
  G3_TRUSTED_PRODUCT_WHERE,
  G4_PUBLIC_SUPPLIER_WHERE,
  G5_FITMENT_WHERE,
} from "@/lib/public-qualification";
import {
  productPublicityChecks,
  supplierPublicityChecks,
  summarizePublicity,
} from "@/lib/publicity-diagnostics";

type SearchParams = {
  status?: string;
  verificationStatus?: string;
  firstFailure?: string;
  page?: string;
};

const PAGE_SIZE = 50;

const PRODUCT_FAILURE_OPTIONS = [
  ["status", "产品状态 PUBLISHED"],
  ["verificationStatus", "产品验证 VERIFIED"],
  ["pnVerified", "件号 VERIFIED"],
  ["pnReady", "件号 READY"],
  ["supplierVerified", "供应商 VERIFIED"],
  ["supplierApprovedAt", "供应商 approvedAt"],
  ["supplierApprovedBy", "供应商 approvedBy"],
  ["supplierBusinessLicense", "供应商营业执照"],
  ["disabledSupplierUsers", "供应商无禁用账号"],
] as const;

function one(value: string | undefined): string {
  return String(value || "").trim();
}

function pageNumber(value: string | undefined): number {
  const n = Number.parseInt(one(value), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

function text(value: string | null | undefined): string {
  return String(value || "").trim();
}

function present(value: string | null | undefined): "PRESENT" | "EMPTY" {
  return text(value) ? "PRESENT" : "EMPTY";
}

function failureText(summary: ReturnType<typeof summarizePublicity>): string {
  if (summary.ok) return "—";
  return summary.failures
    .map((failure) => `${failure.label}：${failure.detail}`)
    .join("；");
}

function firstFailureText(summary: ReturnType<typeof summarizePublicity>): string {
  return summary.firstFailure
    ? `${summary.firstFailure.label}：${summary.firstFailure.detail}`
    : "—";
}

function auditReason(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const reason = (metadata as Record<string, unknown>).reason;
  return typeof reason === "string" && reason.trim() ? reason.trim() : null;
}

function buildQuery(
  current: SearchParams,
  patch: Record<string, string | number | undefined>
): string {
  const params = new URLSearchParams();
  const merged: Record<string, string | number | undefined> = {
    status: current.status,
    verificationStatus: current.verificationStatus,
    firstFailure: current.firstFailure,
    page: current.page,
    ...patch,
  };
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined && String(value) !== "") params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

export default async function AdminReadinessPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const statusFilter = one(searchParams.status);
  const verificationFilter = one(searchParams.verificationStatus);
  const firstFailureFilter = one(searchParams.firstFailure);

  const activeEquipment = await prisma.equipment.findMany({
    where: { status: "ACTIVE" },
    select: { id: true, model: true, name: true, slug: true, status: true },
    orderBy: { id: "asc" },
  });

  const activeEquipmentIds = activeEquipment.map((equipment) => equipment.id);

  const [
    activeRelations,
    g5CanonicalCount,
    suppliersTotal,
    g1Count,
    g4Count,
    productsTotal,
    g3TrustedCount,
    g3PublicCount,
    products,
    statusFacets,
    verificationFacets,
    product457Audit,
  ] = await Promise.all([
    prisma.partNumberEquipment.findMany({
      where: { equipmentModelId: { in: activeEquipmentIds } },
      select: {
        id: true,
        equipmentModelId: true,
        partNumberId: true,
        verificationStatus: true,
        evidenceStatus: true,
        partNumber: { select: { number: true } },
      },
      orderBy: { id: "asc" },
    }),
    prisma.partNumberEquipment.count({ where: G5_FITMENT_WHERE }),
    prisma.supplier.count(),
    prisma.supplier.count({ where: G1_SUPPLIER_IDENTITY_WHERE }),
    prisma.supplier.count({ where: G4_PUBLIC_SUPPLIER_WHERE }),
    prisma.product.count(),
    prisma.product.count({ where: G3_TRUSTED_PRODUCT_WHERE }),
    prisma.product.count({ where: G3_PUBLIC_PRODUCT_WHERE }),
    prisma.product.findMany({
      where: {
        ...(statusFilter ? { status: statusFilter } : { status: { not: "PUBLISHED" } }),
        ...(verificationFilter ? { verificationStatus: verificationFilter } : {}),
      },
      select: {
        id: true,
        name: true,
        status: true,
        verificationStatus: true,
        partNumber: {
          select: {
            id: true,
            number: true,
            verificationStatus: true,
            publishStatus: true,
          },
        },
        supplier: {
          select: {
            id: true,
            name: true,
            slug: true,
            verifiedStatus: true,
            approvedAt: true,
            approvedBy: true,
            businessLicense: true,
            users: { where: { status: "DISABLED" }, select: { id: true } },
          },
        },
      },
      orderBy: { id: "desc" },
    }),
    prisma.product.groupBy({
      by: ["status"],
      _count: { _all: true },
      orderBy: { status: "asc" },
    }),
    prisma.product.groupBy({
      by: ["verificationStatus"],
      _count: { _all: true },
      orderBy: { verificationStatus: "asc" },
    }),
    prisma.securityAuditLog.findFirst({
      where: {
        action: "PRODUCT_STATUS_CHANGED",
        targetType: "PRODUCT",
        targetId: "457",
      },
      orderBy: { createdAt: "desc" },
      select: { metadata: true, summary: true, createdAt: true },
    }),
  ]);

  const suppliers = await prisma.supplier.findMany({
    select: {
      id: true,
      name: true,
      slug: true,
      verifiedStatus: true,
      approvedAt: true,
      approvedBy: true,
      businessLicense: true,
      _count: { select: { products: true } },
      users: { where: { status: "DISABLED" }, select: { id: true } },
    },
    orderBy: { id: "asc" },
  });

  const publicProductCounts = await Promise.all(
    suppliers.map((supplier) =>
      prisma.product.count({
        where: { supplierId: supplier.id, ...G3_PUBLIC_PRODUCT_WHERE },
      })
    )
  );
  const publicProductCountBySupplier = new Map(
    suppliers.map((supplier, index) => [supplier.id, publicProductCounts[index]])
  );

  const relationsByEquipment = new Map<
    number,
    {
      total: number;
      g5Rows: number;
      g5PartNumberIds: Set<number>;
      unverifiedRows: number;
      unverifiedPartNumberIds: Set<number>;
      evidenceStatuses: Set<string>;
    }
  >();
  for (const equipment of activeEquipment) {
    relationsByEquipment.set(equipment.id, {
      total: 0,
      g5Rows: 0,
      g5PartNumberIds: new Set<number>(),
      unverifiedRows: 0,
      unverifiedPartNumberIds: new Set<number>(),
      evidenceStatuses: new Set<string>(),
    });
  }

  const equipmentByG5PartNumber = new Map<number, Set<number>>();
  const g5PartNumberNumbers = new Map<number, string>();
  let activeRelationRows = 0;
  let g5Rows = 0;

  for (const relation of activeRelations) {
    const equipment = relationsByEquipment.get(relation.equipmentModelId);
    if (!equipment) continue;
    activeRelationRows += 1;
    equipment.total += 1;
    equipment.evidenceStatuses.add(String(relation.evidenceStatus || "—"));
    if (relation.verificationStatus === "VERIFIED") {
      g5Rows += 1;
      equipment.g5Rows += 1;
      equipment.g5PartNumberIds.add(relation.partNumberId);
      g5PartNumberNumbers.set(relation.partNumberId, relation.partNumber.number);
      const equipmentIds = equipmentByG5PartNumber.get(relation.partNumberId) || new Set<number>();
      equipmentIds.add(relation.equipmentModelId);
      equipmentByG5PartNumber.set(relation.partNumberId, equipmentIds);
    } else {
      equipment.unverifiedRows += 1;
      equipment.unverifiedPartNumberIds.add(relation.partNumberId);
    }
  }

  const g5PartNumberCount = g5PartNumberNumbers.size;
  const equipmentWithG5 = activeEquipment.filter(
    (equipment) => (relationsByEquipment.get(equipment.id)?.g5Rows || 0) > 0
  ).length;
  const equipmentWithoutG5 = activeEquipment.length - equipmentWithG5;
  const duplicateG5PartNumbers = Array.from(equipmentByG5PartNumber.entries())
    .filter(([, equipmentIds]) => equipmentIds.size > 1)
    .map(([partNumberId]) => g5PartNumberNumbers.get(partNumberId))
    .filter((number): number is string => Boolean(number));

  const productRows = products.map((product) => {
    const disabledSupplierUsers = product.supplier.users.length;
    const checks = productPublicityChecks({
      status: product.status,
      verificationStatus: product.verificationStatus,
      partNumberVerificationStatus: product.partNumber.verificationStatus,
      partNumberPublishStatus: product.partNumber.publishStatus,
      supplierVerifiedStatus: product.supplier.verifiedStatus,
      supplierApprovedAt: product.supplier.approvedAt,
      supplierApprovedBy: product.supplier.approvedBy,
      supplierBusinessLicense: product.supplier.businessLicense,
      disabledSupplierUsers,
    });
    const summary = summarizePublicity(checks);
    const trustedChecks = checks.filter((check) => check.key !== "status");
    const trusted = trustedChecks.every((check) => check.ok);
    const supplierChecks = supplierPublicityChecks({
      verifiedStatus: product.supplier.verifiedStatus,
      approvedAt: product.supplier.approvedAt,
      approvedBy: product.supplier.approvedBy,
      businessLicense: product.supplier.businessLicense,
      disabledUsers: disabledSupplierUsers,
      publicProductCount: publicProductCountBySupplier.get(product.supplier.id) || 0,
    }).filter((check) => check.key !== "publicProducts");
    const supplierG1 = summarizePublicity(supplierChecks);

    return {
      ...product,
      checks,
      summary,
      trusted,
      supplierG1,
    };
  });

  const filteredProductRows = firstFailureFilter
    ? productRows.filter((product) => product.summary.firstFailure?.key === firstFailureFilter)
    : productRows;
  const totalFilteredProducts = filteredProductRows.length;
  const totalProductPages = Math.max(1, Math.ceil(totalFilteredProducts / PAGE_SIZE));
  const currentPage = Math.min(pageNumber(searchParams.page), totalProductPages);
  const visibleProducts = filteredProductRows.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE
  );

  const supplierRows = suppliers.map((supplier) => {
    const checks = supplierPublicityChecks({
      verifiedStatus: supplier.verifiedStatus,
      approvedAt: supplier.approvedAt,
      approvedBy: supplier.approvedBy,
      businessLicense: supplier.businessLicense,
      disabledUsers: supplier.users.length,
      publicProductCount: publicProductCountBySupplier.get(supplier.id) || 0,
    });
    const g1 = summarizePublicity(checks.filter((check) => check.key !== "publicProducts"));
    const g4 = summarizePublicity(checks);
    return { ...supplier, checks, g1, g4 };
  });

  const productsWithBlocking = productsTotal - g3PublicCount;
  const suppliersWithG1Blocking = suppliersTotal - g1Count;
  const product457ReviewNote =
    auditReason(product457Audit?.metadata) ||
    (product457Audit?.summary ? String(product457Audit.summary) : "") ||
    "未找到产品撤回审计记录；资料复核状态待确认";

  return (
    <div className="p-6 space-y-6 max-w-7xl">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <a href="/admin/quality" className="text-sm text-blue-600 hover:underline">
            ← 返回数据质量看板
          </a>
          <h1 className="text-2xl font-bold mt-2">设备适配与供应产品就绪度</h1>
          <p className="text-sm text-gray-500 mt-1">
            只读就绪度视图：复用现有 G1–G5 规则与诊断函数，不提供审核、发布、撤回、上传或删除操作。
          </p>
        </div>
        <span className="text-xs border border-blue-200 bg-blue-50 text-blue-700 rounded px-3 py-1">
          READ ONLY
        </span>
      </div>

      <section className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          ["ACTIVE 设备", String(activeEquipment.length)],
          ["G5 适配行 / 件号", `${g5Rows} / ${g5PartNumberCount}`],
          ["有 G5 / 无 G5 设备", `${equipmentWithG5} / ${equipmentWithoutG5}`],
          ["G3 可信 / 公开产品", `${g3TrustedCount} / ${g3PublicCount}`],
          ["G1-plus / G4 供应商", `${g1Count} / ${g4Count}`],
          ["待治理：设备", String(equipmentWithoutG5)],
          ["待治理：产品", String(productsWithBlocking)],
          ["待治理：供应商", `${suppliersWithG1Blocking}（G1）`],
        ].map(([label, value]) => (
          <div key={label} className="bg-white border rounded-lg p-4">
            <div className="text-xs text-gray-500">{label}</div>
            <div className="text-2xl font-bold mt-1">{value}</div>
          </div>
        ))}
      </section>

      {g5Rows !== g5CanonicalCount ? (
        <div className="rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          诊断差异：页面聚合 G5 行 {g5Rows}，canonical WHERE 计数 {g5CanonicalCount}。本页不自动修正，请按 HOLD 处理并复核。
        </div>
      ) : null}

      <section className="bg-white border rounded-lg p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
          <h2 className="font-semibold">设备 G5 适配</h2>
          <span className="text-xs text-gray-500">
            ACTIVE 关系行 {activeRelationRows}；G5 canonical 行 {g5CanonicalCount}
          </span>
        </div>
        <p className="text-xs text-gray-500 mb-3">
          “G5 已验证”仅指关系 VERIFIED 且设备 ACTIVE；未验证关系不能展示为已验证适配。证据状态只作展示，不参与公开门槛。
        </p>
        {duplicateG5PartNumbers.length > 0 ? (
          <div className="text-xs text-gray-600 mb-3">
            跨设备重复 G5 件号：{duplicateG5PartNumbers.join("、")}。按实际关系保留，不合并、不推断等效。
          </div>
        ) : null}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left p-3">ID</th>
                <th className="text-left p-3">型号 / 名称</th>
                <th className="text-right p-3">关系总数</th>
                <th className="text-right p-3">G5 行</th>
                <th className="text-right p-3">G5 件号</th>
                <th className="text-right p-3">未验证关系</th>
                <th className="text-right p-3">未验证件号</th>
                <th className="text-left p-3">证据状态</th>
                <th className="text-left p-3">状态</th>
                <th className="text-left p-3">详情</th>
              </tr>
            </thead>
            <tbody>
              {activeEquipment.map((equipment) => {
                const stats = relationsByEquipment.get(equipment.id);
                if (!stats) return null;
                const status = stats.g5Rows > 0
                  ? stats.unverifiedRows > 0
                    ? "HAS_G5（部分）"
                    : "HAS_G5"
                  : stats.total === 0
                    ? "NO_RELATION"
                    : "UNVERIFIED_ONLY";
                return (
                  <tr key={equipment.id} className="border-b">
                    <td className="p-3">{equipment.id}</td>
                    <td className="p-3">
                      <div className="font-medium">{equipment.model}</div>
                      <div className="text-xs text-gray-500">{equipment.name}</div>
                    </td>
                    <td className="p-3 text-right">{stats.total}</td>
                    <td className="p-3 text-right font-medium">{stats.g5Rows}</td>
                    <td className="p-3 text-right">{stats.g5PartNumberIds.size}</td>
                    <td className="p-3 text-right">{stats.unverifiedRows}</td>
                    <td className="p-3 text-right">{stats.unverifiedPartNumberIds.size}</td>
                    <td className="p-3 text-xs">{Array.from(stats.evidenceStatuses).join(" / ") || "—"}</td>
                    <td className="p-3">
                      <span className={`text-xs rounded px-2 py-1 ${stats.g5Rows > 0 ? "bg-green-50 text-green-700" : stats.total === 0 ? "bg-gray-100 text-gray-600" : "bg-amber-50 text-amber-700"}`}>
                        {status}
                      </span>
                    </td>
                    <td className="p-3 text-xs">
                      <a href={`/admin/equipment/${equipment.id}`} className="text-blue-600 hover:underline">
                        查看设备
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="bg-white border rounded-lg p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
          <h2 className="font-semibold">G3 供应产品公开阻塞</h2>
          <span className="text-xs text-gray-500">
            产品总数 {productsTotal}；G3 可信 {g3TrustedCount}；G3 公开 {g3PublicCount}
          </span>
        </div>
        <p className="text-xs text-gray-500 mb-4">
          默认展示非 PUBLISHED 产品。G3 可信 = 产品 VERIFIED + 关联件号 G2 + 供应商 G1-plus；G3 公开 = G3 可信 + 产品 PUBLISHED。
        </p>

        <form method="GET" className="flex flex-wrap items-end gap-2 mb-4">
          <label className="text-xs text-gray-600">
            产品状态
            <select name="status" defaultValue={statusFilter} className="block mt-1 border rounded px-2 py-1.5 text-sm">
              <option value="">非 PUBLISHED（默认）</option>
              {statusFacets.map((facet) => (
                <option key={facet.status} value={facet.status}>
                  {facet.status}（{facet._count._all}）
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-gray-600">
            核验状态
            <select name="verificationStatus" defaultValue={verificationFilter} className="block mt-1 border rounded px-2 py-1.5 text-sm">
              <option value="">全部</option>
              {verificationFacets.map((facet) => (
                <option key={facet.verificationStatus} value={facet.verificationStatus}>
                  {facet.verificationStatus}（{facet._count._all}）
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-gray-600">
            首个阻塞原因
            <select name="firstFailure" defaultValue={firstFailureFilter} className="block mt-1 border rounded px-2 py-1.5 text-sm">
              <option value="">全部</option>
              {PRODUCT_FAILURE_OPTIONS.map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </select>
          </label>
          <button className="bg-blue-600 text-white px-4 py-2 rounded text-sm">筛选</button>
          <a href="/admin/quality/readiness" className="border px-4 py-2 rounded text-sm">重置</a>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left p-3">产品</th>
                <th className="text-left p-3">产品状态</th>
                <th className="text-left p-3">关联件号</th>
                <th className="text-left p-3">供应商</th>
                <th className="text-left p-3">G1</th>
                <th className="text-left p-3">G3 可信</th>
                <th className="text-left p-3">G3 公开</th>
                <th className="text-left p-3">首个阻塞原因</th>
                <th className="text-left p-3">全部阻塞原因</th>
              </tr>
            </thead>
            <tbody>
              {visibleProducts.length === 0 ? (
                <tr>
                  <td colSpan={9} className="p-6 text-center text-gray-500">当前筛选没有记录</td>
                </tr>
              ) : visibleProducts.map((product) => (
                <tr key={product.id} className="border-b align-top">
                  <td className="p-3 min-w-[210px]">
                    <div className="font-medium">#{product.id} {product.name}</div>
                    {product.id === 457 ? (
                      <div className="text-xs text-amber-700 mt-1">资料复核：{product457ReviewNote}</div>
                    ) : null}
                    {product.id === 456 ? (
                      <div className="text-xs text-amber-700 mt-1">
                        关联件号 {product.partNumber.number}：{product.partNumber.verificationStatus}/{product.partNumber.publishStatus}，尚未满足 G2。
                      </div>
                    ) : null}
                  </td>
                  <td className="p-3 font-mono text-xs">
                    <div>{product.status}</div>
                    <div className="text-gray-500">{product.verificationStatus}</div>
                  </td>
                  <td className="p-3 font-mono text-xs">
                    <div>{product.partNumber.number}</div>
                    <div className="text-gray-500">
                      {product.partNumber.verificationStatus} / {product.partNumber.publishStatus}
                    </div>
                  </td>
                  <td className="p-3 text-xs">
                    <div>{product.supplier.name}</div>
                    <div className="text-gray-500">#{product.supplier.id}</div>
                  </td>
                  <td className="p-3">
                    <span className={`text-xs rounded px-2 py-1 ${product.supplierG1.ok ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700"}`}>
                      {product.supplierG1.ok ? "PASS" : "FAIL"}
                    </span>
                    {!product.supplierG1.ok && product.supplierG1.firstFailure ? (
                      <div className="text-[11px] text-red-700 mt-1">{product.supplierG1.firstFailure.label}</div>
                    ) : null}
                  </td>
                  <td className="p-3">
                    <span className={`text-xs rounded px-2 py-1 ${product.trusted ? "bg-green-50 text-green-700" : "bg-amber-50 text-amber-700"}`}>
                      {product.trusted ? "PASS" : "FAIL"}
                    </span>
                  </td>
                  <td className="p-3">
                    <span className={`text-xs rounded px-2 py-1 ${product.summary.ok ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700"}`}>
                      {product.summary.ok ? "PASS" : "FAIL"}
                    </span>
                  </td>
                  <td className="p-3 text-xs max-w-[260px] break-words">{firstFailureText(product.summary)}</td>
                  <td className="p-3 text-xs max-w-[320px] break-words text-gray-600">{failureText(product.summary)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 mt-4 text-sm">
          <span className="text-gray-500">
            共 {totalFilteredProducts} 条，第 {currentPage} / {totalProductPages} 页，每页最多 {PAGE_SIZE} 条
          </span>
          <div className="flex gap-2">
            {currentPage > 1 ? (
              <a href={buildQuery(searchParams, { page: currentPage - 1 })} className="border rounded px-3 py-1.5">上一页</a>
            ) : null}
            {currentPage < totalProductPages ? (
              <a href={buildQuery(searchParams, { page: currentPage + 1 })} className="border rounded px-3 py-1.5">下一页</a>
            ) : null}
          </div>
        </div>
        <p className="text-xs text-blue-700 mt-2">
          产品 457 继续保持 DRAFT/VERIFIED，本页不提供一键发布；G1/G2 通过不等于 G3 公开通过。
        </p>
      </section>

      <section className="bg-white border rounded-lg p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
          <h2 className="font-semibold">G1 / G4 供应商就绪度</h2>
          <span className="text-xs text-gray-500">
            供应商总数 {suppliersTotal}；G1-plus {g1Count}；G4 公开 {g4Count}
          </span>
        </div>
        <p className="text-xs text-gray-500 mb-3">
          G1-plus 要求企业 VERIFIED、审批时间/审批人非空、营业执照非空、绑定账号无 DISABLED；G4 还要求至少 1 条 G3 公开产品。
          营业执照仅显示 PRESENT/EMPTY，不展示文件地址、证照编号或附件内容。
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 border-b">
              <tr>
                <th className="text-left p-3">ID</th>
                <th className="text-left p-3">供应商</th>
                <th className="text-left p-3">企业认证</th>
                <th className="text-left p-3">审批时间</th>
                <th className="text-left p-3">审批人</th>
                <th className="text-left p-3">营业执照</th>
                <th className="text-right p-3">禁用账号</th>
                <th className="text-right p-3">产品数</th>
                <th className="text-right p-3">G3 公开产品</th>
                <th className="text-left p-3">G1-plus</th>
                <th className="text-left p-3">G4 公开</th>
                <th className="text-left p-3">阻塞原因</th>
                <th className="text-left p-3">详情</th>
              </tr>
            </thead>
            <tbody>
              {supplierRows.map((supplier) => (
                <tr key={supplier.id} className="border-b align-top">
                  <td className="p-3">{supplier.id}</td>
                  <td className="p-3">
                    <div className="font-medium">{supplier.name}</div>
                    <div className="text-xs text-gray-500">{supplier.slug}</div>
                  </td>
                  <td className="p-3 text-xs">{supplier.verifiedStatus}</td>
                  <td className="p-3 text-xs">{supplier.approvedAt ? "Y" : "N"}</td>
                  <td className="p-3 text-xs">{supplier.approvedBy != null ? `Y (#${supplier.approvedBy})` : "N"}</td>
                  <td className="p-3 text-xs">{present(supplier.businessLicense)}</td>
                  <td className="p-3 text-right">{supplier.users.length}</td>
                  <td className="p-3 text-right">{supplier._count.products}</td>
                  <td className="p-3 text-right">{publicProductCountBySupplier.get(supplier.id) || 0}</td>
                  <td className="p-3">
                    <span className={`text-xs rounded px-2 py-1 ${supplier.g1.ok ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700"}`}>
                      {supplier.g1.ok ? "PASS" : "FAIL"}
                    </span>
                  </td>
                  <td className="p-3">
                    <span className={`text-xs rounded px-2 py-1 ${supplier.g4.ok ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700"}`}>
                      {supplier.g4.ok ? "PASS" : "FAIL"}
                    </span>
                  </td>
                  <td className="p-3 text-xs max-w-[300px] break-words">
                    <div>G1：{firstFailureText(supplier.g1)}</div>
                    <div className="text-gray-500">G4：{firstFailureText(supplier.g4)}</div>
                  </td>
                  <td className="p-3 text-xs">
                    <a href={`/admin/suppliers/${supplier.id}`} className="text-blue-600 hover:underline">查看供应商</a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="grid lg:grid-cols-3 gap-4">
        <div className="bg-white border rounded-lg p-5">
          <h2 className="font-semibold mb-2">设备待补证据</h2>
          <div className="text-3xl font-bold">{equipmentWithoutG5}</div>
          <p className="text-xs text-gray-500 mt-1">
            无 G5 的 ACTIVE 设备；其中 FBL-10 无任何关系，其余设备仅有未验证关系。不得凭空新增适配。
          </p>
        </div>
        <div className="bg-white border rounded-lg p-5">
          <h2 className="font-semibold mb-2">产品公开阻塞</h2>
          <div className="text-3xl font-bold">{productsWithBlocking}</div>
          <p className="text-xs text-gray-500 mt-1">
            非 PUBLISHED 或未满足 G3 公开条件的产品；按首个阻塞原因可在上表筛选，不提供批量发布。
          </p>
        </div>
        <div className="bg-white border rounded-lg p-5">
          <h2 className="font-semibold mb-2">供应商认证阻塞</h2>
          <div className="text-3xl font-bold">{suppliersWithG1Blocking}</div>
          <p className="text-xs text-gray-500 mt-1">
            G1-plus 未通过的供应商；Supplier 1 的 G1 已通过，但 G4 因无 G3 公开产品不成立。
          </p>
        </div>
      </section>

      <p className="text-xs text-gray-500">
        数据口径：G1–G5 来自 <code>src/lib/public-qualification.ts</code>；产品/供应商诊断来自
        <code>src/lib/publicity-diagnostics.ts</code>；本页无写入 API、Server Action 或写事务。
      </p>
    </div>
  );
}
