/**
 * KPY-V2-S1-01 合成夹具生成器（结果在生成时冻结，执行阶段不再更改预期）
 * 用法：npx tsx scripts/s1-01/make-fixtures.ts --out <fixtures 目录>
 *
 * 说明：所有件号、品牌、型号、证据均为合成标识；106-03455 / LS190-22 / 10.5x22
 * 仅作合法字符串形态测试，不代表真实业务知识。
 */
import { createHash } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

type Row = Record<string, any>;

function manifest(rows: Row[], over: Partial<Row> = {}) {
  return {
    type: "batch",
    contract_version: "S1.1",
    source_id: "SYN-SRC-001",
    source_version: "v1",
    content_sha256: sha256(JSON.stringify(rows)),
    classification: "INTERNAL",
    source_kind: "SYNTHETIC",
    actor: "kpy-s1-test-admin",
    scope: "S1_SYNTHETIC",
    intent: "IMPORT",
    policy_version: "S1-01-POLICY-1.0",
    row_count: rows.length,
    ...over,
  };
}

function jsonl(m: Row, rows: Row[]): string {
  return [JSON.stringify(m), ...rows.map((r) => JSON.stringify(r))].join("\n") + "\n";
}

const ev = (id: string, page: string) => ({
  evidence_id: id,
  version: 1,
  content_sha256: sha256(`SYNTHETIC-EVIDENCE-${id}-${page}`),
  locator: page,
  classification: "INTERNAL",
});

/* ------------------------- 批 1：主导入批 ------------------------- */
const b1: Row[] = [
  {
    type: "row", row_id: "R001", group_id: null,
    source_locator: { page: 3, table: "T-01", row: 7 },
    raw_number: "SYN-106-03455", raw_name: "合成液压泵总成", raw_brand: "SYNBRAND-A", raw_model: "SYN-MB670",
    name_cn: "合成液压泵总成", name_en: "SYN Hydraulic Pump Assembly",
    brand_ref: "SYNBRAND-A", model_ref: "SYN-MB670",
    relations: [{ relation_type: "FITMENT", model: "SYN-MB670", assembly_code: "SYN-ASM-01", position_no: "A1", qty: 2, serial_scope: "UNKNOWN", edition_scope: "UNKNOWN" }],
    verification: { scope: "SCOPE-SYN-1", fact_types: ["PN_IDENTITY", "NAME", "FITMENT"] },
    evidence: [ev("SYN-EV-001", "p.3 T-01 r.7")],
  },
  {
    type: "row", row_id: "R002", group_id: null,
    source_locator: { page: 4, table: "T-02", row: 2 },
    raw_number: "SYN-LS190-22", raw_name: "合成铲运机销轴", raw_brand: "SYNBRAND-A", raw_model: "SYN-LS190",
    name_cn: "合成铲运机销轴", name_en: null,
    brand_ref: "SYNBRAND-A", model_ref: "SYN-LS190",
    relations: [{ relation_type: "FITMENT", model: "SYN-LS190", assembly_code: "SYN-ASM-02", position_no: "B2", qty: 1, serial_scope: "UNKNOWN", edition_scope: "UNKNOWN" }],
    verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-001", "p.4 T-02 r.2")],
  },
  {
    type: "row", row_id: "R003", group_id: null,
    source_locator: { page: 5, table: "T-03", row: 1 },
    raw_number: "SYN-10.5x22", raw_name: "合成复杂字符件号", raw_brand: "SYNBRAND-A", raw_model: "SYN-MB670",
    name_cn: "合成复杂字符件号", name_en: null,
    brand_ref: "SYNBRAND-A", model_ref: "SYN-MB670",
    relations: [{ relation_type: "FITMENT", model: "SYN-MB670", assembly_code: "SYN-ASM-01", position_no: "C3", qty: 4, serial_scope: "UNKNOWN", edition_scope: "UNKNOWN" }],
    verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-002", "p.5 T-03 r.1")],
  },
  {
    // 同号跨品牌：与 R001 同号但品牌不同 → 冲突，保留候选不合并
    type: "row", row_id: "R004", group_id: null,
    source_locator: { page: 6, table: "T-04", row: 9 },
    raw_number: "SYN-106-03455", raw_name: "合成同号他品牌件", raw_brand: "SYNBRAND-B", raw_model: "SYN-MB670",
    name_cn: "合成同号他品牌件", name_en: null,
    brand_ref: "SYNBRAND-B", model_ref: "SYN-MB670",
    relations: [], verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-003", "p.6 T-04 r.9")],
  },
  {
    // 未知品牌 → 待核，不自动建品牌
    type: "row", row_id: "R005", group_id: null,
    source_locator: { page: 7, table: "T-05", row: 1 },
    raw_number: "SYN-UNK-BRAND-01", raw_name: "合成未知品牌件", raw_brand: "SYNBRAND-Z", raw_model: null,
    name_cn: "合成未知品牌件", brand_ref: "SYNBRAND-Z",
    relations: [], verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-004", "p.7 T-05 r.1")],
  },
  {
    // 未知型号 → 待核，不冒充已核适配
    type: "row", row_id: "R006", group_id: null,
    source_locator: { page: 8, table: "T-06", row: 4 },
    raw_number: "SYN-UNK-MODEL-01", raw_name: "合成未知型号件", raw_brand: "SYNBRAND-A", raw_model: "SYN-NO-SUCH-MODEL",
    name_cn: "合成未知型号件", brand_ref: "SYNBRAND-A", model_ref: "SYN-NO-SUCH-MODEL",
    relations: [], verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-005", "p.8 T-06 r.4")],
  },
  {
    // 疑字（O0 混用）→ 待核，不自动纠正
    type: "row", row_id: "R007", group_id: null,
    source_locator: { page: 9, table: "T-07", row: 2 },
    raw_number: "SYN-O0-1234", raw_name: "合成疑字件", raw_brand: "SYNBRAND-A", raw_model: "SYN-MB670",
    name_cn: "合成疑字件", brand_ref: "SYNBRAND-A", model_ref: "SYN-MB670",
    relations: [], verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-006", "p.9 T-07 r.2")],
  },
  {
    // 缺 raw_number → 独立无效行
    type: "row", row_id: "R008", group_id: null,
    source_locator: { page: 10, table: "T-08", row: 5 },
    raw_number: null, raw_name: "合成缺号件", raw_brand: "SYNBRAND-A", raw_model: "SYN-MB670",
    name_cn: "合成缺号件", brand_ref: "SYNBRAND-A", model_ref: "SYN-MB670",
    relations: [], verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-007", "p.10 T-08 r.5")],
  },
  {
    // 依赖组 G-BAD：R009 指向 INACTIVE 设备 → 待核；同组 R010 必须一起阻断
    type: "row", row_id: "R009", group_id: "G-BAD",
    source_locator: { page: 11, table: "T-09", row: 1 },
    raw_number: "SYN-GRP-BAD-01", raw_name: "合成组内停用设备件", raw_brand: "SYNBRAND-A", raw_model: "SYN-INACTIVE-1",
    name_cn: "合成组内停用设备件", brand_ref: "SYNBRAND-A", model_ref: "SYN-INACTIVE-1",
    relations: [], verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-008", "p.11 T-09 r.1")],
  },
  {
    type: "row", row_id: "R010", group_id: "G-BAD",
    source_locator: { page: 11, table: "T-09", row: 2 },
    raw_number: "SYN-GRP-BAD-02", raw_name: "合成组内正常件", raw_brand: "SYNBRAND-A", raw_model: "SYN-MB670",
    name_cn: "合成组内正常件", brand_ref: "SYNBRAND-A", model_ref: "SYN-MB670",
    relations: [], verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-008", "p.11 T-09 r.2")],
  },
  {
    // 依赖组 G-OK：两行均合法，必须整体原子写入
    type: "row", row_id: "R011", group_id: "G-OK",
    source_locator: { page: 12, table: "T-10", row: 1 },
    raw_number: "SYN-GRP-OK-01", raw_name: "合成组内主件", raw_brand: "SYNBRAND-A", raw_model: "SYN-LS190",
    name_cn: "合成组内主件", brand_ref: "SYNBRAND-A", model_ref: "SYN-LS190",
    relations: [{ relation_type: "ASSEMBLY", model: "SYN-LS190", assembly_code: "SYN-ASM-03", position_no: "D1", qty: 1, serial_scope: "UNKNOWN", edition_scope: "UNKNOWN" }],
    verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-009", "p.12 T-10 r.1")],
  },
  {
    type: "row", row_id: "R012", group_id: "G-OK",
    source_locator: { page: 12, table: "T-10", row: 2 },
    raw_number: "SYN-GRP-OK-02", raw_name: "合成组内子件", raw_brand: "SYNBRAND-A", raw_model: "SYN-LS190",
    name_cn: "合成组内子件", brand_ref: "SYNBRAND-A", model_ref: "SYN-LS190",
    relations: [{ relation_type: "ASSEMBLY", model: "SYN-LS190", assembly_code: "SYN-ASM-03", position_no: "D2", qty: 2, serial_scope: "UNKNOWN", edition_scope: "UNKNOWN" }],
    verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-009", "p.12 T-10 r.2")],
  },
  {
    // 风险内容记录：核准值含有客户/电话形态标记 → 批准阶段必须阻断且有明确结果
    type: "row", row_id: "R013", group_id: null,
    source_locator: { page: 13, table: "T-11", row: 3 },
    raw_number: "SYN-RISK-PHONE-01", raw_name: "合成风险件 联系13800138000", raw_brand: "SYNBRAND-A", raw_model: "SYN-MB670",
    name_cn: "合成风险件 联系13800138000", name_en: null,
    brand_ref: "SYNBRAND-A", model_ref: "SYN-MB670",
    relations: [{ relation_type: "FITMENT", model: "SYN-MB670", assembly_code: "SYN-ASM-01", position_no: "E1", qty: 1, serial_scope: "UNKNOWN", edition_scope: "UNKNOWN" }],
    verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-010", "p.13 T-11 r.3")],
  },
];

/* ------------------- 批 2：重复提交（UNCHANGED 对照） ------------------- */
const b2: Row[] = [
  {
    type: "row", row_id: "U001", group_id: null,
    source_locator: { page: 4, table: "T-02", row: 2 },
    raw_number: "SYN-LS190-22", raw_name: "合成铲运机销轴", raw_brand: "SYNBRAND-A", raw_model: "SYN-LS190",
    name_cn: "合成铲运机销轴", brand_ref: "SYNBRAND-A", model_ref: "SYN-LS190",
    relations: [], verification: { scope: "SCOPE-SYN-1" },
    evidence: [ev("SYN-EV-001", "p.4 T-02 r.2")],
  },
];

/* 批 3：覆盖全部已写入件号的重复提交（UNCHANGED 全量对照，补充批 2 只含 1 行） */
const b3: Row[] = [
  ["U101", "SYN-106-03455", "合成液压泵总成", "SYN-MB670"],
  ["U102", "SYN-LS190-22", "合成铲运机销轴", "SYN-LS190"],
  ["U103", "SYN-10.5x22", "合成复杂字符件号", "SYN-MB670"],
  ["U104", "SYN-GRP-OK-01", "合成组内主件", "SYN-LS190"],
  ["U105", "SYN-GRP-OK-02", "合成组内子件", "SYN-LS190"],
  ["U106", "SYN-RISK-PHONE-01", "合成风险件 联系13800138000", "SYN-MB670"],
].map(([rowId, pn, name, model], i) => ({
  type: "row", row_id: rowId, group_id: null,
  source_locator: { page: 20 + i, table: "T-RE", row: i + 1 },
  raw_number: pn, raw_name: name, raw_brand: "SYNBRAND-A", raw_model: model,
  name_cn: name, brand_ref: "SYNBRAND-A", model_ref: model,
  relations: [], verification: { scope: "SCOPE-SYN-1" },
  evidence: [ev("SYN-EV-001", `p.${20 + i} T-RE r.${i + 1}`)],
}));

/* 批 4/5：并发与陈旧预览对照（A09-2） */
const b4: Row[] = ["SYN-CC-01", "SYN-CC-02", "SYN-CC-03"].map((pn, i) => ({
  type: "row", row_id: `C00${i + 1}`, group_id: null,
  source_locator: { page: 30 + i, table: "T-CC", row: i + 1 },
  raw_number: pn, raw_name: `合成并发件${i + 1}`, raw_brand: "SYNBRAND-A", raw_model: "SYN-MB670",
  name_cn: `合成并发件${i + 1}`, brand_ref: "SYNBRAND-A", model_ref: "SYN-MB670",
  relations: [], verification: { scope: "SCOPE-SYN-1" },
  evidence: [ev("SYN-EV-020", `p.${30 + i} T-CC r.${i + 1}`)],
}));

const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : ".";
mkdirSync(out, { recursive: true });

const files: Record<string, string> = {
  "batch-01.jsonl": jsonl(manifest(b1), b1),
  "batch-02-unchanged.jsonl": jsonl(manifest(b2, { source_id: "SYN-SRC-002" }), b2),
  "batch-03-unchanged-all.jsonl": jsonl(manifest(b3, { source_id: "SYN-SRC-003" }), b3),
  "batch-04-concurrency.jsonl": jsonl(manifest(b4, { source_id: "SYN-SRC-004" }), b4),
  "batch-05-stale-preview.jsonl": jsonl(manifest(b4, { source_id: "SYN-SRC-005" }), b4),
  "bad-contract-version.jsonl": jsonl(manifest(b2, { contract_version: "S1.0", source_id: "SYN-SRC-BAD1" }), b2),
  "bad-scope.jsonl": jsonl(manifest(b2, { scope: "PRODUCTION_WRITE", source_id: "SYN-SRC-BAD2" }), b2),
  "bad-rowid-duplicate.jsonl": jsonl(manifest([b1[0], b1[0]]), [b1[0], b1[0]]),
  "bad-source-kind.jsonl": jsonl(manifest(b2, { source_kind: "REAL_OEM", source_id: "SYN-SRC-BAD3" }), b2),
};
for (const [name, text] of Object.entries(files)) writeFileSync(path.join(out, name), text, "utf8");

// 合成询盘（T4 输入）
const inquiries = {
  rows: [
    { source_row_id: "INQ-01", raw_pn: "SYN-106-03455", qty: 2, unit: "pcs" },
    { source_row_id: "INQ-02", raw_pn: "syn ls190 22", qty: 1, unit: "pcs" },
    { source_row_id: "INQ-03", raw_pn: "SYN-RISK-PHONE-01", qty: 3, unit: "pcs" },
    { source_row_id: "INQ-04", raw_pn: "SYN-NOT-EXIST-9999", qty: null, unit: null },
    { source_row_id: "INQ-05", raw_pn: "SYN-O0-1234", qty: 1, unit: "set" },
  ],
};
writeFileSync(path.join(out, "inquiries.json"), JSON.stringify(inquiries, null, 2), "utf8");

// 冻结预期（执行前固定，不按结果回改）
const expectations = {
  batch01: {
    row_count: b1.length,
    expected_precheck: {
      R001: "NEW", R002: "NEW", R003: "NEW", R004: "CONFLICT",
      R005: "REVIEW_REQUIRED", R006: "REVIEW_REQUIRED", R007: "REVIEW_REQUIRED",
      R008: "ROW_INVALID", R009: "REVIEW_REQUIRED", R010: "NEW", R011: "NEW",
      R012: "NEW", R013: "NEW",
    },
    expected_group_block: { "G-BAD": ["R009", "R010"], "G-OK": [] },
    expected_apply: {
      applied: ["R001", "R002", "R003", "R011", "R012", "R013"],
      not_applied: ["R004", "R005", "R006", "R007", "R008", "R009", "R010"],
    },
    expected_approval: {
      approved: ["R001", "R002", "R003", "R011", "R012"],
      blocked_sensitive: ["R013"],
    },
    expected_public_search: {
      "SYN-106-03455": "VISIBLE",
      "SYN-LS190-22": "VISIBLE",
      "SYN-10.5x22": "VISIBLE",
      "SYN-RISK-PHONE-01": "WITHHELD",
      "SYN-GRP-BAD-01": "ABSENT",
      "SYN-GRP-BAD-02": "ABSENT",
    },
  },
  batch02: { expected: { U001: "UNCHANGED" } },
  fatal_batches: ["bad-contract-version.jsonl", "bad-scope.jsonl", "bad-rowid-duplicate.jsonl", "bad-source-kind.jsonl"],
  inquiries: {
    "INQ-01": "MATCH_EXACT", "INQ-02": "MATCH_CANDIDATE",
    "INQ-03": "BLOCKED", "INQ-04": "UNKNOWN", "INQ-05": "BLOCKED",
  },
  frozen_at: new Date().toISOString(),
  note: "预期在执行前冻结；R013 为敏感内容阻断对照，INQ-03/INQ-05 因无有效核准投影而 BLOCKED。",
};
writeFileSync(path.join(out, "EXPECTATIONS.json"), JSON.stringify(expectations, null, 2), "utf8");

console.log(JSON.stringify({ out, files: Object.keys(files), manifest_sha256: sha256(files["batch-01.jsonl"]) }, null, 2));
