/**
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / ROUND-08
 * 定向静态契约测试（无数据库、无网络、无副作用）
 *
 * 覆盖：
 *  - B 线请求契约校验（行数/字段白名单/类型/长度/控制字符/重复行 ID）
 *  - B 线五态判定（EXACT/CANDIDATE/AMBIGUOUS/UNKNOWN/BLOCKED）与不透明引用
 *  - B 线最小机器认证（未配置/配置错误/未知身份/错误令牌/缺 scope/会话 Cookie/限流）
 *  - C 线 RFQ DTO 与披露策略（公共列表白名单、上传地址白名单、联系人默认不披露）
 *
 * 明确不计入 48 项真实运行验收；本文件只证明"契约与静态分支"成立。
 */
import assert from "node:assert/strict";
import {
  BLOCKED_REASON,
  MATCH_MAX_CANDIDATES,
  buildMatchResponse,
  decideRow,
  knowledgeRef,
  knowledgeVersionRef,
  validateMatchRequest,
  type ApprovedCandidate,
  type CandidateSlot,
  type MatchRequest,
  type RowEvidence,
} from "../../src/lib/knowledge-match-core";
import {
  checkMachineRate,
  parseMachineCredentials,
  resetMachineRateForTest,
  sha256Hex,
  verifyMachineRequest,
} from "../../src/lib/machine-auth";
import {
  canDiscloseContact,
  canDiscloseItemDetail,
  parseQuoteAttachments,
  parseRfqItemImages,
  resolveRfqViewMode,
  safeStoredUploadUrl,
  supplierVisibleBuyerContact,
  toPublicRfqListItem,
} from "../../src/lib/rfq-dto";

let checks = 0;
const failures: string[] = [];

function check(name: string, fn: () => void) {
  checks += 1;
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
}

/* ============================ B 线：请求契约 ============================ */
const validBody = () => ({
  contract_version: "1.0",
  request_id: "task-001",
  rows: [{ source_row_id: "row-01", raw_pn: "SYN-001", brand_hint: null, model_hint: null }],
});

check("request: minimal valid body accepted", () => {
  const result = validateMatchRequest(validBody());
  assert.equal(result.ok, true);
});

check("request: unknown top-level field rejected", () => {
  const result = validateMatchRequest({ ...validBody(), role: "ADMIN" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "UNKNOWN_FIELD");
});

check("request: unknown row field rejected", () => {
  const body = validBody();
  body.rows[0] = { ...body.rows[0], qty: 3 } as never;
  const result = validateMatchRequest(body);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "UNKNOWN_FIELD");
});

check("request: unsupported contract version rejected", () => {
  const result = validateMatchRequest({ ...validBody(), contract_version: "2.0" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "UNSUPPORTED_CONTRACT_VERSION");
});

check("request: empty rows rejected", () => {
  const result = validateMatchRequest({ ...validBody(), rows: [] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "ROW_COUNT_OUT_OF_RANGE");
});

check("request: 101 rows rejected", () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    source_row_id: `row-${i}`,
    raw_pn: `PN-${i}`,
  }));
  const result = validateMatchRequest({ ...validBody(), rows });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "ROW_COUNT_OUT_OF_RANGE");
});

check("request: duplicate source_row_id rejected", () => {
  const rows = [
    { source_row_id: "row-01", raw_pn: "A" },
    { source_row_id: "row-01", raw_pn: "B" },
  ];
  const result = validateMatchRequest({ ...validBody(), rows });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "DUPLICATE_ROW_ID");
});

check("request: raw_pn over 200 chars rejected", () => {
  const rows = [{ source_row_id: "row-01", raw_pn: "X".repeat(201) }];
  const result = validateMatchRequest({ ...validBody(), rows });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "FIELD_TOO_LONG");
});

check("request: control characters rejected", () => {
  const rows = [{ source_row_id: "row-01", raw_pn: "SYN\u0001-001" }];
  const result = validateMatchRequest({ ...validBody(), rows });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "CONTROL_CHARACTER");
});

check("request: non-string raw_pn rejected", () => {
  const rows = [{ source_row_id: "row-01", raw_pn: 100637752 }];
  const result = validateMatchRequest({ ...validBody(), rows });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "INVALID_FIELD_TYPE");
});

check("request: invalid request_id rejected", () => {
  const result = validateMatchRequest({ ...validBody(), request_id: "bad id with spaces" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "INVALID_REQUEST_ID");
});

check("request: legal slash/hyphen preserved verbatim", () => {
  const result = validateMatchRequest({
    ...validBody(),
    rows: [{ source_row_id: "row-01", raw_pn: "00600128-0670 / 100637750" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.rows[0].raw_pn, "00600128-0670 / 100637750");
});

/* ============================ B 线：五态判定 ============================ */
const REF_CTX = { datasetId: "iso-kpy-a", scene: "pn_search", refKey: "test-ref-key-0123456789abcdef" };

function approved(entityId: number, overrides: Partial<ApprovedCandidate["values"]> = {}): ApprovedCandidate {
  return {
    entityId,
    projectionRevision: 3,
    sourceFingerprint: `fp-${entityId}`,
    dependenciesDigest: `dep-${entityId}`,
    values: {
      number: `SYN-00${entityId}`,
      name: `SYN NAME ${entityId}`,
      nameEn: null,
      brand: "JOY",
      equipment: ["JOY 10SC32"],
      verificationStatus: "VERIFIED",
      ...overrides,
    },
  };
}

function slot(entityId: number, withApproval = true): CandidateSlot {
  return { entityId, approved: withApproval ? approved(entityId) : null };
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

const rowInput = (raw: string | null, extra: Partial<{ brand_hint: string | null; model_hint: string | null }> = {}) => ({
  source_row_id: "row-01",
  raw_pn: raw,
  brand_hint: extra.brand_hint ?? null,
  model_hint: extra.model_hint ?? null,
});

check("state: missing raw_pn -> UNKNOWN/RAW_PN_MISSING", () => {
  const row = decideRow(rowInput(null), evidence(), REF_CTX);
  assert.equal(row.status, "UNKNOWN");
  assert.equal(row.reason_code, "RAW_PN_MISSING");
  assert.equal(row.confirm_required, true);
});

check("state: unique exact approved -> MATCH_EXACT", () => {
  const row = decideRow(rowInput("SYN-001"), evidence({ exact: [slot(1)] }), REF_CTX);
  assert.equal(row.status, "MATCH_EXACT");
  assert.equal(row.match_method, "EXACT_NUMBER");
  assert.ok(row.matched);
  assert.equal(row.matched?.number, "SYN-001");
  assert.equal(row.confirm_required, true);
});

check("state: unique exact withheld -> BLOCKED without identifiers", () => {
  const row = decideRow(rowInput("SYN-001"), evidence({ exact: [slot(1, false)] }), REF_CTX);
  assert.equal(row.status, "BLOCKED");
  // ROUND-09 B01：D03 泛化披露码，不区分"被扣留/不合格"
  assert.equal(row.reason_code, BLOCKED_REASON);
  assert.equal(row.matched, null);
  assert.equal(row.candidates.length, 0);
});

check("state: multiple exact -> AMBIGUOUS with approved candidates only", () => {
  const row = decideRow(
    rowInput("SYN-001"),
    evidence({ exact: [slot(1), slot(2), slot(3, false)] }),
    REF_CTX
  );
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, "MULTIPLE_CANDIDATES");
  assert.equal(row.candidates.length, 2);
});

check("state: candidate overflow -> AMBIGUOUS/CANDIDATE_LIMIT capped at 5", () => {
  const exact = Array.from({ length: MATCH_MAX_CANDIDATES + 1 }, (_, i) => slot(i + 1));
  const row = decideRow(rowInput("SYN-001"), evidence({ exact, exactOverflow: true }), REF_CTX);
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, "CANDIDATE_LIMIT");
  assert.ok(row.candidates.length <= MATCH_MAX_CANDIDATES);
});

check("state: normalized unique -> MATCH_CANDIDATE, never upgraded", () => {
  const row = decideRow(rowInput("SYN001"), evidence({ normalized: [slot(7)] }), REF_CTX);
  assert.equal(row.status, "MATCH_CANDIDATE");
  assert.equal(row.match_method, "NORMALIZED_NUMBER");
  assert.equal(row.reason_code, "NORMALIZED_CANDIDATE_NOT_CONFIRMED");
});

check("state: normalized multiple -> AMBIGUOUS", () => {
  const row = decideRow(rowInput("SYN001"), evidence({ normalized: [slot(7), slot(8)] }), REF_CTX);
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.match_method, "NORMALIZED_NUMBER");
});

check("state: brand hint conflict -> AMBIGUOUS, no auto-adoption", () => {
  const row = decideRow(
    rowInput("SYN-001", { brand_hint: "Komatsu" }),
    evidence({ exact: [slot(1)] }),
    REF_CTX
  );
  assert.equal(row.status, "AMBIGUOUS");
  assert.equal(row.reason_code, "BRAND_HINT_UNVERIFIED");
});

check("state: brand hint absent from projection -> AMBIGUOUS", () => {
  const noBrand: ApprovedCandidate = { ...approved(1), values: { ...approved(1).values, brand: null } };
  const row = decideRow(
    rowInput("SYN-001", { brand_hint: "JOY" }),
    evidence({ exact: [{ entityId: 1, approved: noBrand }] }),
    REF_CTX
  );
  assert.equal(row.status, "AMBIGUOUS");
});

check("state: model hint unverified keeps exact but flags reason", () => {
  const row = decideRow(
    rowInput("SYN-001", { model_hint: "12CM15" }),
    evidence({ exact: [slot(1)] }),
    REF_CTX
  );
  assert.equal(row.status, "MATCH_EXACT");
  assert.equal(row.reason_code, "MODEL_HINT_UNVERIFIED");
});

check("state: exists but not eligible -> BLOCKED", () => {
  const row = decideRow(rowInput("SYN-999"), evidence({ existsButNotEligible: true }), REF_CTX);
  assert.equal(row.status, "BLOCKED");
  // ROUND-09 B01：与扣留共用同一泛化码
  assert.equal(row.reason_code, BLOCKED_REASON);
});

check("state: nothing found -> UNKNOWN/NO_RECORD", () => {
  const row = decideRow(rowInput("SYN-999"), evidence(), REF_CTX);
  assert.equal(row.status, "UNKNOWN");
  assert.equal(row.reason_code, "NO_RECORD");
});

check("response: row order preserved and no internal identifiers leak", () => {
  const input: MatchRequest = {
    contract_version: "1.0",
    request_id: "task-001",
    rows: [rowInput("SYN-001"), rowInput("SYN-404")],
  };
  const map = new Map<string, RowEvidence>([
    ["row-01", evidence({ exact: [slot(1)] })],
  ]);
  const response = buildMatchResponse(input, map, REF_CTX, "2026-12-07T00:00:00.000Z");
  assert.equal(response.request_id, "task-001");
  assert.equal(response.knowledge_dataset_id, "iso-kpy-a");
  assert.equal(response.knowledge_scene, "pn_search");
  assert.equal(response.ref_scope, "ENVIRONMENT_LOCAL");
  assert.equal(response.rows.length, 2);
  assert.equal(response.rows[0].status, "MATCH_EXACT");
  const serialized = JSON.stringify(response);
  for (const forbidden of ["internalFactRefs", "partNumberId", "factId", "sourceFingerprint", "projectionId"]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
});

check("ref: object ref stable, version ref sensitive (AB-03)", () => {
  const base = approved(1);
  const a = knowledgeRef(REF_CTX, base);
  const b = knowledgeRef(REF_CTX, base);
  assert.equal(a, b);
  assert.ok(a.startsWith("kref_"));

  // 数据域隔离：换域必须换引用
  assert.notEqual(a, knowledgeRef({ ...REF_CTX, datasetId: "prod" }, base));

  // 对象引用稳定：版本/指纹/场景变化都不改变对象身份
  assert.equal(a, knowledgeRef(REF_CTX, { ...base, projectionRevision: 4 }));
  assert.equal(a, knowledgeRef(REF_CTX, { ...base, sourceFingerprint: "f".repeat(64) }));
  assert.equal(a, knowledgeRef({ ...REF_CTX, scene: "pn_detail" }, base));

  // 版本引用随 revision / 依赖摘要 / 场景变化
  assert.notEqual(
    knowledgeVersionRef(REF_CTX, base),
    knowledgeVersionRef(REF_CTX, { ...base, dependenciesDigest: "x" })
  );
  assert.notEqual(
    knowledgeVersionRef(REF_CTX, base),
    knowledgeVersionRef(REF_CTX, { ...base, projectionRevision: 4 })
  );
  assert.notEqual(
    knowledgeVersionRef(REF_CTX, base),
    knowledgeVersionRef({ ...REF_CTX, scene: "pn_detail" }, base)
  );
});

/* ============================ B 线：机器认证 ============================ */
const TOKEN = "unit-test-token-0123456789";
const ENV = {
  KPY_MACHINE_CREDENTIALS: JSON.stringify([
    { service_id: "ndai-rfq", token_sha256: sha256Hex(TOKEN), scopes: ["knowledge:match"] },
    { service_id: "ndai-ro", token_sha256: sha256Hex("another-token-0123456789"), scopes: ["knowledge:read"] },
  ]),
};

function headers(init: Record<string, string> = {}): Headers {
  const h = new Headers(init);
  return h;
}

check("auth: missing configuration -> 503", () => {
  const result = verifyMachineRequest(headers({ authorization: `Bearer ${TOKEN}`, "x-kpy-service-id": "ndai-rfq" }), {});
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 503);
    assert.equal(result.code, "MACHINE_AUTH_NOT_CONFIGURED");
  }
});

check("auth: malformed configuration -> 503", () => {
  const result = verifyMachineRequest(
    headers({ authorization: `Bearer ${TOKEN}`, "x-kpy-service-id": "ndai-rfq" }),
    { KPY_MACHINE_CREDENTIALS: "{not json" }
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "MACHINE_AUTH_MISCONFIGURED");
});

check("auth: valid credential and scope -> ok", () => {
  const result = verifyMachineRequest(
    headers({ authorization: `Bearer ${TOKEN}`, "x-kpy-service-id": "ndai-rfq" }),
    ENV
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.serviceId, "ndai-rfq");
});

check("auth: single-credential shorthand works", () => {
  const parsed = parseMachineCredentials({
    KPY_MACHINE_SERVICE_ID: "ndai-rfq",
    KPY_MACHINE_TOKEN_SHA256: sha256Hex(TOKEN),
  });
  assert.ok(parsed && parsed.length === 1);
  assert.deepEqual(parsed?.[0].scopes, ["knowledge:match"]);
});

check("auth: wrong token -> 401", () => {
  const result = verifyMachineRequest(
    headers({ authorization: "Bearer wrong-token-0123456789", "x-kpy-service-id": "ndai-rfq" }),
    ENV
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 401);
});

check("auth: unknown service -> 401", () => {
  const result = verifyMachineRequest(
    headers({ authorization: `Bearer ${TOKEN}`, "x-kpy-service-id": "ndai-unknown" }),
    ENV
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 401);
});

check("auth: missing scope -> 403", () => {
  const result = verifyMachineRequest(
    headers({ authorization: "Bearer another-token-0123456789", "x-kpy-service-id": "ndai-ro" }),
    ENV
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 403);
    assert.equal(result.code, "MACHINE_SCOPE_REQUIRED");
  }
});

check("auth: browser session cookie rejected", () => {
  const result = verifyMachineRequest(
    headers({
      authorization: `Bearer ${TOKEN}`,
      "x-kpy-service-id": "ndai-rfq",
      cookie: "next-auth.session-token=abc",
    }),
    ENV
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "MACHINE_SESSION_NOT_ALLOWED");
});

check("auth: missing bearer -> 401", () => {
  const result = verifyMachineRequest(headers({ "x-kpy-service-id": "ndai-rfq" }), ENV);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "MACHINE_IDENTITY_REQUIRED");
});

check("rate: 61st request in window rejected", () => {
  resetMachineRateForTest();
  let last = { ok: true, retryAfterSeconds: 0 };
  for (let i = 0; i < 61; i += 1) last = checkMachineRate("ndai-rfq", 1_000_000 + i);
  assert.equal(last.ok, false);
  assert.ok(last.retryAfterSeconds > 0);
  resetMachineRateForTest();
});

/* ============================ C 线：DTO 与披露策略 ============================ */
check("dto: public list item drops contact/ownership fields", () => {
  const item = toPublicRfqListItem({
    id: 12,
    rfqNo: "RFQ-20261207-001",
    title: "SYN 询价",
    status: "COLLECTING",
    purchaseType: "NORMAL",
    createdAt: new Date("2026-12-07T00:00:00Z"),
    expiresAt: null,
    region: "陕西",
    quantity: 7,
    unit: "PCS",
    partNumberStr: "SYN-001",
    brandName: "JOY",
    equipmentModel: "10SC32",
    productName: "SYN 名称",
    deliveryLocation: "西安",
    incoterm: "FOB",
    items: [{ id: 1 }, { id: 2 }],
  });
  const serialized = JSON.stringify(item);
  for (const forbidden of ["contactName", "contactPhone", "contactEmail", "whatsapp", "userID", "companyID", "matchedSuppliers"]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
  assert.equal(item.itemCount, 2);
});

check("dto: upload url whitelist accepts only platform paths", () => {
  assert.equal(safeStoredUploadUrl("/uploads/rfq-image/buyer-12/a.png", ["rfq-image"]), "/uploads/rfq-image/buyer-12/a.png");
  assert.equal(safeStoredUploadUrl("https://evil.example/a.png", ["rfq-image"]), null);
  assert.equal(safeStoredUploadUrl("//evil.example/a.png", ["rfq-image"]), null);
  assert.equal(safeStoredUploadUrl("/uploads/rfq-image/buyer-0/a.png", ["rfq-image"]), null);
  assert.equal(safeStoredUploadUrl("/uploads/rfq-image/buyer-12/../a.png", ["rfq-image"]), null);
  assert.equal(safeStoredUploadUrl("/uploads/quote-attachment/supplier-3/a.pdf", ["rfq-image"]), null);
  assert.equal(safeStoredUploadUrl("/uploads/quote-attachment/supplier-3/a.pdf", ["quote-attachment"]), "/uploads/quote-attachment/supplier-3/a.pdf");
});

check("dto: anonymous view never serializes item media", () => {
  const raw = JSON.stringify(["/uploads/rfq-image/buyer-12/a.png"]);
  assert.deepEqual(parseRfqItemImages(raw, "PUBLIC"), []);
  assert.equal(parseRfqItemImages(raw, "OWNER").length, 1);
});

check("dto: quote attachments reject arbitrary URLs", () => {
  assert.deepEqual(parseQuoteAttachments(JSON.stringify(["https://evil.example/x.pdf"])), []);
  assert.deepEqual(
    parseQuoteAttachments(JSON.stringify(["/uploads/quote-attachment/supplier-3/x.pdf"])),
    ["/uploads/quote-attachment/supplier-3/x.pdf"]
  );
});

check("dto: view mode and disclosure policy", () => {
  assert.equal(
    resolveRfqViewMode({ role: "ADMIN", isOwner: false, isCompanyMember: false, isMatchedSupplier: false }),
    "ADMIN"
  );
  assert.equal(
    resolveRfqViewMode({ role: "BUYER", isOwner: true, isCompanyMember: false, isMatchedSupplier: false }),
    "OWNER"
  );
  assert.equal(
    resolveRfqViewMode({ role: "BUYER", isOwner: false, isCompanyMember: true, isMatchedSupplier: false }),
    "MEMBER"
  );
  // C02：能读公共需求 ≠ 同企业成员；非本企业采购方一律 PUBLIC。
  assert.equal(
    resolveRfqViewMode({ role: "BUYER", isOwner: false, isCompanyMember: false, isMatchedSupplier: false }),
    "PUBLIC"
  );
  assert.equal(
    resolveRfqViewMode({ role: "SUPPLIER", isOwner: false, isCompanyMember: false, isMatchedSupplier: true }),
    "SUPPLIER"
  );
  assert.equal(
    resolveRfqViewMode({ role: "SUPPLIER", isOwner: false, isCompanyMember: false, isMatchedSupplier: false }),
    "PUBLIC"
  );
  assert.equal(
    resolveRfqViewMode({ role: null, isOwner: false, isCompanyMember: false, isMatchedSupplier: false }),
    "PUBLIC"
  );

  assert.equal(canDiscloseContact("OWNER"), true);
  assert.equal(canDiscloseContact("ADMIN"), true);
  assert.equal(canDiscloseContact("MEMBER"), false);
  assert.equal(canDiscloseContact("SUPPLIER"), false);
  assert.equal(canDiscloseContact("PUBLIC"), false);

  assert.equal(canDiscloseItemDetail("PUBLIC"), false);
  assert.equal(canDiscloseItemDetail("MEMBER"), true);
  assert.equal(canDiscloseItemDetail("SUPPLIER"), true);
});

check("dto: supplier buyer-contact disclosure defaults to off", () => {
  assert.deepEqual(supplierVisibleBuyerContact({ contactName: "张三", contactPhone: "13800000000" }), {
    name: null,
    phone: null,
  });
});

console.log(`\nSUMMARY checks=${checks} passed=${checks - failures.length} failed=${failures.length}`);
if (failures.length > 0) {
  console.log(`FAILED: ${failures.join(" | ")}`);
  process.exit(1);
}
