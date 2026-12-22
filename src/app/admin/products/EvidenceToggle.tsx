"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

/**
 * KPY-OPS-03｜管理员产品列表「资料 / 审核证据」开关
 * 展开状态放在地址栏 ?evidence=<产品ID>，由服务端渲染成单独的整行区域，
 * 不再把证据塞在第一列单元格里，表格列宽不会随展开而变化。
 */
export default function EvidenceToggle({ id, active }: { id: number; active: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  return (
    <button
      type="button"
      data-testid={`evidence-toggle-${id}`}
      data-active={active ? "1" : "0"}
      onClick={() => {
        const q = new URLSearchParams(params.toString());
        if (active) q.delete("evidence");
        else q.set("evidence", String(id));
        router.push(q.toString() ? `${pathname}?${q.toString()}` : pathname, { scroll: false });
      }}
      className="mt-1 text-[11px] text-blue-600 hover:underline"
    >
      {active ? "收起资料 / 审核证据" : "查看资料 / 审核证据"}
    </button>
  );
}
