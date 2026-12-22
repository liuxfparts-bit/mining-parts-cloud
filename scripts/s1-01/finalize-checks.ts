/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-CORE-INTEGRATION
 * 阶段B 收口判定 CLI：在真实 cleanup 完成后，用核心纯逻辑 `finalizeChecks` 汇总 T01–T22。
 *
 * 严格性（契约 02 §5 / CORE-INTEGRATION §5）：
 *  - expected 必须是运行前冻结的完整子例 ID 集合（fixtures/EXPECTED-SUBIDS.json）；
 *  - worker 侧 T22-5 只能 PENDING_CLEANUP，提前 PASS 直接判失败；
 *  - 五个 cleanup 字段必须真实为 true 且 cleanup 证据 hash 存在；
 *  - 只有 T22-5 可从 PENDING_CLEANUP 转 PASS，其余每项必须真实 PASS 且有证据 hash。
 *
 * 本 CLI 只汇总，不运行任何测试、不写业务数据。
 */
import { readFileSync, writeFileSync } from "fs";
import { sha256Text } from "../../src/lib/s1-canonical";
import { finalizeChecks, type Check, type CheckStatus } from "../../src/lib/s1-task-invariants";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : null;
}
function readJson(p: string): any {
  return JSON.parse(readFileSync(p, "utf8"));
}

function main(): void {
  const expectedPath = arg("expected");
  const resultsPath = arg("results");
  const cleanupPath = arg("cleanup");
  const outPath = arg("out");
  if (!expectedPath || !resultsPath || !cleanupPath || !outPath) throw new Error("FINALIZE_ARGS_REQUIRED");

  const frozen = readJson(expectedPath);
  const expected: string[] = Array.isArray(frozen) ? frozen : frozen?.ids;
  if(!Array.isArray(expected)||!expected.length||!expected.every(x=>typeof x==="string"&&x.length>0)||(!Array.isArray(frozen)&&frozen.count!==expected.length))throw new Error("TEST_MATRIX_MISMATCH");
  const report = readJson(resultsPath);
  const state = readJson(cleanupPath);

  const worker: Check[] = [];
  for (const groupId of Object.keys(report.groups || {})) {
    for (const s of report.groups[groupId].subsets || []) {
      worker.push({
        id: String(s.sub),
        status: String(s.status) as CheckStatus,
        evidenceHash: s.evidenceHash ?? null,
      });
    }
  }
  const cleanup = (state.cleanup || {}) as Record<string, unknown>;
  const cleanupEvidenceHash = sha256Text(readFileSync(cleanupPath, "utf8"));

  const result = finalizeChecks(expected, worker, cleanup, cleanupEvidenceHash);
  const payload = {
    task: "KPY-V2-S1-TASK-CONTRACT-01-IMPL-CORE-INTEGRATION",
    expected_count: expected.length,
    worker_count: worker.length,
    cleanup_evidence_hash: cleanupEvidenceHash,
    cleanup,
    t22_5: result.checks.find((c) => c.id === "T22-5") ?? null,
    all_pass: result.pass,
    checks: result.checks,
    generated_at: new Date().toISOString(),
  };
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({ all_pass: result.pass, expected: expected.length, worker: worker.length }, null, 2));
  process.exit(result.pass ? 0 : 2);
}

try {
  main();
} catch (e: any) {
  console.log(JSON.stringify({ all_pass: false, error: String(e?.code || e?.message || e) }, null, 2));
  process.exit(3);
}
