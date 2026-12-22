/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV
 * 独立测试入口：在真实控制器中注入 B0–B5 执行事件观察器后调用正常 CLI main()。
 *
 * 契约 02 §2：观察器只能通知并等待控制信号，不能替换审批/身份/行计划/事务/返回结果；
 * 业务控制器正常入口 reliable-task.ts 不导入本文件、不接受测试控制输入；
 * Next 构建与发布运行路径亦不经过本入口。
 *
 * 仅由 B-STAGE-RUNNER-V1.0.sh 在隔离命名空间内、经 KPY_S1_OBSERVED_ENTRY=1 启动。
 */
import { randomBytes } from "crypto";
import { makeFileObserver } from "../../src/lib/s1-test-observer";
import { setTestObserver, reasonOf } from "../../src/lib/s1-reliable-task";
import { main } from "./reliable-task";

async function run(): Promise<void> {
  if (process.env.KPY_S1_OBSERVED_ENTRY !== "1") {
    throw new Error("OBSERVED_ENTRY_REQUIRES_RUNNER_ENV");
  }
  const dir = process.env.KPY_S1_BARRIER_DIR;
  if (!dir) throw new Error("BARRIER_DIR_MISSING");
  const events = process.env.KPY_S1_OBSERVE_EVENTS || "";
  const timeoutMs = Number(process.env.KPY_S1_BARRIER_TIMEOUT_MS || "60000");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("BARRIER_TIMEOUT_INVALID");

  process.env.KPY_S1_OBSERVER_TOKEN = randomBytes(32).toString("hex");
  setTestObserver(makeFileObserver(dir, events, timeoutMs), process.env.KPY_S1_OBSERVER_TOKEN);
  await main();
}

run().catch((e) => {
  console.error(JSON.stringify({
    action: "OBSERVED_CLI", status: "FAILED", conflict: reasonOf(e),
    error: String(e && (e as any).message ? (e as any).message : e),
  }));
  process.exit(1);
});
