import Link from "next/link";
import { Building2, Send, ShieldCheck, Store } from "lucide-react";
import { Button } from "@/components/ui/button";

type PublicSupplierProduct = {
  id: number;
  name: string;
  price: number | null;
  currency: string | null;
  leadTime: string | null;
  supplier: {
    id: number;
    slug: string;
    name: string;
    verifiedStatus: string;
  };
};

function formatPrice(price: number | null, currency: string | null): string | null {
  if (price == null || !Number.isFinite(price)) return null;
  const code = String(currency || "CNY").toUpperCase();
  const symbol = code === "CNY" || code === "RMB" ? "¥" : code === "USD" ? "$" : code === "EUR" ? "€" : `${code} `;
  return `${symbol}${Number(price).toLocaleString("zh-CN")}`;
}

function targetInquiryHref(partNumber: string, productId: number, supplierSlug: string): string {
  const params = new URLSearchParams();
  params.set("supplier", supplierSlug);
  params.set("product", String(productId));
  params.set("pn", partNumber);
  params.set("source", "part-number-public-supplier");
  return `/rfq/create?${params.toString()}`;
}

export default function PartNumberSupplierProcurement({
  partNumber,
  partName,
  products,
  genericInquiryHref,
}: {
  partNumber: string;
  partName: string;
  products: PublicSupplierProduct[];
  genericInquiryHref: string;
}) {
  const supplierCount = new Set(products.map((product) => product.supplier.id)).size;

  return (
    <section id="public-suppliers" className="mb-6 rounded-lg border border-line bg-white p-4 md:p-6" aria-labelledby="public-suppliers-title">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="public-suppliers-title" className="text-lg font-bold">公开供货商与询价采购</h2>
        {products.length > 0 ? (
          <span className="text-xs text-muted">
            {supplierCount} 家公开供货商 · {products.length} 个公开产品
          </span>
        ) : (
          <span className="text-xs text-muted">按真实公开产品计算，不推定供货能力</span>
        )}
      </div>

      {products.length === 0 ? (
        <div className="rounded-lg border border-dashed border-line p-6 text-center">
          <Store size={38} className="mx-auto mb-3 text-muted" />
          <p className="mb-1 font-medium">暂无已核验公开供货商</p>
          <p className="mx-auto mb-5 max-w-xl text-sm text-muted">
            当前没有满足平台公开资格的真实供应产品。可以携带件号 <span className="break-all font-mono font-medium text-ink">{partNumber}</span> 发布找货询价，平台不会自动指定未经确认的供应商。
          </p>
          <Link href={genericInquiryHref}>
            <Button className="mx-auto flex items-center gap-2 bg-accent text-ink hover:bg-[#d49215]">
              <Send size={16} /> 按此件号发布找货询价
            </Button>
          </Link>
        </div>
      ) : (
        <div className="space-y-3">
          {products.map((product) => {
            const priceText = formatPrice(product.price, product.currency);
            const supplierVerified = product.supplier.verifiedStatus === "VERIFIED";
            return (
              <article key={product.id} className="rounded-lg border border-line p-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Building2 size={15} className="shrink-0 text-muted" />
                      <Link href={`/suppliers/${product.supplier.slug}`} className="break-words font-semibold text-accent hover:underline">
                        {product.supplier.name}
                      </Link>
                      {supplierVerified && (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                          <ShieldCheck size={12} /> 企业资质已核验
                        </span>
                      )}
                    </div>

                    <p className="mt-2 break-words text-sm">
                      对应产品：<span className="font-medium text-ink">{product.name}</span>
                    </p>

                    <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-sm">
                      {priceText && (
                        <div>
                          <dt className="text-xs text-muted">参考供货价</dt>
                          <dd className="font-semibold text-brandGreen">{priceText}</dd>
                        </div>
                      )}
                      {product.leadTime && (
                        <div>
                          <dt className="text-xs text-muted">预计交期</dt>
                          <dd className="font-medium">{product.leadTime}</dd>
                        </div>
                      )}
                      <div>
                        <dt className="text-xs text-muted">对应件号</dt>
                        <dd className="break-all font-mono">{partNumber}</dd>
                      </div>
                    </dl>
                  </div>

                  <div className="flex w-full flex-col gap-2 sm:w-auto">
                    <Link
                      href={`/suppliers/${product.supplier.slug}`}
                      className="w-full rounded border px-4 py-2 text-center text-sm hover:bg-gray-50 sm:min-w-[148px]"
                    >
                      查看供应商
                    </Link>
                    <Link
                      href={targetInquiryHref(partNumber, product.id, product.supplier.slug)}
                      className="flex w-full items-center justify-center gap-1 rounded bg-accent px-4 py-2 text-center text-sm font-medium text-ink hover:bg-[#d49215] sm:min-w-[148px]"
                    >
                      <Send size={14} /> 向该供应商询价
                    </Link>
                  </div>
                </div>
              </article>
            );
          })}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-gray-50 p-3 text-xs text-muted">
            <span>参考价与交期来自该供应商当前公开产品记录，最终价格、库存与交期以询价报价为准；平台不担保在线交易。</span>
            <Link href={genericInquiryHref} className="whitespace-nowrap text-accent hover:underline">
              按件号向多家供应商找货 →
            </Link>
          </div>

          <p className="text-xs text-muted">
            对应产品名称：{partName || "未填写"}。询价只邀请所选公开供应商，不会自动扩大到未确认供应商。
          </p>
        </div>
      )}
    </section>
  );
}
