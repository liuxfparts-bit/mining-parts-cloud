import Link from "next/link";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock3,
  FileWarning,
  GitPullRequest,
  XCircle,
} from "lucide-react";
import type { SupplierRelationStatusOverview } from "@/lib/relation-applications";

const STATUS_CARDS = [
  {
    key: "pending" as const,
    label: "审核中",
    desc: "等待管理员审核",
    href: "/supplier/relation-applications?status=PENDING",
    icon: Clock3,
    iconCls: "bg-blue-50 text-blue-600",
  },
  {
    key: "needsInfo" as const,
    label: "待补充材料",
    desc: "需按审核说明补充",
    href: "/supplier/relation-applications?status=NEEDS_INFO",
    icon: FileWarning,
    iconCls: "bg-amber-50 text-amber-600",
  },
  {
    key: "approved" as const,
    label: "已通过",
    desc: "已生成正式关系",
    href: "/supplier/relation-applications?status=APPROVED",
    icon: CheckCircle2,
    iconCls: "bg-green-50 text-green-600",
  },
  {
    key: "rejected" as const,
    label: "已驳回",
    desc: "查看驳回原因",
    href: "/supplier/relation-applications?status=REJECTED",
    icon: XCircle,
    iconCls: "bg-rose-50 text-rose-600",
  },
];

function formatDate(value: string | null) {
  if (!value) return "";
  return new Date(value).toLocaleDateString("zh-CN");
}

export default function SupplierRelationStatusPanel({ overview }: { overview: SupplierRelationStatusOverview }) {
  const { counts, needsInfo, latestApproved, latestRejected } = overview;
  const remainingNeedsInfo = Math.max(0, counts.needsInfo - needsInfo.length);

  return (
    <section className="bg-white rounded-xl border border-slate-200/80 shadow-sm overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 px-5 py-3.5 border-b border-slate-100">
        <GitPullRequest className="w-4 h-4 text-slate-500" />
        <h2 className="font-semibold text-sm text-slate-700">设备/替代件关系申请</h2>
        <span className="text-[11px] text-slate-400">仅统计当前企业提交的申请</span>
        <Link
          href="/supplier/relation-applications"
          className="ml-auto inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700"
        >
          全部申请（{counts.total}） <ArrowRight className="w-3.5 h-3.5" />
        </Link>
      </div>

      <div className="p-4 sm:p-5 space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {STATUS_CARDS.map((card) => {
            const Icon = card.icon;
            const highlighted = card.key === "needsInfo" && counts[card.key] > 0;
            return (
              <Link
                key={card.key}
                href={card.href}
                className={`group rounded-lg border p-3.5 transition-colors ${
                  highlighted
                    ? "border-amber-300 bg-amber-50/60 hover:border-amber-400"
                    : "border-slate-200/80 hover:border-blue-300 hover:bg-blue-50/40"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className={`w-8 h-8 rounded-lg flex items-center justify-center ${card.iconCls}`}>
                    <Icon className="w-4 h-4" />
                  </span>
                  {highlighted && <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">待办</span>}
                </div>
                <div className="mt-2 text-2xl font-bold text-slate-800">{counts[card.key]}</div>
                <div className="text-xs font-medium text-slate-600 mt-0.5">{card.label}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">{card.desc}</div>
              </Link>
            );
          })}
        </div>

        {counts.needsInfo > 0 && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-amber-800">待补充材料 {counts.needsInfo} 条，需尽快处理</h3>
                <p className="text-xs text-amber-700 mt-1">按管理员要求补充材料并重新提交后，申请会恢复为“审核中”。</p>
              </div>
            </div>
            <div className="mt-3 space-y-2">
              {needsInfo.map((item) => (
                <div key={`${item.kind}-${item.id}`} className="rounded-lg border border-amber-200 bg-white/80 p-3">
                  <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
                    <span className="text-sm font-medium text-slate-800 break-words">{item.title}</span>
                    <span className="text-[10px] rounded bg-amber-100 text-amber-700 px-1.5 py-0.5">
                      {item.kind === "fitment" ? "设备适配" : "替代件"}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5 break-words">{item.subtitle}</div>
                  <p className="text-xs text-slate-700 mt-1.5 whitespace-pre-wrap break-words">{item.reason}</p>
                  <Link
                    href={item.editHref}
                    className="inline-flex items-center gap-1 text-xs text-amber-800 hover:text-amber-900 font-medium mt-2"
                  >
                    查看补充要求并处理 <ArrowRight className="w-3.5 h-3.5" />
                  </Link>
                </div>
              ))}
            </div>
            {remainingNeedsInfo > 0 && (
              <Link
                href="/supplier/relation-applications?status=NEEDS_INFO"
                className="inline-flex items-center gap-1 text-xs text-amber-800 hover:text-amber-900 mt-3"
              >
                还有 {remainingNeedsInfo} 条待补充申请，进入列表查看 <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            )}
          </div>
        )}

        {latestApproved && counts.approved > 0 && (
          <div className="rounded-lg border border-green-200 bg-green-50 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-green-600" />
              <h3 className="text-sm font-semibold text-green-800">最近一条申请已通过</h3>
              {latestApproved.reviewedAt && <span className="text-[11px] text-green-700">{formatDate(latestApproved.reviewedAt)}</span>}
            </div>
            <div className="mt-2 text-sm font-medium text-slate-800 break-words">{latestApproved.title}</div>
            <div className="text-[11px] text-slate-500 mt-0.5 break-words">{latestApproved.subtitle}</div>
            <p className="text-xs text-slate-700 mt-1.5 whitespace-pre-wrap break-words">
              审核结果：{latestApproved.reason}
            </p>
            <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2">
              {latestApproved.publicHref && (
                <Link
                  href={latestApproved.publicHref}
                  className="inline-flex items-center gap-1 text-xs text-green-800 hover:text-green-900 font-medium"
                >
                  查看公开正式关系 <ArrowRight className="w-3.5 h-3.5" />
                </Link>
              )}
              <Link
                href="/supplier/relation-applications?status=APPROVED"
                className="inline-flex items-center gap-1 text-xs text-green-700 hover:text-green-900"
              >
                查看全部已通过申请 <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            </div>
          </div>
        )}

        {latestRejected && counts.rejected > 0 && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <XCircle className="w-4 h-4 text-rose-600" />
              <h3 className="text-sm font-semibold text-rose-800">最近一条申请已驳回</h3>
              {latestRejected.reviewedAt && <span className="text-[11px] text-rose-700">{formatDate(latestRejected.reviewedAt)}</span>}
            </div>
            <div className="mt-2 text-sm font-medium text-slate-800 break-words">{latestRejected.title}</div>
            <div className="text-[11px] text-slate-500 mt-0.5 break-words">{latestRejected.subtitle}</div>
            <p className="text-xs text-slate-700 mt-1.5 whitespace-pre-wrap break-words">
              驳回原因：{latestRejected.reason}
            </p>
            <Link
              href="/supplier/relation-applications?status=REJECTED"
              className="inline-flex items-center gap-1 text-xs text-rose-700 hover:text-rose-900 font-medium mt-2"
            >
              查看全部已驳回申请 <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
