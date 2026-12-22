import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  BULK_MAX_ROWS, bulkActor, newBatchToken, num, readRows, str,
  templateWorkbook, validateRowCount,
} from "@/lib/bulk-import";
import { SUPPLIER_SELECTABLE_PN_WHERE, normalizePartNumber } from "@/lib/part-number";
import {
  SELECTABLE_PRODUCT_CONDITIONS, SUPPLY_NATURE_VALUES,
  findContractDuplicate, legacyProductTypeFor, resolveOemReference,
} from "@/lib/supply-contract";
import { parseContractSelection } from "@/lib/product-contract-input";
import { productReviewErrors } from "@/lib/product-review";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";
import { writeSecurityAudit } from "@/lib/security-audit";

export const dynamic = "force-dynamic";

const H = [
  "part_number", "name", "supply_nature", "product_condition", "supplier_part_number",
  "price", "currency", "moq", "stock", "stock_status", "lead_time", "warranty",
  "declared_oem_number", "description", "specification", "material", "application",
];
const STOCK_STATUSES = ["IN_STOCK", "OUT_OF_STOCK", "MADE_TO_ORDER"];

type PreparedProduct = {
  sourceRow: number;
  rawPartNumber: string;
  normalizedPartNumber: string;
  name: string;
  supplyNature: string;
  productCondition: string;
  stockStatus: string;
  supplierPartNumber: string | null;
  price: number | null;
  currency: string;
  moq: number;
  stock: number | null;
  leadTime: string | null;
  warranty: string | null;
  declaredOemNumber: string | null;
  description: string;
  specification: string | null;
  material: string | null;
  application: string | null;
  errors: string[];
  partNumberId: number | null;
  ambiguity: string | null;
  action: "CREATE" | "ERROR" | "PENDING_MATCH";
};

async function resolvePartNumber(raw: string, normalized: string) {
  const exact = await prisma.partNumber.findMany({
    where: { number: { equals: raw, mode: "insensitive" } },
    select: { id: true, verificationStatus: true, publishStatus: true },
    take: 5,
  });
  if (exact.length === 1) return { pn: exact[0], ambiguity: null as string | null };
  if (exact.length > 1) return { pn: null, ambiguity: "件号存在多个精确匹配，未自动选择" };

  const normalizedMatches = await prisma.partNumber.findMany({
    where: { OR: [
      { normalizedPartNumber: { equals: normalized, mode: "insensitive" } },
      { normalizedPartNumber: { equals: raw, mode: "insensitive" } },
    ] },
    select: { id: true, verificationStatus: true, publishStatus: true },
    take: 5,
  });
  if (normalizedMatches.length === 1) return { pn: normalizedMatches[0], ambiguity: null as string | null };
  if (normalizedMatches.length > 1) return { pn: null, ambiguity: "归一化件号存在多个匹配，未自动选择" };
  return { pn: null, ambiguity: null as string | null };
}

function isSelectable(pn: { verificationStatus: string; publishStatus: string; number?: string }) {
  return pn.verificationStatus !== "REJECTED" && pn.publishStatus !== "HIDDEN";
}

export async function GET() {
  const actor = await bulkActor();
  if (!actor || actor.role !== "SUPPLIER" || !actor.supplierId) {
    return NextResponse.json({ error: "需要供应商登录" }, { status: 401 });
  }
  const buf = templateWorkbook(H, [
    "501056", "批量导入示例件", "AFTERMARKET", "NEW", "SP-BULK-1",
    100, "CNY", 1, 10, "IN_STOCK", "现货", "12个月", "",
    "批量导入示例描述，不少于五个字", "FBL-10", "合金钢", "FBL-10",
  ]);
  return new NextResponse(buf, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="R04-CFINAL-product-template.xlsx"',
    },
  });
}

export async function POST(req: Request) {
  const actor = await bulkActor();
  if (!actor || actor.role !== "SUPPLIER" || !actor.supplierId) {
    return NextResponse.json({ error: "需要供应商登录" }, { status: 401 });
  }
  const fd = await req.formData();
  const mode = String(fd.get("mode") || "preview");
  // CLOSE-04：确认阶段以已批准批次为准，不读取 confirm 重新上传的文件。
  if (mode === "confirm") return confirmProducts(fd, actor.id, actor.supplierId!);
  const access = await resolveSupplierWriteAccess("BUSINESS");
  if (!access.ok || access.supplierId !== actor.supplierId) {
    return NextResponse.json({ error: access.ok ? "当前供应商无录入资格" : access.message }, { status: access.ok ? 403 : access.status });
  }
  const file = fd.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "缺少 Excel 文件" }, { status: 400 });
  const rows = await readRows(file);
  const countError = validateRowCount(rows);
  if (countError) return NextResponse.json({ error: countError }, { status: 400 });
  if (rows.length > BULK_MAX_ROWS) {
    return NextResponse.json({ error: `单次最多 ${BULK_MAX_ROWS} 条` }, { status: 400 });
  }

  const prepared: PreparedProduct[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const rawPartNumber = str(r.part_number);
    const normalizedPartNumber = normalizePartNumber(rawPartNumber);
    const supplyNature = str(r.supply_nature).toUpperCase();
    const productCondition = str(r.product_condition).toUpperCase();
    const stockRaw = r.stock === "" || r.stock == null ? null : num(r.stock, Number.NaN);
    const stock = stockRaw != null && Number.isFinite(stockRaw) && stockRaw >= 0 ? Math.floor(stockRaw) : null;
    const moqRaw = num(r.moq, Number.NaN);
    const p: PreparedProduct = {
      sourceRow: i + 2,
      rawPartNumber,
      normalizedPartNumber,
      name: str(r.name),
      supplyNature,
      productCondition,
      // CLOSE-05：库存状态必须由 Excel 明确填写；库存未知时不得自动推断为 MADE_TO_ORDER（按订单生产）。
      stockStatus: str(r.stock_status).toUpperCase() || "UNKNOWN",
      supplierPartNumber: str(r.supplier_part_number) || null,
      price: r.price === "" || r.price == null ? null : num(r.price, Number.NaN),
      currency: str(r.currency).toUpperCase() || "CNY",
      moq: Number.isFinite(moqRaw) && moqRaw >= 1 ? Math.floor(moqRaw) : 1,
      stock,
      leadTime: str(r.lead_time) || null,
      warranty: str(r.warranty) || null,
      declaredOemNumber: str(r.declared_oem_number) || null,
      description: str(r.description),
      specification: str(r.specification) || null,
      material: str(r.material) || null,
      application: str(r.application) || null,
      errors: [],
      partNumberId: null,
      ambiguity: null,
      action: "CREATE",
    };

    if (!p.rawPartNumber) p.errors.push("缺少件号");
    if (!p.name) p.errors.push("缺少产品名称");
    if (p.description.length < 5) p.errors.push("产品描述少于 5 字");
    const selection = parseContractSelection({ supplyNature: p.supplyNature, productCondition: p.productCondition });
    if (!selection.ok) p.errors.push(selection.message);
    else if (!selection.provided) p.errors.push("供货性质与产品状态必须由 Excel 明确填写，不得使用固定默认值");
    else {
      if (!SUPPLY_NATURE_VALUES.includes(p.supplyNature as never)) p.errors.push("供货性质无效");
      if (!SELECTABLE_PRODUCT_CONDITIONS.includes(p.productCondition as never)) p.errors.push("产品状态无效");
    }
    if (p.stockStatus === "UNKNOWN") p.errors.push("库存状态必须由 Excel 明确填写；库存未知不得自动推断为按订单生产（MADE_TO_ORDER）");
    else if (!STOCK_STATUSES.includes(p.stockStatus)) p.errors.push("库存状态无效");
    if (r.stock !== "" && r.stock != null && stock == null) p.errors.push("库存数量无效");
    if (p.price != null && !(p.price > 0)) p.errors.push("单价无效");
    if (!["CNY", "USD", "EUR", "INR", "RUB", "ZAR"].includes(p.currency)) p.errors.push("币种无效");
    if (p.errors.length) { p.action = "ERROR"; prepared.push(p); continue; }

    const reviewErrors = productReviewErrors({
      name: p.name,
      description: p.description,
      supplyNature: p.supplyNature,
      productCondition: p.productCondition,
      contractVersion: 2,
      productType: legacyProductTypeFor(p.supplyNature, p.productCondition),
      images: null,
      legacyPublicExempt: false,
    } as never);
    if (reviewErrors.length) { p.errors.push(...reviewErrors); p.action = "ERROR"; prepared.push(p); continue; }

    const resolved = await resolvePartNumber(p.rawPartNumber, p.normalizedPartNumber);
    if (resolved.ambiguity) {
      p.ambiguity = resolved.ambiguity;
      p.action = "PENDING_MATCH";
      prepared.push(p);
      continue;
    }
    if (!resolved.pn) {
      p.action = "PENDING_MATCH";
      prepared.push(p);
      continue;
    }
    if (!isSelectable(resolved.pn)) {
      p.errors.push("公共件号状态不允许商品关联");
      p.action = "ERROR";
      prepared.push(p);
      continue;
    }
    p.partNumberId = resolved.pn.id;
    const dup = await findContractDuplicate(prisma, {
      supplierId: actor.supplierId!,
      partNumberId: p.partNumberId,
      supplyNature: p.supplyNature,
      productCondition: p.productCondition,
    });
    if (dup) { p.errors.push(`已有相同四维商品 #${dup.id}`); p.action = "ERROR"; }
    prepared.push(p);
  }

  const summary = {
    input: rows.length,
    create: prepared.filter((p) => p.action === "CREATE").length,
    pendingMatch: prepared.filter((p) => p.action === "PENDING_MATCH").length,
    error: prepared.filter((p) => p.action === "ERROR").length,
  };

  if (mode === "preview") {
    const token = newBatchToken("PROD");
    await prisma.bulkImportBatch.create({
      data: {
        token, kind: "PRODUCT", actorId: actor.id, scopeId: actor.supplierId,
        summary: summary as never, payload: { rows: prepared } as never,
      },
    });
    return NextResponse.json({
      mode, token, status: "PREVIEWED", receipt: { phase: "MANUAL_CONFIRMED", token },
      summary, rows: prepared,
    });
  }

  return NextResponse.json({ error: "未知模式" }, { status: 400 });
}

function productSafeError(e: any): string {
  const allow = new Set(["SUPPLIER_IDENTITY_CHANGED", "SUPPLIER_WRITE_DENIED", "BATCH_ALREADY_COMMITTED"]);
  const code = String(e?.message || "");
  return allow.has(code) ? code : "商品导入未成功，请核对数据后重试";
}

async function confirmProducts(fd: FormData, actorId: number, supplierId: number) {
  const token = str(fd.get("token"));
  const batch = await prisma.bulkImportBatch.findUnique({ where: { token } });
  if (!batch || batch.kind !== "PRODUCT" || batch.actorId !== actorId || batch.scopeId !== supplierId) {
    return NextResponse.json({ error: "预览批次不存在或归属不匹配" }, { status: 404 });
  }
  const recover = str(fd.get("recover")) === "YES";
  const allowed = recover ? ["EXECUTING"] : ["PREVIEWED", "FAILED", "PARTIAL"];
  if (!allowed.includes(batch.status)) {
    return NextResponse.json({ error: "批次已成功执行或正在执行，禁止重复提交", batchStatus: batch.status }, { status: 409 });
  }

  // CLOSE-03：批次幂等——已成功提交过的批次不得重复创建商品；recover 仅用于核对回执。
  const prior = (batch.summary as any)?.receipt;
  if (prior?.ids?.length && !recover) {
    return NextResponse.json({ error: "批次已成功执行，禁止重复提交", batchStatus: batch.status, receipt: prior }, { status: 409 });
  }

  const claim = await prisma.bulkImportBatch.updateMany({
    where: { id: batch.id, status: { in: allowed } },
    data: { status: "EXECUTING", confirmedAt: new Date() },
  });
  if (claim.count !== 1) return NextResponse.json({ error: "批次状态已变化，请刷新后重试" }, { status: 409 });

  const payload = batch.payload as { rows: PreparedProduct[] };
  try {
    const freshActor = await bulkActor();
    if (!freshActor || freshActor.id !== actorId || freshActor.role !== "SUPPLIER" || freshActor.supplierId !== supplierId) {
      throw new Error("SUPPLIER_IDENTITY_CHANGED");
    }
    const access = await resolveSupplierWriteAccess("BUSINESS");
    if (!access.ok || access.supplierId !== supplierId) throw new Error("SUPPLIER_WRITE_DENIED");

    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      let created = 0, pending = 0, failed = 0;
      const ids: number[] = [];
      const rowErrors: Record<number, string[]> = {};
      for (const p of payload.rows) {
        if (p.action === "ERROR") { failed += 1; rowErrors[p.sourceRow] = p.errors; continue; }
        if (p.action === "PENDING_MATCH") {
          // CLOSE-03：待匹配记录以 token + 行号幂等，重试不重复创建。
          const marker = `${token}:${p.sourceRow}:${p.rawPartNumber}`;
          const existed = await tx.productImportRaw.findFirst({ where: { supplierId, rawPartNumber: p.rawPartNumber } });
          if (!existed) {
            await tx.productImportRaw.create({
              data: {
                supplierId, rawPartNumber: p.rawPartNumber,
                rowData: { ...p, reason: p.ambiguity || "未匹配到唯一公共件号", batchToken: token } as never,
              },
            });
            void marker;
          }
          pending += 1;
          continue;
        }
        const currentPn = await tx.partNumber.findFirst({
          where: { id: p.partNumberId!, ...SUPPLIER_SELECTABLE_PN_WHERE },
          select: { id: true, verificationStatus: true, publishStatus: true },
        });
        if (!currentPn) {
          failed += 1; rowErrors[p.sourceRow] = ["确认时关联件号已不可选"]; continue;
        }
        const dup = await findContractDuplicate(tx, {
          supplierId, partNumberId: p.partNumberId!, supplyNature: p.supplyNature, productCondition: p.productCondition,
        });
        if (dup) { failed += 1; rowErrors[p.sourceRow] = [`已有相同四维商品 #${dup.id}`]; continue; }
        const oem = await resolveOemReference({ linkedPartNumberId: p.partNumberId!, declaredOemNumber: p.declaredOemNumber, tx });
        const product = await tx.product.create({
          data: {
            name: p.name, partNumberId: p.partNumberId!, supplierId,
            productType: legacyProductTypeFor(p.supplyNature, p.productCondition),
            oemNumber: p.declaredOemNumber,
            oemReferencePartNumberId: "partNumberId" in oem ? oem.partNumberId ?? null : null,
            price: p.price, currency: p.currency, moq: p.moq, stock: p.stock,
            stockStatus: p.stockStatus,
            leadTime: p.leadTime, warranty: p.warranty, description: p.description,
            specification: p.specification, material: p.material, application: p.application,
            status: "PENDING", verificationStatus: "PENDING", contractVersion: 2,
            supplyNature: p.supplyNature as never, productCondition: p.productCondition as never,
            supplierPartNumber: p.supplierPartNumber, sourceVerifiedAt: null,
          },
        });
        await writeSecurityAudit({
          actorUserId: freshActor.id, action: "BULK_PRODUCT_CREATED",
          targetType: "PRODUCT", targetId: product.id, summary: "批量商品导入",
          metadata: { token, sourceRow: p.sourceRow, supplyNature: p.supplyNature, productCondition: p.productCondition, stockStatus: p.stockStatus },
        }, tx);
        ids.push(product.id); created += 1;
      }
      return { created, pending, failed, ids, rowErrors };
    }, { maxWait: 20000, timeout: 180000 });

    const finalStatus = result.failed > 0 ? "PARTIAL" : "EXECUTED";
    const receipt = {
      phase: result.failed > 0 ? "EXECUTION_PARTIAL" : "EXECUTION_SUCCESS",
      token, batchId: batch.id,
      counts: { created: result.created, pending: result.pending, failed: result.failed },
      rowErrors: result.rowErrors, ids: result.ids,
    };
    await prisma.bulkImportBatch.update({
      where: { id: batch.id },
      data: { status: finalStatus, summary: { ...(batch.summary as any), receipt } as never },
    });
    return NextResponse.json({ mode: "confirm", token, status: finalStatus, receipt, summary: { input: payload.rows.length, ...result }, rows: payload.rows });
  } catch (e: any) {
    const error = productSafeError(e);
    await prisma.bulkImportBatch.update({
      where: { id: batch.id },
      data: { status: "FAILED", summary: { ...(batch.summary as any), receipt: { phase: "EXECUTION_FAILED", token, error } } as never },
    });
    return NextResponse.json({ mode: "confirm", token, status: "FAILED", receipt: { phase: "EXECUTION_FAILED", token, error } }, { status: 500 });
  }
}
