/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-B
 * 受控证据注册表 / 撤销 / 恢复 CLI（与业务执行身份分离的可信管理员动作）。
 *
 * 用法：
 *   reliable-evidence.ts register --file <identity.json> --scope <scope.json>
 *   reliable-evidence.ts revoke --file <identity.json> --reason <code>
 *   reliable-evidence.ts restore --revoked <identity.json> --alternate <identity.json> [--scope <scope.json>]
 *   reliable-evidence.ts read --file <identity.json>
 *
 * 精确身份 = evidenceId + version + content_sha256（64 位），不接受子串/模糊匹配。
 */
import { readFileSync, writeFileSync } from "fs";
import { frozenEvidence } from "../../src/lib/s1-evidence-authority";
import {
  parseJsonStrict, type JsonObject,
} from "../../src/lib/s1-canonical";
import {
  requireEvidenceIdentity, readEvidenceStatus, registerEvidenceTx,
} from "../../src/lib/s1-evidence-registry";
import {
  revokeEvidenceControlled, restoreEvidenceControlled, authenticateTrustedAdmin, reasonOf,
} from "../../src/lib/s1-reliable-task";
import { prisma as _prisma } from "../../src/lib/prisma";
const prisma: any = _prisma;
import { lockTrustedUser } from "../../src/lib/s1-locks";
import { requireAdmin } from "../../src/lib/s1-task-invariants";
import { userStateOf, trustedIdentityOf } from "../../src/lib/s1-core-adapter";
import { openTrustedWriteGate } from "../../src/lib/s1-write-gate";

function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function readObj(path: string): JsonObject {
  const v = parseJsonStrict(readFileSync(path, "utf8"));
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("IDENTITY_NOT_OBJECT");
  return v as JsonObject;
}
function emit(payload: unknown, out: string | null): void {
  const text = JSON.stringify(payload, null, 2);
  if (out) writeFileSync(out, text, "utf8");
  console.log(text);
}

async function main(): Promise<void> {
  const action = process.argv[2] || "";
  const out = arg("out");
  openTrustedWriteGate(); // 唯一可信证据写入入口
  const admin = await authenticateTrustedAdmin();

  if (action === "register") {
    const identity = requireEvidenceIdentity(readObj(arg("file")!));
    const scopeObj = readObj(arg("scope")!);
    const scope = frozenEvidence(identity, scopeObj as any);
    const result = await prisma.$transaction(async (tx: any) => {
      const user=await lockTrustedUser(tx,admin.userId);requireAdmin(trustedIdentityOf(admin),userStateOf(user));
      const clock = await tx.$queryRaw`SELECT clock_timestamp() AS ts`;
      const now = (clock as any[])[0].ts instanceof Date ? (clock as any[])[0].ts : new Date((clock as any[])[0].ts);
      return registerEvidenceTx(tx, {
        trustedUserId: admin.userId, identity, issuer: scope.issuer, scope,
        status: "VALID", nowIso: now.toISOString(),
      });
    });
    emit({ action, status: "REGISTERED", ...result }, out);
    return;
  }
  if (action === "revoke") {
    const identity = requireEvidenceIdentity(readObj(arg("file")!));
    const result = await revokeEvidenceControlled(identity, arg("reason") || "OWNER_REVOCATION");
    emit({ ...result, action, status: result.status }, out);
    return;
  }
  if (action === "restore") {
    const revoked = requireEvidenceIdentity(readObj(arg("revoked")!));
    const alternate = requireEvidenceIdentity(readObj(arg("alternate")!));
    const scopePath = arg("scope");
    const scopeObj = scopePath ? readObj(scopePath) : null;
    const scope = frozenEvidence(alternate,scopeObj as any);
    const result = await restoreEvidenceControlled(revoked, alternate, scope);
    emit({ ...result, action, status: result.status }, out);
    return;
  }
  if (action === "read") {
    const identity = requireEvidenceIdentity(readObj(arg("file")!));
    const found = await readEvidenceStatus(identity, "KPY-S1-SYNTHETIC");
    const result=found&&found.value?.evidenceId===identity.evidenceId&&found.value?.version===identity.version&&found.value?.contentSha256===identity.contentSha256?found:null;
    emit({ action, status: result ? "FOUND" : "NOT_FOUND", result: result ? { active: result.active, status: result.status, version: result.version, factId: result.factId } : null }, out);
    return;
  }
  throw new Error(`unknown action: ${action}`);
}

main().catch((e) => {
  console.error(JSON.stringify({ action: "CLI", status: "FAILED", conflict: reasonOf(e), error: String(e && e.message ? e.message : e) }));
  process.exit(1);
});
