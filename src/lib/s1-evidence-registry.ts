/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV
 * 精确证据注册表（契约 01 §5.3）：复用 S1FactVersion 的
 * subjectType=S1_EVIDENCE_REGISTRY / factType=EVIDENCE_STATUS 逻辑组。
 *
 * 修订（ChatGPT 独审问题 4）：
 *  - factId 只由 (issuer, evidenceId, version) 决定，不再把 contentSha256 编进身份键；
 *    这样"同身份不同内容 hash"能被检测为 EVIDENCE_IDENTITY_CONFLICT（V1.0 会生成新 factId 而漏检）。
 *  - 复核逐项精确比对：身份、版本、内容 hash、定位 locator、授权范围（主体/品牌/型号/事实类型/scope）；
 *    禁止 string_contains / contains，禁止以任意 active 事实推断证据有效。
 *  - 注册表记录始终 NOT_ELIGIBLE，不生成公开投影、不计入 PN 事实数。
 */
import { prisma } from "@/lib/prisma";
import { frozenEvidence } from "./s1-evidence-authority";
import {
  HASH_DOMAINS, canonicalHash, canonicalize,
  type JsonObject,
} from "@/lib/s1-canonical";
import { lockTrustedUser, txLock, evidenceLockKey, type Tx } from "@/lib/s1-locks";

export const EVIDENCE_SUBJECT_TYPE = "S1_EVIDENCE_REGISTRY";
export const EVIDENCE_FACT_TYPE = "EVIDENCE_STATUS";

export interface EvidenceIdentity {
  evidenceId: string;
  version: number;
  contentSha256: string;
}

export interface EvidenceScope {
  issuer: string;
  sourceId: string;
  locator: string;
  allowedSubjectTypes: string[];
  allowedBrands: string[];
  allowedModels: string[];
  allowedFactTypes: string[];
  allowedScopes: string[];
}

export interface EvidenceRegistration extends EvidenceIdentity {
  factId: string;
  status: "VALID" | "REVOKED";
  scope: EvidenceScope;
  locator: string;
  approvedByUserId: number;
  changedAt: string;
}

/** 身份键 = (issuer, evidenceId, version)；内容 hash 不是身份的一部分，而是被校验的属性。 */
export function evidenceFactId(identity: EvidenceIdentity, issuer: string): string {
  return `S1EV:${canonicalHash(HASH_DOMAINS.EVIDENCE, "KPY-S1-CTRL-1", {
    issuer, sourceId: identity.evidenceId, evidenceId: identity.evidenceId, version: identity.version,
  })}`;
}

export function requireEvidenceIdentity(v: JsonObject): EvidenceIdentity {
  if (typeof v.evidence_id !== "string" || !v.evidence_id) throw evidenceError("EVIDENCE_ID_INVALID");
  if (typeof v.version !== "number" || !Number.isSafeInteger(v.version) || v.version < 1) throw evidenceError("EVIDENCE_VERSION_INVALID");
  if (typeof v.content_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.content_sha256)) throw evidenceError("EVIDENCE_HASH_INVALID");
  return { evidenceId: v.evidence_id, version: v.version as number, contentSha256: v.content_sha256 as string };
}

function evidenceError(code: string): Error {
  const e: any = new Error(`EVIDENCE_CONTRACT:${code}`);
  e.code = code;
  return e;
}

/** 精确读取当前状态版本（身份键 + 类型过滤，无 contains）。 */
export async function readEvidenceStatus(
  identity: EvidenceIdentity, issuer: string, client: Tx = prisma
): Promise<{ active: boolean; status: string; version: number; value: any; factId: string } | null> {
  const factId = evidenceFactId(identity, issuer);
  const row = await client.s1FactVersion.findFirst({
    where: { factId, subjectType: EVIDENCE_SUBJECT_TYPE, factType: EVIDENCE_FACT_TYPE, version: { gte: 1 } },
    orderBy: { version: "desc" },
    select: { active: true, version: true, valueJson: true, factId: true },
  });
  if (!row) return null;
  const value = row.valueJson as any;
  return { active: row.active, status: value?.status || "UNKNOWN", version: row.version, value, factId };
}

export interface EvidenceClaim {
  subjectType: string;
  brand?: string | null;
  model?: string | null;
  factType: string;
  scope: string;
  /** 定位必须与注册记录精确相等（不为空时）。 */
  locator?: string | null;
}

/**
 * 精确复核：注册表须存在、active、状态 VALID；身份/版本/内容 hash/定位/授权范围逐项精确匹配。
 * 任一不满足 → 明确原因码 EVIDENCE_CHANGED / EVIDENCE_SCOPE_DENIED / EVIDENCE_IDENTITY_CONFLICT。
 */
export async function assertEvidenceUsable(
  identity: EvidenceIdentity, issuer: string, claim: EvidenceClaim, client: Tx = prisma
): Promise<void> {
  const current = await readEvidenceStatus(identity, issuer, client);
  if (!current || !current.active || current.status !== "VALID") throw evidenceError("EVIDENCE_CHANGED");
  const v = current.value as EvidenceRegistration;
  if (!v) throw evidenceError("EVIDENCE_CHANGED");
  if (v.contentSha256 !== identity.contentSha256 || v.version !== identity.version ||
      v.evidenceId !== identity.evidenceId) throw evidenceError("EVIDENCE_CHANGED");
  if (claim.locator != null && v.locator !== claim.locator) throw evidenceError("EVIDENCE_SCOPE_DENIED");
  const sc = v.scope;
  if (!sc) throw evidenceError("EVIDENCE_SCOPE_DENIED");
  if (!sc.allowedSubjectTypes.includes(claim.subjectType) ||
      !sc.allowedFactTypes.includes(claim.factType) ||
      !sc.allowedScopes.includes(claim.scope)) throw evidenceError("EVIDENCE_SCOPE_DENIED");
  if (claim.brand && sc.allowedBrands.length > 0 && !sc.allowedBrands.includes(claim.brand)) throw evidenceError("EVIDENCE_SCOPE_DENIED");
  if (claim.model && sc.allowedModels.length > 0 && !sc.allowedModels.includes(claim.model)) throw evidenceError("EVIDENCE_SCOPE_DENIED");
}

/**
 * 首次注册或状态变更：受控管理员事务内写入新状态版本（历史保留），旧版本 active=false。
 * 同身份不同内容 hash → EVIDENCE_IDENTITY_CONFLICT；未知版本/越界授权 → 明确拒绝。
 */
export async function registerEvidenceTx(
  tx: Tx,
  args: {
    trustedUserId: number;
    identity: EvidenceIdentity;
    issuer: string;
    scope: EvidenceScope;
    status: "VALID" | "REVOKED";
    reason?: string;
    nowIso: string;
  }
): Promise<{ factId: string; version: number }> {
  if(args.issuer!=="KPY-S1-SYNTHETIC")throw evidenceError("EVIDENCE_SCOPE_DENIED");
  frozenEvidence(args.identity,args.scope);
  const user = await lockTrustedUser(tx, args.trustedUserId);
  if (user.role !== "ADMIN" || user.status !== "ACTIVE") throw evidenceError("ROLE_NOT_ALLOWED");
  await txLock(tx, evidenceLockKey(args.identity.evidenceId, args.identity.version, args.identity.contentSha256));
  const factId = evidenceFactId(args.identity, args.issuer);

  const priorRows = await tx.s1FactVersion.findMany({
    where: { factId, subjectType: EVIDENCE_SUBJECT_TYPE, factType: EVIDENCE_FACT_TYPE },
    orderBy: { version: "desc" },
    select: { version: true, valueJson: true, active: true },
  });
  const prior = priorRows[0];
  for (const r of priorRows) {
    const pv = r.valueJson as any;
    if (pv?.contentSha256 && pv.contentSha256 !== args.identity.contentSha256) {
      throw evidenceError("EVIDENCE_IDENTITY_CONFLICT");
    }
  }
  if(!prior&&args.status!=="VALID")throw evidenceError("EVIDENCE_IDENTITY_NOT_FOUND");
  if(prior && (prior.valueJson as any)?.status==="REVOKED" && args.status==="VALID")throw evidenceError("EVIDENCE_REVOKED");
  if (prior?.active && (prior.valueJson as any)?.status === args.status) return { factId, version: prior.version };
  const version = (prior?.version ?? 0) + 1;
  if (prior) {
    await tx.s1FactVersion.updateMany({
      where: { factId, subjectType: EVIDENCE_SUBJECT_TYPE, factType: EVIDENCE_FACT_TYPE, active: true },
      data: { active: false, revokedAt: new Date(args.nowIso) },
    });
  }
  const value: EvidenceRegistration = {
    ...args.identity,
    factId, status: args.status, scope: args.scope,
    locator: args.scope.locator,
    approvedByUserId: args.trustedUserId, changedAt: args.nowIso,
  };
  await tx.s1FactVersion.create({
    data: {
      factId, version, subjectType: EVIDENCE_SUBJECT_TYPE,
      subjectRef: `EVIDENCE:${args.identity.evidenceId}`, brandId: null,
      factType: EVIDENCE_FACT_TYPE, valueJson: value as any,
      scope: canonicalize({ evidenceId: args.identity.evidenceId, version: args.identity.version }),
      evidenceRefs: [] as any, autoCheckStatus: "NOT_APPLICABLE",
      batchConfirmStatus: "CONFIRMED", exceptionReviewStatus: "NOT_REQUIRED",
      factVerificationStatus: "NOT_APPLICABLE", publicEligibilityStatus: "NOT_ELIGIBLE",
      actor: `USER:${args.trustedUserId}`, confirmedAt: new Date(args.nowIso), active: true,
      revokedReason: args.status === "REVOKED" ? `EVIDENCE_STATUS_REVOKED:${args.reason || "OWNER"}` : null,
      dependenciesJson: [] as any,
    },
  });
  return { factId, version };
}

/** 批量精确复核（组内全部证据），失败抛带原始原因码的错误。 */
export async function assertAllEvidenceUsable(
  identities: EvidenceIdentity[], issuer: string,
  claimBuilder: (e: EvidenceIdentity) => EvidenceClaim,
  client: Tx = prisma
): Promise<void> {
  for (const e of identities) await assertEvidenceUsable(e, issuer, claimBuilder(e), client);
}

export { canonicalize, canonicalHash };
