import { statusMeta, statusToneClass } from "@/lib/status-labels";
import { cn } from "@/lib/utils";

export type StatusBadgeDomain =
  | "partNumberVerification"
  | "publicPartNumberVerification"
  | "partNumberPublish"
  | "partNumberConfidence"
  | "productStatus"
  | "productVerification"
  | "supplierVerification"
  | "buyerVerification"
  | "fitmentVerification"
  | "fitmentEvidence"
  | "crossReferenceVerification"
  | "partNumberRequestStatus"
  | "userStatus"
  | "notificationType"
  | "feedbackEventType"
  | "rfqStatus"
  | "quoteStatus"
  | "invitationStatus";

/**
 * 统一状态徽标。未知状态显示“未知状态（原始值：xxx）”，并用 title 保留原始值。
 * 仅用于展示；页面筛选、跳转和权限判断仍使用数据库原始状态值。
 */
export default function StatusBadge({
  domain,
  value,
  className,
  showRawValue = false,
}: {
  domain: StatusBadgeDomain;
  value: unknown;
  className?: string;
  /** 为 true 时在徽标内额外显示原始值，适用于管理员诊断表。 */
  showRawValue?: boolean;
}) {
  const meta = statusMeta(domain, value);
  const title = meta.known && meta.raw ? `${meta.label}（原始值：${meta.raw}）` : meta.label;
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium leading-5 whitespace-nowrap",
        statusToneClass(domain, value),
        className
      )}
    >
      {meta.label}
      {showRawValue && meta.raw && meta.known && (
        <span className="font-mono text-[10px] opacity-60">({meta.raw})</span>
      )}
    </span>
  );
}
