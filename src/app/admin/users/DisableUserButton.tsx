"use client";

import { useState } from "react";

export default function DisableUserButton({
  userId,
  userEmail,
}: {
  userId: number;
  userEmail: string;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  async function doDisable() {
    const trimmed = reason.trim();
    if (!trimmed) {
      setError("请填写禁用原因");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/admin/users/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, reason: trimmed }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok && result.ok) {
        setDone(true);
        setTimeout(() => window.location.reload(), 800);
      } else {
        setError(result.message || "禁用失败");
      }
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          setDone(false);
          setReason("");
          setError("");
        }}
        className="text-red-600 hover:underline"
      >
        禁用账号
      </button>
      {open && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 w-[440px]">
            <h3 className="font-bold mb-2">禁用管理员账号</h3>
            {!done ? (
              <>
                <p className="text-sm text-gray-600 mb-3">
                  确定要禁用 <b>{userEmail}</b> 吗？禁用后该账号将无法登录，已有登录会话也会被撤销。该账号的历史记录和审计不会被删除。
                </p>
                <label className="block text-sm mb-1">禁用原因（必填）</label>
                <textarea
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  maxLength={500}
                  rows={3}
                  className="w-full border rounded px-3 py-2 text-sm mb-3"
                  placeholder="请填写禁用原因，最多 500 字"
                />
                {error && <p className="text-red-600 text-sm mb-3">{error}</p>}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    disabled={loading}
                    className="px-4 py-2 border rounded disabled:opacity-50"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={doDisable}
                    disabled={loading}
                    className="px-4 py-2 bg-red-600 text-white rounded disabled:opacity-50"
                  >
                    {loading ? "禁用中…" : "确认禁用"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="text-sm text-green-700 mb-3">账号已禁用，页面即将刷新。</p>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => window.location.reload()}
                    className="px-4 py-2 bg-blue-600 text-white rounded"
                  >
                    刷新页面
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
