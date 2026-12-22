import { statusLabel } from "@/lib/status-labels";

export default function SupplierReviewStatus({ status, reason }: { status: string; reason?: string | null }) {
  const text: Record<string, string> = {
    PENDING: "企业资料待审核：您可以继续完善资料，审核通过后展示认证状态。",
    VERIFIED: "企业审核已通过。",
    REJECTED: "企业审核未通过：请修改资料后点击“重新提交审核”。",
    DISABLED: "企业当前已停用，请联系平台管理员。",
  };
  return (
    <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-slate-700 mb-4">
      <p>{text[status] || `企业审核状态：${statusLabel("supplierVerification", status)}。请联系平台管理员确认。`}</p>
      {status === "REJECTED" && <p className="mt-2">驳回原因：{reason || "请联系平台管理员了解详情"}</p>}
    </div>
  );
}
