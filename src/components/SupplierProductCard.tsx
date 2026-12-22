import Link from "next/link";
import { ArrowRight, Clock3, ShieldCheck, Store } from "lucide-react";
import ProductImage from "@/components/ProductImage";
import { publicProductImageUrl, productImageAnnotation } from "@/lib/product-image";

export type SupplierProductCardData = {
  id: number;
  supplierId: number;
  name: string;
  nameEn: string | null;
  price: number | null;
  currency: string;
  leadTime: string | null;
  images: string | null;
  partNumber: {
    number: string;
    slug: string;
    name: string;
    category: string;
    verificationStatus: string;
    brand: { id: number; name: string } | null;
    equipmentRelations: {
      equipmentModel: { model: string; name: string | null; equipmentType: string };
    }[];
  };
};

const CURRENCY_SYMBOL: Record<string, string> = {
  CNY: "¥",
  USD: "$",
  EUR: "€",
  RUB: "₽",
};

function formatPrice(price: number, currency: string) {
  const symbol = CURRENCY_SYMBOL[currency] || `${currency} `;
  return `${symbol}${price.toLocaleString("zh-CN")}`;
}

function formatLeadTime(value: string) {
  return value.replace(/(\d)\s*天/, "$1 天");
}

export default function SupplierProductCard({
  product,
  supplierSlug,
  view = "grid",
}: {
  product: SupplierProductCardData;
  supplierSlug: string;
  view?: "grid" | "list";
}) {
  const imageSrc = publicProductImageUrl(product.images, product.supplierId);
  const annotation = productImageAnnotation(product.id);
  const brandName = product.partNumber.brand?.name || "";
  const fitment = product.partNumber.equipmentRelations
    .map((relation) => `${relation.equipmentModel.model}${relation.equipmentModel.name ? ` ${relation.equipmentModel.name}` : ""}`)
    .filter(Boolean)
    .slice(0, 2);
  const inquiryHref = `/rfq/create?${new URLSearchParams({
    supplier: supplierSlug,
    product: String(product.id),
    pn: product.partNumber.number,
    source: "supplier-product",
  }).toString()}`;

  const image = (
    <ProductImage
      src={imageSrc}
      alt={`${product.partNumber.number} 产品图片：${product.name}`}
      badge={imageSrc ? annotation.badge : undefined}
      note={imageSrc ? annotation.note : undefined}
      label="暂无产品图片"
      className={view === "list" ? "aspect-[4/3] w-full sm:w-[168px] shrink-0" : "aspect-[4/3] w-full"}
    />
  );

  const content = (
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2">
        <Link
          href={`/part-number/${product.partNumber.slug}`}
          className="break-all font-mono text-sm font-bold text-accent hover:underline"
        >
          {product.partNumber.number}
        </Link>
        {product.partNumber.verificationStatus === "VERIFIED" && (
          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
            <ShieldCheck size={12} /> 件号已核验
          </span>
        )}
        {product.partNumber.category && (
          <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-500">
            {product.partNumber.category}
          </span>
        )}
      </div>

      <h3 className="mt-2 line-clamp-2 text-base font-semibold text-ink">{product.name}</h3>
      {product.nameEn && <p className="mt-0.5 line-clamp-1 text-xs text-muted">{product.nameEn}</p>}

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
        {brandName && <span>品牌：{brandName}</span>}
        {fitment.length > 0 && <span>适用设备：{fitment.join(" / ")}</span>}
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-x-4 gap-y-2">
        {product.price !== null ? (
          <div>
            <p className="text-xs text-slate-500">参考供货价</p>
            <p className="text-2xl font-bold text-brandGreen">{formatPrice(product.price, product.currency)}</p>
          </div>
        ) : (
          <p className="text-sm font-medium text-slate-600">价格请询价</p>
        )}
        {product.leadTime && (
          <p className="mb-1 inline-flex items-center gap-1 text-xs text-slate-500">
            <Clock3 size={13} /> 预计交期 {formatLeadTime(product.leadTime)}
          </p>
        )}
      </div>
      {product.price !== null && (
        <p className="mt-1 text-[11px] text-slate-400">价格为该供应商记录的参考供货价，最终以询价报价确认。</p>
      )}

      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <Link
          href={inquiryHref}
          className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-ink hover:bg-[#d49215]"
        >
          询这个产品 <ArrowRight size={14} />
        </Link>
        <Link
          href={`/part-number/${product.partNumber.slug}`}
          className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-line bg-white px-4 py-2 text-sm text-slate-600 hover:bg-slate-50"
        >
          查看件号资料
        </Link>
      </div>
    </div>
  );

  return (
    <article
      className={
        view === "list"
          ? "rounded-xl border border-line bg-white p-4 flex flex-col gap-4 sm:flex-row"
          : "min-w-0 rounded-xl border border-line bg-white p-4"
      }
    >
      {view === "grid" && <div className="mb-3">{image}</div>}
      {view === "list" && image}
      {content}
      {view === "grid" && (
        <p className="mt-3 flex items-center gap-1 text-[11px] text-slate-400">
          <Store size={12} /> 由当前供应商公开供货记录提供
        </p>
      )}
    </article>
  );
}
