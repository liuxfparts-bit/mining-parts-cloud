/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV
 * 控制器执行事件观察器（契约 02 §2「依赖注入测试专用观察器」）。
 *
 * 仅由独立测试入口 scripts/s1-01/reliable-task-observed.ts 构造并注入；
 * 正常 CLI / Next 构建 / 发布运行路径不导入本模块、不接受测试控制输入。
 *
 * 观察器只做两件事：
 *   1) 在真实的事务/锁/提交点写一个带序号的事件标记文件（B0–B5）；
 *   2) 等待测试控制器写同名 .release 文件（有界看门狗，超时即失败，不按预期改写结果）。
 * 它不替换审批、身份、行计划、事务或返回结果；事件未启用时是纯 no-op。
 *
 * B 事件语义（与契约 02 §2 逐项对应）：
 *   B0 预览及批准持久提交（AUTHORIZE 事务提交后）
 *   B1 G1 业务+回执已提交、取得 G2 锁之前（组提交返回后）
 *   B2 组事务已取得依赖锁且完成复核（提交前，持锁等待）
 *   B3 组内首行业务及回执暂写完成（未提交，事务内）
 *   B4 组事务已提交、响应尚未送达
 *   B5 根任务执行权已占用且未开始下一组
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "fs";
import path from "path";

export interface ControllerObserver {
  emit(event: string, detail: Record<string, unknown>): Promise<void>;
}

export const BARRIER_EVENTS = ["B0", "B1", "B2", "B3", "B4", "B5"] as const;

export function makeFileObserver(
  dir: string,
  eventsCsv: string,
  timeoutMs: number
): ControllerObserver {
  const enabled = new Set(
    eventsCsv.split(",").map((s) => s.trim().toUpperCase()).filter((s) => BARRIER_EVENTS.includes(s as any))
  );
  const seqByEvent = new Map<string, number>();
  mkdirSync(dir, { recursive: true });
  return {
    async emit(event: string, detail: Record<string, unknown>): Promise<void> {
      if (!enabled.has(event)) return;
      const seq = (seqByEvent.get(event) ?? 0) + 1;
      seqByEvent.set(event, seq);
      if(seq!==1)return; // each enabled event is a one-shot deterministic barrier per observed invocation
      const base = `${event}.${seq}`;
      const marker = path.join(dir, `${base}.json`);
      const tmp = `${marker}.tmp`;
      const payload = {
        event, seq, pid: process.pid, at: new Date().toISOString(),
        observer: "KPY-S1-CONTROLLER:OBSERVED-ENTRY", ...detail,
      };
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o644 });
      renameSync(tmp, marker);
      const release = path.join(dir, `${base}.release`);
      const deadline = Date.now() + timeoutMs;
      while (!existsSync(release)) {
        if (Date.now() > deadline) {
          const e: any = new Error(`BARRIER_TIMEOUT:${base}`);
          e.code = "BARRIER_TIMEOUT";
          throw e;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    },
  };
}
