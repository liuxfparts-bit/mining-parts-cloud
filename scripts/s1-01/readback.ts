/**
 * KPY-V2-S1-01 / T5 真实隔离库回读（只读角色 kpy_s1_ro）
 *
 * 目的：用数据库层强制只读身份回读真实行级结果，作为 A03-1 / A04-1 / A05-1 / A08-1 / A09-1 / A12-1 的证据，
 *      而不是用编译成功、页面展示或 PASS 计数代替。
 * 说明：连接串来自 S1_RO_URL 环境变量（无口令、仅回环）；本脚本不写业务表，只读。
 *
 * 用法：npx tsx scripts/s1-01/readback.ts --out <evidence/db-readback.json>
 */
import { writeFileSync } from "fs";
import { readFileSync } from "fs";
import { PrismaClient } from "@prisma/client";
import { PUBLIC_PN_WHERE, PUBLIC_FITMENT_WHERE } from "../../src/lib/part-number";
import { S1_SCENES, projectionRelationFilter } from "../../src/lib/s1-projection";

const arg = (name: string, fallback: string | null = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const RO_URL = process.env.S1_RO_URL || "postgresql://kpy_s1_ro@127.0.0.1:55510/kpy_s1_iso?schema=public";
const prisma = new PrismaClient({ datasources: { db: { url: RO_URL } } });
const OUT = arg("out", "db-readback.json")!;

async function main() {
  const report: Record<string, any> = { readbackRole: "kpy_s1_ro", at: new Date().toISOString(), urlShape: RO_URL.replace(/:\/\/[^@]*@/, "://<role>@") };

  /* 0) 运行身份与只读强制：证明当前连接不能写 */
  const identity = await prisma.$queryRawUnsafe<any[]>(
    `select current_user as role, current_database() as db, inet_server_port() as port, current_setting('transaction_read_only') as trx_ro`
  );
  report.identity = identity[0];
  let writeBlocked = false;
  let writeError = "";
  try {
    await prisma.$executeRawUnsafe(`create table s1_should_fail(id int)`);
  } catch (e: any) {
    writeBlocked = true;
    writeError = String(e?.message || e).split("\n")[0].slice(0, 200);
  }
  report.readOnlyEnforced = { writeBlocked, writeError };

  /* 1) 业务资格（G 规则，不改谓词）vs 公开安全集合 */
  const pnTotal = await prisma.partNumber.count();
  const businessEligible = await prisma.partNumber.count({ where: PUBLIC_PN_WHERE });
  const projected = await prisma.partNumber.count({ where: { ...PUBLIC_PN_WHERE, ...projectionRelationFilter("pn_search") } });
  const g2Unverified = await prisma.partNumber.count({
    where: { ...PUBLIC_PN_WHERE, verificationStatus: "UNVERIFIED" },
  });
  const g2UnverifiedProjected = await prisma.partNumber.count({
    where: { ...PUBLIC_PN_WHERE, verificationStatus: "UNVERIFIED", ...projectionRelationFilter("pn_search") },
  });
  const holdCount = await prisma.partNumber.count({ where: { publishStatus: "HOLD" } });
  const holdProjected = await prisma.partNumber.count({
    where: { publishStatus: "HOLD", ...projectionRelationFilter("pn_search") },
  });
  const rejectedCount = await prisma.partNumber.count({ where: { verificationStatus: "REJECTED" } });
  const rejectedProjected = await prisma.partNumber.count({
    where: { verificationStatus: "REJECTED", ...projectionRelationFilter("pn_search") },
  });
  const hiddenCount = await prisma.partNumber.count({ where: { publishStatus: "HIDDEN" } });
  const hiddenProjected = await prisma.partNumber.count({
    where: { publishStatus: "HIDDEN", ...projectionRelationFilter("pn_search") },
  });
  const fitmentActive = await prisma.partNumberEquipment.count({ where: PUBLIC_FITMENT_WHERE });
  const fitmentInactiveEq = await prisma.partNumberEquipment.count({
    where: { ...PUBLIC_FITMENT_WHERE, equipmentModel: { status: { not: "ACTIVE" } } },
  });

  report.predicates = {
    pnTotal, businessEligible, publicProjected: projected,
    withheldByProjection: businessEligible - projected,
    G2_READY_UNVERIFIED_business: g2Unverified,
    G2_READY_UNVERIFIED_projected: g2UnverifiedProjected,
    HOLD_business: holdCount, HOLD_projected: holdProjected,
    REJECTED_business: rejectedCount, REJECTED_projected: rejectedProjected,
    HIDDEN_business: hiddenCount, HIDDEN_projected: hiddenProjected,
    G5_fitment_active: fitmentActive, G5_fitment_inactive_equipment: fitmentInactiveEq,
  };

  /* 2) 逐场景有效投影 */
  const scenes: Record<string, number> = {};
  for (const s of S1_SCENES) {
    scenes[s] = await prisma.s1PublicProjection.count({ where: { scene: s, active: true } });
  }
  report.activeProjectionsByScene = scenes;
  report.projectionHistory = await prisma.s1PublicProjection.groupBy({
    by: ["scene", "active"], _count: { _all: true },
  });

  /* 3) 事实版本：当前有效版本、公共资格、失败原因 */
  const facts = await prisma.s1FactVersion.findMany({
    where: { subjectType: "PART_NUMBER" },
    select: { factId: true, version: true, subjectRef: true, factType: true, active: true, publicEligibilityStatus: true, revokedReason: true, supersededByVersion: true, dependenciesJson: true },
    orderBy: [{ subjectRef: "asc" }, { factId: "asc" }, { version: "asc" }],
  });
  report.factVersions = facts;

  /* 4) 任务与行级回执（幂等 / 依赖组 / 对账） */
  const tasks = await prisma.s1Task.findMany({
    include: { rows: true },
    orderBy: { id: "asc" },
  });
  report.tasks = tasks.map((t) => {
    const counts: Record<string, number> = {};
    for (const r of t.rows) counts[r.result] = (counts[r.result] || 0) + 1;
    return {
      id: t.id, operationId: t.operationId, actor: t.actor, intent: t.intent, mode: t.mode,
      status: t.status, policyVersion: t.policyVersion,
      rowCount: t.rows.length, resultCounts: counts,
      groupBlocked: t.rows.filter((r) => r.reasonCode === "GROUP_BLOCKED").map((r) => r.rowId),
      sampleRows: t.rows.slice(0, 4).map((r) => ({ rowId: r.rowId, result: r.result, reasonCode: r.reasonCode, targetId: r.targetId, groupId: r.groupId })),
    };
  });

  /* 5) 合成件号真实写入结果（逐行对应源行） */
  const pn = await prisma.partNumber.findMany({
    where: { number: { startsWith: "SYN" } },
    select: {
      id: true, number: true, name: true, slug: true, brandId: true, verificationStatus: true,
      publishStatus: true, oemStatus: true, normalizedPartNumber: true, evidenceSummary: true,
      sourceFiles: true, createdAt: true,
      equipmentRelations: { select: { id: true, equipmentModelId: true, evidenceStatus: true, verificationStatus: true, sourceReference: true } },
    },
    orderBy: { id: "asc" },
  });
  report.syntheticPartNumbers = pn;

  /* 6) 业务对象零新增（T4 不得创建 RFQ / Quote / 订单） */
  const rfq = await prisma.rFQ.count();
  const quote = await prisma.quote.count();
  const suppliers = await prisma.supplier.count();
  const products = await prisma.product.count();
  const users = await prisma.user.count();
  report.businessObjects = { rfq, quote, suppliers, products, users };

  /* 7) 匹配草稿回查：草稿中的 PN ID / 版本必须能在库中对应 */
  const draftPath = arg("draft");
  if (draftPath) {
    const draft = JSON.parse(readFileSync(draftPath, "utf8"));
    const refs: { rowId: string; partNumberId: number; number: string; existsInDb: boolean; factVersions: string[]; activeProjectionScenes: string[] }[] = [];
    for (const row of draft.rows || []) {
      const m = row.matched;
      if (!m) {
        refs.push({ rowId: row.source_row_id, partNumberId: -1, number: "", existsInDb: false, factVersions: [], activeProjectionScenes: [] });
        continue;
      }
      const exists = await prisma.partNumber.count({ where: { id: m.partNumberId } });
      const fv = await prisma.s1FactVersion.findMany({ where: { subjectRef: String(m.partNumberId), active: true }, select: { factId: true, version: true } });
      const ap = await prisma.s1PublicProjection.findMany({ where: { entityId: m.partNumberId, entityType: "PART_NUMBER", active: true }, select: { scene: true } });
      refs.push({
        rowId: row.source_row_id, partNumberId: m.partNumberId, number: m.number,
        existsInDb: exists === 1,
        factVersions: fv.map((f) => `${f.factId}@${f.version}`),
        activeProjectionScenes: ap.map((p) => p.scene),
      });
    }
    report.draftReadback = { draftVersion: draft.draftVersion, totals: draft.totals, externalCallAttempted: draft.externalCallAttempted, sideEffects: draft.sideEffects, refs };
  }

  writeFileSync(OUT, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({
    out: OUT,
    identity: report.identity,
    readOnlyEnforced: report.readOnlyEnforced,
    predicates: report.predicates,
    scenes,
    tasks: report.tasks.map((t: any) => `${t.id}:${t.operationId}:${t.status}:${JSON.stringify(t.resultCounts)}`),
    syntheticPn: pn.map((p) => `${p.id}:${p.number}:${p.equipmentRelations.length}rel`),
    businessObjects: report.businessObjects,
  }, null, 2));
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(JSON.stringify({ status: "FAILED", error: String(e?.message || e) }));
  await prisma.$disconnect();
  process.exit(1);
});

