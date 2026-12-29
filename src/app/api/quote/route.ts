import { CURRENCY_ERROR, normalizeQuoteCurrency } from "@/lib/quote-currency";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { markInvitationQuoted, markSupplierInvitationsQuoted } from "@/lib/rfq-invitation";
import { canTransitionRfq } from "@/lib/rfq-lifecycle";
import { writeBusinessEvent } from "@/lib/analytics";
import { resolveQuoteAccess, lockQuoteActor, recheckQuoteItems, QuoteWriteConflict, quoteLockTimeout,
  checkResubmission, resubmissionResult, bindOrdinaryQuote, assertOrdinaryQuoteBinding } from "@/lib/quote-write";
import { splitStoredUploadUrls, uploadPrincipal, uploadUrlsBelongToPrincipal } from "@/lib/upload-policy";
import { evaluateSupplierQuoteQualification, QuoteQualificationError } from "@/lib/quote-qualification";
import { summarizeQuoteAmounts, singleQuoteCurrency } from "@/lib/quote-amounts";

export async function POST(req: NextRequest) {
  // ===== 1. Canonical supplier write authorization =====
  const access = await resolveQuoteAccess();
  if (!access.ok) return NextResponse.json({ error: access.message, code: access.code }, { status: access.status });
  const uid = access.userId;
  const supplierId = access.supplierId;

  const formData = await req.formData();
  const rfqId = parseInt(String(formData.get("rfqId") || ""));
  if (!rfqId) return NextResponse.json({ error: "缺少询价单 ID" }, { status: 400 });

  // ===== 2. RFQ 可见性与报价资格校验（与 Excel 批量入口共用同一服务端判断）=====
  // RFQ35-QUOTE-QUALIFICATION-01：原有的 REAL 门禁、可见性、询价状态、G1-plus 判断
  // 统一抽取到 @/lib/quote-qualification，普通报价与批量报价共用，避免复制两份规则。
  // 现行结果、拒绝原因（code/reasons）与终态限制保持不变。
  const rfq = await prisma.rFQ.findUnique({ where: { id: rfqId } });
  const qualification = await evaluateSupplierQuoteQualification({ supplierId, rfq });
  if (!qualification.ok) {
    return NextResponse.json(
      { error: qualification.error, code: qualification.code, reasons: qualification.reasons },
      { status: qualification.status }
    );
  }

  // ===== 3. 解析分项报价 =====
  let items: {
    rfqItemId: number;
    unitPrice: number;
    currency: string;
    leadTime: string | null;
    quality: string | null;
    remarks: string | null;
  }[] = [];
  const rawItems = String(formData.get("items") || "[]");
  try {
    items = JSON.parse(rawItems);
    if (!Array.isArray(items)) throw new Error("bad items");
  } catch {
    return NextResponse.json({ error: "报价数据格式错误" }, { status: 400 });
  }
  if (items.length === 0) {
    return NextResponse.json({ error: "请至少提交一项报价" }, { status: 400 });
  }
  for (const [index, it] of items.entries()) {
    const currency = normalizeQuoteCurrency(it?.currency);
    if (!currency) {
      return NextResponse.json({
        code: "INVALID_QUOTE_CURRENCY", row: index + 1, field: "currency",
        error: "第 " + (index + 1) + " 条报价的" + CURRENCY_ERROR,
      }, { status: 400 });
    }
    if (!it?.rfqItemId || !(it.unitPrice > 0)) {
      return NextResponse.json({ error: "存在无效的报价明细（缺少明细或单价无效）" }, { status: 400 });
    }
    it.currency = currency;
  }
  if (new Set(items.map((it) => it.rfqItemId)).size !== items.length) {
    return NextResponse.json({ error: "同一询价明细只能提交一次报价" }, { status: 400 });
  }

  let attachments: string[] = [];
  const rawAtt = String(formData.get("attachments") || "[]");
  try {
    attachments = JSON.parse(rawAtt);
    if (!Array.isArray(attachments)) attachments = [];
  } catch {
    attachments = [];
  }
  attachments = splitStoredUploadUrls(attachments);
  const previousQuote = await prisma.quote.findFirst({
    where: { rfqId, supplierId },
    orderBy: { versionNo: "desc" },
    select: { id: true, versionNo: true, attachments: true, status: true },
  });
  let binding: ReturnType<typeof bindOrdinaryQuote>;
  try {
    binding = bindOrdinaryQuote(previousQuote, {
      intent: formData.get("intent"), expectedQuoteId: formData.get("expectedQuoteId"),
      expectedVersion: formData.get("expectedVersion"), requestId: formData.get("requestId"),
    });
  } catch (error) {
    if (error instanceof QuoteWriteConflict) return NextResponse.json({ code: error.code, error: error.message }, { status: error.httpStatus });
    throw error;
  }
  const resubmit = binding.intent === "RESUBMIT";
  const priorAttachmentValue = previousQuote?.attachments ?? null;
  const previousAttachments = splitStoredUploadUrls(priorAttachmentValue);
  const attachmentPrincipal = uploadPrincipal("SUPPLIER", supplierId);
  if (!uploadUrlsBelongToPrincipal(attachments, "quote-attachment", attachmentPrincipal, resubmit ? [] : previousAttachments)) {
    return NextResponse.json({ error: "报价附件不属于当前供应商或上传用途无效" }, { status: 400 });
  }

  // R04-D05：报价有效期（选填）。历史报价为空即“未知”，不自动补造。
  const validUntilRaw = String(formData.get("validUntil") || "").trim();
  let validUntil: Date | null = null;
  if (validUntilRaw) {
    const parsed = new Date(validUntilRaw.length === 10 ? `${validUntilRaw}T23:59:59.999Z` : validUntilRaw);
    if (Number.isNaN(parsed.getTime())) {
      return NextResponse.json({ error: "报价有效期格式无效" }, { status: 400 });
    }
    validUntil = parsed;
  }

  // token 仅用于归因；邀请必须已绑定当前供应商，不授予 RFQ 访问权限。
  const invitationToken = String(formData.get("invitationToken") || "").trim();

  try {
    // ===== 4. 校验 RFQItem 归属 =====
    const itemIds = items.map((i) => i.rfqItemId);
    const dbItems = await prisma.rFQItem.findMany({
      where: { id: { in: itemIds }, rfqId },
      select: { id: true, quantity: true },
    });
    if (dbItems.length !== itemIds.length) {
      return NextResponse.json({ error: "报价明细与询价单不匹配" }, { status: 400 });
    }

    // ===== 5. 事务：创建/更新 Quote + 替换 QuoteItems + 计算汇总 =====
    const result = await prisma.$transaction(async (tx) => {
      const lockedRfq = await lockQuoteActor(tx, rfqId, access);
      const qtyMap = await recheckQuoteItems(tx, rfqId, dbItems);
      // The RFQ row lock serializes competing submissions; the migration's
      // version/partial unique constraints are the independent database backstop.
      const existing = await tx.quote.findFirst({ where: { rfqId, supplierId }, orderBy: { versionNo: "desc" } });
      const submission = resubmit ? await resubmissionResult(tx, rfqId, supplierId, uid, binding, {
        items: items.map(it => ({ rfqItemId: it.rfqItemId, quantity: qtyMap.get(it.rfqItemId), unitPrice: it.unitPrice, currency: it.currency,
          quality: it.quality || null, leadTime: it.leadTime || null, remarks: it.remarks || null })).sort((a,b) => a.rfqItemId-b.rfqItemId),
        attachments: [...attachments].sort(), validUntil, invitationToken,
      }) : null;
      if (submission?.replay) return { updated: submission.replay, created: false };
      if (resubmit) {
        await checkResubmission(tx, lockedRfq, existing, binding);
        if (attachments.length) {
          const history = await tx.quote.findMany({ where: { rfqId, supplierId }, select: { attachments: true } });
          const used = new Set(history.flatMap(q => splitStoredUploadUrls(q.attachments)));
          if (attachments.some(url => used.has(url))) throw new QuoteWriteConflict("QUOTE_ATTACHMENT_REUSED", "重新报价请重新上传附件");
        }
      } else assertOrdinaryQuoteBinding(existing, binding);
      if (!resubmit && (existing?.attachments ?? null) !== priorAttachmentValue) {
        throw new QuoteWriteConflict("QUOTE_ATTACHMENT_CHANGED", "原报价附件已变更，请刷新后再提交");
      }
      const quote =
        (!resubmit && existing) ||
        (await tx.quote.create({
          data: {
            ...submission?.data,
            rfqId,
            supplierId,
            status: "PENDING",
            validUntil,
            // Inherit the RFQ fact classification. Historical UNKNOWN stays UNKNOWN;
            // TEST RFQs can never create REAL quotes by accident.
            businessAuthenticity: lockedRfq!.businessAuthenticity,
          },
        }));

      if (!resubmit && existing) {
        await tx.quoteItem.deleteMany({ where: { quoteId: quote.id } });
      }

      // 逐项报价
      for (const it of items) {
        const qty = qtyMap.get(it.rfqItemId)!;
        const currency = it.currency;
        await tx.quoteItem.create({
          data: {
            quoteId: quote.id,
            rfqItemId: it.rfqItemId,
            unitPrice: it.unitPrice,
            currency,
            quantity: qty,
            leadTime: it.leadTime || null,
            quality: it.quality || null,
            remarks: it.remarks || null,
          },
        });
      }

      // 单一币种时 totalAmount 是“已报价行小计”（允许部分报价）；混币不跨币种相加。
      const pricedLines = items.map((it) => ({
        unitPrice: it.unitPrice,
        quantity: qtyMap.get(it.rfqItemId)!,
        currency: it.currency,
      }));
      const amountGroups = summarizeQuoteAmounts(pricedLines);
      const quoteCurrency = singleQuoteCurrency(pricedLines);
      const totalAmount = quoteCurrency && amountGroups.length === 1 ? amountGroups[0].amount : null;

      const updated = await tx.quote.update({
        where: { id: quote.id },
        data: {
          quotedCount: items.length,
          totalAmount,
          ...(quoteCurrency ? { currency: quoteCurrency } : {}),
          validUntil,
          attachments: attachments.length ? JSON.stringify(attachments) : null,
          unitPrice: null, // 旧总报价字段置空，统一走分项
          leadTime: null,
        },
      });

      if (lockedRfq!.status === "COLLECTING" && canTransitionRfq("COLLECTING", "QUOTED")) {
        await tx.rFQ.update({ where: { id: rfqId }, data: { status: "QUOTED" } });
      }

      // 仅相同 RFQ、相同已绑定供应商且生命周期允许的邀请可标记 QUOTED。
      if (invitationToken) {
        await markInvitationQuoted(invitationToken, rfqId, supplierId, tx);
      }
      // R04 / WP3：经询价大厅等无 token 入口提交时同样回写邀请状态；不虚构历史查看时间。
      const invitationUpdates = await markSupplierInvitationsQuoted(rfqId, supplierId, tx);
      return { updated, created: resubmit || !existing, invitationUpdates };
    });

    if (result.created) {
      await writeBusinessEvent({ eventType: "QUOTE_CREATE", path: `/rfq/${rfqId}/quote`, userId: uid, entityType: "Quote", entityId: result.updated.id, metadata: { rfqId, supplierId, businessAuthenticity: result.updated.businessAuthenticity } });
    }
    return NextResponse.json({ ok: true, quoteId: result.updated.id });
  } catch (e) {
    // 事务内复核资格失败：还原既有错误原因与 HTTP 语义，事务已回滚。
    const conflict = e instanceof QuoteWriteConflict ? e : quoteLockTimeout(e);
    if (conflict) {
      return NextResponse.json({ error: conflict.message, code: conflict.code }, { status: conflict.httpStatus });
    }
    if (e instanceof QuoteQualificationError) {
      return NextResponse.json(
        { error: e.message, code: e.code, reasons: e.reasons },
        { status: e.httpStatus }
      );
    }
    // 只记录固定原因码：异常对象可能包含报价金额/附件路径等业务值。
    console.error("quote submit failed", { code: "QUOTE_SUBMIT_FAILED" });
    return NextResponse.json({ error: "提交失败，请稍后重试" }, { status: 500 });
  }
}
