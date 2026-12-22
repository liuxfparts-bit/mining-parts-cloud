"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type EvidenceItem = { url: string; name: string; size: number; mime: string; uploadedAt: string };

type Props = {
  product: {
    id: number; name: string; productType: string; oemNumber: string; price: number | string; currency: string;
    moq: number; stockStatus: string; stock: number | string; leadTime: string; warranty: string;
    description: string; specification: string; material: string; application: string;
    datasheet: string; drawing: string; images: string[]; status: string; verificationStatus: string;
    verificationReason: string; lastReturnReason: string; lastReturnAt: string;
    contractVersion: number; supplyNature: string | null; productCondition: string | null;
    supplierPartNumber: string | null; declaredOemNumber: string | null;
    oemReferenceNumber: string | null; legacyPublicExempt: boolean;
    sourceEvidence: EvidenceItem[]; sourceVerifiedAt: string | null;
  };
};

function formatDateTime(value: string) {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
}

export default function ProductEditClient({ product }: Props) {
  const router = useRouter();
  const [images, setImages] = useState(product.images);
  const [uploading, setUploading] = useState(false);
  const [loading, setLoading] = useState(false);
  // KPY-OPS-04A-FIX-01：供货性质/产品状态与来源证据都按“用户是否真的改过”决定是否提交，
  // 只改商业字段时不下发契约字段，避免历史产品被误升级、避免已有证据被覆盖。
  const [nature, setNature] = useState(product.contractVersion === 2 ? (product.supplyNature || "") : "");
  const [condition, setCondition] = useState(product.contractVersion === 2 ? (product.productCondition || "") : "");
  const [natureDirty, setNatureDirty] = useState(false);
  const [conditionDirty, setConditionDirty] = useState(false);
  const [evidence, setEvidence] = useState<EvidenceItem[]>(product.sourceEvidence || []);
  const [evidenceDirty, setEvidenceDirty] = useState(false);
  const [evidenceUploading, setEvidenceUploading] = useState(false);
  const [evidenceError, setEvidenceError] = useState("");
  const f = "border rounded px-3 py-2 text-sm w-full";
  const isPending = product.status === "PENDING";
  const canSubmit = product.status === "DRAFT" || product.status === "REJECTED";
  const isVerified = product.verificationStatus === "VERIFIED";
  const declaresOriginalSource = nature === "ORIGINAL";

  async function uploadOne(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]; if (!file) return;
    setUploading(true);
    const fd = new FormData(); fd.append("file", file);
    fd.append("scope", "product-image");
    const res = await fetch("/api/upload", { method: "POST", body: fd });
    const j = await res.json();
    if (j.url) setImages((arr) => [...arr, j.url]);
    setUploading(false);
    e.target.value = "";
  }

  async function uploadEvidence(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || evidence.length >= 6) return;
    setEvidenceError("");
    setEvidenceUploading(true);
    const fd = new FormData(); fd.append("file", file);
    fd.append("scope", "product-source-evidence");
    const res = await fetch("/api/upload", { method: "POST", body: fd });
    const j = await res.json();
    if (j.url) {
      setEvidence((arr) => [...arr, {
        url: j.url,
        name: file.name,
        size: file.size,
        mime: file.type,
        uploadedAt: new Date().toISOString(),
      }]);
      setEvidenceDirty(true);
    } else setEvidenceError(j.message || "证据上传失败");
    setEvidenceUploading(false);
    e.target.value = "";
  }

  function removeEvidence(url: string) {
    setEvidence(evidence.filter((x) => x.url !== url));
    setEvidenceDirty(true);
  }

  async function save(action: "update" | "resubmit") {
    setLoading(true);
    const body: any = {};
    new FormData(document.getElementById("pf") as HTMLFormElement).forEach((v, k) => {
      // 契约字段只在用户主动选择时才提交
      if (k === "supplyNature" || k === "productCondition") return;
      body[k] = v;
    });
    if (natureDirty || conditionDirty) {
      body.supplyNature = nature;
      body.productCondition = condition;
    }
    // 来源证据只在真实改动（上传/删除）时才提交，未改动时不下发该字段
    if (evidenceDirty) body.sourceEvidence = evidence;
    body.images = images.join(",");
    body.action = action;
    const res = await fetch(`/api/supplier/product/${product.id}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const j = await res.json();
    if (j.success) {
      if (j.verificationInvalidated) {
        alert("已保存。由于修改了可信字段，原核验已失效，产品已进入重新审核。");
      } else if (action === "resubmit") {
        alert("已提交审核。");
      }
      router.push("/supplier/products");
    } else alert(j.message || "保存失败");
    setLoading(false);
  }

  return (
    <form id="pf" className="space-y-4 bg-white p-6 rounded-lg border">
      {product.lastReturnReason && (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded p-3 text-sm">
          <div className="font-medium">上次退回原因（{formatDateTime(product.lastReturnAt)}）</div>
          <div className="whitespace-pre-wrap mt-1">{product.lastReturnReason}</div>
          {isPending && <div className="text-xs mt-1">该产品已重新提交，当前在审核中；审核完成前不可修改。</div>}
        </div>
      )}
      {isPending && (
        <div className="bg-slate-50 border border-slate-200 text-slate-700 rounded p-3 text-sm">
          产品正在审核中，暂不可修改或重复提交。管理员审核后如退回补充，可继续编辑。
        </div>
      )}
      {product.status === "APPROVED" && (
        <div className="bg-green-50 border border-green-200 text-green-800 rounded p-3 text-sm">
          资料审核已通过，当前尚未公开发布。公开发布仍需关联件号完成核验并满足可信发布条件。
        </div>
      )}
      {product.status === "REJECTED" && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded p-3 text-sm">
          产品已被驳回。{product.verificationReason ? `原因：${product.verificationReason}。` : ""}修改后可重新提交审核。
        </div>
      )}
      {isVerified && !isPending && product.status !== "APPROVED" && (
        <div className="bg-amber-50 border border-amber-200 text-amber-800 rounded p-3 text-sm">
          已核验产品：修改产品名称、类型、OEM 件号、描述、规格、图片或资料链接会使原核验自动失效并进入重新审核；价格、库存、MOQ、交期和质保可直接更新。
        </div>
      )}

      <fieldset disabled={isPending} className="space-y-4 disabled:opacity-70">
        <div className="grid grid-cols-2 gap-4">
          <div><label className="block text-sm mb-1">产品名称</label><input name="name" defaultValue={product.name} className={f} /></div>
          <div>
            <label className="block text-sm mb-1">供货性质{product.contractVersion === 2 ? "" : "（历史产品，未按新契约确认）"}</label>
            <select
              name="supplyNature"
              className={f}
              value={nature}
              onChange={(e) => { setNature(e.target.value); setNatureDirty(true); }}
              data-testid="edit-supply-nature"
            >
              {(product.contractVersion !== 2 || nature === "") && <option value="">未按统一数据契约确认（保存时不改变）</option>}
              <option value="ORIGINAL">原厂来源</option>
              <option value="AFTERMARKET">非原厂替代件</option>
              <option value="UNCONFIRMED">来源待确认</option>
            </select>
          </div>
          <div>
            <label className="block text-sm mb-1">产品状态{product.contractVersion === 2 ? "" : "（历史产品，未按新契约确认）"}</label>
            <select
              name="productCondition"
              className={f}
              value={condition}
              onChange={(e) => { setCondition(e.target.value); setConditionDirty(true); }}
              data-testid="edit-product-condition"
            >
              {(product.contractVersion !== 2 || condition === "") && <option value="">未按统一数据契约确认（保存时不改变）</option>}
              <option value="NEW">全新</option><option value="USED">二手</option>
              <option value="REFURBISHED">翻新</option><option value="REMANUFACTURED">再制造</option>
            </select>
          </div>
          <div><label className="block text-sm mb-1">供应商自有件号</label><input name="supplierPartNumber" defaultValue={product.supplierPartNumber || ""} className={f} /></div>
          <div>
            <label className="block text-sm mb-1">原厂件号（申报）</label>
            <input name="declaredOemNumber" defaultValue={product.declaredOemNumber || ""} className={f} placeholder="核验前仅作申报记录" />
            <div className="text-xs text-gray-500 mt-1">这里只申报“件号归属”，不等于原厂来源证明；原厂来源必须通过下方来源证据提交。</div>
            {product.oemReferenceNumber && <div className="text-xs text-green-700 mt-1">已自动关联已核验原厂参考件号：{product.oemReferenceNumber}</div>}
          </div>
          {product.contractVersion !== 2 && (
            <div className="col-span-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
              该产品建立于统一数据契约之前。只要不选择供货性质与产品状态，就只更新商业字段，不触发重新审核。
              一旦选择并保存，产品按新契约管理{product.legacyPublicExempt ? "，现有的历史公开豁免同时失效，需要重新审核后才会公开" : "，并需要重新提交审核"}。
            </div>
          )}

          {declaresOriginalSource && (
            <div className="col-span-2 border border-amber-200 bg-amber-50 rounded p-3" data-testid="source-evidence-block">
              <label className="block text-sm mb-1 font-medium">来源证据（原厂来源必须提供；可遮盖采购价格等商业敏感信息）</label>
              <p className="text-xs text-gray-600 mb-2">
                采购凭证、授权证明、可追溯合格证、序列号、原厂实物资料等均可。证据为私有附件，只有您和管理员能查看，不向采购商或其他供应商公开。证据不足时管理员会退回补充，核实来源前不会公开发布。
              </p>
              <div className="text-xs mb-2" data-testid="source-evidence-verify-state">
                来源核实状态：{product.sourceVerifiedAt
                  ? <span className="text-green-700">已核实（{formatDateTime(product.sourceVerifiedAt)}）</span>
                  : <span className="text-amber-700">待核实（审核通过前不会公开发布）</span>}
                {product.sourceVerifiedAt && evidenceDirty && <span className="text-red-600 ml-2">修改来源证据会使原来源核实失效并重新审核</span>}
              </div>
              <ul className="text-xs space-y-1 mb-2" data-testid="source-evidence-list">
                {evidence.map((item) => (
                  <li key={item.url} className="flex items-center gap-2">
                    <a href={`/api/product-source-evidence?u=${encodeURIComponent(item.url)}`} target="_blank" rel="noreferrer" className="text-blue-600 break-all">{item.name}</a>
                    <span className="text-gray-400">{Math.max(1, Math.round((Number(item.size) || 0) / 1024))} KB</span>
                    <button type="button" onClick={() => removeEvidence(item.url)} className="text-red-500 text-xs">删除</button>
                  </li>
                ))}
              </ul>
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.doc,.docx,.xls,.xlsx" onChange={uploadEvidence} disabled={evidenceUploading || evidence.length >= 6} className="block text-sm" data-testid="source-evidence-input" />
              {evidenceUploading && <p className="text-xs text-gray-500 mt-1">证据上传中…</p>}
              {evidenceError && <p className="text-xs text-red-600 mt-1">{evidenceError}</p>}
              {evidence.length === 0 && <p className="text-xs text-amber-700 mt-1">当前未上传来源证据，提交后管理员会因“来源未经核实”退回补充。</p>}
            </div>
          )}

          <div><label className="block text-sm mb-1">价格</label><input name="price" type="number" step="0.01" defaultValue={product.price} className={f} /></div>
          <div><label className="block text-sm mb-1">货币</label><select name="currency" className={f} defaultValue={product.currency}><option>CNY</option><option>USD</option><option>EUR</option><option>RUB</option></select></div>
          <div><label className="block text-sm mb-1">MOQ</label><input name="moq" type="number" defaultValue={product.moq} className={f} /></div>
          <div><label className="block text-sm mb-1">库存状态</label><select name="stockStatus" className={f} defaultValue={product.stockStatus}><option value="IN_STOCK">现货</option><option value="MADE_TO_ORDER">按订单生产</option></select></div>
          <div><label className="block text-sm mb-1">库存数量</label><input name="stock" type="number" defaultValue={product.stock} className={f} /></div>
          <div><label className="block text-sm mb-1">交期（如：现货 / 3-5 天 / 2-4 周）</label><input name="leadTime" defaultValue={product.leadTime} className={f} placeholder="例：现货 / 3-5 天 / 2-4 周" /></div>
          <div><label className="block text-sm mb-1">质保（如：12 个月）</label><input name="warranty" defaultValue={product.warranty} className={f} placeholder="例：12 个月" /></div>
        </div>
        <div><label className="block text-sm mb-1">描述</label><textarea name="description" rows={3} defaultValue={product.description} className={f} /></div>
        <div className="grid grid-cols-2 gap-4">
          <div><label className="block text-sm mb-1">规格型号</label><textarea name="specification" rows={2} defaultValue={product.specification} className={f} /></div>
          <div><label className="block text-sm mb-1">材质</label><input name="material" defaultValue={product.material} className={f} /></div>
          <div className="col-span-2"><label className="block text-sm mb-1">适用设备 / 场景</label><textarea name="application" rows={2} defaultValue={product.application} className={f} /></div>
          <div><label className="block text-sm mb-1">资料链接</label><input name="datasheet" defaultValue={product.datasheet} className={f} placeholder="技术资料/说明书链接" /></div>
          <div><label className="block text-sm mb-1">图纸链接</label><input name="drawing" defaultValue={product.drawing} className={f} placeholder="图纸链接" /></div>
        </div>
        <div>
          <label className="block text-sm mb-1">图片</label>
          {images.map((src, i) => (<div key={src} className="inline-block relative mr-2 mb-2"><img src={src} className="h-20 rounded border" /><button type="button" onClick={() => setImages(images.filter((_, j) => j !== i))} className="absolute -top-2 -right-2 bg-red-500 text-white rounded-full w-5 h-5 text-xs">×</button></div>))}
          <input type="file" accept="image/jpeg,image/png,image/webp" onChange={uploadOne} disabled={uploading} className="block text-sm" />
        </div>
      </fieldset>

      {!isPending && (
        <div className="flex gap-3">
          <button type="button" onClick={() => save("update")} disabled={loading} className="border px-4 py-2 rounded text-sm">
            {canSubmit ? "保存草稿" : "保存更新"}
          </button>
          {canSubmit && (
            <button type="button" onClick={() => save("resubmit")} disabled={loading} className="flex-1 bg-blue-600 text-white px-6 py-2 rounded">
              {product.status === "REJECTED" ? "重新提交审核" : "提交审核"}
            </button>
          )}
        </div>
      )}
      {!canSubmit && !isPending && (
        <div className="text-xs text-muted">
          该产品已不在草稿/驳回状态；修改可信字段会自动进入重新审核，商业字段可直接保存更新。
        </div>
      )}
    </form>
  );
}
