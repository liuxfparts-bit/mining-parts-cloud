/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-CORE-INTEGRATION
 * 核心纯逻辑（s1-task-invariants）与真实数据库/持久 JSON 之间的唯一适配层。
 *
 * 职责边界：
 *  - 只做「真实快照采集 / DTO 映射 / 严格列解析」，不实现第二套状态机或摘要算法；
 *  - 所有摘要一律调用 s1-task-invariants（canonicalHash 作为 Hash codec）；
 *  - 所有 DB 读取必须由调用方在规定的锁与事务内传入同一个 tx。
 */
import { prisma as _prisma } from "@/lib/prisma";
const prisma: any = _prisma;
import {
  canonicalHash, canonicalize, sha256Text,
  CONTRACT_JSON_SCHEMA_VERSION,
  parseContractJson, parseControlJson, parsePlanJson,
  type ContractJson, type ControlJson, type PlanJson, type Json, type JsonObject,
} from "@/lib/s1-canonical";
import * as inv from "@/lib/s1-task-invariants";
import { readEvidenceStatus, type EvidenceRegistration } from "@/lib/s1-evidence-registry";
import { lockTrustedUser, type Tx } from "@/lib/s1-locks";
import { factIntents, declarationKey, assertSourceDeclaration } from "./s1-fact-contract";
import type { BatchRow, BatchManifest, PrecheckRow } from "@/lib/s1-knowledge";

export const H = canonicalHash as unknown as inv.Hash;
export const ISSUER = "KPY-S1-SYNTHETIC";
export const EVIDENCE_SUBJECT = "S1_EVIDENCE_REGISTRY";
export const EVIDENCE_FACT = "EVIDENCE_STATUS";

/** 批准计划 payload：保留原批准计划全部字段与真实依赖快照，不含自身 hash。 */
export interface PlanPayload extends JsonObject {
  rowClass: string;
  reasonCode: string | null;
  targetIdentity: string | null;
  targetFieldsHash: string | null;
  targetFingerprint: string | null;
  evidenceVersionSet: string[];
  factVersionSet: string[];
  brandId: number | null;
  brandName: string | null;
  modelKeys: string[];
  scope: string;
  sourceId: string;
  sourceVersion: string;
  sourceLocatorHash: string;
  action: string;
  expectedResult: string;
  dependencies: Json;
  evidenceStates: Json;
  factPlan: Json;
  declarationKey: string;
}

export function payloadOf(p: PlanJson): PlanPayload {
  return p.payload as unknown as PlanPayload;
}

export function groupKeysOfRows(rows: readonly { rowId: string; groupKey: inv.GroupKey }[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    const g = inv.groupKey(r.groupKey);
    if (!out.includes(g)) out.push(g);
  }
  return out;
}

export function rootRowsOf(rows: readonly BatchRow[]): inv.RowIdentity[] {
  return rows.map((r, i) => ({
    rowId: r.row_id,
    ordinal: i,
    groupKey: r.group_id ? { kind: "explicit" as const, id: r.group_id } : { kind: "single" as const, id: r.row_id },
    sourceRowHash: sha256Text(canonicalize(r as unknown as Json)),
  }));
}

/**
 * 真实证据状态（注册表精确读取；不存在返回 null，不构造 @1 幻影）。
 * CORE-INTEGRATION §2/§4：返回的 contentSha256 / locator / sourceVersion / 状态
 * 一律来自数据库回读值，不得用调用者传入的 hash 顶替真实值。
 */
export async function evidenceStateOf(
  evidenceId: string, version: number, contentSha256: string, tx: Tx = prisma
): Promise<inv.EvidenceState | null> {
  const cur = await readEvidenceStatus({ evidenceId, version, contentSha256 }, ISSUER, tx);
  if (!cur) return null;
  const reg = cur.value as EvidenceRegistration & {
    approvedByUserId?: number; changedAt?: string; contentSha256?: string; version?: number;
    scope?: { allowedSubjectTypes: string[]; allowedBrands: string[]; allowedModels: string[]; allowedFactTypes: string[]; allowedScopes: string[] };
  };
  if (!reg || !reg.scope) return null;
  const dbHash = String(reg.contentSha256 || "");
  const dbVersion = Number(reg.version || 0);
  return {
    issuer: String(reg.scope.issuer || ""),
    sourceId: String(reg.scope.sourceId || ""),
    evidenceId: String(reg.evidenceId || ""),
    sourceVersion: dbVersion,
    stateVersion: cur.version,
    // 真实值是数据库登记的内容 hash；调用者传入的 hash 只用于定位/比对，不进入状态对象。
    contentSha256: dbHash,
    locator: String(reg.locator || ""),
    status: cur.status === "VALID" ? "VALID" : "REVOKED",
    active: cur.active,
    approvedByUserId: Number(reg.approvedByUserId || 0),
    changedAt: String(reg.changedAt || new Date(0).toISOString()),
    scope: {
      subjectTypes: [...reg.scope.allowedSubjectTypes].sort(),
      brands: [...reg.scope.allowedBrands].sort(),
      models: [...reg.scope.allowedModels].sort(),
      factTypes: [...reg.scope.allowedFactTypes].sort(),
      scopes: [...reg.scope.allowedScopes].sort(),
    },
  };
}

/** 数据库真实 User 身份（锁内回读后的唯一授权输入）。 */
export function userStateOf(u: { id: number; email: string; role: string; status: string; sessionVersion: number }): inv.UserState {
  return {
    id: Number(u.id), email: String(u.email), role: String(u.role),
    status: String(u.status), sessionVersion: Number(u.sessionVersion),
  };
}

/** 可信配置主体（只提供身份键，不含任何授权结论）。 */
export function trustedIdentityOf(admin: { userId: number; email: string }): inv.TrustedIdentity {
  return { id: Number(admin.userId), email: String(admin.email) };
}

export interface RowDependencies {
  /** 真实依赖快照（目标/关系/品牌/型号/事实/证据必需字段；不含 updatedAt）。 */
  snapshot: Json;
  snapshotHash: string;
  payload: Omit<PlanPayload, "dependencies" | "evidenceStates"> & { dependencies: Json; evidenceStates: Json };
}

/**
 * 采集一行在批准时刻的真实依赖快照。
 * 字段集合以冻结 FIX-02 原 precheck/写入逻辑实际读取、匹配、写入的字段为准（不擅自缩窄）。
 */
export async function collectRowDependencies(
  row: BatchRow, pre: PrecheckRow, policyVersion: string, manifest: BatchManifest, tx: Tx = prisma
): Promise<RowDependencies> {
  const rawNumber = String(row.raw_number ?? "").trim();
  const brandId = pre.brandId;
  const brand = brandId !== null
    ? await tx.brand.findUnique({ where: { id: brandId }, select: { id: true, name: true, nameEn: true, slug: true, status: true } })
    : null;

  // 候选搜索域：实际 PN 号（大小写不敏感）+ 归一化 + 品牌（与原判定一致）。
  const candidates = rawNumber
    ? await tx.partNumber.findMany({
        where: {
          OR: [
            { number: { equals: rawNumber, mode: "insensitive" } },
            ...(pre.normalizedNumber ? [{ normalizedPartNumber: { equals: pre.normalizedNumber, mode: "insensitive" } }] : []),
          ],
        },
        select: {
          id: true, number: true, slug: true, name: true, nameEn: true, brandId: true,
          normalizedPartNumber: true, publishStatus: true, verificationStatus: true,
          oemStatus: true, numberOwnerType: true, sourceFiles: true, evidenceSummary: true,
          updatedAt: true,
          equipmentRelations: {
            select: {
              id: true, equipmentModelId: true, evidenceStatus: true, verificationStatus: true,
              equipmentModel: { select: { id: true, model: true, slug: true, status: true, brandId: true } },
            },
            orderBy: { id: "asc" },
          },
        },
        orderBy: { id: "asc" },
      })
    : [];

  const modelKeys = Array.from(new Set([(row.model_ref || row.raw_model || "").trim(), ...(row.relations || []).map((r) => r.model || "")].filter((m): m is string => !!m))).sort();
  const models = modelKeys.length
    ? await tx.equipment.findMany({
        where: { model: { in: modelKeys } },
        select: { id: true, model: true, name: true, status: true, brandId: true },
        orderBy: { model: "asc" },
      })
    : [];

  // 事实：仅按精确 subjectRef 读取实际 active 版本；无历史即空集合。
  const targetIds = candidates.map((c: any) => Number(c.id));
  const facts = targetIds.length
    ? await tx.s1FactVersion.findMany({
        where: { subjectType: "PART_NUMBER", subjectRef: { in: targetIds.map(String) } },
        select: { id:true, factId: true, version: true, active: true, factType: true, scope: true, evidenceRefs: true, valueJson: true, dependenciesJson: true, factVerificationStatus: true, publicEligibilityStatus: true, supersededByVersion: true, revokedReason: true },
        orderBy: [{ factId: "asc" }, { version: "asc" }],
      })
    : [];

  const evidenceStates: Json[] = [];
  for (const e of row.evidence || []) {
    const st = await evidenceStateOf(e.evidence_id, e.version, e.content_sha256, tx);
    evidenceStates.push(st ? (st as unknown as Json) : null);
  }

  const key=declarationKey(manifest.source_id,manifest.source_version,row.row_id);
  const declarations=await tx.s1FactVersion.findMany({where:{subjectType:"PART_NUMBER",dependenciesJson:{path:["declarationKey"],equals:key}},select:{subjectRef:true,factId:true,version:true,dependenciesJson:true},orderBy:[{factId:"asc"},{version:"asc"}]});
  const planned=pre.rowClass==="NEW"||pre.rowClass==="UNCHANGED"?factIntents(row,pre.normalizedNumber,brand?.name??null):[];
  const snapshot = {
    policyVersion, declarationKey:key, declarations, factPlan:planned,
    source: {
      rowId: row.row_id, groupId: row.group_id ?? null,
      sourceId: manifest.source_id, sourceVersion: manifest.source_version, contentSha256: manifest.content_sha256,
      sourceLocator: (row.source_locator || {}) as Json,
      sourceLocatorHash: sha256Text(canonicalize((row.source_locator || {}) as Json)),
      rawNumber, rawBrand: row.raw_brand ?? null, rawModel: row.raw_model ?? null,
      normalizedNumber: pre.normalizedNumber,
      relations: (row.relations || []) as unknown as Json,
      verification: (row.verification || {}) as Json,
      evidence: (row.evidence || []) as unknown as Json,
      rowContentSha256: sha256Text(canonicalize(row as unknown as Json)),
    },
    brand: brand ? { id: brand.id, name: brand.name, nameEn: brand.nameEn, slug: brand.slug, status: brand.status } : null,
    models: models.map((m: any) => ({ id: m.id, model: m.model, name: m.name, status: m.status, brandId: m.brandId })) as Json,
    target: {
      exists: candidates.length > 0,
      candidateCount: candidates.length,
      candidates: candidates.map((c: any) => ({
        id: c.id, number: c.number, slug: c.slug, name: c.name, nameEn: c.nameEn,
        brandId: c.brandId, normalizedPartNumber: c.normalizedPartNumber,
        publishStatus: c.publishStatus, verificationStatus: c.verificationStatus,
        oemStatus: c.oemStatus, numberOwnerType: c.numberOwnerType,
        sourceFiles: c.sourceFiles, evidenceSummary: c.evidenceSummary,
        relations: (c.equipmentRelations || []).map((r: any) => ({
          id: r.id, equipmentModelId: r.equipmentModelId,
          evidenceStatus: r.evidenceStatus, verificationStatus: r.verificationStatus,
          model: r.equipmentModel?.model, modelStatus: r.equipmentModel?.status,
        })),
      })) as Json,
    },
    facts: facts.map((f: any) => ({
      id:f.id, factId: f.factId, version: f.version, active: f.active, factType: f.factType,
      scope: f.scope, evidenceRefs: f.evidenceRefs, valueJson: f.valueJson, dependenciesJson: f.dependenciesJson,
      factVerificationStatus: f.factVerificationStatus, publicEligibilityStatus: f.publicEligibilityStatus, supersededByVersion: f.supersededByVersion, revokedReason: f.revokedReason,
    })) as Json,
    evidence: evidenceStates,
  } as unknown as Json;

  const snapshotHash = inv.dependencyHash(H, snapshot);
  const target = pre.targetId === null ? undefined : candidates.find((c: any) => c.id === pre.targetId);
  const factVersionSet = facts.map((f: any) => `${f.factId}@${f.version}:${f.active ? "active" : "inactive"}`).sort();

  return {
    snapshot,
    snapshotHash,
    payload: {
      rowClass: pre.rowClass,
      reasonCode: pre.reasonCode,
      targetIdentity: target ? `PN:${target.id}` : (pre.normalizedNumber ? `NUMBER:${pre.normalizedNumber}` : null),
      targetFieldsHash: target ? inv.dependencyHash(H, {
        id: target.id, number: target.number, slug: target.slug, name: target.name,
        nameEn: target.nameEn, brandId: target.brandId, normalized: target.normalizedPartNumber,
        publishStatus: target.publishStatus, verificationStatus: target.verificationStatus,
        oemStatus: target.oemStatus, numberOwnerType: target.numberOwnerType,
        relations: (target.equipmentRelations || []).map((r: any) => ({
          id: r.id, equipmentModelId: r.equipmentModelId,
          evidenceStatus: r.evidenceStatus, verificationStatus: r.verificationStatus,
        })),
      } as unknown as Json) : null,
      targetFingerprint: pre.targetFingerprint,
      evidenceVersionSet: (row.evidence || []).map((e) => `${e.evidence_id}@${e.version}:${e.content_sha256}`).sort(),
      factVersionSet,
      brandId: brand ? Number(brand.id) : null,
      brandName: brand ? String(brand.name) : null,
      modelKeys,
      scope: String(row.verification?.scope || "S1_SYNTHETIC"),
      sourceId: manifest.source_id,
      sourceVersion: manifest.source_version,
      sourceLocatorHash: sha256Text(canonicalize((row.source_locator || {}) as Json)),
      // R04 / TECH-04：存量件号补写事实必须在计划中如实表达为 ADOPT/APPLIED，
      // 不能预览成 VERIFY_UNCHANGED 后实际写入事实。
      action: (pre as any).reasonCode === "EXISTING_NUMBER_SAME_BRAND_NO_FACT"
        ? "ADOPT_EXISTING_TARGET"
        : pre.rowClass === "UNCHANGED" ? "VERIFY_UNCHANGED" : "CREATE",
      expectedResult: (pre as any).reasonCode === "EXISTING_NUMBER_SAME_BRAND_NO_FACT"
        ? "APPLIED"
        : pre.rowClass === "UNCHANGED" ? "UNCHANGED" : "APPLIED",
      dependencies: snapshot,
      evidenceStates: evidenceStates as Json,
      factPlan: planned as unknown as Json, declarationKey:key,
    },
  };
}

export async function planRowOf(
  row: BatchRow, pre: PrecheckRow, ordinal: number, policyVersion: string, manifest: BatchManifest, tx: Tx = prisma
): Promise<{ plan: PlanJson; rowIdentity: inv.RowIdentity }> {
  const deps = await collectRowDependencies(row, pre, policyVersion, manifest, tx);
  const rowIdentity: inv.RowIdentity = {
    rowId: row.row_id,
    ordinal,
    groupKey: row.group_id ? { kind: "explicit", id: row.group_id } : { kind: "single", id: row.row_id },
    sourceRowHash: sha256Text(canonicalize(row as unknown as Json)),
  };
  const plan: PlanJson = {
    schemaVersion: CONTRACT_JSON_SCHEMA_VERSION,
    rowId: rowIdentity.rowId,
    ordinal,
    groupKey: rowIdentity.groupKey,
    sourceRowHash: rowIdentity.sourceRowHash,
    snapshotHash: deps.snapshotHash,
    payload: deps.payload as unknown as JsonObject,
  };
  return { plan, rowIdentity };
}

/** DB Task -> 核心 Attempt（仅 APPLY；PREVIEW/历史 NULL 契约不纳入谱系）。 */
export function attemptOf(task: any, rows: readonly any[], contract: ContractJson): inv.Attempt {
  const receipts: inv.Receipt[] = rows.map((r) => ({
    rowId: String(r.rowId),
    result: String(r.result) as inv.Result,
    reasonCode: r.reasonCode ?? null,
    targetId: r.targetId ?? null,
  }));
  return {
    actorUserId: contract.planBinding.actorUserId,
    scope: contract.planBinding.scope,
    intent: contract.planBinding.intent,
    inputHash: contract.planBinding.inputHash,
    id: Number(task.id),
    rootId: Number(contract.rootTaskId ?? task.id),
    parentId: contract.parentAttemptId ?? null,
    kind: "APPLY",
    epoch: Number(contract.attemptEpoch ?? 0),
    status: task.status === "RUNNING" ? "RUNNING" : (task.status as inv.Terminal),
    selectedGroups: [...contract.planBinding.selectedGroups],
    receipts,
  };
}

export function controlOf(c: ControlJson): inv.RootControl {
  return {
    rootId: c.rootId, headAttemptId: c.headAttemptId, activeAttemptId: c.activeAttemptId,
    epoch: c.epoch, fenceState: c.fenceState, processId: c.processId, processToken: c.processToken,
  };
}

export function controlJsonOf(c: inv.RootControl, prior: ControlJson, extra?: Partial<ControlJson>): ControlJson {
  return {
    schemaVersion: CONTRACT_JSON_SCHEMA_VERSION,
    rootId: c.rootId, headAttemptId: c.headAttemptId, activeAttemptId: c.activeAttemptId,
    epoch: c.epoch, fenceState: c.fenceState, processId: c.processId, processToken: c.processToken,
    consumedPreviewIds: prior.consumedPreviewIds,
    terminalReason: prior.terminalReason,
    terminationEvidenceHash: prior.terminationEvidenceHash,
    lastHeartbeatAt: prior.lastHeartbeatAt,
    ...(extra || {}),
  };
}

export async function requireTrustedUser(tx: Tx, userId: number): Promise<{ id: number; role: string; status: string; sessionVersion: number }> {
  return lockTrustedUser(tx, userId);
}

export function readContract(row: any): ContractJson {
  return parseContractJson(row.contractJson);
}
export function readControl(row: any): ControlJson {
  return parseControlJson(row.controlJson);
}
export function readPlan(row: any): PlanJson {
  return parsePlanJson(row.planJson);
}
