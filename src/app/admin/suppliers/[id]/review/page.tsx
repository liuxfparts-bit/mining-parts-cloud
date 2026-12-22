export const dynamic = "force-dynamic";

import { prisma } from "@/lib/prisma";
import { notFound } from "next/navigation";
import ReviewButtons from "./ReviewButtons";
import RereviewForm from "./RereviewForm";
import StatusBadge from "@/components/StatusBadge";
import SupplierLicenseUploader from "@/components/SupplierLicenseUploader";
import { hasSupplierEvidence } from "@/lib/review-guards";

/** 把 JSON 字符串形式的材料字段安全展开为可展示的 URL/文件名列表。 */
function parseMaterialList(raw: string | null): string[] {
  if (!raw) return [];
  const s = raw.trim();
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    const pick = (x: any): string => {
      if (typeof x === "string") return x;
      if (x && typeof x === "object") return String(x.url || x.path || x.name || x.file || "").trim();
      return "";
    };
    if (Array.isArray(v)) return v.map(pick).filter(Boolean);
    const one = pick(v);
    return one ? [one] : [];
  } catch {
    return [s];
  }
}

function isImageLike(url: string): boolean {
  return /^(https?:\/\/|\/)/.test(url) || /\.(jpg|jpeg|png|webp|gif|pdf)$/i.test(url);
}

function MaterialBlock({ title, items, emptyHint }: { title: string; items: string[]; emptyHint: string }) {
  return (
    <div className="border rounded p-3">
      <div className="text-sm font-medium mb-2">
        {title}
        <span className={`ml-2 text-xs ${items.length > 0 ? "text-green-700" : "text-red-600"}`}>
          {items.length > 0 ? `已上传 ${items.length} 项` : "未上传"}
        </span>
      </div>
      {items.length === 0 ? (
        <div className="text-xs text-gray-500">{emptyHint}</div>
      ) : (
        <div className="flex flex-wrap gap-3">
          {items.map((it, i) => (
            <a key={`${it}-${i}`} href={isImageLike(it) ? it : undefined} target="_blank" rel="noreferrer" className="block">
              {isImageLike(it) ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={it} alt={`${title}-${i}`} className="h-20 w-28 object-cover border rounded bg-gray-50" />
              ) : (
                <span className="text-xs break-all text-blue-600">{it}</span>
              )}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export default async function SupplierReview({ params }: { params: { id: string } }) {
  const sid = parseInt(params.id);
  if (Number.isNaN(sid)) notFound();
  const s = await prisma.supplier.findUnique({ where: { id: sid } });
  if (!s) notFound();

  const audits = await prisma.securityAuditLog.findMany({
    where: { targetType: "SUPPLIER", targetId: String(sid) },
    orderBy: { createdAt: "desc" },
    take: 12,
  });

  const licenses = parseMaterialList(s.businessLicense);
  const certificates = parseMaterialList(s.certificates);
  const factories = parseMaterialList(s.factoryImages);
  const hasEvidence = hasSupplierEvidence({ businessLicense: s.businessLicense, certificates: s.certificates });
  const isVerified = s.verifiedStatus === "VERIFIED";

  return (
    <div className="p-6 max-w-3xl space-y-4">
      <a href="/admin/verification" className="text-sm text-blue-600 hover:underline">← 返回待审核</a>
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 className="text-2xl font-bold">企业审核：{s.name}</h1>
        <div className="text-sm flex gap-2">
          <StatusBadge domain="supplierVerification" value={s.verifiedStatus} showRawValue className="px-2 py-1" />
          {isVerified && <span className="border rounded px-2 py-1">可复核</span>}
        </div>
      </div>

      <div className="bg-white rounded-lg border p-6">
        <h2 className="font-bold mb-3">企业资料</h2>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div><span className="text-gray-500">联系人：</span>{s.contactName || "-"}</div>
          <div><span className="text-gray-500">电话：</span>{s.mobile || s.telephone || "-"}</div>
          <div><span className="text-gray-500">邮箱：</span>{s.email || "-"}</div>
          <div><span className="text-gray-500">地区：</span>{s.province} {s.city || ""}</div>
          <div><span className="text-gray-500">主营：</span>{s.mainBusiness}</div>
          <div><span className="text-gray-500">状态：</span><StatusBadge domain="supplierVerification" value={s.verifiedStatus} showRawValue /></div>
          <div><span className="text-gray-500">审批时间：</span>{s.approvedAt ? new Date(s.approvedAt).toLocaleString("zh-CN") : "未记录"}</div>
          <div><span className="text-gray-500">审批人 ID：</span>{s.approvedBy ?? "未记录"}</div>
        </div>
      </div>

      <div className="bg-white rounded-lg border p-6">
        <h2 className="font-bold mb-3">认证材料（V2.2 WP1-02）</h2>
        {!hasEvidence && (
          <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded p-3 mb-3">
            营业执照与证书均未上传：按规则不得认定为已认证（VERIFIED），服务端会拒绝审核通过/复核。
          </div>
        )}
        <div className="space-y-3">
          <MaterialBlock title="营业执照" items={licenses} emptyHint="未上传营业执照" />
          <MaterialBlock title="证书 / 资质" items={certificates} emptyHint="未上传证书" />
          <MaterialBlock title="厂区图片" items={factories} emptyHint="未上传厂区图片（非审核必需项）" />
        </div>
      </div>

      <SupplierLicenseUploader supplierId={s.id} defaultValue={s.businessLicense} />

      {isVerified ? <RereviewForm id={s.id} hasEvidence={hasEvidence} /> : <ReviewButtons id={s.id} hasEvidence={hasEvidence} />}

      <div className="bg-white rounded-lg border p-6">
        <h2 className="font-bold mb-3">审核留痕（最近 12 条）</h2>
        {audits.length === 0 ? (
          <p className="text-sm text-gray-500">暂无审计记录</p>
        ) : (
          <div className="space-y-2 text-sm">
            {audits.map((a) => (
              <div key={a.id} className="border rounded p-2">
                <div className="flex justify-between gap-2">
                  <span className="font-mono">{a.action}</span>
                  <span className="text-xs text-gray-500">{new Date(a.createdAt).toLocaleString("zh-CN")}</span>
                </div>
                <div className="text-xs text-gray-500">actor #{a.actorUserId ?? "-"}</div>
                {a.metadata ? (
                  <div className="text-xs text-gray-600 break-all">{JSON.stringify(a.metadata)}</div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
