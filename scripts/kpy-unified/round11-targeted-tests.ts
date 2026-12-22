/**
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / ROUND-11（最终审阅收口）
 * 定向回归（无数据库、无网络、无副作用）
 *
 * 只覆盖本轮三个确定性源码缺口：
 *  - AB-04 五态：混合扣留/多候选/唯一性不可证明 → AMBIGUOUS，不得返回单一 matched；
 *  - C-F02 正式经营门禁：供应商经营判定（纯函数部分）；
 *  - sitemap 公开资格：谓词合取（源码谓词，见 IMPL-11-STATIC-SCAN）。
 *
 * 不重跑 S1 原 117 项测试，也不替代 48 项真实运行验收。
 */
import assert from "node:assert/strict";
import {
  BLOCKED_REASON,
  CANDIDATE_SET_INCOMPLETE,
  buildMatchResponse,
  decideRow,
  type ApprovedCandidate,
  type CandidateSlot,
  type MatchRequest,
  type RowEvidence,
} from "../../src/lib/knowledge-match-core";
import { canBuyerOperateRfq, canSupplierOperateRfq } from "../../src/lib/rfq-operating";

const cases: { name: string; fn: () => void | Promise<void> }[] = [];

function check(name: string, fn: () => void | Promise<void>) {
  cases.push({ name, fn });
}

async function runAll() {
  let passed = 0;
  const failures: string[] = [];
  for (const item of cases) {
    try {
      await item.fn();
      passed += 1;
      console.log(`PASS  ${item.name}`);
    } catch (error) {
      failures.push(item.name);
      console.log(`FAIL  ${item.name}`);
      console.log(`      ${(error as Error).message}`);
    }
  }
  console.log(`\nSUMMARY checks=${cases.length} passed=${passed} failed=${failures.length}`);
  if (failures.length > 0) {
    console.log(`FAILED: ${failures.join(" | ")}`);
    process.exit(1);
  }
}

/* ========================================================================
 * 公共夹具
 * ====================================================================== */

const REF_CTX = { datasetId: "iso-kpy-a", scene: "pn_search", refKey: "round11-ref-key-0123456789abcdef" };

function approved(entityId: number): ApprovedCandidate {
  return {
    entityId,
    projectionRevision: 3,
    sourceFingerprint: "fp-1",
    dependenciesDigest: "deps-1",
    values: {
      number: `SYN-${entityId}`,
      name: `Part ${entityId}`,
      nameEn: null,
      brand: "JOY",
      equipment: ["10SC32"],
      verificationStatus: "VERIFIED",
    },
  };
}

function slot(entityId: number, visible = true): CandidateSlot {
  return { entityId, approved: visible ? approved(entityId) : null };
}

const ROW = { source_row_id: "row-01", raw_pn: "SYN-001", brand_hint: null, model_hint: null };

function evidence(over: Partial<RowEvidence> = {}): RowEvidence {
  return {
    exact: [],
    exactOverflow: false,
    normalized: [],
    normalizedOverflow: false,
    existsButNotEligible: false,
    ...over,
  };
}

/* ========================================================================
 * AB-04：五态语义（最终收口）
 * ====================================================================== */

check("AB-04 mixed withhold -> AMBIGUOUS, no single matched object", () => {
  const row = decideRow(ROW, evidence({ exact: [slot(1, true), slot(2, false)] }), REF_CTX);
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, CANDIDATE_SET_INCOMPLETE);
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 1);
  assert.equal(row.confirm_required, true);
});

check("AB-04 mixed withhold never uses count-revealing reason codes", () => {
  const row = decideRow(ROW, evidence({ exact: [slot(1, true), slot(2, false)] }), REF_CTX);
  assert.notEqual(row.reason_code, "MULTIPLE_CANDIDATES");
  assert.notEqual(row.reason_code, "CANDIDATE_LIMIT");
  // 原因码不携带扣留条数/身份/具体原因
  assert.equal(/[0-9]/.test(String(row.reason_code)), false);
  assert.equal(String(row.reason_code).includes("WITHHELD"), false);
  assert.equal(String(row.reason_code).includes("INELIGIBLE"), false);
});

check("AB-04 multiple visible + withheld -> AMBIGUOUS/MULTIPLE_CANDIDATES, never CANDIDATE_LIMIT", () => {
  const row = decideRow(
    ROW,
    evidence({ exact: [slot(1, true), slot(2, true), slot(3, false)], exactOverflow: true }),
    REF_CTX
  );
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, "MULTIPLE_CANDIDATES");
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 2);
});

check("AB-04 all withheld -> BLOCKED with generic code and no candidates", () => {
  const row = decideRow(ROW, evidence({ exact: [slot(1, false), slot(2, false)] }), REF_CTX);
  assert.equal(row.status, "BLOCKED");
  assert.equal(row.reason_code, BLOCKED_REASON);
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 0);
});

check("AB-04 clean single exact stays MATCH_EXACT (no regression)", () => {
  const row = decideRow(ROW, evidence({ exact: [slot(1, true)] }), REF_CTX);
  assert.equal(row.status, "MATCH_EXACT");
  assert.equal(row.matched?.number, "SYN-1");
  assert.equal(row.candidates.length, 0);
});

check("AB-04 clean normalized single stays MATCH_CANDIDATE (no regression)", () => {
  const row = decideRow(ROW, evidence({ normalized: [slot(7, true)] }), REF_CTX);
  assert.equal(row.status, "MATCH_CANDIDATE");
  assert.equal(row.reason_code, "NORMALIZED_CANDIDATE_NOT_CONFIRMED");
  assert.equal(row.matched?.number, "SYN-7");
});

check("AB-04 mixed normalized -> AMBIGUOUS, no single matched object", () => {
  const row = decideRow(ROW, evidence({ normalized: [slot(7, true), slot(8, false)] }), REF_CTX);
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, CANDIDATE_SET_INCOMPLETE);
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 1);
  assert.equal(row.match_method, "NORMALIZED_NUMBER");
});

check("AB-04 response never leaks withheld count, entity id or internal reason", () => {
  const input: MatchRequest = { contract_version: "1.0", request_id: "req-11", rows: [ROW] };
  const map = new Map<string, RowEvidence>([
    ["row-01", evidence({ exact: [slot(1, true), slot(2, false), slot(3, false)] })],
  ]);
  const response = buildMatchResponse(input, map, REF_CTX, "2026-12-07T00:00:00.000Z");
  const row = response.rows[0];
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 1);
  const serialized = JSON.stringify(response);
  assert.equal(serialized.includes("entityId"), false);
  assert.equal(serialized.includes("withheld"), false);
  assert.equal(serialized.includes("dependenciesDigest"), false);
  // 只出现 1 个候选引用：不能从引用数量反推被扣留条数
  assert.equal((serialized.match(/kref_/g) || []).length, 1);
  assert.equal((serialized.match(/kver_/g) || []).length, 1);
});

/* ========================================================================
 * C-F02：正式经营门禁（纯函数）
 * ====================================================================== */

check("C-F02 TEST/UNKNOWN never pass supplier operating gate, even when PUBLIC", () => {
  assert.equal(canSupplierOperateRfq({ visibility: "PUBLIC", businessAuthenticity: "TEST" }, 11), false);
  assert.equal(canSupplierOperateRfq({ visibility: "PUBLIC", businessAuthenticity: "UNKNOWN" }, 11), false);
  assert.equal(canSupplierOperateRfq({ visibility: "PUBLIC", businessAuthenticity: null }, 11), false);
});

check("C-F02 REAL keeps existing visibility semantics (no new prerequisite)", () => {
  assert.equal(canSupplierOperateRfq({ visibility: "PUBLIC", businessAuthenticity: "REAL" }, 11), true);
  assert.equal(
    canSupplierOperateRfq(
      { visibility: "MATCHED_SUPPLIERS", matchedSuppliers: "[11]", businessAuthenticity: "REAL" },
      11
    ),
    true
  );
  assert.equal(
    canSupplierOperateRfq(
      { visibility: "MATCHED_SUPPLIERS", matchedSuppliers: "[12]", businessAuthenticity: "REAL" },
      11
    ),
    false
  );
  assert.equal(canSupplierOperateRfq({ visibility: "PRIVATE", businessAuthenticity: "REAL" }, 11), false);
});

check("C-F02 buyer operating view rejects non-REAL records", () => {
  assert.equal(canBuyerOperateRfq({ userID: 5, businessAuthenticity: "TEST" }, { id: 5, buyerCompanyId: null }), false);
  assert.equal(canBuyerOperateRfq({ userID: 5, businessAuthenticity: "REAL" }, { id: 5, buyerCompanyId: null }), true);
});

/* ========================================================================
 * 汇总
 * ====================================================================== */

void runAll();
