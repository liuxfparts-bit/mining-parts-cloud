import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { bulkActor, newBatchToken, num, readRows, str, templateWorkbook, validateRowCount } from "@/lib/bulk-import";
import { requireVerifiedBuyer } from "@/lib/buyer-company";
import { OPERATING_AUTHENTICITY } from "@/lib/rfq-operating";
import { writeSecurityAudit } from "@/lib/security-audit";

export const dynamic = "force-dynamic";

const H = [
  "title", "brand", "model", "product_name", "part_number", "quantity", "unit",
  "description", "contact_name", "contact_phone", "visibility", "business_authenticity",
];
const VISIBILITIES = ["PUBLIC", "MATCHED_SUPPLIERS", "PRIVATE"];

type PreparedRfqRow = {
  sourceRow: number;
  brandName: string | null;
  equipmentModel: string | null;
  productName: string | null;
  partNumberStr: string | null;
  quantity: number;
  unit: string;
  description: string | null;
  visibility: string;
  businessAuthenticity: string;
  errors: string[];
};

type RfqPayload = {
  rows: PreparedRfqRow[]; title: string; contactName: string; contactPhone: string;
  visibility: string; businessAuthenticity: string;
};

function safeError(e: any): string {
  const allow = new Set([
    "BUYER_IDENTITY_CHANGED", "BUYER_COMPANY_CHANGED", "RFQ_BUSINESS_FLAG_CHANGED",
    "NO_VALID_RFQ_ITEMS", "RFQ_ALREADY_COMMITTED", "BUYER_NOT_QUALIFIED",
  ]);
  const code = String(e?.message || "");
  return allow.has(code) ? code : "询价创建未成功，请核对数据后重试";
}

export async function GET() {
  const actor = await bulkActor();
  if (!actor || actor.role !== "BUYER") return NextResponse.json({ error: "需要采购商登录" }, { status: 401 });
  const buf = templateWorkbook(H, [
    "C-FINAL 批量询价示例", "比塞洛斯", "FBL-10", "磨损指示器针", "501056", 10,
    "pcs", "批量导入描述", "R03测试采购员", "13800000003", "PUBLIC", OPERATING_AUTHENTICITY,
  ]);
  return new NextResponse(buf, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="R04-CFINAL-rfq-template.xlsx"',
    },
  });
}

export async function POST(req: Request) {
  const actor = await bulkActor();
  if (!actor || actor.role !== "BUYER") return NextResponse.json({ error: "需要采购商登录" }, { status: 401 });
  const gate = await requireVerifiedBuyer(actor.id);
  if (!gate.allowed || !gate.company) return NextResponse.json({ error: gate.reason || "企业认证未通过" }, { status: 403 });

  const fd = await req.formData();
  const mode = String(fd.get("mode") || "preview");

  // CLOSE-04：确认阶段以已批准批次为准，不读取 confirm 重新上传的文件。
  if (mode === "confirm") return confirmRfq(fd, actor.id);

  const file = fd.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "缺少 Excel 文件" }, { status: 400 });
  const rows = await readRows(file);
  const countError = validateRowCount(rows);
  if (countError) return NextResponse.json({ error: countError }, { status: 400 });
  const formTitle = str(fd.get("title"));
  const formContactName = str(fd.get("contactName"));
  const formContactPhone = str(fd.get("contactPhone"));
  const formVisibility = str(fd.get("visibility")).toUpperCase();
  const formAuthenticity = str(fd.get("businessAuthenticity")).toUpperCase();

  const prepared: PreparedRfqRow[] = rows.map((r, i) => {
    const rawQuantity = num(r.quantity, Number.NaN);
    const p: PreparedRfqRow = {
      sourceRow: i + 2,
      brandName: str(r.brand) || null,
      equipmentModel: str(r.model) || null,
      productName: str(r.product_name) || null,
      partNumberStr: str(r.part_number) || null,
      quantity: Number.isSafeInteger(rawQuantity) ? rawQuantity : 0,
      unit: str(r.unit) || "pcs",
      description: str(r.description) || null,
      visibility: str(r.visibility).toUpperCase() || formVisibility,
      businessAuthenticity: str(r.business_authenticity).toUpperCase() || formAuthenticity,
      errors: [],
    };
    if (!p.productName && !p.partNumberStr && !p.brandName) p.errors.push("明细缺少配件名称、件号或品牌");
    if (!Number.isSafeInteger(rawQuantity) || rawQuantity <= 0) p.errors.push("数量必须是用户原始的正整数，禁止自动改写");
    if (!VISIBILITIES.includes(p.visibility)) p.errors.push("可见范围无效");
    if (p.businessAuthenticity !== OPERATING_AUTHENTICITY) {
      p.errors.push("批量询价入口仅接受已认证采购商的真实经营标识 REAL，不接受或改写其他值");
    }
    return p;
  });

  const visibilities = Array.from(new Set(prepared.map((p) => p.visibility)));
  const authenticities = Array.from(new Set(prepared.map((p) => p.businessAuthenticity)));
  const batchError = visibilities.length !== 1
    ? "同一批次不得出现多个可见范围"
    : authenticities.length !== 1
      ? "同一批次不得出现多个真实性标识"
      : null;
  const title = formTitle || str(rows[0]?.title) || "C-FINAL 批量导入询价";
  const contactName = formContactName || str(rows[0]?.contact_name);
  const contactPhone = formContactPhone || str(rows[0]?.contact_phone);
  if (!contactName || !contactPhone) return NextResponse.json({ error: "联系人与电话必填" }, { status: 400 });
  if (batchError) return NextResponse.json({ error: batchError }, { status: 400 });

  const valid = prepared.filter((p) => p.errors.length === 0);
  const summary = {
    input: rows.length,
    valid: valid.length,
    error: prepared.length - valid.length,
    title,
    visibility: visibilities[0] || null,
    businessAuthenticity: authenticities[0] || null,
  };

  const token = newBatchToken("RFQ");
  await prisma.bulkImportBatch.create({
    data: {
      token, kind: "RFQ", actorId: actor.id, scopeId: gate.company.id,
      summary: summary as never,
      payload: { rows: prepared, title, contactName, contactPhone, visibility: summary.visibility, businessAuthenticity: summary.businessAuthenticity } as never,
    },
  });
  return NextResponse.json({
    mode, token, status: "PREVIEWED", receipt: { phase: "MANUAL_CONFIRMED", token },
    summary, rows: prepared,
  });
}

async function confirmRfq(fd: FormData, actorId: number) {
  const token = str(fd.get("token"));
  const batch = await prisma.bulkImportBatch.findUnique({ where: { token } });
  if (!batch || batch.kind !== "RFQ" || batch.actorId !== actorId) {
    return NextResponse.json({ error: "预览批次不存在" }, { status: 404 });
  }
  const recover = str(fd.get("recover")) === "YES";
  let statusFilter = ["PREVIEWED", "FAILED", "PARTIAL"];
  if (recover) statusFilter = ["EXECUTING"];
  const statusCheck = recover ? ["EXECUTING"] : ["PREVIEWED", "FAILED", "PARTIAL"];
  if (!statusCheck.includes(batch.status)) {
    return NextResponse.json({ error: "批次已成功执行或正在执行，禁止重复提交", batchStatus: batch.status }, { status: 409 });
  }

  const payload = batch.payload as RfqPayload;
  const claim = await prisma.bulkImportBatch.updateMany({
    where: { id: batch.id, status: { in: statusFilter } },
    data: { status: "EXECUTING", confirmedAt: new Date() },
  });
  if (claim.count !== 1) return NextResponse.json({ error: "批次状态已变化，请刷新后重试" }, { status: 409 });

  try {
    const freshActor = await bulkActor();
    if (!freshActor || freshActor.id !== actorId || freshActor.role !== "BUYER") throw new Error("BUYER_IDENTITY_CHANGED");
    const freshGate = await requireVerifiedBuyer(freshActor.id);
    if (!freshGate.allowed || !freshGate.company || freshGate.company.id !== batch.scopeId) {
      throw new Error("BUYER_COMPANY_CHANGED");
    }
    if (!VISIBILITIES.includes(payload.visibility) || payload.businessAuthenticity !== OPERATING_AUTHENTICITY) {
      throw new Error("RFQ_BUSINESS_FLAG_CHANGED");
    }
    const good = payload.rows.filter((p) => p.errors.length === 0);
    if (!good.length) throw new Error("NO_VALID_RFQ_ITEMS");

    // CLOSE-03：批次幂等——已提交过的批次禁止再次创建 RFQ（除非显式 recover 核对）。
    const prior = (batch.summary as any)?.receipt;
    if (prior?.rfqId && !recover) throw new Error("RFQ_ALREADY_COMMITTED");

    const result = await prisma.$transaction(async (tx) => {
      // 幂等键复核：同 token 的 RFQ 已存在则不再创建。
      const dup = await tx.rFQ.findFirst({ where: { rfqNo: { startsWith: `RFQ-CB-${token}` } } });
      if (dup) return { rfqId: dup.id, rfqNo: dup.rfqNo, items: (await tx.rFQItem.count({ where: { rfqId: dup.id } })), status: "EXECUTED" };
      const now = new Date();
      const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const dayCount = await tx.rFQ.count({ where: { createdAt: { gte: dayStart } } });
      const first = good[0];
      const rfq = await tx.rFQ.create({
        data: {
          title: payload.title, userID: freshActor.id, companyID: freshGate.company!.id,
          brandName: first.brandName,
          equipmentModel: first.equipmentModel, productName: first.productName,
          partNumberStr: first.partNumberStr, quantity: first.quantity, unit: first.unit,
          description: first.description || "", contactName: payload.contactName, contactPhone: payload.contactPhone,
          visibility: payload.visibility,
          status: "COLLECTING",
          businessAuthenticity: payload.businessAuthenticity as never,
          matchedSuppliers: payload.visibility === "MATCHED_SUPPLIERS" ? "[]" : null,
          rfqNo: `RFQ-CB-${token}-${ymd}-${String(dayCount + 1).padStart(3, "0")}`,
        },
      });
      for (const [i, p] of good.entries()) {
        await tx.rFQItem.create({
          data: {
            rfqId: rfq.id, seq: i + 1, brandName: p.brandName, equipmentModel: p.equipmentModel,
            productName: p.productName, partNumberStr: p.partNumberStr, quantity: p.quantity,
            unit: p.unit, description: p.description,
          },
        });
      }
      await writeSecurityAudit({
        actorUserId: freshActor.id,
        action: "BULK_RFQ_CREATED",
        targetType: "RFQ",
        targetId: rfq.id,
        summary: "批量询价创建",
        metadata: { token, visibility: payload.visibility, businessAuthenticity: payload.businessAuthenticity, items: good.length },
      }, tx);
      return { rfqId: rfq.id, rfqNo: rfq.rfqNo, items: good.length, status: "EXECUTED" };
    }, { maxWait: 20000, timeout: 180000 });

    const receipt = { phase: "EXECUTION_SUCCESS", token, ...result };
    await prisma.bulkImportBatch.update({
      where: { id: batch.id },
      data: { status: "EXECUTED", summary: { ...(batch.summary as any), receipt, result } as never },
    });
    return NextResponse.json({ mode: "confirm", token, status: "EXECUTED", receipt, rfqId: result.rfqId, rfqNo: result.rfqNo, items: result.items });
  } catch (e: any) {
    const error = safeError(e);
    await prisma.bulkImportBatch.update({
      where: { id: batch.id },
      data: { status: "FAILED", summary: { ...(batch.summary as any), receipt: { phase: "EXECUTION_FAILED", token, error } } as never },
    });
    return NextResponse.json({ mode: "confirm", token, status: "FAILED", receipt: { phase: "EXECUTION_FAILED", token, error } }, { status: 500 });
  }
}
