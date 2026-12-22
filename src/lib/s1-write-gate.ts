/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV
 * 旧写入路径总闸（修订任务书问题 2）：关闭全部旧写入绕过路径。
 *
 * 规则：
 *  - 默认关闭；只有受控新控制器 `reliable-task.ts` / `reliable-evidence.ts` 在进程入口
 *    调用 `openTrustedWriteGate()` 后才允许写。
 *  - 旧入口 `runTask(APPLY)`、`import-batch.ts --mode APPLY`、`approve.ts`、`evidence.ts`
 *    不调用本闸门，直接被 `assertLegacyWritesClosed()` 拒绝（LEGACY_TASK_READ_ONLY）。
 *  - 历史任务只读；不因为参数兼容而获得执行权。
 *
 * KPY-RFQ-RESUME-R02-FIX01-R1（第 3 项：网页可信执行安全）：
 * 原实现是模块级可写布尔值，在 Next.js 单进程并发请求下有两个真实缺陷：
 *  1. 请求 A 发布时开闸，同一进程内并发请求 B 的旧写入路径也会读到“已开闸”，
 *     形成跨请求的权限串扰；
 *  2. 任一请求异常退出（未走到 finally）会把开闸状态留在进程里，后续请求继承。
 * 现改为 AsyncLocalStorage 作用域闸门：
 *  - 网页请求一律在 `runWithTrustedWriteGate()` 作用域内执行，每个请求各自持有一份
 *    闸门状态；作用域结束（含异常退出）状态随异步上下文销毁，不可能泄漏给其他请求。
 *  - CLI（scripts/s1-01/*）在进程入口调用 `openTrustedWriteGate()`，无作用域时沿用
 *    进程级状态，行为与原来完全一致。
 *  - 权限判定未放宽：作用域内默认仍是关闭，仍需显式开闸；`assertLegacyWritesClosed()`
 *    的拒绝语义与原因码保持不变。
 */
import { AsyncLocalStorage } from "node:async_hooks";

interface GateScope { open: boolean }

const scopeStore = new AsyncLocalStorage<GateScope>();

/** CLI 进程级闸门（仅在没有异步作用域时使用，保持既有脚本行为）。 */
let processGateOpen = false;

/**
 * 在独立的写闸门作用域内执行：作用域初始为关闭，异常退出也会随上下文销毁。
 * 所有网页侧可信写入口（发布 / 事实写入）都必须经由此函数包裹。
 */
export function runWithTrustedWriteGate<T>(fn: () => Promise<T>): Promise<T> {
  return scopeStore.run({ open: false }, fn);
}

export function openTrustedWriteGate(): void {
  const scope = scopeStore.getStore();
  if (scope) { scope.open = true; return; }
  processGateOpen = true;
}

export function closeTrustedWriteGate(): void {
  const scope = scopeStore.getStore();
  if (scope) { scope.open = false; return; }
  processGateOpen = false;
}

export function isTrustedWriteGateOpen(): boolean {
  const scope = scopeStore.getStore();
  return scope ? scope.open : processGateOpen;
}

export function assertLegacyWritesClosed(): void {
  if (!isTrustedWriteGateOpen()) {
    const e: any = new Error("CONTRACT_CHECK:LEGACY_TASK_READ_ONLY");
    e.code = "LEGACY_TASK_READ_ONLY";
    throw e;
  }
}
