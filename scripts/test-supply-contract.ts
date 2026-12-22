/**
 * KPY-OPS-04A 统一业务数据契约 V1.1 — 纯规则测试（不连数据库）
 * 运行：npx tsx scripts/test-supply-contract.ts
 * 任一断言失败即以非 0 退出。
 */
import {
  G3B_PUBLIC_CONTRACT_WHERE,
  legacyProductTypeFor,
  legacySupply,
  parseSourceEvidence,
  productG3bErrors,
  resolveSupply,
  supplyLabel,
} from "../src/lib/supply-contract";
import { changedProductTrustFields } from "../src/lib/product-verification";
import { productReviewErrors } from "../src/lib/product-review";
import { parseContractSelection } from "../src/lib/product-contract-input";

let failed = 0;
let passed = 0;
function check(name: string, cond: boolean) {
  if (cond) passed++;
  else {
    failed++;
    console.log(`FAIL  ${name}`);
  }
}

// ---------- B：展示标签 ----------
check("原厂+全新+已核实 = 原厂正品 · 全新", supplyLabel({ supplyNature: "ORIGINAL", productCondition: "NEW", sourceVerified: true }) === "原厂正品 · 全新");
check("原厂+全新+未核实 ≠ 原厂正品", supplyLabel({ supplyNature: "ORIGINAL", productCondition: "NEW", sourceVerified: false }) !== "原厂正品 · 全新");
check("原厂+二手 = 原厂来源 · 二手", supplyLabel({ supplyNature: "ORIGINAL", productCondition: "USED", sourceVerified: true }) === "原厂来源 · 二手");
check("原厂+再制造 = 原厂来源 · 再制造", supplyLabel({ supplyNature: "ORIGINAL", productCondition: "REMANUFACTURED", sourceVerified: true }) === "原厂来源 · 再制造");
check("替代+翻新 = 替代件 · 翻新", supplyLabel({ supplyNature: "AFTERMARKET", productCondition: "REFURBISHED" }) === "替代件 · 翻新");
check("来源待确认 不带正品", supplyLabel({ supplyNature: "UNCONFIRMED", productCondition: "NEW" }) === "来源待确认");

// ---------- A/B：历史默认值不得解释为已核验 ----------
check("历史 Aftermarket ≠ 原厂 ≠ 全新", JSON.stringify(legacySupply("Aftermarket")) === JSON.stringify({ supplyNature: "AFTERMARKET", productCondition: "UNCONFIRMED" }));
check("历史 OEM → 来源待确认", legacySupply("OEM").supplyNature === "UNCONFIRMED" && legacySupply("OEM").productCondition === "UNCONFIRMED");
check("历史 Used → 来源待确认 + 二手", legacySupply("Used").supplyNature === "UNCONFIRMED" && legacySupply("Used").productCondition === "USED");
check("历史空类型 → 非原厂 + 成色未说明", legacySupply(null).productCondition === "UNCONFIRMED");
check("457 豁免标签 = 替代件 · 成色未说明", resolveSupply({ contractVersion: 1, productType: "Aftermarket", legacyPublicExempt: true }).label === "替代件 · 成色未说明");
check("457 basis = EXEMPT", resolveSupply({ contractVersion: 1, productType: "Aftermarket", legacyPublicExempt: true }).basis === "EXEMPT");

// 旧字段兼容值：来源待确认写成不在旧白名单内的值，旧应用不得把它当合格产品审核通过
check("来源待确认旧值 = UNCONFIRMED", legacyProductTypeFor("UNCONFIRMED", "NEW") === "UNCONFIRMED");
check("原厂二手旧值 = Used", legacyProductTypeFor("ORIGINAL", "USED") === "Used");
check("原厂全新旧值 = OEM", legacyProductTypeFor("ORIGINAL", "NEW") === "OEM");
check("替代全新旧值 = Aftermarket", legacyProductTypeFor("AFTERMARKET", "NEW") === "Aftermarket");

// ---------- G3b ----------
const base = { contractVersion: 2, supplyNature: "ORIGINAL", productCondition: "NEW", sourceVerifiedAt: null, legacyPublicExempt: false };
check("G3b：原厂未核实不能公开", productG3bErrors(base).some((e) => e.includes("未经管理员核实")));
check("G3b：原厂已核实可公开", productG3bErrors({ ...base, sourceVerifiedAt: new Date() }).length === 0);
check("G3b：来源待确认不能公开", productG3bErrors({ ...base, supplyNature: "UNCONFIRMED" }).length > 0);
check("G3b：替代件无需来源核实即可公开", productG3bErrors({ ...base, supplyNature: "AFTERMARKET" }).length === 0);
check("G3b：历史非豁免不能公开", productG3bErrors({ ...base, contractVersion: 1 }).length > 0);
check("G3b：历史豁免可公开", productG3bErrors({ ...base, contractVersion: 1, legacyPublicExempt: true }).length === 0);
check("G3b：状态未明确不能公开", productG3bErrors({ ...base, productCondition: null }).length > 0);
check("G3b WHERE 含豁免分支与契约分支", Array.isArray(G3B_PUBLIC_CONTRACT_WHERE.OR) && G3B_PUBLIC_CONTRACT_WHERE.OR.length === 2);

// ---------- D：审核失效 ----------
const verifiedProduct: any = {
  id: 1, name: "x", productType: "Aftermarket", oemNumber: null, description: "d", specification: null, material: null,
  application: null, datasheet: null, drawing: null, images: null, partNumberId: 1,
  supplyNature: "ORIGINAL", productCondition: "NEW", oemReferencePartNumberId: null, declaredOemNumber: null, sourceEvidence: null,
  price: "1", stock: 1, leadTime: "a", moq: 1, warranty: null, currency: "CNY", stockStatus: "IN_STOCK",
};
check("仅改价格不触发重审", changedProductTrustFields(verifiedProduct, { price: "9", stock: 5, leadTime: "b" }).length === 0);
check("改供货性质触发重审", changedProductTrustFields(verifiedProduct, { supplyNature: "AFTERMARKET" }).length > 0);
check("改产品状态触发重审", changedProductTrustFields(verifiedProduct, { productCondition: "USED" }).length > 0);
check("改关联原厂参考件号触发重审", changedProductTrustFields(verifiedProduct, { oemReferencePartNumberId: 5 }).length > 0);
check("改申报原厂件号触发重审", changedProductTrustFields(verifiedProduct, { declaredOemNumber: "ABC-1" }).length > 0);
check("改来源证据触发重审", changedProductTrustFields(verifiedProduct, { sourceEvidence: [{ url: "/uploads/product-source-evidence/supplier-1/1-abcd.png", name: "a" }] }).length > 0);
check("来源证据内容相同不触发重审", changedProductTrustFields(
  { ...verifiedProduct, sourceEvidence: [{ url: "/u/a.png", name: "a" }] },
  { sourceEvidence: [{ name: "a", url: "/u/a.png" }] }
).length === 0);

// ---------- 资料审核规则 ----------
const reviewBase = { name: "n", productType: "Aftermarket", description: "不少于五个字的描述", images: "/a.jpg", oemNumber: null, partNumberOemStatus: "AFTERMARKET" };
check("契约产品：不要求旧产品类型白名单", productReviewErrors({ ...reviewBase, productType: "UNCONFIRMED", contractVersion: 2, supplyNature: "UNCONFIRMED", productCondition: "NEW", legacyPublicExempt: false }).length === 0);
check("历史非豁免产品：必须补全后才能审核通过", productReviewErrors({ ...reviewBase, contractVersion: 1, legacyPublicExempt: false }).length > 0);
check("历史豁免产品：沿用原规则", productReviewErrors({ ...reviewBase, contractVersion: 1, legacyPublicExempt: true }).length === 0);

// ---------- 输入校验 ----------
check("缺供货性质 → 拒绝", parseContractSelection({ productCondition: "NEW" }).ok === false);
check("非法状态值 → 拒绝", parseContractSelection({ supplyNature: "ORIGINAL", productCondition: "LIKE_NEW" }).ok === false);
check("历史专用 UNCONFIRMED 状态不可选", parseContractSelection({ supplyNature: "ORIGINAL", productCondition: "UNCONFIRMED" }).ok === false);
const noneSel = parseContractSelection({});
check("都未提供 → provided=false", noneSel.ok === true && noneSel.provided === false);
const okSel = parseContractSelection({ supplyNature: "AFTERMARKET", productCondition: "REFURBISHED" });
check("合法组合通过", okSel.ok === true && okSel.provided === true && okSel.supplyNature === "AFTERMARKET" && okSel.productCondition === "REFURBISHED");

// ---------- 证据解析 ----------
check("证据：空值 → []", parseSourceEvidence(null).length === 0 && parseSourceEvidence("bad json").length === 0);
check("证据：仅保留带 url 的条目", parseSourceEvidence([{ url: "/a" }, { name: "x" }, null]).length === 1);

console.log(`\nTOTAL=${passed + failed} PASS=${passed} FAIL=${failed}`);
process.exit(failed === 0 ? 0 : 1);
