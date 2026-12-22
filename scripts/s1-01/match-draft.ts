/**
 * KPY-V2-S1-01 本地确定性合成询盘匹配 CLI
 *
 * 用法：
 *   npx tsx scripts/s1-01/match-draft.ts --file <inquiries.json> [--out <draft.json>]
 * 输入：{"rows":[{"source_row_id":"INQ-1","raw_pn":"...","qty":2,"unit":"pcs"}]}
 * 输出：草稿 JSON（不创建 RFQ / Quote / 订单，不外发，不调用外部模型）
 */
import { readFileSync, writeFileSync } from "fs";
import { buildMatchDraft, type InquiryRow } from "../../src/lib/s1-match";

function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
  const file = arg("file");
  if (!file) throw new Error("--file 必填");
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { rows: InquiryRow[] };
  const draft = await buildMatchDraft(parsed.rows);
  const text = JSON.stringify(draft, null, 2);
  const out = arg("out");
  if (out) writeFileSync(out, text, "utf8");
  console.log(text);
}

main().catch((e) => {
  console.error(JSON.stringify({ status: "FAILED", error: String(e && e.message ? e.message : e) }));
  process.exit(1);
});
