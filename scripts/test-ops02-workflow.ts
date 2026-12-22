import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  partNumberRequestPublicityChecks,
  summarizePublicity,
} from "../src/lib/publicity-diagnostics";

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");

const requestPage = read("src/app/admin/part-numbers/requests/page.tsx");
assert.doesNotMatch(requestPage, /\/supplier\/products\/new/);
assert.match(requestPage, /查看件号/);
assert.match(requestPage, /查看关联产品/);
assert.match(requestPage, /PARTNUMBER_REQUEST_APPROVED/);
assert.match(requestPage, /NOT_VERIFIED/);

const requestActions = read("src/app/admin/part-numbers/requests/actions.ts");
assert.match(requestActions, /PARTNUMBER_REQUEST_APPROVED/);
assert.match(requestActions, /PARTNUMBER_REQUEST_REJECTED/);
assert.match(requestActions, /verificationStatus: "UNVERIFIED"/);
assert.match(requestActions, /publishStatus: "HOLD"/);
assert.match(requestActions, /writeSecurityAudit/);

const productUpdate = read("src/app/api/supplier/product/[id]/route.ts");
assert.match(productUpdate, /产品正在审核中，暂不可修改或重复提交/);
assert.match(productUpdate, /PRODUCT_SUBMITTED_FOR_REVIEW/);
assert.match(productUpdate, /PRODUCT_VERIFICATION_INVALIDATED/);

const editClient = read("src/app/supplier/products/[id]/edit/ProductEditClient.tsx");
assert.match(editClient, /isPending/);
assert.match(editClient, /暂不可修改或重复提交/);
assert.match(editClient, /save\("resubmit"\)/);

const degraded = partNumberRequestPublicityChecks({
  requestStatus: "APPROVED",
  partNumberExists: true,
  pnVerificationStatus: "UNVERIFIED",
  pnPublishStatus: "READY",
  supplier: {
    verifiedStatus: "VERIFIED",
    approvedAt: null,
    approvedBy: null,
    businessLicense: null,
    disabledUserCount: 0,
  },
  productExists: true,
  productStatus: "PUBLISHED",
  productVerificationStatus: "VERIFIED",
  publicProductCount: 0,
});
assert.equal(degraded.find((c) => c.key === "partNumberPublic")?.ok, true);
assert.match(
  degraded.find((c) => c.key === "partNumberTechnical")?.detail || "",
  /待核实/
);
assert.equal(summarizePublicity(degraded).firstFailure?.key, "supplierG1");

const healthy = partNumberRequestPublicityChecks({
  requestStatus: "APPROVED",
  partNumberExists: true,
  pnVerificationStatus: "VERIFIED",
  pnPublishStatus: "READY",
  supplier: {
    verifiedStatus: "VERIFIED",
    approvedAt: new Date(),
    approvedBy: 1,
    businessLicense: "TEST-LICENSE",
    disabledUserCount: 0,
  },
  productExists: true,
  productStatus: "PUBLISHED",
  productVerificationStatus: "VERIFIED",
  publicProductCount: 1,
});
assert.equal(summarizePublicity(healthy).ok, true);

console.log("OPS-02 workflow checks passed");
