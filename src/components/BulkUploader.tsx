"use client";

import { useState, useRef } from "react";

type Row = Record<string, unknown>;

type Preview = {
  token?: string;
  taskId?: number;
  planDigest?: string;
  previewDigest?: string;
  summary?: Record<string, unknown>;
  counts?: Record<string, number>;
  rows?: Row[];
  receipt?: Record<string, unknown>;
  rowErrors?: Record<string, string[]>;
  fatal?: string[];
  conflict?: string | null;
  quoteValidUntil?: string;
  quoteValidUntilScope?: string;
  fileSha256?: string;
  error?: string;
};

// 当前文件身份指纹（名称+大小+修改时间），用于确认"确认按钮"绑定的正是已预览的那份文件。
function fileKey(f: File | null): string {
  if (!f) return "";
  return `${f.name}|${f.size}|${f.lastModified}`;
}

const PAGE_SIZE = 100;

function text(v: unknown): string {
  if (v == null) return "—";
  if (Array.isArray(v)) return v.join("; ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function rowNumber(r: Row, i: number): string {
  return text(r.sourceRow ?? r.source_row ?? r.rowId ?? r.row_id ?? i + 2);
}

function rowPartNumber(r: Row): string {
  return text(r.raw_number ?? r.part_number ?? r.partNumberStr ?? r.number ?? "");
}

function rowAction(r: Row): string {
  return text(r.result ?? r.action ?? "OK");
}

function rowErrors(r: Row): string[] {
  if (!Array.isArray(r.errors)) return [];
  return (r.errors as unknown[]).map(text).filter((x) => x && x !== "—");
}

function isErrorRow(r: Row): boolean {
  const action = rowAction(r).toUpperCase();
  return rowErrors(r).length > 0 || action.includes("ERROR") || action.includes("FAILED") || action.includes("CONFLICT");
}

export default function BulkUploader({
  endpoint,
  title,
  quoteTarget,
  templateParams = "",
}: {
  endpoint: string;
  title: string;
  quoteTarget?: { rfqId: number; intent: string; expectedQuoteId: string; expectedVersion: string };
  templateParams?: string;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [result, setResult] = useState<Preview | null>(null);
  // FINAL-CLOSE：用 busyMode 区分"预览进行中"与"确认进行中"，单一布尔无法表达换文件后的状态恢复。
  const [busyMode, setBusyMode] = useState<"preview" | "confirm" | null>(null);
  const [page, setPage] = useState(1);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [query, setQuery] = useState("");
  // REVIEW-FIX 审阅项三：文件身份指纹 + 请求序号，防止换文件后沿用旧预览 / 旧响应覆盖新状态。
  const [previewedFileKey, setPreviewedFileKey] = useState<string>("");
  const requestId = useRef("");
  const fileSeq = useRef(0);
  const reqSeq = useRef(0);

  // 每次重新选择文件：立即清除旧预览、旧确认凭据、上次结果与错误提示，并恢复新文件的预览能力。
  function onPickFile(next: File | null) {
    // 正式确认请求进行中禁止换文件，避免提交状态不明确（文件输入同时 disabled 作双保险）。
    if (busyMode === "confirm") return;
    fileSeq.current += 1;
    reqSeq.current += 1;
    if (quoteTarget) requestId.current = "";
    setFile(next);
    setPreview(null);
    setResult(null);
    setPreviewedFileKey("");
    setPage(1);
    setErrorsOnly(false);
    setQuery("");
    // 关键：换文件后复位进行中的"预览" busy，使新文件立即可预览；
    // 旧请求的 finally 因序号失配不会把 busy 重新置上或错误解除新请求状态。
    setBusyMode(null);
  }

  async function submit(mode: "preview" | "confirm") {
    if (!file) return;
    // 任何请求进行中都不重复发起；确认进行中尤其禁止重复点击确认。
    if (busyMode !== null) return;
    const myFileSeq = fileSeq.current;
    const myReqSeq = ++reqSeq.current;
    setBusyMode(mode);
    setResult(null);
    try {
      const fd = new FormData();
      if (quoteTarget) {
        for (const [name, value] of Object.entries(quoteTarget)) fd.append(name, String(value));
        if (quoteTarget.intent === "RESUBMIT") fd.append("requestId", requestId.current ||= crypto.randomUUID());
      }
      fd.append("mode", mode);
      fd.append("file", file);
      if (preview?.token) fd.append("token", preview.token);
      if (preview?.taskId) fd.append("taskId", String(preview.taskId));
      if (preview?.planDigest) fd.append("planDigest", preview.planDigest);
      const res = await fetch(endpoint, { method: "POST", body: fd, credentials: "include" });
      const json = await res.json();
      // 请求期间若已更换文件或发起了更新的请求，丢弃旧响应，绝不覆盖当前文件状态。
      if (myReqSeq !== reqSeq.current || myFileSeq !== fileSeq.current) return;
      if (mode === "preview") {
        setPreview(json);
        setPreviewedFileKey(fileKey(file));
        setPage(1);
        setErrorsOnly(false);
        setQuery("");
      } else {
        setResult(json);
      }
    } catch {
      if (myReqSeq !== reqSeq.current || myFileSeq !== fileSeq.current) return;
      if (mode === "preview") setPreview({ error: "网络错误，请重试" });
      else setResult({ error: "网络错误，请重试" });
    } finally {
      // 仅当本请求仍是当前文件的最新请求时复位 busy；旧请求结束时序号已失配，
      // 不得解除新文件的 busy（也不会把已由 onPickFile 复位的 busy 错误置回）。
      if (myReqSeq === reqSeq.current && myFileSeq === fileSeq.current) setBusyMode(null);
    }
  }

  const allRows = preview?.rows || [];
  const errorCount = allRows.filter(isErrorRow).length;
  const filteredRows = allRows.filter((r) => {
    if (errorsOnly && !isErrorRow(r)) return false;
    if (!query.trim()) return true;
    const haystack = [rowNumber(r, 0), rowPartNumber(r), rowAction(r), ...rowErrors(r)].join(" ").toLowerCase();
    return haystack.includes(query.trim().toLowerCase());
  });
  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageRows = filteredRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  return (
    <div className="bg-white rounded-lg border p-6 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        <a className="text-sm text-blue-600 underline" href={`${endpoint}${templateParams}`}>下载 Excel 模板</a>
      </div>
      <input
        type="file"
        accept=".xlsx,.xls,.csv"
        disabled={busyMode === "confirm"}   // 正式确认期间禁止换文件，保证提交状态明确
        onChange={(e) => onPickFile(e.target.files?.[0] || null)}
      />
      <div className="flex flex-wrap gap-3">
        <button
          onClick={() => submit("preview")}
          disabled={!file || busyMode !== null}
          className="rounded bg-blue-600 px-4 py-2 text-sm text-white disabled:opacity-50"
        >
          预览并生成计划
        </button>
        <button
          onClick={() => submit("confirm")}
          disabled={
            !file || !preview || busyMode !== null || !!(preview.error) || !!(preview.conflict)
            || !(preview.token || preview.taskId)   // 兼容以 token 或 taskId 作为凭据的各 bulk 端点
            || previewedFileKey !== fileKey(file)   // 确认按钮只绑定"已预览的那份文件"
          }
          className="rounded bg-green-700 px-4 py-2 text-sm text-white disabled:opacity-50"
        >
          管理员/本人确认并执行
        </button>
      </div>
      {(preview?.error || result?.error || preview?.fatal?.length || preview?.conflict) && (
        <p className="text-sm text-red-600">
          {result?.error || preview?.error || preview?.fatal?.join(", ") || preview?.conflict}
        </p>
      )}
      {preview?.summary && (
        <div className="rounded bg-slate-50 p-3 text-sm">
          预览汇总：{Object.entries(preview.summary).map(([k, v]) => `${k}=${text(v)}`).join(" · ")}
          {preview.counts && ` · 执行计数=${text(preview.counts)}`}
          <span className="ml-2 text-slate-600">共 {allRows.length} 条明细，异常 {errorCount} 条。</span>
        </div>
      )}
      {preview && preview.quoteValidUntil !== undefined && (
        <div className="rounded bg-blue-50 p-3 text-sm text-blue-900" data-testid="quote-valid-until">
          报价有效期：{text(preview.quoteValidUntil)}
          {preview.quoteValidUntilScope && (
            <span className="ml-3 text-blue-700">适用范围：{text(preview.quoteValidUntilScope)}</span>
          )}
        </div>
      )}
      {result?.receipt && (
        <div className="rounded bg-green-50 p-3 text-sm text-green-800">
          执行回执：{Object.entries(result.receipt).map(([k, v]) => `${k}=${text(v)}`).join(" · ")}
        </div>
      )}
      {result?.summary && (
        <div className="rounded bg-green-50 p-3 text-sm text-green-800">
          执行结果：{Object.entries(result.summary).map(([k, v]) => `${k}=${text(v)}`).join(" · ")}
        </div>
      )}
      {result?.rowErrors && Object.keys(result.rowErrors).length > 0 && (
        <div className="rounded border border-red-200 bg-red-50 p-3 text-xs text-red-700">
          执行阶段异常行：{Object.entries(result.rowErrors).map(([row, errs]) => `第 ${row} 行：${errs.join("; ")}`).join("；")}
        </div>
      )}

      {allRows.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={errorsOnly}
                onChange={(e) => { setErrorsOnly(e.target.checked); setPage(1); }}
              />
              仅看异常行（{errorCount}）
            </label>
            <input
              value={query}
              onChange={(e) => { setQuery(e.target.value); setPage(1); }}
              placeholder="按行号 / 件号 / 问题筛选"
              className="rounded border px-2 py-1"
            />
            <span>筛选后 {filteredRows.length} 条 · 第 {currentPage}/{totalPages} 页 · 每页 {PAGE_SIZE} 条</span>
          </div>
          <div className="max-h-[32rem] overflow-auto border rounded">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-slate-50">
                <tr>
                  <th className="p-2 text-left">行</th>
                  <th className="p-2 text-left">来源/分类</th>
                  <th className="p-2 text-left">件号</th>
                  <th className="p-2 text-left">动作</th>
                  <th className="p-2 text-left">结果/问题</th>
                  <th className="p-2 text-left">明细</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((r, i) => {
                  const errors = rowErrors(r);
                  const detail = Object.fromEntries(
                    Object.entries(r).filter(([k, v]) =>
                      !["sourceRow", "source_row", "rowId", "row_id", "raw_number", "part_number", "partNumberStr", "number", "result", "action", "errors"].includes(k)
                      && v != null && !Array.isArray(v) && typeof v !== "object"
                    )
                  );
                  return (
                    <tr key={`${currentPage}-${i}`} className="border-t">
                      <td className="p-2">{rowNumber(r, i)}</td>
                      <td className="p-2">{text(r.sourceClass ?? r.source_class ?? r.sourceId ?? "")}</td>
                      <td className="p-2 font-mono">{rowPartNumber(r) === "—" ? "" : rowPartNumber(r)}</td>
                      <td className="p-2">{rowAction(r)}</td>
                      <td className={`p-2 ${errors.length ? "text-red-600" : ""}`}>
                        {errors.length ? errors.join("; ") : rowAction(r) === "OK" ? "OK" : ""}
                      </td>
                      <td className="p-2 text-slate-500">{text(detail)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-end gap-2 text-xs">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={currentPage <= 1}
              className="rounded border px-2 py-1 disabled:opacity-40"
            >上一页</button>
            <span>第 {currentPage}/{totalPages} 页</span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={currentPage >= totalPages}
              className="rounded border px-2 py-1 disabled:opacity-40"
            >下一页</button>
          </div>
        </div>
      )}
    </div>
  );
}
