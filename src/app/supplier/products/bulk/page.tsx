import BulkUploader from "@/components/BulkUploader";
export const dynamic = "force-dynamic";
export default function Page() {
  return <main className="container mx-auto px-6 py-10"><BulkUploader endpoint="/api/bulk/products" title="供应商商品 Excel 批量导入" /></main>;
}
