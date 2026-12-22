import { partNumberApprovalErrors, resolvePartNumberPublishStatus } from "@/lib/review-guards";
import { isPublicPartNumberStatus, PUBLIC_FITMENT_WHERE } from "@/lib/part-number";
import {
  G2_PART_NUMBER_WHERE,
  G3_PUBLIC_PRODUCT_WHERE_NESTED,
  PUBLIC_PN_DISPLAY_WHERE,
} from "@/lib/public-qualification";
import { statusLabel } from "@/lib/status-labels";

let failures = 0;

function check(name: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures += 1;
    console.error(`FAIL ${name}: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  } else {
    console.log(`PASS ${name}`);
  }
}

// 1) 审核状态规则：UNVERIFIED 可以 READY；冲突/驳回只能 HOLD。
check("UNVERIFIED+READY", resolvePartNumberPublishStatus({ targetVerification: "UNVERIFIED", requestedPublish: "READY" }), "READY");
check("VERIFIED+READY", resolvePartNumberPublishStatus({ targetVerification: "VERIFIED", requestedPublish: "READY" }), "READY");
check("CONFLICT+READY", resolvePartNumberPublishStatus({ targetVerification: "CONFLICT", requestedPublish: "READY" }), "HOLD");
check("REJECTED+READY", resolvePartNumberPublishStatus({ targetVerification: "REJECTED", requestedPublish: "READY" }), "HOLD");
check("UNVERIFIED+HOLD", resolvePartNumberPublishStatus({ targetVerification: "UNVERIFIED", requestedPublish: "HOLD" }), "HOLD");

// 2) 前台展示门槛：UNVERIFIED + READY 可见；其它组合不可见。
check("public UNVERIFIED+READY", isPublicPartNumberStatus({ verificationStatus: "UNVERIFIED", publishStatus: "READY" }), true);
check("public VERIFIED+READY", isPublicPartNumberStatus({ verificationStatus: "VERIFIED", publishStatus: "READY" }), true);
check("private CONFLICT+READY", isPublicPartNumberStatus({ verificationStatus: "CONFLICT", publishStatus: "READY" }), false);
check("private UNVERIFIED+HOLD", isPublicPartNumberStatus({ verificationStatus: "UNVERIFIED", publishStatus: "HOLD" }), false);

// 3) 核验证据守卫保持严格：UNVERIFIED 不要求证据；VERIFIED 缺证据必须拒绝。
check("UNVERIFIED evidence not required", partNumberApprovalErrors({ targetVerification: "UNVERIFIED", sourceFiles: null, evidenceSummary: null }), []);
check("VERIFIED evidence missing", partNumberApprovalErrors({ targetVerification: "VERIFIED", sourceFiles: null, evidenceSummary: null }).length > 0, true);
check("VERIFIED evidence present", partNumberApprovalErrors({ targetVerification: "VERIFIED", sourceFiles: "file", evidenceSummary: "summary" }), []);

// 4) 展示门槛与信任门槛隔离：G2 与 G5 保持严格；G3 嵌套产品仍要求件号 VERIFIED。
check("G2 strict", G2_PART_NUMBER_WHERE.verificationStatus, "VERIFIED");
check("G5 strict", PUBLIC_FITMENT_WHERE.verificationStatus, "VERIFIED");
check("public display includes UNVERIFIED", PUBLIC_PN_DISPLAY_WHERE.verificationStatus.in, ["VERIFIED", "UNVERIFIED"]);
check("G3 nested part gate", G3_PUBLIC_PRODUCT_WHERE_NESTED.partNumber, G2_PART_NUMBER_WHERE);

// 5) 前台文案：UNVERIFIED 必须显示“待核实”，VERIFIED 显示“已核验”。
check("public label UNVERIFIED", statusLabel("publicPartNumberVerification", "UNVERIFIED"), "待核实");
check("public label VERIFIED", statusLabel("publicPartNumberVerification", "VERIFIED"), "已核验");

if (failures > 0) {
  console.error(`OPS01_RULE_TESTS=FAIL (${failures})`);
  process.exit(1);
}
console.log("OPS01_RULE_TESTS=PASS");
