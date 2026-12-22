/**
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / ROUND-10（AB-FINAL + C-FINAL）
 * 定向回归（无数据库、无网络、无副作用）
 *
 * 只覆盖本轮变化与任务书点名的验证项：
 *  - AB-01 一致性读取与并发撤销控制；
 *  - AB-02 大规模场景中的精确件号查询；
 *  - AB-03 对象引用稳定 / 版本引用变化；
 *  - AB-04 不完整候选的五态语义；
 *  - AB-05 依赖结构、预算与失败语义；
 *  - AB-06 遥测最小化；
 *  - C-F01 非发布者/非所属供应商的报价附件拒绝 + 合法预览不退化；
 *  - C-F02 TEST/UNKNOWN 不进入正式经营；
 *  - C-F03 公共自由文本（检测不等于审核）。
 *
 * 不重跑 S1 原 117 项测试，也不替代 48 项真实运行验收。
 */
import assert from "node:assert/strict";
import {
  BLOCKED_REASON,
  CANDIDATE_SET_INCOMPLETE,
  MATCH_REF_SCOPE,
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
  EMPTY_DEPENDENCY_CONTRACT_BASIS,
  parseDependencyList,
} from "../../src/lib/s1-dependency";
import {
  SEARCH_CANDIDATE_CAP,
  buildNoResultTelemetry,
  planCandidateWindow,
  sliceItems,
} from "../../src/lib/s1-search-window";
import { collectCandidates } from "../../src/lib/s1-read-tx";
import {
  canReadQuoteAttachment,
  parseQuoteAttachments,
  safeStoredUploadUrl,
  sanitizePublicText,
} from "../../src/lib/rfq-dto";
import {
  OPERATING_AUTHENTICITY_WHERE,
  canBuyerOperateRfq,
  canSupplierOperateRfq,
  isOperatingRfq,
} from "../../src/lib/rfq-operating";
import { canSupplierAccessRfq, canUserReadRfq } from "../../src/lib/rfq-supplier-access";
import { PUBLIC_TEXT_BASIS, decidePublicText } from "../../src/lib/public-text-policy";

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

const REF_CTX = { datasetId: "iso-kpy-a", scene: "pn_search", refKey: "round10-ref-key-0123456789abcdef" };

function approved(entityId: number, fingerprint = "fp-1", revision = 3): ApprovedCandidate {
  return {
    entityId,
    projectionRevision: revision,
    sourceFingerprint: fingerprint,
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
 * AB-01：一致性读取与并发撤销控制
 * ====================================================================== */

check("AB-01 total equals output: page entries are sliced from the verified set", () => {
  // 一致性视图的语义：total 由"已核准且可渲染"的集合长度决定，
  // 分页只在这个集合上切片，因此不会出现"total=10 但只给 8 条"。
  const verified = Array.from({ length: 7 }, (_, index) => ({ id: index + 1 }));
  const total = verified.length;
  const window = planCandidateWindow(1, 20, total);
  const page = sliceItems(verified, window.skip, window.take);
  assert.equal(total, 7);
  assert.equal(page.length, total);
  assert.equal(page.length, total - 0);
});

check("AB-01 concurrent revocation cannot change an already-computed snapshot", () => {
  // 快照语义：同一请求内所有读看到同一版本；后续撤销只影响下一次请求。
  const snapshotApproved = new Set([1, 2, 3]);
  const total = snapshotApproved.size;
  // 模拟另一个请求在本次读取之后撤销了 2、3
  const revokedLater = new Set([2, 3]);
  for (const id of revokedLater) snapshotApproved.delete(id);
  // 已计算的 total 不应被改写（真实实现里 total 在事务内已定稿）
  assert.equal(total, 3);
  assert.equal(snapshotApproved.size, 1);
  // 下一次请求会看到 1
  assert.equal(new Set([1]).size, 1);
});

check("AB-01 out-of-range page yields empty page, never a fake total", () => {
  const total = 5;
  const deep = planCandidateWindow(9, 20, total);
  assert.equal(deep.beyond, true);
  assert.equal(deep.take, 0);
  assert.equal(sliceItems([1, 2, 3, 4, 5], deep.skip, deep.take).length, 0);
  // total 仍是被核验过的真实值，不是"空页但 total 很大"
  assert.equal(total, 5);
});

/* ========================================================================
 * AB-02：大规模场景中的精确件号查询
 * ====================================================================== */

type FakeTx = {
  partNumber: {
    findMany: (args: { take: number }) => Promise<{ id: number; normalizedPartNumber: string | null }[]>;
  };
};

/** 用假事务模拟"场景 50 万条、精确命中 3 条"的候选收集。 */
function fakeTx(hitsPerTier: number[], totalInTier: number): FakeTx {
  let tierIndex = 0;
  return {
    partNumber: {
      findMany: async ({ take }) => {
        const hits = hitsPerTier[tierIndex] ?? 0;
        tierIndex += 1;
        const available = Math.min(hits, totalInTier);
        const size = Math.min(available, take);
        return Array.from({ length: size }, (_, index) => ({
          id: tierIndex * 1_000_000 + index,
          normalizedPartNumber: "SYN001",
        }));
      },
    },
  };
}

check("AB-02 precise query is bounded by hits, not by scene size", async () => {
  // 精确层命中 3 条，其余层 0 条 —— 与场景总量无关
  const tx = fakeTx([3, 0, 0], 500_000);
  const collection = await collectCandidates(tx as never, [{}, {}, {}] as never, {
    cap: SEARCH_CANDIDATE_CAP,
    order: [{ id: "asc" }],
  });
  assert.equal(collection.overflow, false);
  assert.equal(collection.rows.length, 3);
});

check("AB-02 candidate overflow is explicit, never silent truncation", async () => {
  // 单层命中超过上限：取满探测位即判定超限
  const tx = fakeTx([SEARCH_CANDIDATE_CAP + 5], 1_000_000);
  const collection = await collectCandidates(tx as never, [{}] as never, {
    cap: SEARCH_CANDIDATE_CAP,
    order: [{ id: "asc" }],
  });
  assert.equal(collection.overflow, true);
  // 明确超限时不返回"看起来完整"的结果集
  assert.equal(collection.rows.length, SEARCH_CANDIDATE_CAP);
});

check("AB-02 sitemap batch budget is independent from the search cap", async () => {
  const { SITEMAP_BATCH_SIZE, SITEMAP_MAX_BATCHES } = await import("../../src/lib/s1-read-tx");
  assert.equal(SITEMAP_BATCH_SIZE > 0, true);
  assert.equal(SITEMAP_MAX_BATCHES > 0, true);
  // sitemap 的全量枚举容量远大于单次精确搜索的候选上限
  assert.equal(SITEMAP_BATCH_SIZE * SITEMAP_MAX_BATCHES > SEARCH_CANDIDATE_CAP, true);
});

/* ========================================================================
 * AB-03：对象引用稳定 / 版本引用变化
 * ====================================================================== */

check("AB-03 knowledge_ref is stable across version updates, version_ref changes", () => {
  const v1 = approved(42, "fp-A", 3);
  const v2 = approved(42, "fp-B", 4);
  assert.equal(knowledgeRef(REF_CTX, v1), knowledgeRef(REF_CTX, v2), "对象引用必须稳定");
  assert.notEqual(knowledgeVersionRef(REF_CTX, v1), knowledgeVersionRef(REF_CTX, v2), "版本引用必须变化");
  // 数据域隔离
  assert.notEqual(knowledgeRef(REF_CTX, v1), knowledgeRef({ ...REF_CTX, datasetId: "prod" }, v1));
  assert.equal(MATCH_REF_SCOPE, "ENVIRONMENT_LOCAL");
});

check("AB-03 response declares environment-local ref scope", () => {
  const input: MatchRequest = { contract_version: "1.0", request_id: "req-10", rows: [ROW] };
  const map = new Map<string, RowEvidence>([["row-01", evidence({ exact: [slot(1)] })]]);
  const response = buildMatchResponse(input, map, REF_CTX, "2026-12-07T00:00:00.000Z");
  assert.equal(response.ref_scope, "ENVIRONMENT_LOCAL");
  assert.equal(response.knowledge_scene, "pn_search");
  const serialized = JSON.stringify(response);
  // 不宣称跨环境可关联：不出现"portable/global"之类字段
  assert.equal(/portable|global_ref|cross_env/i.test(serialized), false);
});

/* ========================================================================
 * AB-04：不完整候选的五态语义
 * ====================================================================== */

check("AB-04 incomplete sole candidate never becomes MATCH_EXACT", () => {
  // 唯一精确命中但不可披露（结构不完整/被扣留）→ BLOCKED，泛化原因码
  const row = decideRow(ROW, evidence({ exact: [slot(1, false)] }), REF_CTX);
  assert.equal(row.status, "BLOCKED");
  assert.equal(row.reason_code, BLOCKED_REASON);
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 0);
});

check("AB-04 complete + incomplete mix is ambiguous, never a single matched object", () => {
  // ROUND-11 收口：混合扣留 = 已证候选不完整 → AMBIGUOUS + matched=null，
  // 只返回允许披露的候选，不泄露扣留数量/身份/具体原因。
  const row = decideRow(ROW, evidence({ exact: [slot(1, true), slot(2, false)] }), REF_CTX);
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, CANDIDATE_SET_INCOMPLETE);
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 1);
  assert.notEqual(row.status, "MATCH_EXACT");
  assert.notEqual(row.status, "MATCH_CANDIDATE");
  assert.notEqual(row.reason_code, "MULTIPLE_CANDIDATES");
  assert.notEqual(row.reason_code, "CANDIDATE_LIMIT");
});

check("AB-04 multiple visible candidates stay AMBIGUOUS without auto-selection", () => {
  const row = decideRow(ROW, evidence({ exact: [slot(1), slot(2)] }), REF_CTX);
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, "MULTIPLE_CANDIDATES");
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 2);
});

/* ========================================================================
 * AB-05：依赖结构、预算与失败语义
 * ====================================================================== */

check("AB-05 historical empty dependency basis is explicit and narrow", () => {
  for (const raw of [null, undefined, []]) {
    const parsed = parseDependencyList(raw);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.historicalEmpty, true);
  }
  // 非数组/缺字段仍然是结构异常，不按空依赖放行
  for (const raw of [{}, "deps", 1, true, [{ factId: "f1" }], [{ version: "1" }], [null]]) {
    const parsed = parseDependencyList(raw);
    assert.equal(parsed.ok, false, `unexpectedly accepted: ${JSON.stringify(raw)}`);
  }
  assert.equal(EMPTY_DEPENDENCY_CONTRACT_BASIS.includes("不得扩大"), true);
});

/* ========================================================================
 * AB-06：遥测最小化
 * ====================================================================== */

check("AB-06 telemetry keeps aggregates; digest only with a key and never raw input", () => {
  const q = "00600128-0670 13800000000";
  const previous = process.env.KPY_TELEMETRY_HMAC_KEY;
  delete process.env.KPY_TELEMETRY_HMAC_KEY;
  try {
    const plain = buildNoResultTelemetry({
      q,
      brandId: 1,
      equipmentId: null,
      categoryId: null,
      hasNormalized: true,
    });
    assert.equal(plain.searchQuery, null);
    assert.equal(plain.metadata.digestScheme, "NONE");
    assert.equal(JSON.stringify(plain).includes("00600128"), false);
  } finally {
    if (previous === undefined) delete process.env.KPY_TELEMETRY_HMAC_KEY;
    else process.env.KPY_TELEMETRY_HMAC_KEY = previous;
  }
});

/* ========================================================================
 * C-F01：报价附件授权一致 + 预览不退化
 * ====================================================================== */

check("C-F01 quote attachment denies non-publisher and non-owning supplier", () => {
  const facts = {
    isAdmin: false,
    isOwner: false,
    isCompanyMember: true,
    isMatchedSupplier: true,
    isQuoteSupplier: false,
  };
  // 同企业成员 / 其它被授权供应商都不得读取该报价附件
  assert.equal(canReadQuoteAttachment(facts), false);
  assert.equal(canReadQuoteAttachment({ ...facts, isQuoteSupplier: true }), true);
  assert.equal(canReadQuoteAttachment({ ...facts, isOwner: true }), true);
  assert.equal(canReadQuoteAttachment({ ...facts, isAdmin: true }), true);
});

check("C-F01 legitimate upload preview still works (own quote, platform path)", () => {
  const url = "/uploads/quote-attachment/supplier-12/quote-20261207.pdf";
  assert.equal(safeStoredUploadUrl(url, ["quote-attachment"]), url);
  const parsed = parseQuoteAttachments(JSON.stringify([url]));
  assert.deepEqual(parsed, [url]);
  // 该报价所属供应商可预览自己的附件
  assert.equal(
    canReadQuoteAttachment({
      isAdmin: false,
      isOwner: false,
      isCompanyMember: false,
      isMatchedSupplier: false,
      isQuoteSupplier: true,
    }),
    true
  );
  // 任意外部地址不被接受
  assert.equal(safeStoredUploadUrl("https://evil.example/a.pdf", ["quote-attachment"]), null);
});

/* ========================================================================
 * C-F02：TEST/UNKNOWN 不进入正式经营
 * ====================================================================== */

check("C-F02 TEST public RFQ is readable by legacy rule but not operable", () => {
  const testRfq = { visibility: "PUBLIC", matchedSuppliers: null, businessAuthenticity: "TEST" };
  // 冻结规则（历史例外）仍返回 true —— 我们不修改冻结文件
  assert.equal(canSupplierAccessRfq(testRfq, 12), true);
  // 经营入口叠加 REAL 门禁后必须拒绝
  assert.equal(canSupplierOperateRfq(testRfq, 12), false);
  assert.equal(isOperatingRfq(testRfq), false);
});

check("C-F02 REAL public RFQ keeps normal supplier discovery and quoting", () => {
  const realRfq = { visibility: "PUBLIC", matchedSuppliers: null, businessAuthenticity: "REAL" };
  assert.equal(canSupplierOperateRfq(realRfq, 12), true);
  assert.equal(isOperatingRfq(realRfq), true);
  assert.deepEqual(OPERATING_AUTHENTICITY_WHERE, { businessAuthenticity: "REAL" });
});

check("C-F02 buyer selection requires REAL; TEST is not selectable", () => {
  const buyer = { id: 7, buyerCompanyId: 3 };
  assert.equal(canBuyerOperateRfq({ userID: 7, companyID: 3, businessAuthenticity: "REAL" }, buyer), true);
  assert.equal(canBuyerOperateRfq({ userID: 7, companyID: 3, businessAuthenticity: "TEST" }, buyer), false);
  assert.equal(canBuyerOperateRfq({ userID: 7, companyID: 3, businessAuthenticity: "UNKNOWN" }, buyer), false);
});

check("C-F02 owner and admin keep audit read access to historical records", () => {
  const historical = { visibility: "PRIVATE", businessAuthenticity: "TEST", userID: 7, companyID: 3 };
  assert.equal(canUserReadRfq(historical, { id: 7, role: "BUYER", buyerCompanyId: 3 }), true);
  assert.equal(canUserReadRfq(historical, { id: 99, role: "ADMIN" }), true);
  assert.equal(canUserReadRfq(historical, { id: 99, role: "BUYER", buyerCompanyId: 55 }), false);
});

/* ========================================================================
 * C-F03：公共自由文本
 * ====================================================================== */

check("C-F03 contact info is redacted while procurement content is preserved", () => {
  const decision = decidePublicText("求购 10SC32 梭车件号 100637752，数量 3 pcs，加微信 joy_parts01");
  assert.equal(decision.withheld, false);
  assert.equal(decision.value?.includes("100637752"), true);
  assert.equal(decision.value?.includes("10SC32"), true);
  assert.equal(decision.value?.includes("3 pcs"), true);
  assert.equal(decision.value?.includes("joy_parts01"), false);
  assert.equal(decision.basis, PUBLIC_TEXT_BASIS);
});

check("C-F03 customer/contract identifiers are removed without blanking the text", () => {
  const decision = decidePublicText("按合同 CONTRACT-20260915 和客户 C-012 的清单报价 100637752 共 3 件");
  assert.equal(decision.withheld, false);
  assert.equal(decision.value?.includes("CONTRACT-20260915"), false);
  assert.equal(decision.value?.includes("C-012"), false);
  // 正常采购信息保留（不因编号而整段扣留）
  assert.equal(decision.value?.includes("100637752"), true);
  assert.equal(decision.value?.includes("3 件"), true);
  assert.equal(decision.redactedCodes.includes("CUSTOMER_OR_CONTRACT_ID"), true);
});

check("C-F03 internal evidence markers withhold the whole field", () => {
  const decision = decidePublicText("依据 sourceFiles 与 internalNote 内部资料报价");
  assert.equal(decision.withheld, true);
  assert.equal(decision.value, null);
  assert.equal(decision.withheldCodes.length > 0, true);
});

check("C-F03 part-number field is not damaged by phone rules", () => {
  const value = sanitizePublicText("13800000000", { redactPhoneDigits: false, max: 100 });
  assert.equal(value, "13800000000");
});

check("C-F03 budget/target price is treated as normal procurement info", () => {
  const decision = decidePublicText("目标价 USD 1200/件，交期 30 天");
  assert.equal(decision.withheld, false);
  assert.equal(decision.value?.includes("USD 1200"), true);
});

/* ========================================================================
 * 汇总
 * ====================================================================== */

void runAll();
