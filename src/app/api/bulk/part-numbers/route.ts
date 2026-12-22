import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import * as XLSX from "xlsx";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { normalizePartNumber } from "@/lib/part-number";
import { toSlug } from "@/lib/slug";
import { parseBatchJsonl, type BatchRow, type EvidenceRef } from "@/lib/s1-knowledge";
import { preview, authorize, apply } from "@/lib/s1-reliable-task";
import { resolveWebEvidence } from "@/lib/s1-web-publish";
import { withWebTrustedAdmin } from "@/lib/s1-web-admin";
import { runWithTrustedWriteGate } from "@/lib/s1-write-gate";
import { writeSecurityAudit } from "@/lib/security-audit";

export const dynamic = "force-dynamic";

const HEADERS = [
  "row_id", "source_class", "source_id", "source_version", "raw_number", "raw_name",
  "raw_brand", "raw_model", "brand_ref", "model_ref", "evidence_keys", "source_page",
  "source_table", "source_row", "normalized_number",
];
const MAX_ROWS = 1000;
const DEFAULT_SOURCE_ID = "CFINAL-PN-20261212";
const DEFAULT_SOURCE_VERSION = "v1";

type SourceClass = "REAL_PENDING" | "REAL_EVIDENCED" | "SYNTHETIC_TEST";

type PreparedRow = {
  rowId: string;
  sourceClass: SourceClass;
  sourceId: string;
  sourceVersion: string;
  sourceKey: string;
  rawNumber: string;
  rawName: string;
  rawBrand: string | null;
  rawModel: string | null;
  sourcePage: string;
  sourceTable: string;
  sourceRow: string;
  declaredNormalized: string;
  normalized: string;
  evidenceKeys: string[];
  refs: EvidenceRef[];
  errors: string[];
  action: "S1_EVIDENCED" | "COLLECT_PENDING" | "SYNTHETIC_PREVIEW_ONLY" | "ERROR";
};

function sha256Text(s: string) { return crypto.createHash("sha256").update(s).digest("hex"); }
function str(v: unknown): string { return String(v ?? "").trim(); }

async function adminIdentity() {
  const s = await auth();
  if (!s?.user) return null;
  const email = String((s.user as any).email || "").toLowerCase();
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true, role: true, status: true } });
  if (!user || user.role !== "ADMIN" || user.status !== "ACTIVE") return null;
  return { userId: user.id, email: user.email };
}

function splitKeys(value: unknown): string[] {
  return str(value).split(/[|,;]/).map((x) => x.trim()).filter(Boolean);
}

function planDigestOf(token: string, rows: PreparedRow[]): string {
  return sha256Text(JSON.stringify({
    token,
    rows: rows.map((r) => [
      r.rowId, r.sourceClass, r.sourceId, r.sourceVersion, r.rawNumber,
      r.normalized, r.evidenceKeys, r.action,
    ]),
  }));
}

async function prepareRows(rows: Record<string, unknown>[], fd: FormData): Promise<PreparedRow[]> {
  const allowSynthetic = str(fd.get("allowSyntheticTest")) === "YES";
  const formSourceId = str(fd.get("sourceId"));
  const formSourceVersion = str(fd.get("sourceVersion"));
  const seen = new Set<string>();

  const prepared: PreparedRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const rawNumber = str(r.raw_number);
    const sourceId = str(r.source_id) || formSourceId || DEFAULT_SOURCE_ID;
    const sourceVersion = str(r.source_version) || formSourceVersion || DEFAULT_SOURCE_VERSION;
    const rowId = str(r.row_id) || `${sourceId}:${sourceVersion}:${i + 1}`;
    const declared = str(r.source_class).toUpperCase();
    const evidenceKeys = splitKeys(r.evidence_keys);
    const errors: string[] = [];

    let sourceClass: SourceClass;
    if (declared === "SYNTHETIC_TEST") {
      if (!allowSynthetic) errors.push("合成测试资料必须显式携带 allowSyntheticTest=YES，生产入口不得默认使用 SYNTHETIC");
      sourceClass = "SYNTHETIC_TEST";
    } else if (declared === "REAL_EVIDENCED" || (evidenceKeys.length > 0 && declared !== "REAL_PENDING")) {
      sourceClass = "REAL_EVIDENCED";
    } else {
      sourceClass = "REAL_PENDING";
    }

    if (!rawNumber) errors.push("缺少 raw_number");
    if (!sourceId || !sourceVersion) errors.push("缺少稳定来源身份或来源版本");
    if (seen.has(`${sourceId}|${sourceVersion}|${rowId}`)) errors.push("批内来源声明重复");
    seen.add(`${sourceId}|${sourceVersion}|${rowId}`);

    let refs: EvidenceRef[] = [];
    if (sourceClass === "REAL_EVIDENCED") {
      if (!evidenceKeys.length) errors.push("REAL_EVIDENCED 必须提供冻结证据键");
      else {
        try {
          refs = resolveWebEvidence(evidenceKeys).refs;
        } catch {
          errors.push("证据键未在冻结授权表中注册或授权范围不符");
        }
      }
      if (!str(r.brand_ref || r.raw_brand)) errors.push("REAL_EVIDENCED 必须提供 brand_ref");
    }
    if (sourceClass === "SYNTHETIC_TEST" && evidenceKeys.length > 0) {
      errors.push("合成测试资料不得复用真实冻结证据键");
    }

    const action = errors.length
      ? "ERROR"
      : sourceClass === "REAL_EVIDENCED"
        ? "S1_EVIDENCED"
        : sourceClass === "SYNTHETIC_TEST"
          ? "SYNTHETIC_PREVIEW_ONLY"
          : "COLLECT_PENDING";

    prepared.push({
      rowId,
      sourceClass,
      sourceId,
      sourceVersion,
      sourceKey: `${sourceId}@${sourceVersion}:${rowId}`,
      rawNumber,
      rawName: str(r.raw_name) || `待核验件号 ${rawNumber}`,
      rawBrand: str(r.brand_ref || r.raw_brand) || null,
      rawModel: str(r.model_ref || r.raw_model) || null,
      // CLOSE-01：保留真实资料页码/表格/行号，不接受固定测试标识替代。
      sourcePage: str(r.source_page),
      sourceTable: str(r.source_table),
      sourceRow: str(r.source_row) || String(i + 1),
      // CLOSE-01/02：规范化值一律由服务端规则重算，绝不直接信任 Excel 提供的 normalized_number，
      // 防止错误规范化值进入匹配/去重/投影。Excel 值仅保留作对照提示，不参与计算。
      declaredNormalized: str(r.normalized_number),
      normalized: normalizePartNumber(rawNumber),
      evidenceKeys,
      refs,
      errors,
      action,
    });
  }
  return prepared;
}

function buildS1Batch(rows: PreparedRow[], sourceId: string, sourceVersion: string, classification: "REAL_HISTORICAL" | "SYNTHETIC") {
  const selected = rows.filter((r) => r.action === "S1_EVIDENCED" || r.action === "SYNTHETIC_PREVIEW_ONLY");
  if (!selected.length) return null;
  const isReal = classification === "REAL_HISTORICAL";
  const s1Rows = selected.map((r) => ({
    type: "row" as const,
    row_id: r.rowId,
    // CLOSE-01：使用真实资料的页码/表格/行号；缺失时用 Excel 行号+来源声明，拒绝固定测试标识。
    source_locator: {
      page: r.sourcePage || `来源 ${r.sourceId}@${r.sourceVersion}`,
      table: r.sourceTable || "批量件号导入",
      row: r.sourceRow || r.rowId,
    },
    raw_number: r.rawNumber,
    raw_name: r.rawName,
    raw_brand: r.rawBrand,
    raw_model: r.rawModel,
    brand_ref: r.rawBrand,
    model_ref: r.rawModel,
    normalized_number: r.normalized,
    name_cn: r.rawName,
    verification: {
      scope: isReal ? "S1_REAL" : "S1_SYNTHETIC",
      fact_types: ["PN_IDENTITY", "NAME"],
      ...(isReal ? {
        real_meta: {
          category: "其他",
          oemStatus: "AFTERMARKET",
          numberOwnerType: "UNCONFIRMED",
          verificationStatus: "UNVERIFIED",
          publishStatus: "HOLD",
          modelEvidence: r.rawModel ? "EXPLICIT" : "NOT_EXPLICIT",
          confidence: "MEDIUM",
          evidenceSummary: "C-FINAL 批量真实资料：以冻结证据身份/版本/哈希/范围为限，不自动取得 VERIFIED。",
          sourceFiles: JSON.stringify([isReal ? "CFINAL-REAL-EVIDENCED" : "CFINAL-SYNTHETIC-TEST", ...r.evidenceKeys]),
        },
      } : {}),
    },
    evidence: r.refs,
  })) as BatchRow[];
  const text = `${JSON.stringify({
    type: "batch",
    contract_version: "S1.1",
    source_id: sourceId,
    source_version: sourceVersion,
    content_sha256: sha256Text(JSON.stringify(s1Rows)),
    classification,
    source_kind: isReal ? "REAL" : "SYNTHETIC",
    actor: "kpy-s1-test-admin",
    scope: isReal ? "S1_REAL" : "S1_SYNTHETIC",
    intent: "IMPORT",
    policy_version: "S1-01-POLICY-1.0",
    row_count: s1Rows.length,
  })}\n${s1Rows.map((x) => JSON.stringify(x)).join("\n")}`;
  return { text, parsed: parseBatchJsonl(text), rows: s1Rows };
}

export async function GET() {
  const identity = await adminIdentity();
  if (!identity) return NextResponse.json({ error: "需要管理员登录" }, { status: 401 });
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    HEADERS,
    ["PN-0001", "REAL_PENDING", DEFAULT_SOURCE_ID, DEFAULT_SOURCE_VERSION, "CF-PN-0001", "待核验件号示例", "比塞洛斯", "FBL-10", "比塞洛斯", "FBL-10", "", "C-FINAL", "批量件号", "2", "CFPN0001"],
    ["PN-0002", "REAL_EVIDENCED", DEFAULT_SOURCE_ID, DEFAULT_SOURCE_VERSION, "501056", "磨损指示器针", "比塞洛斯", "FBL-10", "比塞洛斯", "FBL-10", "REAL-501056-DBT-CODE@1", "C-FINAL", "批量件号", "3", "501056"],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, "件号导入模板");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  return new NextResponse(buf, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="R04-CFINAL-part-number-template.xlsx"',
    },
  });
}

export async function POST(req: Request) {
  const identity = await adminIdentity();
  if (!identity) return NextResponse.json({ error: "需要管理员登录" }, { status: 401 });
  const fd = await req.formData();
  const mode = String(fd.get("mode") || "preview");
  const file = fd.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "缺少 Excel 文件" }, { status: 400 });
  const wb = XLSX.read(Buffer.from(await file.arrayBuffer()), { type: "buffer" });
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: "" });
  if (!rawRows.length) return NextResponse.json({ error: "Excel 无有效数据行" }, { status: 400 });
  if (rawRows.length > MAX_ROWS) return NextResponse.json({ error: `单次最多 ${MAX_ROWS} 条，收到 ${rawRows.length} 条；请分批上传` }, { status: 400 });

  const prepared = await prepareRows(rawRows, fd);
  if (prepared.some((r) => r.action === "S1_EVIDENCED") && prepared.some((r) => r.action === "SYNTHETIC_PREVIEW_ONLY")) {
    return NextResponse.json({ error: "同一批次不得混用真实证据资料与合成测试资料" }, { status: 400 });
  }
  const sourceIdentities = new Set(prepared.map((r) => `${r.sourceId}@${r.sourceVersion}`));
  if (sourceIdentities.size !== 1) {
    return NextResponse.json({ error: "同一批次只能包含一组稳定 source_id/source_version；不得用随机来源身份绕过 S1 去重" }, { status: 400 });
  }
  const summary = {
    input: rawRows.length,
    realEvidenced: prepared.filter((r) => r.action === "S1_EVIDENCED").length,
    realPending: prepared.filter((r) => r.action === "COLLECT_PENDING").length,
    syntheticPreviewOnly: prepared.filter((r) => r.action === "SYNTHETIC_PREVIEW_ONLY").length,
    error: prepared.filter((r) => r.action === "ERROR").length,
  };

  if (mode === "preview") {
    const token = `PNCF-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const planDigest = planDigestOf(token, prepared);
    const batchSourceId = prepared[0]?.sourceId || DEFAULT_SOURCE_ID;
    const batchSourceVersion = prepared[0]?.sourceVersion || DEFAULT_SOURCE_VERSION;
    const syntheticBatch = prepared.some((r) => r.action === "SYNTHETIC_PREVIEW_ONLY");
    const s1Batch = buildS1Batch(
      prepared,
      batchSourceId,
      batchSourceVersion,
      syntheticBatch ? "SYNTHETIC" : "REAL_HISTORICAL"
    );
    let s1Preview: any = null;
    if (s1Batch && !s1Batch.parsed.fatal.length) {
      s1Preview = await withWebTrustedAdmin(identity, () =>
        runWithTrustedWriteGate(() => preview({
          batch: s1Batch.parsed, inputDir: "", opId: `CFINAL-PN-P-${token}`,
        }))
      );
    }
    await prisma.bulkImportBatch.create({
      data: {
        token, kind: "PART_NUMBER", actorId: identity.userId,
        summary: { ...summary, planDigest, s1TaskId: s1Preview?.taskId ?? null } as never,
        payload: {
          planDigest,
          rows: prepared,
          s1Text: s1Batch?.text ?? null,
          s1TaskId: s1Preview?.taskId ?? null,
          s1PlanDigest: s1Preview?.planDigest ?? null,
          sourceId: batchSourceId,
          sourceVersion: batchSourceVersion,
        } as never,
        status: "PREVIEWED",
      },
    });
    return NextResponse.json({
      mode, token, planDigest, status: "PREVIEWED", summary,
      s1: s1Preview ? { status: s1Preview.status, taskId: s1Preview.taskId, planDigest: s1Preview.planDigest, counts: s1Preview.counts } : null,
      rows: prepared.map((r) => ({ rowId: r.rowId, sourceClass: r.sourceClass, action: r.action, errors: r.errors })),
    });
  }

  if (mode === "confirm") {
    const token = str(fd.get("token"));
    const planDigest = str(fd.get("planDigest"));
    const batch = await prisma.bulkImportBatch.findUnique({ where: { token } });
    if (!batch || batch.kind !== "PART_NUMBER" || batch.actorId !== identity.userId) {
      return NextResponse.json({ error: "预览批次不存在" }, { status: 404 });
    }
    if (!/^[0-9a-f]{64}$/.test(planDigest) || planDigest !== (batch.summary as any)?.planDigest) {
      return NextResponse.json({ error: "计划摘要不匹配，禁止执行" }, { status: 409 });
    }
    if (!["PREVIEWED", "FAILED", "PARTIAL"].includes(batch.status)) {
      return NextResponse.json({ error: "批次已成功执行或正在执行，禁止重复提交", batchStatus: batch.status }, { status: 409 });
    }
    const preflightRows: PreparedRow[] = (batch.payload as any)?.rows || [];
    if (preflightRows.some((r) => r.action === "SYNTHETIC_PREVIEW_ONLY")) {
      return NextResponse.json({ error: "合成测试资料仅支持预览，不得执行业务落库" }, { status: 400 });
    }
    const claim = await prisma.bulkImportBatch.updateMany({
      where: { id: batch.id, status: { in: ["PREVIEWED", "FAILED", "PARTIAL"] } },
      data: { status: "EXECUTING", confirmedAt: new Date() },
    });
    if (claim.count !== 1) return NextResponse.json({ error: "批次状态已变化，请刷新后重试" }, { status: 409 });

    const payload = batch.payload as any;
    // CLOSE-03：批次幂等——已成功执行过的批次不得重复落库（除非 recover 显式核对）。
    const recover = str(fd.get("recover")) === "YES";
    const priorReceipt = (batch.summary as any)?.receipt;
    if (priorReceipt?.collect?.ids?.length && !recover) {
      return NextResponse.json({ error: "批次已成功执行，禁止重复提交", batchStatus: batch.status, receipt: priorReceipt }, { status: 409 });
    }
    if (recover && batch.status !== "EXECUTING") {
      return NextResponse.json({ error: "批次未处于可恢复的执行中状态", batchStatus: batch.status }, { status: 409 });
    }
    const rows: PreparedRow[] = payload.rows;
    const receipt: Record<string, unknown> = { phase: "MANUAL_CONFIRMED", token, planDigest };
    let s1Result: any = null;
    let collect = { created: 0, unchanged: 0, conflict: 0, failed: 0, ids: [] as number[] };

    try {
      // 复核实际业务对象、归属与版本：旧计划不得在新证据或新归属下执行。
      for (const r of rows) {
        if (r.action === "ERROR") continue;
        const clash = await prisma.partNumber.findFirst({
          where: { OR: [
            { number: { equals: r.rawNumber, mode: "insensitive" } },
            { normalizedPartNumber: { equals: r.normalized, mode: "insensitive" } },
          ] },
          select: { id: true, sourceFiles: true, number: true },
        });
        if (clash && r.action === "COLLECT_PENDING" && !String(clash.sourceFiles || "").includes(r.sourceKey)) {
          r.errors.push(`号已存在但来源声明不同（#${clash.id}），不得覆盖`);
          r.action = "ERROR";
        }
      }

      const collectRows = rows.filter((r) => r.action === "COLLECT_PENDING");
      if (collectRows.length) {
        collect = await prisma.$transaction(async (tx) => {
          let created = 0, unchanged = 0, conflict = 0, failed = 0;
          const ids: number[] = [];
          for (const r of collectRows) {
            const existing = await tx.partNumber.findFirst({
              where: { OR: [
                { number: { equals: r.rawNumber, mode: "insensitive" } },
                { normalizedPartNumber: { equals: r.normalized, mode: "insensitive" } },
              ] },
              select: { id: true, sourceFiles: true },
            });
            if (existing) {
              if (String(existing.sourceFiles || "").includes(r.sourceKey)) { unchanged += 1; continue; }
              conflict += 1; continue;
            }
            let brandId: number | null = null;
            if (r.rawBrand) {
              const brand = await tx.brand.findFirst({ where: { name: r.rawBrand }, select: { id: true } });
              brandId = brand?.id ?? null;
            }
            let slug = toSlug(r.normalized || r.rawNumber) || `pn-${sha256Text(r.rawNumber).slice(0, 10)}`;
            if (await tx.partNumber.findUnique({ where: { slug }, select: { id: true } })) {
              slug = `${slug}-${sha256Text(r.sourceKey).slice(0, 8)}`;
            }
            const pn = await tx.partNumber.create({
              data: {
                number: r.rawNumber, slug, name: r.rawName, normalizedPartNumber: r.normalized,
                category: "其他", brandId,
                verificationStatus: "UNVERIFIED", publishStatus: "HOLD", numberOwnerType: "UNCONFIRMED",
                oemStatus: "AFTERMARKET", modelEvidence: "NOT_EXPLICIT", confidence: "LOW",
                evidenceSummary: "资料不足，仅作 D01 待核验收录；未关联 S1 事实，不取得公开可信资格。",
                sourceFiles: JSON.stringify([`CFINAL-REAL-PENDING:${r.sourceKey}`]),
              },
              select: { id: true },
            });
            await tx.partNumberAuditLog.create({
              data: {
                partNumberId: pn.id, action: "BULK_COLLECT_PENDING",
                oldVerification: null, newVerification: "UNVERIFIED",
                oldPublishStatus: null, newPublishStatus: "HOLD",
                reason: `C-FINAL 批量待核验收录，来源声明 ${r.sourceKey}`,
                changedById: identity.userId,
              },
            });
            await writeSecurityAudit({
              actorUserId: identity.userId,
              action: "BULK_PART_NUMBER_COLLECTED",
              targetType: "PART_NUMBER",
              targetId: pn.id,
              summary: "批量件号待核验收录",
              metadata: { token, sourceKey: r.sourceKey, sourceClass: r.sourceClass },
            }, tx);
            ids.push(pn.id); created += 1;
          }
          return { created, unchanged, conflict, failed, ids };
        }, { maxWait: 20000, timeout: 180000 });
      }

      const s1Rows = rows.filter((r) => r.action === "S1_EVIDENCED");
      // CLOSE-01(7)：存在待处理 S1 证据行但缺少预览/批准/执行依据时，禁止回执为执行成功。
      if (s1Rows.length && (!payload.s1Text || !payload.s1TaskId || !payload.s1PlanDigest)) {
        throw new Error("S1_PREVIEW_MISSING");
      }
      if (s1Rows.length) {
        const exact = parseBatchJsonl(payload.s1Text);
        if (exact.fatal.length) throw new Error("S1_APPLY_FAILED");
        s1Result = await withWebTrustedAdmin(identity, () =>
          runWithTrustedWriteGate(async () => {
            const task = await prisma.s1Task.findUnique({ where: { id: payload.s1TaskId } });
            if (!task) throw new Error("S1_PREVIEW_MISSING");
            if (task.status === "PREVIEWED") {
              const a = await authorize(payload.s1TaskId, payload.s1PlanDigest);
              if (a.status !== "AUTHORIZED") throw new Error("S1_AUTHORIZE_FAILED");
            } else if (!["AUTHORIZED", "CONSUMED"].includes(task.status)) {
              throw new Error("S1_PREVIEW_STALE");
            }
            const opId = `CFINAL-PN-A-${sha256Text(`${payload.sourceId}|${payload.sourceVersion}|${planDigest}`).slice(0, 24)}`;
            const applied = await apply({ batch: exact, opId, previewTaskId: payload.s1TaskId });
            if (!applied || !["COMPLETED", "PARTIAL"].includes(applied.status)) throw new Error("S1_APPLY_FAILED");
            return applied;
          })
        );
      }

      const hasFailure = rows.some((r) => r.action === "ERROR") || collect.failed > 0 || collect.conflict > 0 ||
        (s1Result && !["COMPLETED", "PARTIAL"].includes(s1Result.status)) || (s1Result?.rows || []).some((x: any) => ["FAILED", "CONFLICT", "REVIEW_REQUIRED", "ROW_INVALID"].includes(x.result));
      const finalStatus = hasFailure ? "PARTIAL" : "EXECUTED";
      receipt.phase = finalStatus === "EXECUTED" ? "EXECUTION_SUCCESS" : "EXECUTION_PARTIAL";
      // CLOSE-01(4)：管理员实际确认内容必须包含执行所依据的件号/名称/品牌/型号/证据/来源定位。
      receipt.confirmedBasis = rows
        .filter((r) => r.action === "S1_EVIDENCED" || r.action === "COLLECT_PENDING")
        .map((r) => ({
          rowId: r.rowId,
          number: r.rawNumber,
          name: r.rawName,
          brand: r.rawBrand,
          model: r.rawModel,
          evidenceKeys: r.evidenceKeys,
          source: { id: r.sourceId, version: r.sourceVersion, page: r.sourcePage, table: r.sourceTable, row: r.sourceRow },
        }));
      await prisma.bulkImportBatch.update({
        where: { id: batch.id },
        data: { status: finalStatus, summary: { ...(batch.summary as any), receipt, collect, s1: s1Result ? { status: s1Result.status, conflict: s1Result.conflict } : null } as never },
      });
      return NextResponse.json({ mode, token, status: finalStatus, receipt, summary, collect, s1: s1Result, rows: rows.map((r) => ({ rowId: r.rowId, action: r.action, errors: r.errors })) });
    } catch (e: any) {
      // CLOSE-03：不向用户返回包含内部路径或敏感信息的原始异常。
      const ALLOW = new Set(["S1_PREVIEW_MISSING", "S1_AUTHORIZE_FAILED", "S1_PREVIEW_STALE", "S1_APPLY_FAILED"]);
      const raw = String(e?.message || "");
      const error = ALLOW.has(raw) ? raw : "件号批次执行未成功，请核对证据与来源后重试";
      await prisma.bulkImportBatch.update({
        where: { id: batch.id },
        data: { status: "FAILED", summary: { ...(batch.summary as any), receipt: { phase: "EXECUTION_FAILED", error } } as never },
      });
      return NextResponse.json({ mode, token, status: "FAILED", receipt: { phase: "EXECUTION_FAILED", error } }, { status: 500 });
    }
  }

  return NextResponse.json({ error: "未知模式" }, { status: 400 });
}
