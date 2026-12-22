import { prisma } from "../src/lib/prisma";
import {
  createCrossReferenceApplication,
  createFitmentApplication,
  reviewCrossReferenceApplication,
  reviewFitmentApplication,
  resubmitFitmentApplication,
} from "../src/lib/relation-applications";

const SUPPLIER_A = 9101;
const SUPPLIER_B = 9102;
const USER_A = 9102;
const USER_B = 9103;
const ADMIN = 9101;

const results: Record<string, unknown> = {};
function ok(name: string, value: unknown) {
  results[name] = { passed: true, value };
  console.log(`PASS ${name}: ${JSON.stringify(value)}`);
}
function fail(name: string, error: unknown): never {
  results[name] = { passed: false, error: error instanceof Error ? error.message : String(error) };
  console.log(`FAIL ${name}: ${results[name]}`);
  throw error;
}

async function main() {
  await prisma.$connect();
  const baseFitment = {
    partNumberId: 9101,
    equipmentModelId: 9101,
    evidenceStatus: "EXPLICIT" as const,
    evidenceSummary: "测试手册第 3 页明确列出 TEST-PN-A 适配 TEST-EQ-01。",
    sourceReference: "测试手册 2026 版第 3 页",
    evidenceFiles: [{ url: `/uploads/relation-evidence/supplier-${SUPPLIER_A}/evidence-a.pdf`, name: "evidence-a.pdf", size: 1024, type: "application/pdf" }],
    applicableConditions: "仅适用于批次 A；需同时更换密封件。",
  };

  // 1. Supplier A submit
  let appA: { id: number; revisionNumber: number } | null = null;
  try {
    appA = await createFitmentApplication(SUPPLIER_A, USER_A, baseFitment);
    if (appA.revisionNumber !== 1) throw new Error("first submission should be revision 1");
    ok("fitment_supplier_a_submit", appA);
  } catch (e) { fail("fitment_supplier_a_submit", e); }

  // 2. Same supplier duplicate active should be blocked
  try {
    await createFitmentApplication(SUPPLIER_A, USER_A, baseFitment);
    fail("fitment_same_supplier_active_duplicate", new Error("duplicate was accepted"));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!message.includes("待审核") && !message.includes("重复")) fail("fitment_same_supplier_active_duplicate", e);
    ok("fitment_same_supplier_active_duplicate", { rejected: true, message });
  }

  // 3. Different supplier same relation should be allowed
  let appB: { id: number; revisionNumber: number } | null = null;
  try {
    appB = await createFitmentApplication(SUPPLIER_B, USER_B, {
      ...baseFitment,
      evidenceFiles: [{ url: `/uploads/relation-evidence/supplier-${SUPPLIER_B}/evidence-b.pdf`, name: "evidence-b.pdf", size: 2048, type: "application/pdf" }],
      applicableConditions: "仅适用于批次 B。",
    });
    if (!appB || appB.revisionNumber !== 1) throw new Error("supplier B should be independent revision 1");
    ok("fitment_cross_supplier_duplicate_allowed", { appA: appA?.id, appB: appB.id });
  } catch (e) { fail("fitment_cross_supplier_duplicate_allowed", e); }

  // 4. Approve A
  let canonicalId: number | null = null;
  try {
    const review = await reviewFitmentApplication(appA!.id, ADMIN, {
      action: "APPROVED",
      reason: "已核对测试手册；件号与设备型号一致。",
      evidenceStatus: "EXPLICIT",
      applicableConditions: "仅适用于批次 A；需同时更换密封件。",
    });
    if (!review.canonicalFitmentId) throw new Error("no canonical id");
    canonicalId = review.canonicalFitmentId;
    const canonical = await prisma.partNumberEquipment.findUnique({ where: { id: canonicalId } });
    if (!canonical || canonical.verificationStatus !== "VERIFIED") throw new Error("canonical not verified");
    const approved = await prisma.partNumberFitmentApplication.findUnique({ where: { id: appA!.id } });
    if (!approved || approved.status !== "APPROVED" || !approved.applicableConditions) throw new Error("application approval/conditions missing");
    const history = Array.isArray(approved.reviewHistory) ? approved.reviewHistory : [];
    if (history.length < 2) throw new Error("review history missing");
    ok("fitment_approve_atomic_and_conditions_saved", { canonicalId, appStatus: approved.status, conditions: approved.applicableConditions, historyEvents: history.length });
  } catch (e) { fail("fitment_approve_atomic_and_conditions_saved", e); }

  // 5. Approved app must not block revision
  let revision: { id: number; revisionNumber: number } | null = null;
  try {
    revision = await createFitmentApplication(SUPPLIER_A, USER_A, {
      ...baseFitment,
      evidenceSummary: "补充：测试手册 2026 修订版第 4 页与现场核对均支持该适配。",
      sourceReference: "测试手册 2026 修订版第 4 页",
      applicableConditions: "仅适用于批次 A 与 A2；需同时更换密封件和紧固件。",
    });
    if (revision.revisionNumber !== 2) throw new Error(`expected revision 2, got ${revision.revisionNumber}`);
    const row = await prisma.partNumberFitmentApplication.findUnique({ where: { id: revision.id } });
    if (!row || row.supersedesApplicationId !== appA!.id) throw new Error("revision supersedes link missing");
    ok("fitment_approved_revision_allowed", { revision, supersedes: row.supersedesApplicationId });
  } catch (e) { fail("fitment_approved_revision_allowed", e); }

  // 6. Approve revision, canonical same relation, conditions updated
  try {
    const review = await reviewFitmentApplication(revision!.id, ADMIN, {
      action: "APPROVED",
      reason: "已核对修订版手册与现场记录。",
      evidenceStatus: "EXPLICIT",
      applicableConditions: "仅适用于批次 A 与 A2；需同时更换密封件和紧固件。",
    });
    if (review.canonicalFitmentId !== canonicalId) throw new Error("revision should bind same canonical relation");
    const approved = await prisma.partNumberFitmentApplication.findUnique({ where: { id: revision!.id } });
    if (!approved || approved.status !== "APPROVED") throw new Error("revision not approved");
    ok("fitment_revision_approve_same_canonical", { canonicalId, conditions: approved.applicableConditions });
  } catch (e) { fail("fitment_revision_approve_same_canonical", e); }

  // 7. Conditional cross-ref submit and approve
  let xrefAppId: number | null = null;
  try {
    const app = await createCrossReferenceApplication(SUPPLIER_A, USER_A, {
      sourcePartNumberId: 9101,
      targetPartNumberId: 9102,
      relationType: "CROSS_REFERENCE",
      confidence: "HIGH",
      evidenceSummary: "测试对照表第 2 行显示 TEST-PN-A 与 TEST-PN-B 尺寸一致，但安装方向相反。",
      sourceReference: "测试对照表 2026 版第 2 行",
      evidenceFiles: [{ url: `/uploads/relation-evidence/supplier-${SUPPLIER_A}/xref-a.pdf`, name: "xref-a.pdf", size: 4096, type: "application/pdf" }],
      applicableConditions: "仅当安装方向反转并使用加强密封圈时可替代。",
      requestedInterchangeability: "CONDITIONAL",
    });
    xrefAppId = app.id;
    const review = await reviewCrossReferenceApplication(app.id, ADMIN, {
      action: "APPROVED",
      reason: "已核对测试对照表尺寸和安装方向。",
      confidence: "HIGH",
      interchangeability: "CONDITIONAL",
      applicableConditions: "仅当安装方向反转并使用加强密封圈时可替代。",
    });
    if (!review.canonicalCrossReferenceId) throw new Error("no canonical crossref id");
    const canonical = await prisma.partNumberCrossReference.findUnique({ where: { id: review.canonicalCrossReferenceId } });
    if (!canonical || canonical.verificationStatus !== "VERIFIED" || canonical.interchangeability !== "CONDITIONAL") throw new Error("canonical crossref wrong");
    const approved = await prisma.partNumberCrossReferenceApplication.findUnique({ where: { id: app.id } });
    if (!approved || approved.status !== "APPROVED" || !approved.applicableConditions) throw new Error("xref conditions missing");
    ok("crossref_conditional_approve_and_conditions_saved", { canonicalId: review.canonicalCrossReferenceId, level: canonical.interchangeability, conditions: approved.applicableConditions });
  } catch (e) { fail("crossref_conditional_approve_and_conditions_saved", e); }

  // 8. NEEDS_INFO -> resubmit -> approve
  let needsInfoId: number | null = null;
  try {
    const app = await createFitmentApplication(SUPPLIER_A, USER_A, {
      ...baseFitment,
      partNumberId: 9103,
      evidenceSummary: "初步资料显示 TEST-PN-C 可能适配 TEST-EQ-01，但缺少安装尺寸。",
      sourceReference: "供应商初步说明 2026-11-20",
      applicableConditions: null,
    });
    needsInfoId = app.id;
    await reviewFitmentApplication(app.id, ADMIN, {
      action: "NEEDS_INFO",
      reason: "请补充安装尺寸图和批次适用范围。",
    });
    await resubmitFitmentApplication(app.id, SUPPLIER_A, USER_A, {
      ...baseFitment,
      partNumberId: 9103,
      evidenceSummary: "补充安装尺寸图：轴径 40mm，安装孔距 120mm，测试设备接口一致。",
      sourceReference: "安装尺寸图 2026-11-21",
      applicableConditions: "仅适用于轴径 40mm 的批次。",
    });
    await reviewFitmentApplication(app.id, ADMIN, {
      action: "APPROVED",
      reason: "补充尺寸图后核对通过。",
      evidenceStatus: "EXPLICIT",
      applicableConditions: "仅适用于轴径 40mm 的批次。",
    });
    const row = await prisma.partNumberFitmentApplication.findUnique({ where: { id: app.id } });
    if (!row || row.status !== "APPROVED" || row.resubmissionCount !== 1) throw new Error("resubmit flow incomplete");
    ok("fitment_needs_info_resubmit_approve", { id: app.id, resubmissionCount: row.resubmissionCount });
  } catch (e) { fail("fitment_needs_info_resubmit_approve", e); }

  // 9. Transaction rollback: force audit insert failure after canonical write path
  try {
    const app = await createFitmentApplication(SUPPLIER_A, USER_A, {
      ...baseFitment,
      partNumberId: 9102,
      equipmentModelId: 9101,
      evidenceSummary: "用于验证事务回滚的测试申请，证据摘要长度足够。",
      sourceReference: "事务回滚测试",
      applicableConditions: "回滚测试条件",
    });
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION kpy_test_fail_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW."reason" LIKE '%ROLLBACK_FAILPOINT%' THEN
          RAISE EXCEPTION 'forced audit failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kpy_test_fail_audit_trigger ON "PartNumberAuditLog";`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER kpy_test_fail_audit_trigger BEFORE INSERT ON "PartNumberAuditLog" FOR EACH ROW EXECUTE FUNCTION kpy_test_fail_audit();`);
    let rejected = false;
    try {
      await reviewFitmentApplication(app.id, ADMIN, {
        action: "APPROVED",
        reason: "ROLLBACK_FAILPOINT 强制失败",
        evidenceStatus: "EXPLICIT",
        applicableConditions: "回滚测试条件",
      });
    } catch {
      rejected = true;
    }
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kpy_test_fail_audit_trigger ON "PartNumberAuditLog";`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS kpy_test_fail_audit();`);
    if (!rejected) throw new Error("forced failure did not reject");
    const row = await prisma.partNumberFitmentApplication.findUnique({ where: { id: app.id } });
    if (!row || row.status !== "PENDING" || row.canonicalFitmentId) throw new Error("application was not rolled back");
    const canonical = await prisma.partNumberEquipment.findUnique({ where: { partNumberId_equipmentModelId: { partNumberId: 9102, equipmentModelId: 9101 } } });
    if (canonical) throw new Error("canonical relation was created despite rollback");
    ok("transaction_rollback_verified", { applicationId: app.id, status: row.status, canonical: null });
  } catch (e) { fail("transaction_rollback_verified", e); }

  // 10. Read-back summary
  const summary = {
    fitmentApplications: await prisma.partNumberFitmentApplication.count(),
    crossReferenceApplications: await prisma.partNumberCrossReferenceApplication.count(),
    verifiedFitments: await prisma.partNumberEquipment.count({ where: { verificationStatus: "VERIFIED" } }),
    verifiedCrossReferences: await prisma.partNumberCrossReference.count({ where: { verificationStatus: "VERIFIED" } }),
    approvedFitmentConditions: await prisma.partNumberFitmentApplication.count({ where: { status: "APPROVED", applicableConditions: { not: null } } }),
    approvedCrossReferenceConditions: await prisma.partNumberCrossReferenceApplication.count({ where: { status: "APPROVED", applicableConditions: { not: null } } }),
  };
  ok("read_back_summary", summary);
  console.log("RESULT_JSON=" + JSON.stringify(results));
}

main()
  .catch((error) => {
    console.error("TEST_SUITE_FAILED", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
