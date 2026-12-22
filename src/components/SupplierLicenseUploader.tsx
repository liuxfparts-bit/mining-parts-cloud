"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function SupplierLicenseUploader({
  supplierId,
  defaultValue,
}: {
  supplierId: number;
  defaultValue?: string | null;
}) {
  const router = useRouter();
  const [current, setCurrent] = useState(defaultValue || "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  async function onFile(file: File | undefined) {
    if (!file || busy) return;
    setBusy(true);
    setMsg("");

    const fd = new FormData();
    fd.append("file", file);
    fd.append("scope", "supplier-license");

    try {
      const upload = await fetch("/api/upload", { method: "POST", body: fd });
      const uploaded = await upload.json();
      if (!upload.ok || !uploaded.url) {
        setMsg(uploaded.message || "上传失败，请检查文件格式或大小");
        return;
      }

      const save = await fetch("/api/supplier/license", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ supplierId, url: uploaded.url }),
      });
      const saved = await save.json();
      if (!save.ok || !saved.success) {
        setMsg(saved.message || "保存失败，请稍后重试");
        return;
      }

      setCurrent(uploaded.url);
      setMsg("营业执照已保存");
      router.refresh();
    } catch {
      setMsg("网络错误，请检查连接后重试");
    } finally {
      setBusy(false);
    }
  }

  const isPdf = current.toLowerCase().endsWith(".pdf");

  return (
    <div className="bg-white rounded-lg border p-6">
      <h2 className="font-bold mb-2">企业营业执照</h2>
      <p className="text-xs text-gray-500 mb-3">
        仅支持 JPG、PNG、PDF；图片不超过 5MB，PDF 不超过 10MB。文件保存在隔离上传目录，证件仅本企业和管理员可读取。
      </p>

      {current ? (
        <div className="mb-3 text-sm">
          {isPdf ? (
            <a href={current} target="_blank" rel="noreferrer" className="text-blue-600 underline">
              查看当前营业执照（PDF）
            </a>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={current} alt="营业执照" className="h-32 max-w-full rounded border object-contain bg-gray-50" />
          )}
          <div className="text-xs text-gray-500 break-all mt-1">{current}</div>
        </div>
      ) : (
        <p className="text-sm text-amber-700 mb-3">尚未上传营业执照。</p>
      )}

      <label className="inline-flex items-center gap-2 text-sm border rounded px-3 py-2 cursor-pointer bg-gray-50">
        <span>{busy ? "上传中..." : current ? "替换营业执照" : "上传营业执照"}</span>
        <input
          type="file"
          accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
          disabled={busy}
          onChange={(e) => onFile(e.target.files?.[0])}
          className="hidden"
        />
      </label>

      {msg && <p className={`mt-2 text-sm ${msg.includes("已保存") ? "text-emerald-700" : "text-red-600"}`}>{msg}</p>}
    </div>
  );
}
