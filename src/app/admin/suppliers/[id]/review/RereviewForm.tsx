"use client";

import { useState, useTransition } from "react";
import { rereviewCompany } from "../../../actions";

export default function RereviewForm({ id, hasEvidence }: { id: number; hasEvidence: boolean }) {
  const [pending, start] = useTransition();
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [err, setErr] = useState("");

  function submit() {
    setErr("");
    if (!hasEvidence) {
      setErr("认证材料缺失（营业执照/证书均未上传），不能复核。");
      return;
    }
    if (!confirmed) {
      setErr("请先勾选“已人工核实认证材料”。");
      return;
    }
    if (reason.trim().length < 2) {
      setErr("复核说明至少 2 个字。");
      return;
    }
    const fd = new FormData();
    fd.set("reason", reason.trim());
    if (confirmed) fd.set("evidenceConfirmed", "on");
    start(async () => {
      try {
        await rereviewCompany(String(id), fd);
      } catch (e: any) {
        setErr(e?.message || "复核失败");
      }
    });
  }

  return (
    <div className="bg-white rounded-lg border p-6">
      <h2 className="font-bold mb-2">企业复核（保留人工核实与审计留痕）</h2>
      <p className="text-xs text-gray-500 mb-4">
        复核只刷新审批轨迹，不改变公开判定规则；是否公开仍由认证材料与公开产品链共同决定。
      </p>
      {!hasEvidence && (
        <div className="bg-amber-50 border border-amber-200 text-amber-800 text-sm rounded p-3 mb-4">
          认证材料缺失：营业执照与证书均未上传，服务端将拒绝复核。
        </div>
      )}
      {err && <div className="text-red-600 text-sm mb-3">{err}</div>}
      <label className="block text-sm mb-2">复核说明（必填，2-2000 字）</label>
      <textarea
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        rows={4}
        className="border rounded px-3 py-2 text-sm w-full mb-3"
        placeholder="写明核实了哪些材料、与申请主体是否一致、结论依据。"
      />
      <label className="flex items-start gap-2 text-sm mb-4">
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-1" />
        <span>我已人工核实营业执照 / 证书等认证材料真实有效，并确认与申请主体一致</span>
      </label>
      <button
        onClick={submit}
        disabled={pending || !hasEvidence}
        className="bg-green-600 text-white px-6 py-2 rounded disabled:opacity-50"
      >
        {pending ? "处理中..." : "提交复核并写入审计"}
      </button>
    </div>
  );
}
