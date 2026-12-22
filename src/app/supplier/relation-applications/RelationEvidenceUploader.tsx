"use client";

import { useRef, useState } from "react";
import { Paperclip, Trash2, Upload } from "lucide-react";

export type EvidenceUploadFile = {
  url: string;
  name: string;
  size: number;
  type: string;
};

export default function RelationEvidenceUploader({
  initialFiles = [],
  maxFiles = 5,
}: {
  initialFiles?: EvidenceUploadFile[];
  maxFiles?: number;
}) {
  const [files, setFiles] = useState<EvidenceUploadFile[]>(initialFiles);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  async function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files || []);
    if (!picked.length) return;
    setError("");
    if (files.length + picked.length > maxFiles) {
      setError(`最多上传 ${maxFiles} 个证据附件`);
      event.target.value = "";
      return;
    }
    setUploading(true);
    try {
      for (const file of picked) {
        if (file.size > 10 * 1024 * 1024) throw new Error(`${file.name} 超过 10MB`);
        const fd = new FormData();
        fd.append("file", file);
        fd.append("scope", "relation-evidence");
        const res = await fetch("/api/upload", { method: "POST", body: fd, credentials: "include" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url) throw new Error(data.message || `${file.name} 上传失败`);
        setFiles((prev) => [...prev, { url: data.url, name: file.name, size: file.size, type: file.type }]);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "上传失败，请重试");
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div className="space-y-2">
      <input type="hidden" name="evidenceFiles" value={JSON.stringify(files)} />
      <div>
        <div className="text-sm font-medium">证据附件（选填）</div>
        <p className="mt-1 text-xs text-gray-600">证据附件：上传可合法提供的手册节选、配件图、检测报告、测量记录或其他支持材料。</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={uploading || files.length >= maxFiles}
          className="inline-flex items-center gap-1.5 border rounded px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50"
        >
          {uploading ? <Upload className="h-4 w-4 animate-pulse" /> : <Paperclip className="h-4 w-4" />}
          {uploading ? "上传中…" : "上传证据附件"}
        </button>
        <span className="text-xs text-gray-500">支持 PDF / Word / Excel / JPG / PNG / WEBP，单文件≤10MB，最多 {maxFiles} 个</span>
      </div>
      <input ref={inputRef} type="file" multiple className="hidden" onChange={onPick} accept=".pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.webp" />
      {files.length > 0 && (
        <ul className="space-y-1">
          {files.map((file) => (
            <li key={file.url} className="flex items-center justify-between gap-2 rounded border bg-gray-50 px-2 py-1.5 text-xs">
              <a href={file.url} target="_blank" rel="noreferrer" className="min-w-0 truncate text-blue-600 hover:underline">{file.name}</a>
              <span className="shrink-0 text-gray-400">{formatSize(file.size)}</span>
              <button
                type="button"
                onClick={() => setFiles((prev) => prev.filter((f) => f.url !== file.url))}
                className="shrink-0 text-gray-500 hover:text-red-600"
                aria-label={`移除 ${file.name}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-xs text-red-700">{error}</p>}
    </div>
  );
}

function formatSize(size: number) {
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / 1024 / 1024).toFixed(1)}MB`;
}
