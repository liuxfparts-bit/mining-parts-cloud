/**
 * KPY-V2-S1-01 测试管理员"核验并发布"受控 CLI（仅合成记录）
 *
 * 用法：
 *   npx tsx scripts/s1-01/approve.ts --op <operation_id> --ids 12,13 --scenes pn_search,search_ssr,pn_detail,equipment,sitemap [--out <file>]
 */
import { writeFileSync } from "fs";
import { approvePublication, TEST_ADMIN_ACTOR } from "../../src/lib/s1-knowledge";
import type { S1Scene } from "../../src/lib/s1-projection";

function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
  const op = arg("op");
  const ids = (arg("ids") || "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  if (!op || ids.length === 0) throw new Error("--op 与 --ids 必填");
  const scenesArg = arg("scenes");
  const scenes = scenesArg ? (scenesArg.split(",").map((s) => s.trim()) as S1Scene[]) : undefined;

  const result = await approvePublication({
    operationId: op,
    actor: arg("actor", TEST_ADMIN_ACTOR)!,
    partNumberIds: ids,
    scenes,
  });
  const text = JSON.stringify(result, null, 2);
  const out = arg("out");
  if (out) writeFileSync(out, text, "utf8");
  console.log(text);
}

main().catch((e) => {
  console.error(JSON.stringify({ status: "FAILED", error: String(e && e.message ? e.message : e) }));
  process.exit(1);
});
