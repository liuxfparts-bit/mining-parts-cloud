/**
 * KPY-V2-S1-01 合成证据撤销 / 替代证据恢复 CLI
 *
 * 用法：
 *   npx tsx scripts/s1-01/evidence.ts --action revoke --evidence SYN-EV-001 --reason "evidence withdrawn"
 *   npx tsx scripts/s1-01/evidence.ts --action restore --evidence SYN-EV-001 --alt SYN-EV-011 --alt-locator "SYNTHETIC p.4 T-02 r.3"
 *   可选 --out <file> 落盘回执
 */
import { writeFileSync } from "fs";
import { revokeEvidence, restoreWithAlternateEvidence, TEST_ADMIN_ACTOR } from "../../src/lib/s1-knowledge";

function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
  const action = arg("action");
  const evidence = arg("evidence");
  if (!action || !evidence) throw new Error("--action 与 --evidence 必填");
  let out: any;

  if (action === "revoke") {
    out = { action, evidence, ...(await revokeEvidence(evidence, arg("reason", "SYNTHETIC_EVIDENCE_WITHDRAWN")!)) };
  } else if (action === "restore") {
    const alt = arg("alt");
    if (!alt) throw new Error("--alt 必填");
    out = {
      action, evidence, alternate: alt,
      ...(await restoreWithAlternateEvidence(
        evidence,
        {
          evidence_id: alt,
          version: Number(arg("alt-version", "1")),
          content_sha256: arg("alt-sha", "0".repeat(64))!,
          locator: arg("alt-locator", "SYNTHETIC p.4 T-02 r.3")!,
          classification: "INTERNAL",
        },
        TEST_ADMIN_ACTOR
      )),
    };
  } else {
    throw new Error(`未知 action: ${action}`);
  }

  const text = JSON.stringify(out, null, 2);
  const file = arg("out");
  if (file) writeFileSync(file, text, "utf8");
  console.log(text);
}

main().catch((e) => {
  console.error(JSON.stringify({ status: "FAILED", error: String(e && e.message ? e.message : e) }));
  process.exit(1);
});
