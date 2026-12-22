import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import { confirmWebS1Plan } from "@/lib/s1-web-publish";

export const dynamic = "force-dynamic";

export default async function S1Plans({ searchParams }: { searchParams: { task?: string; digest?: string } }) {
  const s = await auth();
  if (!s?.user || (s.user as any).role !== "ADMIN") redirect("/login");
  const email = String((s.user as any).email || "").toLowerCase();
  const admin = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true, role: true, status: true } });
  if (!admin || admin.role !== "ADMIN" || admin.status !== "ACTIVE") redirect("/login");
  const taskId = Number(searchParams.task || 0);
  const digest = String(searchParams.digest || "");
  if (!Number.isSafeInteger(taskId) || taskId <= 0 || !/^[0-9a-f]{64}$/.test(digest)) {
    return <main className="container mx-auto px-6 py-10"><h1 className="text-xl">无效的可信计划</h1></main>;
  }
  const task = await prisma.s1Task.findUnique({ where: { id: taskId }, include: { rows: true } });
  if (!task) return <main className="container mx-auto px-6 py-10"><h1 className="text-xl">计划不存在</h1></main>;

  async function confirm() {
    "use server";
    const result = await confirmWebS1Plan({ taskId, planDigest: digest, identity: { userId: admin!.id, email: admin!.email } });
    const target = result.rows.find((r) => r.targetId)?.targetId;
    redirect(target ? `/admin/part-numbers/${target}` : "/admin/part-numbers");
  }

  return (
    <main className="container mx-auto max-w-3xl px-6 py-10 space-y-4">
      <h1 className="text-xl font-semibold">管理员确认可信计划</h1>
      <p className="text-sm text-slate-600">请先核对实际执行意图与计划摘要，再确认执行。确认后由同一可靠任务控制器完成 authorize → apply。</p>
      <div className="rounded border bg-slate-50 p-4 text-sm break-all">
        <div>任务：#{task.id} · {task.operationId}</div>
        <div>意图：{task.intent} · 状态：{task.status}</div>
        <div>计划摘要：{digest}</div>
        <div>明细：{task.rows.length} 行</div>
      </div>
      <div className="max-h-72 overflow-auto rounded border">
        <table className="w-full text-xs">
          <thead><tr className="bg-slate-50"><th className="p-2 text-left">行</th><th className="p-2 text-left">计划摘要</th></tr></thead>
          <tbody>
            {task.rows.map((r) => (
              <tr key={r.id} className="border-t">
                <td className="p-2 font-mono">{r.rowId}</td>
                <td className="p-2 break-all">{JSON.stringify(r.planJson || {})}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form action={confirm}>
        <button className="rounded bg-green-700 px-4 py-2 text-sm text-white">确认计划并执行</button>
      </form>
    </main>
  );
}
