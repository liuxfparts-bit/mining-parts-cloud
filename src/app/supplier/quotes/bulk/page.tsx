import { mayOfferResubmission } from "@/lib/quote-write";
import BulkUploader from "@/components/BulkUploader";
import { bulkActor } from "@/lib/bulk-import";
import { prisma } from "@/lib/prisma";
import { canSupplierOperateRfq } from "@/lib/rfq-operating";
import { evaluateSupplierQuoteQualification } from "@/lib/quote-qualification";
import { quoteEditBlock } from "@/lib/quote-lifecycle";
import { notFound, redirect } from "next/navigation";
export const dynamic = "force-dynamic";
export default async function Page({ searchParams }: { searchParams: { resubmit?: string; rfqId?: string } }) {
  const actor = await bulkActor();
  if (!actor) redirect("/login");
  if (actor.role !== "SUPPLIER" || !actor.supplierId) notFound();
  const rfqId = Number(searchParams.rfqId || 0);
  if (!Number.isSafeInteger(rfqId) || rfqId <= 0) notFound();
  const rfq = await prisma.rFQ.findUnique({ where: { id: rfqId } });
  if (!rfq || !canSupplierOperateRfq(rfq, actor.supplierId)) notFound();
  const qualification = await evaluateSupplierQuoteQualification({ supplierId: actor.supplierId, rfq });
  const quote = await prisma.quote.findFirst({ where: { rfqId, supplierId: actor.supplierId }, orderBy: { versionNo: "desc" }, select: { id: true, versionNo: true, businessAuthenticity: true, status: true } });
  const target = quote ?? null;
  const offer = qualification.ok && await mayOfferResubmission(rfq, target, actor.supplierId);
  const resubmit = offer && searchParams.resubmit === String(target!.id);
  const blocked = searchParams.resubmit && !resubmit
    ? { error: "重新报价目标或资格已变化，请刷新" } : resubmit ? null : quoteEditBlock(target);
  const p = `?rfqId=${rfqId}`;
  return <main className="container mx-auto px-6 py-10">
    {qualification.ok && !blocked ? <BulkUploader endpoint="/api/bulk/quotes" key={`${rfqId}-${target?.id ?? 0}-${resubmit}`} quoteTarget={{ rfqId,
      intent: resubmit ? "RESUBMIT" : target ? "UPDATE" : "CREATE",
      expectedQuoteId: target ? String(target.id) : "", expectedVersion: target ? String(target.versionNo) : "" }}
      title={resubmit ? "Excel 重新报价" : "供应商报价 Excel 批量导入"} templateParams={p} /> :
      <div className="rounded border bg-white p-6">
        <h1 className="font-bold">报价 Excel 模板（仅供参考）</h1>
        <p className="my-3">{!qualification.ok ? qualification.error : blocked?.error}</p>
        <a href={`/api/bulk/quotes${p}`} className="text-blue-600 underline">下载报价 Excel 模板（仅供参考）</a>
        {offer && !resubmit && <a className="text-blue-600 underline" href={`/supplier/quotes/bulk?rfqId=${rfq.id}&resubmit=${target!.id}`}>Excel 重新报价</a>}
        {quote && <a href={`/supplier/quotes/${quote.id}`} className="ml-3 text-blue-600 underline">查看历史报价与附件</a>}
      </div>}
  </main>;
}
