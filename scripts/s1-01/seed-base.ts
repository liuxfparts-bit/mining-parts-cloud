/**
 * KPY-V2-S1-01 合成夹具：基线主数据（品牌 / 设备 / 供应商 / 账号 / 合成私证）
 * 全部为合成标识，不含真实客户、真实 OEM 资料或生产数据。
 * 用法：npx tsx scripts/s1-01/seed-base.ts
 */
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { mkdir, writeFile } from "fs/promises";
import path from "path";

const prisma = new PrismaClient();

const UPLOAD_ROOT = process.env.KPY_UPLOAD_ROOT || "H:\\\\KPY-V2-S1-01-ISO-20261204\\\\_iso\\\\uploads";
const EVIDENCE_SCOPE = "product-source-evidence"; // 与 SOURCE_EVIDENCE_SCOPE 一致

async function main() {
  const out: Record<string, any> = {};

  const brandA = await prisma.brand.upsert({
    where: { slug: "synbrand-a" },
    update: {},
    create: { slug: "synbrand-a", name: "SYNBRAND-A", nameEn: "SYNBRAND-A", country: "SYN", status: "ACTIVE" },
  });
  const brandB = await prisma.brand.upsert({
    where: { slug: "synbrand-b" },
    update: {},
    create: { slug: "synbrand-b", name: "SYNBRAND-B", nameEn: "SYNBRAND-B", country: "SYN", status: "ACTIVE" },
  });

  const eq1 = await prisma.equipment.upsert({
    where: { model: "SYN-MB670" },
    update: {},
    create: {
      slug: "syn-mb670", brandId: brandA.id, model: "SYN-MB670", name: "合成掘锚机", nameEn: "SYN Bolter Miner",
      equipmentType: "Bolter Miner", status: "ACTIVE",
    },
  });
  const eq2 = await prisma.equipment.upsert({
    where: { model: "SYN-LS190" },
    update: {},
    create: {
      slug: "syn-ls190", brandId: brandA.id, model: "SYN-LS190", name: "合成铲运机", nameEn: "SYN LHD",
      equipmentType: "LHD", status: "ACTIVE",
    },
  });
  const eqInactive = await prisma.equipment.upsert({
    where: { model: "SYN-INACTIVE-1" },
    update: {},
    create: {
      slug: "syn-inactive-1", brandId: brandA.id, model: "SYN-INACTIVE-1", name: "合成停用设备",
      equipmentType: "Shearer", status: "INACTIVE",
    },
  });

  const supplierA = await prisma.supplier.upsert({
    where: { slug: "syn-supplier-a" },
    update: {},
    create: {
      slug: "syn-supplier-a", name: "合成供应商A", shortName: "合成A", province: "SYN",
      mainBusiness: "合成件号供应链测试", verifiedStatus: "VERIFIED",
    },
  });
  const supplierB = await prisma.supplier.upsert({
    where: { slug: "syn-supplier-b" },
    update: {},
    create: {
      slug: "syn-supplier-b", name: "合成供应商B", shortName: "合成B", province: "SYN",
      mainBusiness: "合成件号供应链测试", verifiedStatus: "VERIFIED",
    },
  });

  const pw = await bcrypt.hash("S1-Iso-Test-Pass-20261204", 10);
  const admin = await prisma.user.upsert({
    where: { email: "s1-syn-admin@example.invalid" },
    update: { passwordHash: pw, status: "ACTIVE" },
    create: { email: "s1-syn-admin@example.invalid", name: "S1合成测试管理员", role: "ADMIN", passwordHash: pw, status: "ACTIVE" },
  });
  const supplierUserA = await prisma.user.upsert({
    where: { email: "s1-syn-supplier-a@example.invalid" },
    update: { passwordHash: pw, status: "ACTIVE" },
    create: { email: "s1-syn-supplier-a@example.invalid", name: "S1合成供应商A账号", role: "SUPPLIER", supplierId: supplierA.id, passwordHash: pw, status: "ACTIVE" },
  });
  const supplierUserB = await prisma.user.upsert({
    where: { email: "s1-syn-supplier-b@example.invalid" },
    update: { passwordHash: pw, status: "ACTIVE" },
    create: { email: "s1-syn-supplier-b@example.invalid", name: "S1合成供应商B账号", role: "SUPPLIER", supplierId: supplierB.id, passwordHash: pw, status: "ACTIVE" },
  });
  const disabledUser = await prisma.user.upsert({
    where: { email: "s1-syn-disabled@example.invalid" },
    update: { passwordHash: pw, status: "DISABLED" },
    create: { email: "s1-syn-disabled@example.invalid", name: "S1合成禁用账号", role: "SUPPLIER", supplierId: supplierA.id, passwordHash: pw, status: "DISABLED" },
  });

  // 合成私证：一个 PDF 占位件，写入隔离上传目录的私有用途子目录
  const evidenceDir = path.join(UPLOAD_ROOT, EVIDENCE_SCOPE, `supplier-${supplierA.id}`);
  await mkdir(evidenceDir, { recursive: true });
  const fileName = `${Date.now()}-a1b2c3d4e5f6.pdf`;
  const pdfBody = Buffer.from(
    "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
      "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
    "utf8"
  );
  const pdfPath = path.join(evidenceDir, fileName);
  await writeFile(pdfPath, pdfBody);
  const evidenceUrl = `/uploads/${EVIDENCE_SCOPE}/supplier-${supplierA.id}/${fileName}`;

  // 私证 ACL 测试的载体件号（仅夹具前置，走公开资格谓词但未获核准投影 → 不对公众可见）
  const carrier = await prisma.partNumber.upsert({
    where: { number: "SYN-SEED-CARRIER-01" },
    update: {},
    create: {
      number: "SYN-SEED-CARRIER-01",
      slug: "syn-seed-carrier-01",
      name: "合成私证载体件号",
      category: "SYNTHETIC-CATEGORY",
      brandId: brandA.id,
      normalizedPartNumber: "SYNSEEDCARRIER01",
      verificationStatus: "UNVERIFIED",
      publishStatus: "READY",
      evidenceSummary: "SYNTHETIC-S1-01-FIXTURE",
      sourceFiles: JSON.stringify(["SYN-EV-CARRIER"]),
    },
  });

  const product = await prisma.product.upsert({
    where: { id: 900001 },
    update: { sourceEvidence: [{ url: evidenceUrl, name: "SYNTHETIC-EVIDENCE.pdf", size: 0, mime: "application/pdf", uploadedAt: "2026-12-04T00:00:00.000Z" }] as any },
    create: {
      id: 900001,
      partNumberId: carrier.id,
      supplierId: supplierA.id,
      name: "合成证据绑定产品",
      price: 100,
      verificationStatus: "VERIFIED",
      sourceEvidence: [{ url: evidenceUrl, name: "SYNTHETIC-EVIDENCE.pdf", size: 0, mime: "application/pdf", uploadedAt: "2026-12-04T00:00:00.000Z" }] as any,
    } as any,
  });

  out.brandA = brandA.id; out.brandB = brandB.id;
  out.equipment = { active1: eq1.id, active2: eq2.id, inactive: eqInactive.id };
  out.suppliers = { a: supplierA.id, b: supplierB.id };
  out.users = { admin: admin.id, supplierA: supplierUserA.id, supplierB: supplierUserB.id, disabled: disabledUser.id };
  out.evidence = { url: evidenceUrl, path: pdfPath, sha256: null, productId: product.id };
  console.log(JSON.stringify(out, null, 2));
}

main().finally(() => prisma.$disconnect());


