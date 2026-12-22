/**
 * KPY-RFQ-RESUME-R02-FIX01
 * Web-side orchestration ONLY. It drives the SAME frozen S1 reliable-task
 * controller (preview -> authorize -> apply -> publishControlled) from a normal
 * admin web request, so a browser action produces real S1 fact versions and
 * approved public projections instead of only updating PartNumber columns.
 *
 * No projection is ever created here with a direct Prisma write, and no CLI is
 * invoked. Evidence identity/version/hash/scope always come from the root-owned
 * EVIDENCE-AUTHORITY.json and are re-verified by frozenEvidence().
 */
import { readFileSync } from "node:fs";
import {
  parseBatchJsonl,
  preview, authorize, apply, publishControlled,
  type ReliableResult,
} from "@/lib/s1-reliable-task";
import { frozenEvidence } from "@/lib/s1-evidence-authority";
import { sha256 } from "@/lib/s1-projection";
import { closeTrustedWriteGate, runWithTrustedWriteGate } from "@/lib/s1-write-gate";
import { withWebTrustedAdmin, type WebAdminIdentity } from "@/lib/s1-web-admin";
import { prisma } from "@/lib/prisma";
import type { EvidenceRef, ParsedBatch } from "@/lib/s1-knowledge";

const AUTHORITY_PATH = "/work/fixtures/EVIDENCE-AUTHORITY.json";

interface AuthorityEntry {
  identity: { evidenceId: string; version: number; contentSha256: string };
  scope: {
    issuer: string;
    sourceId: string;
    locator: string;
    allowedSubjectTypes: string[];
    allowedBrands: string[];
    allowedModels: string[];
    allowedFactTypes: string[];
    allowedScopes: string[];
  };
  body: string;
  registrationAllowed: boolean;
}

function readAuthority(): AuthorityEntry[] {
  const parsed = JSON.parse(readFileSync(AUTHORITY_PATH, "utf8"));
  if (!Array.isArray(parsed)) throw new Error("EVIDENCE_AUTHORITY_INVALID");
  return parsed as AuthorityEntry[];
}

/** Evidence options shown in the admin form. Never exposes body bytes or locators. */
export interface WebEvidenceOption {
  key: string;
  evidenceId: string;
  version: number;
  contentSha256: string;
  allowedBrands: string[];
  allowedModels: string[];
  allowedFactTypes: string[];
  allowedScopes: string[];
}

export function listReusableRealEvidence(): WebEvidenceOption[] {
  let entries: AuthorityEntry[];
  try {
    entries = readAuthority();
  } catch {
    // Fail closed: with no readable frozen registry there is simply no reusable
    // evidence to offer (and resolveWebEvidence will reject any submission).
    return [];
  }
  return entries
    .filter(
      (e) =>
        e.registrationAllowed &&
        e.scope.allowedScopes.includes("S1_REAL") &&
        e.scope.allowedSubjectTypes.includes("PART_NUMBER")
    )
    .map((e) => ({
      key: `${e.identity.evidenceId}@${e.identity.version}`,
      evidenceId: e.identity.evidenceId,
      version: e.identity.version,
      contentSha256: e.identity.contentSha256,
      allowedBrands: [...e.scope.allowedBrands],
      allowedModels: [...e.scope.allowedModels],
      allowedFactTypes: [...e.scope.allowedFactTypes],
      allowedScopes: [...e.scope.allowedScopes],
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Resolve form-selected evidence keys against the frozen registry.
 * The returned refs carry the exact registered locator/hash/version, so the
 * web form can never inject a free-text "evidence reference".
 */
export function resolveWebEvidence(keys: string[]): { refs: EvidenceRef[]; ids: string[] } {
  const list = readAuthority();
  const seen = new Set<string>();
  const refs: EvidenceRef[] = [];
  for (const key of keys) {
    if (typeof key !== "string" || !key || seen.has(key)) continue;
    const entry = list.find((e) => `${e.identity.evidenceId}@${e.identity.version}` === key);
    if (!entry || !entry.registrationAllowed) throw new Error("WEB_EVIDENCE_NOT_REGISTERED");
    if (
      !entry.scope.allowedScopes.includes("S1_REAL") ||
      !entry.scope.allowedSubjectTypes.includes("PART_NUMBER")
    ) {
      throw new Error("WEB_EVIDENCE_SCOPE_DENIED");
    }
    // Re-check root-owned authority, body hash and identity before any write.
    frozenEvidence(entry.identity, null);
    refs.push({
      evidence_id: entry.identity.evidenceId,
      version: entry.identity.version,
      content_sha256: entry.identity.contentSha256,
      locator: entry.scope.locator,
      classification: "REAL_HISTORICAL",
    });
    seen.add(key);
  }
  if (!refs.length) throw new Error("WEB_EVIDENCE_REQUIRED");
  return { refs, ids: refs.map((r) => r.evidence_id) };
}

/** Build an in-memory S1_REAL JSONL batch from a normal admin form submission. */
export function buildWebRealBatch(args: {
  number: string;
  name: string;
  brand: string;
  model: string | null;
  refs: EvidenceRef[];
  evidenceIds: string[];
  summary: string;
}): ParsedBatch {
  const row: any = {
    type: "row",
    row_id: `WEB-${args.number}`,
    source_locator: { table: "管理员网页新增件号", row: args.number },
    raw_number: args.number,
    raw_name: args.name,
    raw_brand: args.brand,
    raw_model: args.model,
    name_cn: args.name,
    name_en: null,
    brand_ref: args.brand,
    model_ref: args.model,
    // No auto-created fitment relation: an UNVERIFIED relation must never be
    // published as verified, and must not enter the approved source fingerprint.
    relations: [],
    verification: {
      scope: "S1_REAL",
      fact_types: ["PN_IDENTITY", "NAME"],
      real_meta: {
        category: "其他",
        oemStatus: "AFTERMARKET",
        numberOwnerType: "UNCONFIRMED",
        verificationStatus: "UNVERIFIED",
        publishStatus: "HOLD",
        modelEvidence: "EXPLICIT",
        confidence: "MEDIUM",
        evidenceSummary:
          args.summary ||
          "管理员网页新增件号，复用已注册真实证据；证据身份/版本/哈希/授权范围由冻结证据授权表绑定，不作为原厂编号证明。",
        sourceFiles: JSON.stringify(["REAL-S1-CLEAN-START-01", ...args.evidenceIds]),
      },
    },
    evidence: args.refs,
  };
  const rows = [row];
  const manifest: any = {
    type: "batch",
    contract_version: "S1.1",
    source_id: "NINGDONG-REAL-CLEAN-START-01",
    source_version: "2026-12-11",
    content_sha256: sha256(JSON.stringify(rows)),
    classification: "REAL_HISTORICAL",
    source_kind: "REAL",
    actor: "kpy-s1-test-admin",
    scope: "S1_REAL",
    intent: "IMPORT",
    policy_version: "S1-01-POLICY-1.0",
    row_count: rows.length,
  };
  const batch = parseBatchJsonl(`${JSON.stringify(manifest)}\n${JSON.stringify(row)}`);
  if (batch.fatal.length) throw new Error(`WEB_BATCH_INVALID:${batch.fatal.join(",")}`);
  return batch;
}

/** Run the frozen controller chain PREVIEW -> AUTHORIZE -> APPLY under the web admin identity. */
export async function runWebS1Apply(args: {
  opBase: string;
  batch: ParsedBatch;
  identity: WebAdminIdentity;
}): Promise<ReliableResult> {
  // R04 / D06：网页只生成预览与待确认计划；批准摘要必须由管理员在独立确认步骤提交，
  // 不再由系统在同一次表单提交中自动 preview → authorize → apply。
  return withWebTrustedAdmin(args.identity, () =>
    runWithTrustedWriteGate(async () => {
      const p = await preview({ batch: args.batch, inputDir: "", opId: `${args.opBase}-P` });
      if (p.status !== "PREVIEWED" || !p.taskId || !p.planDigest) {
        throw new Error(`WEB_S1_PREVIEW_FAILED:${p.conflict || p.status}`);
      }
      await prisma.bulkImportBatch.upsert({
        where: { token: `S1-${p.taskId}` },
        create: {
          token: `S1-${p.taskId}`, kind: "S1_PLAN", actorId: args.identity.userId,
          summary: { opBase: args.opBase, planDigest: p.planDigest } as never,
          payload: { text: serializeBatch(args.batch), opBase: args.opBase } as never,
          status: "PREVIEWED",
        },
        update: {
          summary: { opBase: args.opBase, planDigest: p.planDigest } as never,
          payload: { text: serializeBatch(args.batch), opBase: args.opBase } as never,
          status: "PREVIEWED",
        },
      });
      return p;
    }));
}

/** Reconstruct the exact batch text so the confirmation step reuses the same input bytes. */
export function serializeBatch(batch: ParsedBatch): string {
  const manifest = batch.manifest;
  if (!manifest) throw new Error("S1_MANIFEST_MISSING");
  return `${JSON.stringify(manifest)}\n${batch.rows.map((r) => JSON.stringify(r)).join("\n")}`;
}

/** R04 / D06: explicit administrator confirmation of the displayed plan digest. */
export async function confirmWebS1Plan(args: {
  taskId: number; planDigest: string; identity: WebAdminIdentity;
}): Promise<ReliableResult> {
  return withWebTrustedAdmin(args.identity, () =>
    runWithTrustedWriteGate(async () => {
      const plan = await prisma.bulkImportBatch.findUnique({ where: { token: `S1-${args.taskId}` } });
      if (!plan || plan.kind !== "S1_PLAN" || plan.actorId !== args.identity.userId || plan.status !== "PREVIEWED") {
        throw new Error("S1_PLAN_NOT_CONFIRMABLE");
      }
      const claim = await prisma.bulkImportBatch.updateMany({
        where: { id: plan.id, status: "PREVIEWED" },
        data: { status: "CONFIRMED", confirmedAt: new Date() },
      });
      if (claim.count !== 1) throw new Error("S1_PLAN_ALREADY_CONFIRMED");
      const payload = plan.payload as { text: string; opBase: string };
      const batch = parseBatchJsonl(payload.text);
      const a = await authorize(args.taskId, args.planDigest);
      if (a.status !== "AUTHORIZED") throw new Error(`WEB_S1_AUTHORIZE_FAILED:${a.conflict || a.status}`);
      const ap = await apply({ batch, opId: `${payload.opBase}-A`, previewTaskId: args.taskId });
      if (ap.status !== "COMPLETED") throw new Error(`WEB_S1_APPLY_FAILED:${ap.conflict || ap.status}`);
      return ap;
    }));
}

/** Controlled publication (approved projections) from the admin web action. */
export async function publishWeb(args: {
  opId: string;
  partNumberIds: number[];
  identity: WebAdminIdentity;
}): Promise<any> {
  return withWebTrustedAdmin(args.identity, () =>
    runWithTrustedWriteGate(async () => {
      try {
        return await publishControlled({ operationId: args.opId, partNumberIds: args.partNumberIds });
      } finally {
        // 作用域闸门随请求销毁；这里的显式关闭只关闭本请求自己的作用域，
        // 不会影响并发请求，也不会留下进程级残留。
        closeTrustedWriteGate();
      }
    }));
}
