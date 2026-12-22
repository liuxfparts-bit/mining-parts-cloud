import BulkUploader from "@/components/BulkUploader";
export const dynamic = "force-dynamic";
export default function Page({ searchParams }: { searchParams: { rfqId?: string } }) {
  const p = `?rfqId=${encodeURIComponent(searchParams.rfqId || "")}`;
  return <main className="container mx-auto px-6 py-10"><BulkUploader endpoint="/api/bulk/quotes" title="供应商报价 Excel 批量导入" templateParams={p} /></main>;
}
