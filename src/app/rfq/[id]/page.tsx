import { supplierResubmissionTargets } from "@/lib/quote-write";
import { latestQuoteVersions } from "@/lib/quote-lifecycle";
import Link from "next/link";
import { prisma } from "@/lib/db";
import { auth } from "@/lib/auth";
import { canUserReadRfq } from "@/lib/rfq-supplier-access";
import { canSupplierOperateRfq, isOperatingRfq } from "@/lib/rfq-operating";
import { notFound } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import StatusBadge from "@/components/StatusBadge";
import {
  RFQ_DETAIL_BASE_SELECT,
  RFQ_QUOTE_VIEW_SELECT,
  canDiscloseAllQuotes,
  canDiscloseContact,
  canDiscloseItemDetail,
  parseQuoteAttachments,
  parseRfqItemImages,
  resolveRfqViewMode,
  sanitizePublicText,
} from "@/lib/rfq-dto";

export const dynamic = "force-dynamic";

const purchaseTypeMap: Record<string, string> = {
  STOCK: "现货采购",
  NORMAL: "常规采购",
  URGENT: "紧急采购",
  LONG_TERM: "长期采购",
  PROJECT: "项目采购",
};

export default async function RFQDetailPage({ params }: { params: { id: string } }) {
  const id = parseInt(params.id);
  if (isNaN(id)) notFound();

  // 权限隔离：供应商只能看到自己的报价；报价汇总/比价仅询价发布者或管理员可见。
  const s = await auth();
  const uid = s?.user ? parseInt(String((s.user as any).id)) : null;
  const me = uid
    ? await prisma.user.findUnique({
        where: { id: uid },
        select: { id: true, role: true, status: true, supplierId: true, buyerCompanyId: true },
      })
    : null;
  // 禁用账号不得沿用旧会话读取受保护对象。
  const activeMe = me && me.status === "ACTIVE" ? me : null;
  const accessUser = activeMe
    ? { id: activeMe.id, role: activeMe.role, supplierId: activeMe.supplierId, buyerCompanyId: activeMe.buyerCompanyId }
    : null;

  // C 线：显式字段白名单（禁止 include 整行），联系人/图片/描述按视图裁剪。
  const rfq = await prisma.rFQ.findUnique({
    where: { id },
    select: RFQ_DETAIL_BASE_SELECT,
  });
  if (!rfq) notFound();

  // Canonical RFQ read authorization. Non-public RFQs fail closed before rendering.
  const allowed = canUserReadRfq(rfq, accessUser);
  if (!allowed) notFound();

  // C02：区分"真实同企业成员"与"仅能读公共需求的其它采购方"。
  // 只有发布者本人 / 同一 buyerCompany 的成员 / 被授权供应商才获得对象级视图；
  // 其它登录用户即使能读这条公共需求，也只按 PUBLIC 视图渲染。
  const isOwner = rfq.userID !== null && rfq.userID !== undefined && activeMe?.id === rfq.userID;
  const isCompanyMember =
    !!activeMe &&
    activeMe.role === "BUYER" &&
    rfq.companyID !== null &&
    rfq.companyID !== undefined &&
    rfq.companyID === activeMe.buyerCompanyId;
  const isMatchedSupplier =
    !!activeMe && activeMe.role === "SUPPLIER" && canSupplierOperateRfq(rfq as any, activeMe.supplierId);

  // C-F02：供应商视图属经营入口，只对 REAL 记录开放；
  // 历史 TEST/UNKNOWN 仍可由管理员与发布者审计读取，但不向供应商展示。
  if (activeMe?.role === "SUPPLIER" && !isMatchedSupplier && !isOperatingRfq(rfq)) notFound();
  const view = resolveRfqViewMode({
    role: activeMe?.role ?? null,
    isOwner,
    isCompanyMember,
    isMatchedSupplier,
  });
  const showContact = canDiscloseContact(view);
  const showItemDetail = canDiscloseItemDetail(view);
  const canSeeAllQuotes = canDiscloseAllQuotes(view);
  const isSupplier = view === "SUPPLIER";
  // C03：匿名/公开视图对自由文本做联系方式脱敏，保留正常采购信息。
  const isPublicView = view === "PUBLIC";
  const safeText = (value: string | null | undefined, max = 200, redactPhoneDigits = true) =>
    isPublicView ? sanitizePublicText(value, { max, redactPhoneDigits }) : (value ?? null);
  const displayTitle = safeText(rfq.title, 200) ?? "";

  // 报价只在有权视图下查询：发布者/管理员全见，供应商仅自己的；其余不加载私有数据。
  const quotes =
    canSeeAllQuotes || isSupplier
      ? await prisma.quote.findMany({
          where: { rfqId: id, ...(isSupplier ? { supplierId: activeMe!.supplierId as number } : {}) },
          select: RFQ_QUOTE_VIEW_SELECT,
          orderBy: { id: "asc" },
        })
      : [];
  const currentQuotes = rfq.businessAuthenticity === "REAL" && ["COLLECTING", "QUOTED"].includes(rfq.status)
    ? latestQuoteVersions(quotes).filter(q => q.businessAuthenticity === "REAL" && q.status === "PENDING") : [];
  const mySupplierId: number | null = isSupplier ? (activeMe!.supplierId as number) : null;

  const resubmitId = mySupplierId ? (await supplierResubmissionTargets(mySupplierId, [id])).get(id) : undefined;

  // ===== 分项比价：同一 RFQItem + 同一币种才排名（升序），供应商视角不可见 =====
  type RankCell = { price: number; currency: string; rank: number | null };
  const itemRanks: Record<number, Record<number, RankCell>> = {};
  for (const item of rfq.items) {
    const cells: { qId: number; price: number; currency: string }[] = [];
    for (const q of currentQuotes) {
      const qi = q.items.find((x) => x.rfqItemId === item.id);
      if (qi?.unitPrice != null) cells.push({ qId: q.id, price: qi.unitPrice, currency: qi.currency });
    }
    const byCur = new Map<string, { qId: number; price: number }[]>();
    for (const c of cells) {
      if (!byCur.has(c.currency)) byCur.set(c.currency, []);
      byCur.get(c.currency)!.push({ qId: c.qId, price: c.price });
    }
    const row: Record<number, RankCell> = {};
    for (const cur of Array.from(byCur.keys())) {
      const arr = byCur.get(cur)!;
      const sorted = [...arr].sort((a, b) => a.price - b.price);
      sorted.forEach((p, idx) => {
        row[p.qId] = { price: p.price, currency: cur, rank: idx + 1 };
      });
    }
    itemRanks[item.id] = row;
  }
  const quotedSuppliers = currentQuotes.filter((q) => q.items.some(item => item.unitPrice != null) || q.unitPrice != null).length;

  function RankBadge({ rank }: { rank: number }) {
    if (rank === 1) return <span className="ml-1" title="价格第 1 名">🥇</span>;
    if (rank === 2) return <span className="ml-1" title="价格第 2 名">🥈</span>;
    if (rank === 3) return <span className="ml-1" title="价格第 3 名">🥉</span>;
    return <span className="ml-1 text-[10px] text-muted">#{rank}</span>;
  }

  return (
    <div className="container py-[42px]">
      <div className="max-w-[900px] mx-auto">
        <div className="bg-white border border-line rounded-lg p-8 mb-6">
          <div className="flex items-start justify-between mb-4 flex-wrap gap-2">
            <div>
              <h1 className="text-2xl font-bold">{displayTitle}</h1>
              {rfq.rfqNo && <p className="text-xs font-mono text-muted mt-1">{rfq.rfqNo}</p>}
            </div>
            <StatusBadge domain="rfqStatus" value={rfq.status} />
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm mb-6">
            <div><span className="text-muted">明细项数：</span>{rfq.items.length} 项</div>
            <div><span className="text-muted">类型：</span>{purchaseTypeMap[rfq.purchaseType] || rfq.purchaseType}</div>
            {showContact && rfq.contactName && (
              <div><span className="text-muted">联系人：</span>{rfq.contactName}</div>
            )}
            <div><span className="text-muted">发布：</span>{new Date(rfq.createdAt).toLocaleDateString("zh-CN")}</div>
            {safeText(rfq.deliveryLocation, 100) && <div><span className="text-muted">交货地：</span>{safeText(rfq.deliveryLocation, 100)}</div>}
            {rfq.incoterm && <div><span className="text-muted">贸易术语：</span>{rfq.incoterm}</div>}
            {rfq.expiresAt && <div><span className="text-muted">到期：</span>{new Date(rfq.expiresAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + "（北京时间，历史时区未核实）"}</div>}
          </div>

          {/* 采购明细（多 Item） */}
          <h3 className="text-sm font-bold mb-3">采购明细（{rfq.items.length} 项）</h3>
          <div className="space-y-4">
            {rfq.items.map((it) => {
              const imgs = showItemDetail ? parseRfqItemImages(it.images, view) : [];
              return (
                <div key={it.id} className="border border-line rounded-lg p-4">
                  <div className="flex items-center gap-2 mb-2 flex-wrap">
                    <span className="text-xs font-bold bg-slate-100 rounded px-2 py-0.5">Item {it.seq}</span>
                    {safeText(it.brandName, 100, false) && <Badge variant="secondary">{safeText(it.brandName, 100, false)}</Badge>}
                    {safeText(it.equipmentModel, 100, false) && <Badge variant="outline">{safeText(it.equipmentModel, 100, false)}</Badge>}
                    {/* 公共视图只展示采购方声明件号；关联件号链接仅对有对象权限的视图开放 */}
                    {showItemDetail && it.partNumber ? (
                      <Link href={`/part-number/${it.partNumber.slug}`}>
                        <Badge className="font-mono">{safeText(it.partNumberStr, 100, false) || it.partNumber.number}</Badge>
                      </Link>
                    ) : (
                      safeText(it.partNumberStr, 100, false) && (
                        <Badge className="font-mono">{safeText(it.partNumberStr, 100, false)}</Badge>
                      )
                    )}
                  </div>
                  <div className="text-sm">
                    {safeText(it.productName, 200) && <p className="font-bold">{safeText(it.productName, 200)}</p>}
                    <p className="text-muted text-xs mt-1">
                      数量：{it.quantity} {it.unit}
                    </p>
                    {showItemDetail && it.description && (
                      <p className="text-muted text-xs mt-1 leading-relaxed">{it.description}</p>
                    )}
                  </div>
                  {imgs.length > 0 && (
                    <div className="grid grid-cols-3 md:grid-cols-5 gap-2 mt-3">
                      {imgs.map((src) => (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img key={src} src={src} alt={`Item ${it.seq}`}
                          className="h-20 w-full object-cover rounded border" />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* R04 / WP3：报价入口仅对实际供应商身份显示；采购商/管理员/匿名不出现供应商专用操作。服务端权限仍独立校验。 */}
          {isSupplier && (
            <div className="mt-5 pt-5 border-t border-line">
              <Link href={resubmitId ? `/rfq/${rfq.id}/quote?resubmit=${resubmitId}` : `/rfq/${rfq.id}/quote`}>
                <Button className="bg-accent text-ink hover:bg-[#d49215] w-full sm:w-auto">
                  {resubmitId ? "重新报价" : "我要报价"}
                </Button>
              </Link>
            </div>
          )}
        </div>

        {/* 报价汇总（仅采购方/管理员/访客可见，供应商已隔离） */}
        {!isSupplier && currentQuotes.length > 0 && (
          <div className="bg-white border border-line rounded-lg p-5 mb-6">
            <h2 className="text-xl font-bold mb-3">报价汇总</h2>
            <p className="text-xs text-muted mb-3">
              总项目 {rfq.items.length} 项 · 已报价供应商 {quotedSuppliers} 家
            </p>
            <div className="space-y-2">
              {currentQuotes.map((q) => {
                const hasItems = q.items.length > 0;
                const legacyPrice = !hasItems && q.unitPrice != null ? q.unitPrice : null;
                return (
                  <div key={q.id} className="flex justify-between items-center border border-line rounded-lg px-4 py-2.5 text-sm">
                    <span className="font-bold">{q.supplier.shortName || q.supplier.name} · V{q.versionNo}</span>
                    <span className="text-xs">
                      {legacyPrice != null ? (
                        <span className="text-muted">历史总价：{q.currency} {legacyPrice.toLocaleString()}</span>
                      ) : hasItems && q.totalAmount != null ? (
                        <span className="font-bold text-brandGreen">
                          完整报价 {q.quotedCount}/{rfq.items.length} 项 · 总额 {q.items[0]?.currency || "CNY"} {q.totalAmount.toLocaleString()}
                        </span>
                      ) : hasItems && q.quotedCount > 0 ? (
                        <span className="text-amber-600">部分报价：{q.quotedCount}/{rfq.items.length} 项</span>
                      ) : (
                        <span className="text-muted">未报价</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 分项比价表（仅采购方/管理员/访客可见，供应商已隔离） */}
        {!isSupplier && currentQuotes.length > 0 && (
          <div className="bg-white border border-line rounded-lg p-5 mb-6 overflow-x-auto">
            <h2 className="text-xl font-bold mb-1">分项比价</h2>
            <p className="text-xs text-muted mb-4">
              价格排名按同一明细、同一币种从低到高；不同币种不互相比较。最低价仅为价格第 1 名，不代表“最佳供应商”。
            </p>
            <table className="w-full text-sm min-w-[640px]">
              <thead>
                <tr className="text-left text-xs text-muted border-b border-line">
                  <th className="py-2 pr-2">Item</th>
                  <th className="py-2 px-2">件号</th>
                  <th className="py-2 px-2">配件名称</th>
                  <th className="py-2 px-2">数量</th>
                  {currentQuotes.map((q) => (
                    <th key={q.id} className="py-2 px-2 whitespace-nowrap">
                      {q.supplier.shortName || q.supplier.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rfq.items.map((item) => {
                  const row = itemRanks[item.id] || {};
                  return (
                    <tr key={item.id} className="border-b border-line/50 align-top">
                      <td className="py-2 pr-2 whitespace-nowrap">
                        <span className="text-xs font-bold bg-slate-100 rounded px-1.5 py-0.5">Item {item.seq}</span>
                      </td>
                      <td className="py-2 px-2 font-mono text-xs">{item.partNumberStr || item.partNumber?.number || "—"}</td>
                      <td className="py-2 px-2 text-xs">{item.productName || "—"}</td>
                      <td className="py-2 px-2 whitespace-nowrap text-xs">{item.quantity} {item.unit}</td>
                      {currentQuotes.map((q) => {
                        const c = row[q.id];
                        if (!c) return <td key={q.id} className="py-2 px-2 text-xs text-muted">—</td>;
                        return (
                          <td key={q.id} className="py-2 px-2 whitespace-nowrap">
                            <span className="font-mono text-xs font-bold">
                              {c.currency} {c.price.toLocaleString()}
                            </span>
                            {c.rank != null && <RankBadge rank={c.rank} />}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* 报价列表（可见性：发布者/管理员看全部；供应商看自己的；其余用户与访客隐藏） */}
        {!isSupplier && !canSeeAllQuotes ? (
          <div className="bg-white border border-line rounded-lg p-8 text-center text-muted">
            供应商报价仅询价发布者可见，请登录后查看。
          </div>
        ) : (
          <>
            <h2 className="text-xl font-bold mb-4">
              {isSupplier ? "我的报价" : "供应商报价"}（{quotes.length}）
            </h2>
            {quotes.length === 0 ? (
              <div className="bg-white border border-line rounded-lg p-8 text-center text-muted">
                {isSupplier ? "您尚未对该询价报价" : "暂无报价"}
              </div>
            ) : (
          <div className="space-y-3">
            {quotes.map((q) => (
              <div key={q.id} className="bg-white border border-line rounded-lg p-5">
                <div className="flex justify-between items-start">
                  <div>
                    <Link href={`/suppliers/${q.supplier.slug}`} className="font-bold hover:text-accent">
                      {q.supplier.shortName || q.supplier.name}
                      {isSupplier && mySupplierId === q.supplier.id && (
                        <span className="ml-2 text-xs font-normal text-blue-600">（我的报价）</span>
                      )}
                    </Link>
                    {q.remarks && <p className="text-sm text-muted mt-1">{q.remarks}</p>}
                    <div className="flex gap-3 mt-2 text-xs text-muted flex-wrap">
                      <span>报价 {q.quotedCount}/{rfq.items.length} 项</span>
                      {q.totalAmount !== null && q.totalAmount !== undefined && (
                        <span className="font-bold text-brandGreen">
                          总价 {q.items[0]?.currency || "CNY"} {q.totalAmount.toLocaleString()}
                        </span>
                      )}
                      {q.totalAmount === null && q.quotedCount > 0 && (
                        <span className="text-amber-600">部分报价（{q.quotedCount}/{rfq.items.length} 项）</span>
                      )}
                      {q.stockStatus && <span>库存：{q.stockStatus}</span>}
                      {q.warranty && <span>质保：{q.warranty}</span>}
                      {q.paymentTerms && <span>付款：{q.paymentTerms}</span>}
                      {q.incoterm && <span>{q.incoterm}</span>}
                    </div>
                    {/* 分项报价明细 */}
                    {q.items.length > 0 && (
                      <div className="mt-3 overflow-x-auto">
                        <table className="w-full text-xs min-w-[480px]">
                          <thead>
                            <tr className="text-left text-muted border-b border-line">
                              <th className="py-1 pr-2">Item</th>
                              <th className="py-1 px-2">件号</th>
                              <th className="py-1 px-2">配件</th>
                              <th className="py-1 px-2">数量</th>
                              <th className="py-1 px-2">单价</th>
                              <th className="py-1 px-2">交期</th>
                              <th className="py-1 px-2">质量</th>
                            </tr>
                          </thead>
                          <tbody>
                            {q.items.map((qi) => {
                              const item = rfq.items.find((it) => it.id === qi.rfqItemId);
                              return (
                                <tr key={qi.id} className="border-b border-line/50">
                                  <td className="py-1 pr-2">Item {item?.seq ?? "?"}</td>
                                  <td className="py-1 px-2 font-mono">{item?.partNumberStr || item?.partNumber?.number || "—"}</td>
                                  <td className="py-1 px-2">{item?.productName || "—"}</td>
                                  <td className="py-1 px-2">{item?.quantity} {item?.unit}</td>
                                  <td className="py-1 px-2 font-mono">
                                    {qi.unitPrice != null ? `${qi.currency} ${qi.unitPrice.toLocaleString()}` : "—"}
                                  </td>
                                  <td className="py-1 px-2">{qi.leadTime || "—"}</td>
                                  <td className="py-1 px-2">{qi.quality || "—"}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {/* 报价附件：只渲染平台上传地址，其余一律忽略 */}
                    {(() => {
                      const atts = parseQuoteAttachments(q.attachments);
                      if (atts.length === 0) return null;
                      return (
                        <div className="flex flex-wrap gap-2 mt-3">
                          {atts.map((u) => (
                            <a key={u} href={u} target="_blank" rel="noopener noreferrer"
                              className="text-xs text-blue-600 border border-blue-200 bg-blue-50 rounded px-2 py-1 hover:bg-blue-100">
                              报价附件：{u.split("/").pop()}
                            </a>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
          </>
        )}
      </div>
    </div>
  );
}
