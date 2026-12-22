"use client";

import { useEffect } from "react";

/**
 * R04 / UI-03: replace the framework's generic "Application error" screen with a
 * business-readable message. Technical details stay in server logs/audit trail;
 * no path, stack, credential or internal data is exposed to the browser.
 */
export default function GlobalRouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // Keep only a stable reason code in the browser console for support lookup.
    console.error("BUSINESS_PAGE_ERROR", error?.digest || "UNKNOWN");
  }, [error]);

  return (
    <main className="container mx-auto max-w-xl px-6 py-16 text-center">
      <h1 className="text-xl font-semibold mb-3">操作未能完成</h1>
      <p className="text-sm text-slate-600 mb-2">
        系统暂时无法完成本次操作。请确认填写内容后重试；如持续出现，请联系平台支持并提供页面时间与操作名称。
      </p>
      <p className="text-xs text-slate-400 mb-6">原因码：BUSINESS_PAGE_ERROR</p>
      <button
        onClick={reset}
        className="rounded-md bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700"
      >
        重新加载
      </button>
    </main>
  );
}
