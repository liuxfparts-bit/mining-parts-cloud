export const dynamic = "force-dynamic";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import SupplierReviewStatus from "@/components/SupplierReviewStatus";
import SupplierLicenseUploader from "@/components/SupplierLicenseUploader";
import SupplierProfileClient from "./SupplierProfileClient";
import { PUBLIC_PRODUCT_WHERE } from "@/lib/public-product";
import { supplierPublicityChecks, summarizePublicity } from "@/lib/publicity-diagnostics";

/**
 * V2.2 第三批 WP4-04：供应商公开状态提示（复用 WP1-07 就绪度判定，只读展示，不改变公开规则）
 */
export default async function SupplierProfilePage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const user = await prisma.user.findUnique({ where: { email: (session.user as any).email } });
  if (!user?.supplierId) redirect("/supplier");
  const supplier = await prisma.supplier.findUnique({ where: { id: user.supplierId } });
  if (!supplier) redirect("/supplier");

  const publicProductCount = await prisma.product.count({ where: { supplierId: supplier.id, ...PUBLIC_PRODUCT_WHERE } });
  const disabledUsers = await prisma.user.count({ where: { supplierId: supplier.id, status: "DISABLED" } });
  const checks = supplierPublicityChecks({
    verifiedStatus: supplier.verifiedStatus,
    approvedAt: supplier.approvedAt,
    approvedBy: supplier.approvedBy,
    businessLicense: supplier.businessLicense,
    disabledUsers,
    publicProductCount,
  });
  const readiness = summarizePublicity(checks);

  return (
    <div className="p-6 max-w-5xl">
      <h1 className="text-2xl font-bold mb-4">企业资料</h1>
      <SupplierReviewStatus status={supplier.verifiedStatus} reason={supplier.rejectionReason} />

      <div className="bg-white rounded-lg border p-5 mb-5">
        <div className="flex items-center justify-between mb-2">
          <h2 className="font-semibold">公开页展示就绪度</h2>
          <span className={`text-xs px-2 py-0.5 rounded ${readiness.ok ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700"}`}>
            {readiness.ok ? "已满足公开条件" : "未满足公开条件"}
          </span>
        </div>
        <p className="text-xs text-gray-500 mb-3">
          平台公开目录只展示同时满足全部条件的对象。以下判定与公开页面同源，仅用于自查，不代表审核结论可被绕过。
        </p>
        {!readiness.ok && readiness.firstFailure && (
          <p className="text-sm text-amber-700 mb-2">当前首个未满足条件：{readiness.firstFailure.label}（{readiness.firstFailure.detail}）</p>
        )}
        <ul className="text-sm divide-y">
          {checks.map((c: any, i: number) => (
            <li key={i} className="py-1.5 flex items-center gap-2">
              <span className={c.ok ? "text-emerald-600" : "text-red-500"}>{c.ok ? "✓" : "✗"}</span>
              <span className="text-gray-700">{c.label}</span>
            </li>
          ))}
        </ul>
      </div>

      <SupplierProfileClient supplier={supplier} />

      <div className="mt-5">
        <SupplierLicenseUploader supplierId={supplier.id} defaultValue={supplier.businessLicense} />
      </div>
    </div>
  );
}
