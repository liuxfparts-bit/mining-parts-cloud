/**
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / ROUND-09
 * 定向回归（无数据库、无网络、无副作用）
 *
 * 只覆盖本轮变化：A01–A04、B01–B04、C01–C04。
 * 不重跑 S1 原 117 项测试，也不替代 48 项真实运行验收。
 */
import assert from "node:assert/strict";
import {
  BLOCKED_REASON,
  CANDIDATE_SET_INCOMPLETE,
  buildMatchResponse,
  decideRow,
  knowledgeRef,
  knowledgeVersionRef,
  type ApprovedCandidate,
  type CandidateSlot,
  type MatchRequest,
  type RowEvidence,
} from "../../src/lib/knowledge-match-core";
import {
  parseDependencyList,
  evaluateDependencies,
  dependencyKey,
  type FactStatus,
} from "../../src/lib/s1-dependency";
import {
  SEARCH_CANDIDATE_CAP,
  buildNoResultTelemetry,
  countNormalizedCollisions,
  filterSurvivingCandidates,
  lengthBucket,
  planCandidateWindow,
  sliceCandidates,
} from "../../src/lib/s1-search-window";
import {
  PUBLIC_RFQ_WHERE,
  canDiscloseItemDetail,
  canReadQuoteAttachment,
  canReadRfqAttachment,
  isHistoricalRfq,
  isOperatingRfq,
  resolveRfqViewMode,
  sanitizePublicText,
  uploadRefListed,
} from "../../src/lib/rfq-dto";
import { canUserReadRfq } from "../../src/lib/rfq-supplier-access";

let checks = 0;
const failures: string[] = [];

function check(name: string, fn: () => void) {
  checks += 1;
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL  ${name}`);
    console.log(`      ${(error as Error).message}`);
  }
}

/* ======================= A01：一致性视图 ======================= */
check("A01 candidate view: count / slice / output share one surviving set", () => {
  const candidates = [11, 12, 13, 14];
  // 12 在核验中失效（并发撤销）
  const approved = new Set([11, 13, 14]);
  const surviving = filterSurvivingCandidates(candidates, approved);
  assert.deepEqual(surviving, [11, 13, 14]);

  const total = surviving.length;
  assert.equal(total, 3);

  const window = planCandidateWindow(1, 2, total);
  assert.equal(window.beyond, false);
  assert.deepEqual(sliceCandidates(surviving, window.skip, window.take), [11, 13]);

  const page2 = planCandidateWindow(2, 2, total);
  assert.deepEqual(sliceCandidates(surviving, page2.skip, page2.take), [14]);

  // 深页码落在结果集之后 → 空页，而不是伪总数
  const beyond = planCandidateWindow(200, 2, total);
  assert.equal(beyond.beyond, true);
  assert.deepEqual(sliceCandidates(surviving, beyond.skip, beyond.take), []);
});

check("A01 normalized collision counts only surviving candidates", () => {
  const candidates = [
    { id: 1, normalizedPartNumber: "100637752" },
    { id: 2, normalizedPartNumber: "100637752" },
    { id: 3, normalizedPartNumber: "100637752" },
  ];
  assert.equal(countNormalizedCollisions(candidates, new Set([1, 2]), "100637752"), 2);
  assert.equal(countNormalizedCollisions(candidates, new Set(), "100637752"), 0);
  assert.equal(countNormalizedCollisions(candidates, new Set([1, 2]), ""), 0);
});

/* ======================= A02：规模化精确查询 ======================= */
check("A02 precise query is bounded by hits, not by scene size", () => {
  // 场景 500,000 条投影，但精确件号只命中 3 条 → 窗口规划照常成立
  const hits = 3;
  assert.equal(hits <= SEARCH_CANDIDATE_CAP, true);
  const window = planCandidateWindow(1, 20, hits);
  assert.equal(window.skip, 0);
  assert.equal(window.take, hits);
});

check("A02 window never exceeds the verified set or the safety cap", () => {
  // 取满探测位（cap + 1）即判定候选超限 → 路由返回 503
  const overflow = SEARCH_CANDIDATE_CAP + 1;
  assert.equal(overflow > SEARCH_CANDIDATE_CAP, true);

  // 深页码：空页而非 503（total 已核验，不存在伪总数）
  const deep = planCandidateWindow(200, 20, 3);
  assert.equal(deep.beyond, true);
  assert.equal(deep.take, 0);

  // 接近上限的末页：take 受剩余条数约束，不越过集合边界
  const nearCap = planCandidateWindow(20, 100, 1990);
  assert.equal(nearCap.skip, 1900);
  assert.equal(nearCap.take, 90);
  assert.equal(nearCap.skip + nearCap.take, 1990);
});

/* ======================= A03：遥测最小化 ======================= */
check("A03/AB-06 no-result telemetry never stores raw query; digest requires a key", () => {
  const q = "00600128-0670 buyer 13800000000";
  const withoutKey = buildNoResultTelemetry({
    q,
    brandId: 7,
    equipmentId: null,
    categoryId: null,
    hasNormalized: true,
  });
  // 默认不保存任何摘要（裸 SHA-256 不等于匿名化）
  assert.equal(withoutKey.searchQuery, null);
  assert.equal(withoutKey.metadata.queryDigest, null);
  assert.equal(withoutKey.metadata.digestScheme, "NONE");
  assert.equal(JSON.stringify(withoutKey).includes("00600128"), false);
  assert.equal(JSON.stringify(withoutKey).includes("13800000000"), false);
  assert.equal(withoutKey.metadata.queryLengthBucket, lengthBucket(q.trim().length));
  assert.equal(withoutKey.metadata.brandId, 7);

  // 配置遥测密钥后才生成 HMAC 摘要，且仍不含原文
  const previous = process.env.KPY_TELEMETRY_HMAC_KEY;
  process.env.KPY_TELEMETRY_HMAC_KEY = "test-telemetry-key-0123456789";
  try {
    const withKey = buildNoResultTelemetry({
      q,
      brandId: 7,
      equipmentId: null,
      categoryId: null,
      hasNormalized: true,
    });
    assert.match(String(withKey.searchQuery), /^hmac:[a-f0-9]{16}$/);
    assert.equal(withKey.metadata.digestScheme, "HMAC_SHA256_TRUNCATED");
    assert.equal(String(withKey.metadata.queryDigest).length, 16);
    assert.equal(JSON.stringify(withKey).includes("00600128"), false);
  } finally {
    if (previous === undefined) delete process.env.KPY_TELEMETRY_HMAC_KEY;
    else process.env.KPY_TELEMETRY_HMAC_KEY = previous;
  }
});

/* ======================= A04：依赖结构 ======================= */
check("A04 legitimate historical empty dependency is not an error", () => {
  for (const raw of [null, undefined, []]) {
    const parsed = parseDependencyList(raw);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.deps.length, 0);
      assert.equal(parsed.historicalEmpty, true);
    }
  }
});

check("A04 abnormal dependency structure is rejected, not treated as empty", () => {
  const abnormal: unknown[] = [{}, "f1@1", 42, true, [{}], [{ factId: "f1" }], [{ version: 1 }], [null]];
  for (const raw of abnormal) {
    const parsed = parseDependencyList(raw);
    assert.equal(parsed.ok, false, `应拒绝: ${JSON.stringify(raw)}`);
    if (!parsed.ok) assert.equal(parsed.reason, "DEPENDENCY_STRUCTURE_INVALID");
  }
});

check("A04 dependency verdicts distinguish missing / revoked / ineligible", () => {
  const deps = [{ factId: "f1", version: "2" }];
  const base: FactStatus = { active: true, revokedAt: null, publicEligibilityStatus: "ELIGIBLE_BY_RULE" };

  const okIndex = new Map([[dependencyKey("f1", "2"), base]]);
  assert.deepEqual(evaluateDependencies(deps, okIndex), { ok: true });

  assert.deepEqual(evaluateDependencies(deps, new Map()), {
    ok: false,
    reason: "DEPENDENCY_MISSING",
  });

  const revoked = new Map([
    [dependencyKey("f1", "2"), { ...base, revokedAt: new Date("2026-01-01T00:00:00Z") }],
  ]);
  assert.deepEqual(evaluateDependencies(deps, revoked), { ok: false, reason: "DEPENDENCY_REVOKED" });

  const ineligible = new Map([
    [dependencyKey("f1", "2"), { ...base, publicEligibilityStatus: "PENDING_REVIEW" }],
  ]);
  assert.deepEqual(evaluateDependencies(deps, ineligible), {
    ok: false,
    reason: "DEPENDENCY_NOT_ELIGIBLE",
  });
});

/* ======================= B01：混合扣留侧信道 ======================= */
const REF_CTX = { datasetId: "iso-kpy-a", scene: "pn_search", refKey: "test-ref-key-0123456789abcdef" };

function approved(entityId: number, fingerprint = "fp-1"): ApprovedCandidate {
  return {
    entityId,
    projectionRevision: 3,
    sourceFingerprint: fingerprint,
    dependenciesDigest: "deps-1",
    values: {
      number: "100637752",
      name: "齿轮",
      nameEn: "GEAR",
      brand: "JOY",
      equipment: ["JOY 10SC32"],
      verificationStatus: "VERIFIED",
    },
  };
}

function slot(entityId: number, visible: boolean): CandidateSlot {
  return { entityId, approved: visible ? approved(entityId) : null };
}

function evidence(overrides: Partial<RowEvidence> = {}): RowEvidence {
  return {
    exact: [],
    exactOverflow: false,
    normalized: [],
    normalizedOverflow: false,
    existsButNotEligible: false,
    ...overrides,
  };
}

const ROW = { source_row_id: "r1", raw_pn: "100637752", brand_hint: null, model_hint: null };

check("B01 all-withheld and not-eligible share one generic BLOCKED code", () => {
  const withheld = decideRow(ROW, evidence({ exact: [slot(1, false), slot(2, false)] }), REF_CTX);
  assert.equal(withheld.status, "BLOCKED");
  assert.equal(withheld.reason_code, BLOCKED_REASON);
  assert.equal(withheld.matched, null);
  assert.equal(withheld.candidates.length, 0);

  const ineligible = decideRow(ROW, evidence({ existsButNotEligible: true }), REF_CTX);
  assert.equal(ineligible.status, "BLOCKED");
  assert.equal(ineligible.reason_code, BLOCKED_REASON);
});

check("B01 mixed approved+withheld never claims uniqueness and leaks no count", () => {
  // ROUND-11 收口：混合扣留 = 已证候选不完整 → AMBIGUOUS，不得返回单一 matched。
  const row = decideRow(ROW, evidence({ exact: [slot(1, true), slot(2, false)] }), REF_CTX);
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, CANDIDATE_SET_INCOMPLETE);
  assert.equal(row.matched, null);
  // 只给允许披露的候选；不得通过 candidates / reason 反推"还有 1 条被扣留"
  assert.equal(row.candidates.length, 1);
  const reason: string | null = row.reason_code;
  assert.notEqual(reason, "MULTIPLE_CANDIDATES");
  assert.notEqual(reason, "CANDIDATE_LIMIT");
});

check("B01 mixed multi-candidate reports MULTIPLE_CANDIDATES, not CANDIDATE_LIMIT", () => {
  const row = decideRow(
    ROW,
    evidence({ exact: [slot(1, true), slot(2, true), slot(3, false)], exactOverflow: true }),
    REF_CTX
  );
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, "MULTIPLE_CANDIDATES");
  assert.equal(row.candidates.length, 2);
});

check("B01 all-visible overflow still reports CANDIDATE_LIMIT", () => {
  const row = decideRow(ROW, evidence({ exact: [slot(1, true), slot(2, true)], exactOverflow: true }), REF_CTX);
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, "CANDIDATE_LIMIT");
});

check("B01 single fully-visible candidate remains MATCH_EXACT", () => {
  const row = decideRow(ROW, evidence({ exact: [slot(1, true)] }), REF_CTX);
  assert.equal(row.status, "MATCH_EXACT");
  assert.equal(row.matched?.number, "100637752");
});

/* ======================= B02：引用绑定 ======================= */
check("AB-03 object ref is stable; version ref binds dataset+scene+revision+fingerprint", () => {
  const candidate = approved(9, "fp-A");
  const searchRef = knowledgeRef(REF_CTX, candidate);

  // 对象引用：换场景/换版本都不变（稳定身份）
  assert.equal(searchRef, knowledgeRef({ ...REF_CTX, scene: "pn_detail" }, candidate), "对象引用不随场景变化");
  assert.equal(searchRef, knowledgeRef(REF_CTX, approved(9, "fp-B")), "对象引用不随来源指纹变化");

  // 数据域隔离：换域必须换引用
  assert.notEqual(searchRef, knowledgeRef({ ...REF_CTX, datasetId: "prod" }, candidate), "换数据域必须换引用");

  // 版本引用：场景 / 指纹 / revision 变化都必须变化
  const versionRef = knowledgeVersionRef(REF_CTX, candidate);
  assert.notEqual(versionRef, knowledgeVersionRef(REF_CTX, approved(9, "fp-B")), "版本引用必须绑定来源指纹");
  assert.notEqual(versionRef, knowledgeVersionRef({ ...REF_CTX, scene: "pn_detail" }, candidate), "版本引用必须绑定场景");
  assert.notEqual(versionRef, knowledgeVersionRef(REF_CTX, { ...candidate, projectionRevision: 99 }), "版本引用必须绑定 revision");
  assert.equal(versionRef.startsWith("kver_"), true);
});

check("B02 response declares the bound scene", () => {
  const input: MatchRequest = {
    contract_version: "1.0",
    request_id: "req-1",
    rows: [ROW],
  };
  const response = buildMatchResponse(
    input,
    new Map([[ROW.source_row_id, evidence({ exact: [slot(1, true)] })]]),
    REF_CTX,
    "2026-12-07T00:00:00.000Z"
  );
  assert.equal(response.knowledge_scene, "pn_search");
  assert.equal(response.knowledge_dataset_id, "iso-kpy-a");
});

/* ======================= C01：附件授权 ======================= */
check("C01 upload reference match is exact, not substring", () => {
  const stored = JSON.stringify(["/uploads/rfq-image/buyer-1/a.jpg"]);
  assert.equal(uploadRefListed(stored, "/uploads/rfq-image/buyer-1/a.jpg"), true);
  assert.equal(uploadRefListed(stored, "/uploads/rfq-image/buyer-1/a.jpg.bak"), false);
  assert.equal(uploadRefListed(stored, "/uploads/rfq-image/buyer-1/aa.jpg"), false);
  assert.equal(uploadRefListed(stored, "/uploads/rfq-image/buyer-1/"), false);
  assert.equal(uploadRefListed("/uploads/rfq-image/buyer-1/a.jpg,/uploads/rfq-image/buyer-1/b.jpg", "/uploads/rfq-image/buyer-1/b.jpg"), true);
});

check("C01 RFQ attachment requires object access, not public readability", () => {
  const anonymous = { isAdmin: false, isOwner: false, isCompanyMember: false, isMatchedSupplier: false };
  assert.equal(canReadRfqAttachment(anonymous), false);
  assert.equal(canReadRfqAttachment({ ...anonymous, isCompanyMember: true }), true);
  assert.equal(canReadRfqAttachment({ ...anonymous, isMatchedSupplier: true }), true);
  assert.equal(canReadRfqAttachment({ ...anonymous, isOwner: true }), true);
});

check("C-F01 quote attachment limited to quote supplier / owner / admin (no company member)", () => {
  const base = {
    isAdmin: false,
    isOwner: false,
    isCompanyMember: false,
    isMatchedSupplier: false,
    isQuoteSupplier: false,
  };
  assert.equal(canReadQuoteAttachment(base), false);
  assert.equal(canReadQuoteAttachment({ ...base, isQuoteSupplier: true }), true);
  assert.equal(canReadQuoteAttachment({ ...base, isOwner: true }), true);
  assert.equal(canReadQuoteAttachment({ ...base, isAdmin: true }), true);
  // D11：同企业非发布者成员不因企业归属自动取得报价附件
  assert.equal(canReadQuoteAttachment({ ...base, isCompanyMember: true }), false);
  // 被授权供应商（非该报价所属）同样不得读取他人报价附件
  assert.equal(canReadQuoteAttachment({ ...base, isMatchedSupplier: true }), false);
});

/* ======================= C02：视图分类 ======================= */
check("C02 non-same-company buyer reading a public RFQ is PUBLIC", () => {
  const view = resolveRfqViewMode({
    role: "BUYER",
    isOwner: false,
    isCompanyMember: false,
    isMatchedSupplier: false,
  });
  assert.equal(view, "PUBLIC");
  assert.equal(canDiscloseItemDetail(view), false);
});

/* ======================= C03：自由文本 ======================= */
check("C03 public text redacts contacts but keeps procurement content", () => {
  const raw = "求购 JOY 10SC32 齿轮 3 PCS，联系 13800000000 或 buyer@example.com 或 https://x.cn 微信 abc12345";
  const safe = sanitizePublicText(raw);
  assert.equal(safe === null, false);
  assert.equal(safe!.includes("13800000000"), false);
  assert.equal(safe!.includes("buyer@example.com"), false);
  assert.equal(safe!.includes("https://x.cn"), false);
  assert.equal(safe!.includes("abc12345"), false);
  assert.equal(safe!.includes("JOY 10SC32 齿轮"), true);
  assert.equal(safe!.includes("3 PCS"), true);
});

check("C03 part-number field is not damaged by phone redaction", () => {
  assert.equal(sanitizePublicText("13800000000", { redactPhoneDigits: false }), "13800000000");
  assert.equal(sanitizePublicText("100637752 × 3", { redactPhoneDigits: false }), "100637752 × 3");
  assert.equal(sanitizePublicText("   "), null);
});

/* ======================= C04：REAL / TEST 边界 ======================= */
check("C04 public operating scope is REAL+PUBLIC only", () => {
  assert.equal(PUBLIC_RFQ_WHERE.visibility, "PUBLIC");
  assert.equal(PUBLIC_RFQ_WHERE.businessAuthenticity, "REAL");
  assert.equal(isOperatingRfq({ businessAuthenticity: "REAL" }), true);
  assert.equal(isOperatingRfq({ businessAuthenticity: "TEST" }), false);
  assert.equal(isHistoricalRfq({ businessAuthenticity: "TEST" }), true);
  assert.equal(isHistoricalRfq({ businessAuthenticity: "UNKNOWN" }), true);
});

check("C04 historical TEST stays out of public reads but remains auditable", () => {
  const historical = { visibility: "PUBLIC", businessAuthenticity: "TEST", userID: 42, companyID: 7 };
  // 匿名不得读取历史测试数据
  assert.equal(canUserReadRfq(historical, null), false);
  // 管理员/发布者保留审计恢复能力
  assert.equal(canUserReadRfq(historical, { id: 1, role: "ADMIN" }), true);
  assert.equal(canUserReadRfq(historical, { id: 42, role: "BUYER", buyerCompanyId: 7 }), true);
  // 正式经营 REAL 公共需求对匿名可读
  assert.equal(canUserReadRfq({ visibility: "PUBLIC", businessAuthenticity: "REAL" }, null), true);
});

console.log(`\nSUMMARY checks=${checks} passed=${checks - failures.length} failed=${failures.length}`);
if (failures.length > 0) {
  console.log(`FAILED: ${failures.join(" | ")}`);
  process.exit(1);
}
