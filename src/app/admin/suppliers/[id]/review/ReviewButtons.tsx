"use client";

import { useState, useTransition } from "react";
import { approveCompany, rejectCompany } from "../../../actions";

export default function ReviewButtons({
  id,
  hasEvidence,
  disabledReason,
}: {
  id: number;
  hasEvidence: boolean;
  disabledReason?: string;
}) {
  const [pending, start] = useTransition();
  const [showReason, setShowReason] = useState(false);
  const [reason, setReason] = useState("");
  const [err, setErr] = useState("");
  const [confirmed, setConfirmed] = useState(false);

  function approve() {
    setErr("");
    if (!confirmed) {
      setErr("请先勾选“已人工核实认证材料”");
      return;
    }
    start(async () => {
      try {
        await approveCompany(String(id), true);
      } catch (e: any) {
        setErr(e?.message || "审核失败");
      }
    });
  }

  function doReject() {
    if (!reason.trim()) {
      setErr("请填写驳回原因");
      return;
    }
    start(async () => {
      try {
        await rejectCompany(String(id), reason);
      } catch (e: any) {
        setErr(e?.message || "驳回失败");
      }
    });
  }

  return (
    <div className="bg-white rounded-lg border p-6">
      <h2 className="font-bold mb-4">审核操作</h2>
      {err && <div className="text-red-600 text-sm mb-3">{err}</div>}
      {!hasEvidence && (
        <div className="bg-amber-50 border border-amber-200 text-amber-800 text-sm rounded p-3 mb-4">
          {disabledReason || "认证材料缺失：营业执照与证书均未上传，服务端将拒绝审核通过。"}
        </div>
      )}
      <label className="flex items-start gap-2 text-sm mb-3">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)}
          className="mt-1"
        />
        <span>我已人工核实营业执照 / 证书等认证材料，确认与申请主体一致（审核动作将写入审计日志）</span>
      </label>
      <div className="flex gap-3">
        <button
          onClick={approve}
          disabled={pending || !hasEvidence}
          className="bg-green-600 text-white px-6 py-2 rounded disabled:opacity-50"
        >
          {pending ? "处理中..." : "✓ 审核通过"}
        </button>
        <button onClick={() => setShowReason(!showReason)} disabled={pending} className="bg-red-100 text-red-700 px-6 py-2 rounded">
          ✕ 驳回
        </button>
      </div>
      {showReason && (
        <div className="mt-4">
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="请输入驳回原因"
            className="border rounded px-3 py-2 text-sm w-full mb-2"
          />
          <button onClick={doReject} disabled={pending} className="bg-red-600 text-white px-6 py-2 rounded">
            确认驳回
          </button>
        </div>
      )}
    </div>
  );
}
