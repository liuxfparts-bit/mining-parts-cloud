"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";

type PN = { id: number; number: string; name: string; brand?: { name: string } | null; equipmentRelations?: { equipmentModel: { model: string } }[]; category?: string | null; verificationStatus?: string; publishStatus?: string; oemReference?: boolean };

type ExistingProduct = {
  id: number;
  name?: string | null;
  status: string;
  verificationStatus: string;
  createdAt: string;
  updatedAt: string;
  price?: number | string | null;
  currency?: string | null;
  partNumberNumber?: string | null;
};

type EvidenceItem = { url: string; name: string; size: number; mime: string; uploadedAt: string };

const PRODUCT_STATUS_CN: Record<string, string> = {
  DRAFT: "草稿",
  PENDING: "审核中",
  APPROVED: "审核通过待发布",
  PUBLISHED: "已发布",
  ACTIVE: "已启用（历史）",
  INACTIVE: "已停用",
  REJECTED: "已驳回",
  OFFLINE: "已下架",
};

const VERIFY_STATUS_CN: Record<string, string> = {
  UNVERIFIED: "未核验",
  PENDING: "待审核",
  VERIFIED: "已核验",
  REJECTED: "已驳回",
};

// KPY-OPS-04A：供货性质与产品状态是两个独立必选项，没有默认值。
const NATURE_OPTIONS = [
  { value: "ORIGINAL", label: "原厂来源（原厂正品 / 原厂件）" },
  { value: "AFTERMARKET", label: "非原厂替代件" },
  { value: "UNCONFIRMED", label: "来源待确认（可提交审核，但确认来源前不会公开发布）" },
];
const CONDITION_OPTIONS = [
  { value: "NEW", label: "全新" },
  { value: "USED", label: "二手" },
  { value: "REFURBISHED", label: "翻新" },
  { value: "REMANUFACTURED", label: "再制造" },
];

function formatDateTime(value?: string | null) {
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

export default function NewProductClient({ maxImages, memberLevel, preselect }: { maxImages: number; memberLevel: string; preselect?: PN | null }) {
  const router = useRouter();
  const [step, setStep] = useState<1 | 2>(preselect ? 2 : 1);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<PN[]>([]);
  const [selected, setSelected] = useState<PN | null>(preselect || null);
  const [images, setImages] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [existing, setExisting] = useState<ExistingProduct | null>(null);
  const [nature, setNature] = useState("");
  const [evidence, setEvidence] = useState<EvidenceItem[]>([]);
  const [evidenceUploading, setEvidenceUploading] = useState(false);

  async function search(term: string) {
    if (!term) { setResults([]); return; }
    const res = await fetch(`/api/supplier/part-number/search?q=${encodeURIComponent(term)}`);
    const j = await res.json();
    setResults(j.items || []);
  }
  useEffect(() => {
    const t = setTimeout(() => search(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  function choose(pn: PN) {
    setError("");
    setSelected(pn);
    setStep(2);
  }

  async function uploadOne(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f || images.length >= maxImages) return;
    setUploading(true);
    const fd = new FormData(); fd.append("file", f);
    fd.append("scope", "product-image");
    const res = await fetch("/api/upload", { method: "POST", body: fd });
    const j = await res.json();
    if (j.url) setImages((arr) => [...arr, j.url]);
    else setError(j.message || "图片上传失败");
    setUploading(false);
    e.target.value = "";
  }

  async function uploadEvidence(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f || evidence.length >= 6) return;
    setEvidenceUploading(true);
    const fd = new FormData(); fd.append("file", f);
    fd.append("scope", "product-source-evidence");
    const res = await fetch("/api/upload", { method: "POST", body: fd });
    const j = await res.json();
    if (j.url) setEvidence((arr) => [...arr, { url: j.url, name: f.name, size: f.size, mime: f.type, uploadedAt: new Date().toISOString() }]);
    else setError(j.message || "证据上传失败");
    setEvidenceUploading(false);
    e.target.value = "";
  }

  async function submit(e: React.FormEvent<HTMLFormElement>, draft: boolean) {
    e.preventDefault();
    if (!selected) return;
    if (!nature) { setError("请选择供货性质"); return; }
    const fd = new FormData(e.currentTarget);
    const condition = String(fd.get("productCondition") || "");
    if (!condition) { setError("请选择产品状态"); return; }
    setError("");
    setLoading(true);
    const body: any = {
      partNumberId: selected.id,
      name: fd.get("name") || selected.name,
      supplyNature: nature,
      productCondition: condition,
      supplierPartNumber: fd.get("supplierPartNumber"),
      declaredOemNumber: selected.oemReference ? "" : fd.get("declaredOemNumber"),
      sourceEvidence: evidence,
      price: parseFloat(fd.get("price") as string) || null,
      currency: fd.get("currency"),
      moq: parseInt(fd.get("moq") as string) || 1,
      stockStatus: fd.get("stockStatus"),
      stock: parseInt(fd.get("stock") as string) || null,
      leadTime: fd.get("leadTime"),
      warranty: fd.get("warranty"),
      description: fd.get("description"),
      specification: fd.get("specification"),
      material: fd.get("material"),
      application: fd.get("application"),
      datasheet: fd.get("datasheet"),
      drawing: fd.get("drawing"),
      images: images.join(","),
      action: draft ? "draft" : "submit",
    };
    const res = await fetch("/api/supplier/product", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const j = await res.json();
    if (j.success) router.push(draft ? "/supplier/products?created=draft" : "/supplier/products?created=submit");
    else {
      setError(j.message || "提交失败");
      if (j.existingProduct) setExisting({ ...j.existingProduct, createdAt: "", updatedAt: "", partNumberNumber: selected.number });
    }
    setLoading(false);
  }

  // 切换到第二步后查看该供应商在此件号下已有的产品（只提示，不拦截；拦截以四维判重为准）。
  useEffect(() => {
    if (step !== 2 || !selected) return;
    setExisting(null);
    fetch(`/api/supplier/product/check?partNumberId=${selected.id}`)
      .then((r) => r.json())
      .then((j) => { if (j.exists && j.product) setExisting(j.product); })
      .catch(() => {});
  }, [step, selected]);

  const f = "border rounded px-3 py-2 text-sm w-full";
  const MEMBER_CN: Record<string, string> = { FREE: "免费", BRONZE: "铜牌", SILVER: "银牌", GOLD: "金牌" };

  return (
    <div className="bg-white rounded-lg border p-6">
      <div className="flex items-center gap-4 mb-6 text-sm">
        <div className={step === 1 ? "font-bold text-blue-600" : "text-gray-500"}>① 找件号</div>
        <div className="flex-1 h-px bg-gray-200" />
        <div className={step === 2 ? "font-bold text-blue-600" : "text-gray-500"}>② 报你的货</div>
      </div>

      {step === 1 && (
        <div>
          <p className="text-sm text-gray-500 mb-4">先找到平台已有件号，再填写您的供应产品信息。</p>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="输入件号，例如：100080382" className={f + " mb-4"} />
          {results.length > 0 && (
            <table className="w-full text-sm">
              <thead className="bg-gray-50"><tr><th className="p-2 text-left">件号</th><th className="p-2 text-left">名称</th><th className="p-2 text-left">核验</th><th className="p-2 text-left">编号归属</th><th className="p-2 text-left">品牌</th><th className="p-2 text-left">设备</th><th></th></tr></thead>
              <tbody>
                {results.map((p) => (
                  <tr key={p.id} className="border-b">
                    <td className="p-2 font-mono">{p.number}</td>
                    <td className="p-2">{p.name}</td>
                    <td className="p-2">{p.verificationStatus === "VERIFIED" && p.publishStatus === "READY" ? "已核验" : p.verificationStatus === "UNVERIFIED" && p.publishStatus === "READY" ? "待核实" : "未核验/暂不公开"}</td>
                    <td className="p-2">{p.oemReference ? <span className="text-green-700">已核验原厂参考件号</span> : <span className="text-gray-400">非已核验原厂参考件号</span>}</td>
                    <td className="p-2">{p.brand?.name}</td>
                    <td className="p-2">{p.equipmentRelations?.map((r) => r.equipmentModel.model).join(" / ")}</td>
                    <td className="p-2"><button onClick={() => choose(p)} className="text-blue-600">选择</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {q && results.length === 0 && (
            <div className="text-sm">
              <p className="text-gray-600 mb-2">未找到平台件号：<span className="font-mono font-bold">{q}</span></p>
              <p className="text-gray-500 mb-3">如果平台暂时没有该件号，您可以申请新增。审核通过后即可发布供应产品。</p>
              <a href={`/supplier/part-number-requests/new?partNumber=${encodeURIComponent(q)}`}
                className="inline-block bg-blue-600 text-white px-4 py-2 rounded text-sm mr-2">申请新增件号</a>
              <button onClick={() => setQ("")} className="border px-4 py-2 rounded text-sm">重新搜索</button>
            </div>
          )}
        </div>
      )}

      {step === 2 && selected && (
        <form onSubmit={(e) => submit(e, (e.nativeEvent as SubmitEvent).submitter?.getAttribute("formaction") === "draft")} className="space-y-4" data-testid="new-product-form">
          <div className="bg-gray-50 p-4 rounded text-sm">
            <div className="font-mono font-bold text-lg">{selected.number}</div>
            <div>{selected.name}</div>
            <div className="text-gray-500 mt-1">品牌：{selected.brand?.name} 设备：{selected.equipmentRelations?.map((r) => r.equipmentModel.model).join(" / ")} 分类：{selected.category}</div>
            {selected.oemReference ? (
              <div className="mt-3 rounded border border-green-300 bg-green-50 px-3 py-2 text-green-800" data-testid="oem-reference-reused">
                该件号是<b>已核验的原厂参考件号</b>，本产品的“对应原厂参考件号”自动关联为 {selected.number}，无需重复填写。原厂来源产品与替代件产品都可以关联它。
              </div>
            ) : (
              <div className="mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-amber-800" data-testid="oem-reference-not-verified">
                该件号不是已核验的原厂参考件号。
                {selected.verificationStatus !== "VERIFIED" || selected.publishStatus !== "READY" ? " 且尚未完成件号核验，产品审核通过后仍需件号核验通过才会公开。" : ""}
                您自行填写的原厂件号只作为申报记录，核验前不会自动认定为原厂参考件号。
              </div>
            )}
            <p className="text-xs text-gray-400 mt-2">以上为平台件号基础信息，供应商无需重复填写。</p>
          </div>

          {existing && (
            <div className="rounded border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900" data-testid="existing-products-hint">
              您在该件号下已有产品：#{existing.id}（{existing.name} · {PRODUCT_STATUS_CN[existing.status] || existing.status}）。同一件号可以分别建立不同“供货性质 + 产品状态”的产品；四项完全相同的产品不能重复创建。
            </div>
          )}

          {error && (
            <div className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700 whitespace-pre-wrap" role="alert" data-testid="product-form-error">{error}</div>
          )}

          <div>
            <label className="block text-sm mb-1">产品名称 *</label>
            <input name="name" required defaultValue={selected.name} className={f} />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm mb-1">供货性质 *</label>
              <select name="supplyNature" required value={nature} onChange={(e) => setNature(e.target.value)} className={f} data-testid="supply-nature">
                <option value="" disabled>请选择：您提供的是什么来源的产品</option>
                {NATURE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-sm mb-1">产品状态 *</label>
              <select name="productCondition" required defaultValue="" className={f} data-testid="product-condition">
                <option value="" disabled>请选择：全新 / 二手 / 翻新 / 再制造</option>
                {CONDITION_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          </div>
          <p className="text-xs text-gray-400">
            两项分别选择，互不替代。只有“原厂来源 + 全新 + 来源已核实”会显示为“原厂正品 · 全新”；原厂来源的二手、翻新、再制造产品显示为“原厂来源”，不会显示为全新原厂正品。
          </p>
          {nature && (
            <div className="text-xs text-gray-700 bg-gray-50 border rounded px-3 py-2" data-testid="supply-label-preview">
              对外展示标签：<b>{nature === "UNCONFIRMED" ? "来源待确认" : nature === "ORIGINAL" ? "原厂" : "替代件"}</b>（最终标签由管理员核实来源后确定）
            </div>
          )}

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm mb-1">供应商自有件号</label>
              <input name="supplierPartNumber" className={f} placeholder="您自己编的料号，可不填" />
            </div>
            <div>
              <label className="block text-sm mb-1">原厂件号（申报）</label>
              <input name="declaredOemNumber" disabled={!!selected.oemReference} className={f + (selected.oemReference ? " bg-gray-100" : "")} placeholder={selected.oemReference ? "已自动关联，无需填写" : "原厂件号与上面件号不同时填写；核验前仅作申报记录"} />
            </div>
          </div>

          {nature === "ORIGINAL" && (
            <div className="border border-amber-200 bg-amber-50 rounded p-3" data-testid="source-evidence-block">
              <label className="block text-sm mb-1 font-medium">来源证据（原厂来源必须提供；可遮盖采购价格等商业敏感信息）</label>
              <p className="text-xs text-gray-600 mb-2">
                采购凭证、授权证明、可追溯合格证、序列号、原厂实物资料等均可。证据为私有附件，只有您和管理员能查看，不向采购商或其他供应商公开。证据不足时管理员会退回补充，核实来源前不会公开发布。
              </p>
              <ul className="text-xs space-y-1 mb-2" data-testid="source-evidence-list">
                {evidence.map((item) => (
                  <li key={item.url} className="flex items-center gap-2">
                    <a href={`/api/product-source-evidence?u=${encodeURIComponent(item.url)}`} target="_blank" rel="noreferrer" className="text-blue-600 break-all">{item.name}</a>
                    <span className="text-gray-400">{Math.max(1, Math.round(item.size / 1024))} KB</span>
                    <button type="button" onClick={() => setEvidence(evidence.filter((x) => x.url !== item.url))} className="text-red-500 text-xs">删除</button>
                  </li>
                ))}
              </ul>
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.doc,.docx,.xls,.xlsx" onChange={uploadEvidence} disabled={evidenceUploading || evidence.length >= 6} className="block text-sm" />
              {evidence.length === 0 && <p className="text-xs text-amber-700 mt-1">当前未上传来源证据，提交后管理员会因“来源未经核实”退回补充。</p>}
            </div>
          )}

          <div className="grid grid-cols-2 gap-4">
            <div><label className="block text-sm mb-1">价格</label><input name="price" type="number" step="0.01" className={f} /></div>
            <div><label className="block text-sm mb-1">货币</label><select name="currency" className={f}><option>CNY</option><option>USD</option><option>EUR</option><option>RUB</option></select></div>
            <div><label className="block text-sm mb-1">MOQ</label><input name="moq" type="number" className={f} /></div>
            <div><label className="block text-sm mb-1">库存状态</label>
              <select name="stockStatus" className={f}>
                <option value="IN_STOCK">现货</option>
                <option value="MADE_TO_ORDER">按订单生产</option>
              </select></div>
            <div><label className="block text-sm mb-1">库存数量</label><input name="stock" type="number" className={f} /></div>
            <div><label className="block text-sm mb-1">交期</label><input name="leadTime" placeholder="现货 / 3-5天 / 2-4周" className={f} /></div>
            <div><label className="block text-sm mb-1">质保</label><input name="warranty" placeholder="12个月" className={f} /></div>
          </div>
          <div><label className="block text-sm mb-1">产品描述 *</label><textarea name="description" rows={3} className={f} minLength={5} required placeholder="至少 5 个字，说明产品用途与关键信息；非全新产品建议说明成色、维修或再制造过程" /></div>
          <div className="grid grid-cols-2 gap-4">
            <div><label className="block text-sm mb-1">规格型号</label><textarea name="specification" rows={2} className={f} /></div>
            <div><label className="block text-sm mb-1">材质</label><input name="material" className={f} /></div>
            <div className="col-span-2"><label className="block text-sm mb-1">适用设备 / 场景</label><textarea name="application" rows={2} className={f} /></div>
            <div><label className="block text-sm mb-1">资料链接</label><input name="datasheet" className={f} placeholder="技术资料/说明书链接" /></div>
            <div><label className="block text-sm mb-1">图纸链接</label><input name="drawing" className={f} placeholder="图纸链接" /></div>
          </div>
          <div>
            <label className="block text-sm mb-1">产品图片（最多 {maxImages} 张）</label>
            {images.map((src, i) => (
              <div key={src} className="inline-block relative mr-2 mb-2">
                <img src={src} className="h-20 rounded border" />
                <button type="button" onClick={() => setImages(images.filter((_, j) => j !== i))} className="absolute -top-2 -right-2 bg-red-500 text-white rounded-full w-5 h-5 text-xs">×</button>
              </div>
            ))}
            {images.length < maxImages && <input type="file" accept="image/jpeg,image/png,image/webp" onChange={uploadOne} disabled={uploading} className="block text-sm" />}
          </div>
          <div className="flex gap-3 pt-3">
            <button type="button" onClick={() => setStep(1)} className="border px-4 py-2 rounded text-sm">上一步</button>
            <button type="submit" formAction="draft" className="border px-4 py-2 rounded text-sm">保存草稿</button>
            <button type="submit" disabled={loading} className="flex-1 bg-blue-600 text-white px-6 py-2 rounded disabled:opacity-50">
              {loading ? "提交中..." : "提交审核"}
            </button>
          </div>
          <p className="text-xs text-gray-500">当前会员：{MEMBER_CN[memberLevel]}，最多 {maxImages} 张图</p>
        </form>
      )}
    </div>
  );
}
