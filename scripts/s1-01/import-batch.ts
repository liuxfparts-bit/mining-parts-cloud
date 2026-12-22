/**
 * KPY-V2-S1-01 受控本地导入 CLI（合成知识）
 *
 * 用法：
 *   npx tsx scripts/s1-01/import-batch.ts --file <jsonl> --op <operation_id> [--mode PREVIEW|APPLY] [--digest <previewDigest>] [--actor <actor>] [--out <file>]
 *
 * 会话身份：本地受控任务，actor 固定为合成测试管理员（不代表负责人确认真实事实）。
 */
import { readFileSync, writeFileSync } from "fs";
import { parseBatchJsonl, runTask, TEST_ADMIN_ACTOR } from "../../src/lib/s1-knowledge";

function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
  const file = arg("file");
  const op = arg("op");
  if (!file || !op) throw new Error("--file 与 --op 必填");
  const mode = (arg("mode", "PREVIEW") as "PREVIEW" | "APPLY") || "PREVIEW";
  const intent = (arg("intent", "IMPORT") as "IMPORT") || "IMPORT";
  /*
   * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV（ChatGPT 独审问题 2）：
   * 旧入口不得继续执行未获新契约授权的 APPLY。不仅拒绝旧参数，且彻底拒绝 --mode APPLY。
   * 本入口仅保留历史只读 PREVIEW；新契约唯一合法执行入口：scripts/s1-01/reliable-task.ts。
   */
  if (mode === "APPLY") throw new Error("LEGACY_TASK_READ_ONLY");
  const forbidden = ["actor", "authorization-subject", "authorization-baseline-version", "expected-target-fingerprint", "resume-from"]
    .filter((k) => process.argv.includes(`--${k}`));
  if (forbidden.length) throw new Error(`LEGACY_PARAM_REJECTED:${forbidden[0]}`);
  const actor = TEST_ADMIN_ACTOR;
  const resumeFrom = null;

  const batch = parseBatchJsonl(readFileSync(file, "utf8"));
  const result = await runTask({
    operationId: op,
    actor,
    intent,
    batch,
    mode,
    approvedPreviewDigest: arg("digest") ?? undefined,
    resumeFromOperationId: resumeFrom ?? undefined,
  });

  const payload = {
    operationId: op,
    mode,
    intent,
    manifest: batch.manifest,
    fatal: result.fatal,
    conflict: result.conflict,
    status: result.status,
    taskId: result.taskId,
    replayed: result.replayed,
    previewDigest: result.previewDigest,
    counts: result.counts,
    reconciliation: result.reconciliation,
    rows: result.rows,
  };
  const out = arg("out");
  const text = JSON.stringify(payload, null, 2);
  if (out) writeFileSync(out, text, "utf8");
  console.log(text);
}

main().catch((e) => {
  console.error(JSON.stringify({ status: "FAILED", error: String(e && e.message ? e.message : e) }));
  process.exit(1);
});
