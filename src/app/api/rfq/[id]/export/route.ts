import { latestQuoteVersions } from "@/lib/quote-lifecycle";
import { NextRequest, NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { findSessionUser } from "@/lib/session-user";
import { buildQuoteMatrix, buildSupplierColumns, type ComparisonItem, type ComparisonQuote } from "@/lib/rfq-comparison";

export const dynamic = "force-dynamic";

/**
 * 采购商报价导出（.xlsx，exceljs）
 * 权限：仅 RFQ 发布者本人或管理员可导出；未登录 401；他人 403。
 * 数据：RFQ → RFQItem（行）→ Supplier（横向列组）→ QuoteItem（报价）。
 * Sheet1 报价比较：一个采购项目一行、每家供应商一组横向报价列（两层表头、冻结窗格、自动筛选、列宽）。
 * Sheet2 询价明细：RFQItem 全量（无论是否有报价）。
 * Sheet3 供应商汇总：已报价项/覆盖率/币种，不做跨币种金额相加。
 * 件号一律按文本写入（numFmt '@'），防止 Excel 科学计数/前导 0 丢失；
 * 不做任何币种换算，不生成"最佳供应商"结论。
 */

const BASE_HEADER = ["序号", "件号", "产品名称", "品牌", "设备型号", "数量", "单位"];
const FIELD_GROUP = ["单价", "币种", "行金额", "MOQ", "交期", "库存状态", "质保", "付款条件", "Incoterm", "质量等级", "有效期", "备注"];

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const id = parseInt(params.id);
  if (isNaN(id)) {
    return NextResponse.json({ success: false, code: "BAD_REQUEST", message: "无效的询价 ID" }, { status: 400 });
  }

  const s = await auth();
  if (!s?.user) {
    return NextResponse.json({ success: false, code: "UNAUTHORIZED", message: "请先登录后再导出报价" }, { status: 401 });
  }

  const user = await findSessionUser(s, { id: true, role: true, status: true });
  if (!user) {
    return NextResponse.json({ success: false, code: "UNAUTHORIZED", message: "登录凭证无效，请重新登录" }, { status: 401 });
  }
  // 禁用/失效账号不得导出经营数据（R04/R13）。
  if (user.status !== "ACTIVE") {
    return NextResponse.json({ success: false, code: "ACCOUNT_INACTIVE", message: "账号当前不可用" }, { status: 403 });
  }

  const rfq = await prisma.rFQ.findUnique({
    where: { id },
    include: {
      items: { include: { partNumber: true }, orderBy: { seq: "asc" } },
      quotes: { include: { supplier: true, items: { orderBy: { id: "asc" } } } },
    },
  });
  if (!rfq) {
    return NextResponse.json({ success: false, code: "NOT_FOUND", message: "询价不存在" }, { status: 404 });
  }

  // 服务端归属校验：发布者本人或管理员
  const isAdmin = user.role === "ADMIN";
  const isOwner = rfq.userID === user.id;
  if (!isOwner && !isAdmin) {
    return NextResponse.json({ success: false, code: "FORBIDDEN", message: "无权导出该询价的报价" }, { status: 403 });
  }
  // 非管理员只导出正式经营询价；历史 TEST/UNKNOWN 保留在隔离/审计场景，不混入经营导出。
  if (!isAdmin && rfq.businessAuthenticity !== "REAL") {
    return NextResponse.json(
      { success: false, code: "NOT_BUSINESS_RFQ", message: "该询价不是正式经营询价，不能导出" },
      { status: 403 }
    );
  }

  const items = rfq.items as ComparisonItem[];
  const allQuotes = rfq.quotes as ComparisonQuote[];
  const colQuotes = (rfq.businessAuthenticity === "REAL" && ["COLLECTING", "QUOTED"].includes(rfq.status) ? latestQuoteVersions(allQuotes) : []).filter(
    (q) => q.businessAuthenticity === "REAL" && q.status === "PENDING" && (q.items.some((x) => x.unitPrice != null) || q.unitPrice != null)
  );
  const formalQuotes = rfq.businessAuthenticity === "REAL" ? allQuotes.filter(q => q.businessAuthenticity === "REAL") : [];
  // Admin audit access stays separate from formal business quotations.
  const auditQuotes = isAdmin ? allQuotes.filter(q => rfq.businessAuthenticity !== "REAL" || q.businessAuthenticity !== "REAL") : [];
  if (formalQuotes.length === 0 && auditQuotes.length === 0) {
    return NextResponse.json({ success: false, code: "NO_QUOTES", message: "该询价尚未收到可导出的正式报价记录" }, { status: 400 });
  }
  const selectedQuotes = rfq.status === "SELECTED" ? formalQuotes.filter(q => q.status === "ACCEPTED") : [];
  const currentIds = new Set(colQuotes.map(q => q.id));
  const selectedIds = new Set(selectedQuotes.map(q => q.id));

  const supplierCols = buildSupplierColumns(colQuotes).map(sc => ({ ...sc, name: `${sc.name} · V${colQuotes.find(q => q.id === sc.quoteId)!.versionNo}` }));
  const matrix = buildQuoteMatrix(items, colQuotes);
  const totalItems = items.length;
  const lastCol = BASE_HEADER.length + supplierCols.length * FIELD_GROUP.length;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "矿配云";
  workbook.created = new Date();

  // ===== Sheet1 报价比较 =====
  const ws1 = workbook.addWorksheet("报价比较", {
    views: [{ state: "frozen", xSplit: BASE_HEADER.length, ySplit: 4 }], // 冻结左侧 7 列 + 表头 4 行
  });
  // 列宽：件号加宽、备注限宽
  const widths: number[] = [6, 22, 18, 12, 12, 8, 8];
  supplierCols.forEach(() => {
    FIELD_GROUP.forEach((f, i) => {
      widths.push(i === 0 ? 12 : f === "备注" ? 30 : f === "付款条件" ? 14 : f === "库存状态" ? 12 : f === "币种" ? 8 : 10);
    });
  });
  widths.forEach((w, i) => {
    ws1.getColumn(i + 1).width = Math.min(Math.max(w, 6), 40);
  });

  // 标题行 + 导出时间行
  const titleRow = ws1.addRow([`${rfq.rfqNo || `RFQ-${rfq.id}`} 报价比较`]);
  titleRow.getCell(1).font = { bold: true, size: 14 };
  ws1.addRow([`导出时间：${new Date().toISOString().slice(0, 10)}${colQuotes.length === 0 ? "；无当前参与比价报价；请查看已选定或历史记录" : ""}`]);
  // 第一层表头：采购需求信息 + 每个供应商一组
  ws1.addRow([
    ...BASE_HEADER.map(() => "采购需求信息"),
    ...supplierCols.flatMap((sc) => [sc.name, ...Array(FIELD_GROUP.length - 1).fill("")]),
  ]);
  // 第二层表头：具体字段
  ws1.addRow([...BASE_HEADER, ...supplierCols.flatMap(() => FIELD_GROUP)]);

  // 合并：标题行 A1:末列、分组表头行（采购需求信息 + 各供应商组）
  ws1.mergeCells(1, 1, 1, lastCol);
  ws1.mergeCells(3, 1, 3, BASE_HEADER.length);
  supplierCols.forEach((_, i) => {
    const start = BASE_HEADER.length + i * FIELD_GROUP.length;
    ws1.mergeCells(3, start + 1, 3, start + FIELD_GROUP.length);
  });
  // 表头样式
  const groupRow = ws1.getRow(3);
  groupRow.font = { bold: true };
  groupRow.alignment = { horizontal: "center", vertical: "middle" };
  groupRow.height = 22;
  const fieldRow = ws1.getRow(4);
  fieldRow.font = { bold: true };
  fieldRow.alignment = { horizontal: "center", vertical: "middle" };
  fieldRow.height = 20;

  // 数据行：一个 RFQItem 一行
  for (const item of items) {
    const partNo = item.partNumberStr || item.partNumber?.number || "";
    const row: (string | number)[] = [
      item.seq,
      partNo, // 字符串写入，保留前导 0 与字母/横杠
      item.productName || "",
      item.brandName || "",
      item.equipmentModel || "",
      item.quantity,
      item.unit || "",
    ];
    for (const q of colQuotes) {
      const qi = matrix[item.id]?.[q.id] || null;
      const lineAmount = qi?.unitPrice != null
        ? `${qi.currency || q.currency || "CNY"} ${(qi.unitPrice * (qi.quantity || item.quantity)).toFixed(2)}`
        : "未报价";
      row.push(
        qi?.unitPrice ?? "未报价",
        qi?.currency || "—",
        lineAmount,
        qi?.moq ?? "—",
        qi?.leadTime || "—",
        qi?.stockStatus || "—",
        q.warranty || "—",
        q.paymentTerms || "—",
        q.incoterm || "—",
        qi?.quality || "—",
        q.validUntil ? new Date(q.validUntil).toISOString().slice(0, 10) : "未声明",
        qi?.remarks || "—"
      );
    }
    const r = ws1.addRow(row);
    // 件号列（第 2 列）强制文本格式，防止前导 0 丢失/科学计数
    r.getCell(2).numFmt = "@";
  }
  // 自动筛选：从字段表头行（第 4 行）到数据末行
  ws1.autoFilter = { from: { row: 4, column: 1 }, to: { row: ws1.rowCount, column: lastCol } };
  ws1.getRow(1).height = 24;

  // ===== Sheet2 询价明细：RFQItem 全量 =====
  const ws2 = workbook.addWorksheet("询价明细", {
    views: [{ state: "frozen", xSplit: 1, ySplit: 1 }],
  });
  [8, 22, 18, 12, 12, 8, 8, 30].forEach((w, i) => {
    ws2.getColumn(i + 1).width = Math.min(Math.max(w, 6), 40);
  });
  ws2.addRow(["序号", "件号", "产品名称", "品牌", "设备型号", "数量", "单位", "描述"]);
  ws2.getRow(1).font = { bold: true };
  for (const item of items) {
    const r = ws2.addRow([
      item.seq,
      item.partNumberStr || item.partNumber?.number || "",
      item.productName || "",
      item.brandName || "",
      item.equipmentModel || "",
      item.quantity,
      item.unit || "",
      item.description || "",
    ]);
    r.getCell(2).numFmt = "@";
  }
  ws2.autoFilter = { from: { row: 1, column: 1 }, to: { row: ws2.rowCount, column: 8 } };

  // ===== Sheet3 供应商汇总 =====
  const ws3 = workbook.addWorksheet("供应商汇总", {
    views: [{ state: "frozen", xSplit: 1, ySplit: 1 }],
  });
  [18, 10, 10, 12, 14, 18, 18, 12, 10, 24].forEach((w, i) => {
    ws3.getColumn(i + 1).width = Math.min(Math.max(w, 6), 40);
  });
  ws3.addRow(["供应商", "已报价项", "总项目", "报价覆盖率", "报价币种", "已报价小计（按币种，不合并）", "完整报价合计（仅单一币种且报齐）", "有效期", "状态", "备注"]);
  ws3.getRow(1).font = { bold: true };
  for (const q of colQuotes) {
    const quotedItems = q.items.filter((x) => x.unitPrice != null);
    const cnt = quotedItems.length;
    const coverage = totalItems > 0 ? `${((cnt / totalItems) * 100).toFixed(2)}%` : "0.00%";
    const currencySet = Array.from(new Set(quotedItems.map((x) => x.currency || "CNY")));
    const currencies = currencySet.join(" / ");
    const sumByCurrency = new Map<string, number>();
    for (const qi of quotedItems) {
      const cur = qi.currency || "CNY";
      sumByCurrency.set(cur, (sumByCurrency.get(cur) || 0) + (qi.unitPrice || 0) * (qi.quantity || 0));
    }
    const partialText = Array.from(sumByCurrency.entries())
      .map(([cur, amount]) => `${cur} ${amount.toFixed(2)}`).join(" / ") || "—";
    const allItemsQuoted = cnt >= totalItems;
    const completeText = !allItemsQuoted
      ? "未报齐；见已报价小计"
      : currencySet.length > 1
        ? "混合币种；按明细/分组结算，不生成单一总额"
        : q.totalAmount != null
          ? `${currencySet[0] || q.currency || "CNY"} ${q.totalAmount.toFixed(2)}`
          : "未完成/未报价";
    const validText = q.validUntil ? new Date(q.validUntil).toISOString().slice(0, 10) : "未声明";
    ws3.addRow([
      `${q.supplier.shortName || q.supplier.name || ""} · V${q.versionNo}`,
      cnt,
      totalItems,
      coverage,
      currencies || q.currency || "CNY",
      partialText,
      completeText,
      validText,
      q.status || "PENDING",
      q.remarks || "",
    ]);
  }
  ws3.autoFilter = { from: { row: 1, column: 1 }, to: { row: ws3.rowCount, column: 10 } };

  const history = workbook.addWorksheet("报价版本记录");
  history.addRow(["报价ID", "供应商", "版本", "前序报价ID", "状态", "导出分类", "业务真实性"]);
  for (const q of [...formalQuotes, ...auditQuotes]) history.addRow([
    q.id, q.supplier.shortName || q.supplier.name, q.versionNo, q.previousQuoteId, q.status,
    auditQuotes.includes(q) ? "审计记录（非经营）" : currentIds.has(q.id) ? "当前比价" : selectedIds.has(q.id) ? "已选定（不参与当前比价）" : "历史记录（不参与当前比价）",
    q.businessAuthenticity,
  ]);

  // Preserve stored facts, including legacy whole-quote prices. No item split or
  // total is inferred; line currencies and quantities remain on their own rows.
  const addQuoteDetails = (name: string, quotes: ComparisonQuote[]) => {
    if (quotes.length === 0) return;
    const sheet = workbook.addWorksheet(name);
    sheet.addRow([
      "报价ID", "版本", "前序报价ID", "供应商", "状态", "报价主记录金额（单一币种小计；混币为空）", "报价主记录币种（混币受旧结构限制，以明细币种为准）", "报价原数量", "旧整单单价（不拆分）",
      "询价明细ID", "件号", "原明细数量", "原明细单价", "原明细币种", "明细MOQ", "明细交期", "明细库存状态", "明细质量等级", "明细备注",
      "报价MOQ", "报价交期", "报价库存状态", "质保", "付款条件", "贸易条款", "报价备注", "报价有效期", "询价期望交货时间", "询价交货地点", "原报价创建时间",
    ]);
    const dateValue = (value: Date | null) => value ? value.toISOString() : null;
    for (const q of quotes) for (const qi of q.items.length ? q.items : [null]) {
      const item = qi ? items.find(item => item.id === qi.rfqItemId) : null;
      sheet.addRow([
        q.id, q.versionNo, q.previousQuoteId, q.supplier.shortName || q.supplier.name, q.status,
        q.totalAmount, q.currency, q.quantity, q.unitPrice,
        qi?.rfqItemId ?? null, item?.partNumberStr ?? item?.partNumber?.number ?? null,
        qi?.quantity ?? null, qi?.unitPrice ?? null, qi?.currency ?? null, qi?.moq ?? null, qi?.leadTime ?? null,
        qi?.stockStatus ?? null, qi?.quality ?? null, qi?.remarks ?? null,
        q.moq, q.leadTime, q.stockStatus, q.warranty, q.paymentTerms, q.incoterm, q.remarks, dateValue(q.validUntil),
        dateValue(rfq.deliveryDate), rfq.deliveryLocation, dateValue(q.createdAt),
      ]);
      sheet.lastRow!.getCell(11).numFmt = "@";
    }
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: "frozen", ySplit: 1 }];
  };
  addQuoteDetails("已选定报价（不参与当前比价）", selectedQuotes);
  addQuoteDetails("历史报价明细（不参与当前比价）", formalQuotes.filter(q => !currentIds.has(q.id) && !selectedIds.has(q.id)));
  addQuoteDetails("审计报价明细（非经营）", auditQuotes);
  const buf = await workbook.xlsx.writeBuffer();

  // 文件名：rfqNo 已含 RFQ- 前缀（如 RFQ-20260916-003），不再重复拼接 RFQ-
  const dateStr = new Date().toISOString().slice(0, 10);
  const fileBase = `${rfq.rfqNo || `${rfq.id}-${dateStr}`}_报价比较`;
  const filename = `${fileBase}.xlsx`;
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);

  return new NextResponse(Buffer.from(buf), {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="RFQ-export.xlsx"; filename*=UTF-8''${encoded}`,
      "Cache-Control": "no-store",
    },
  });
}
