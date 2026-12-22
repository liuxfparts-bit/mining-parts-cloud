import Link from "next/link";

export type SupplierFacetOption = {
  value: string;
  label: string;
  count: number;
};

export type SupplierFacetGroup = {
  key: "category" | "brand" | "equipmentType" | "pnStatus";
  label: string;
  options: SupplierFacetOption[];
};

export default function SupplierCatalogFilters({
  action,
  facets,
  values,
  resetHref,
  formId,
}: {
  action: string;
  facets: SupplierFacetGroup[];
  values: { category: string; brand: string; equipmentType: string; pnStatus: string; q: string; sort: string; view: string };
  resetHref: string;
  formId: string;
}) {
  if (facets.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-line bg-slate-50 p-3 text-xs leading-5 text-slate-500">
        当前公开目录商品数量较少，暂无可用的分类、品牌或设备类型筛选。仍可使用上方搜索和排序。
      </p>
    );
  }

  return (
    <form id={formId} action={action} method="get" className="space-y-5">
      <input type="hidden" name="q" value={values.q} />
      <input type="hidden" name="sort" value={values.sort} />
      <input type="hidden" name="view" value={values.view} />

      {facets.map((group) => (
        <fieldset key={group.key} className="min-w-0">
          <legend className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">{group.label}</legend>
          <div className="space-y-1.5">
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 text-sm text-slate-600 hover:bg-slate-50">
              <span className="flex items-center gap-2">
                <input type="radio" name={group.key} value="" defaultChecked={!values[group.key]} className="accent-blue-600" />
                全部
              </span>
            </label>
            {group.options.map((option) => (
              <label
                key={option.value}
                className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-1.5 text-sm text-slate-600 hover:bg-slate-50"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <input
                    type="radio"
                    name={group.key}
                    value={option.value}
                    defaultChecked={values[group.key] === option.value}
                    className="accent-blue-600"
                  />
                  <span className="truncate">{option.label}</span>
                </span>
                <span className="shrink-0 text-xs text-slate-400">{option.count}</span>
              </label>
            ))}
          </div>
        </fieldset>
      ))}

      <div className="flex gap-2 pt-1">
        <button
          type="submit"
          className="flex-1 rounded-lg bg-slate-800 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700"
        >
          应用筛选
        </button>
        <Link
          href={resetHref}
          className="inline-flex items-center justify-center rounded-lg border border-line px-3 py-2 text-sm text-slate-500 hover:bg-slate-50"
        >
          重置
        </Link>
      </div>
    </form>
  );
}
