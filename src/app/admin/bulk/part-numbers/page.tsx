import BulkUploader from "@/components/BulkUploader";
export const dynamic = "force-dynamic";
export default function Page() {
  return <main className="container mx-auto px-6 py-10"><BulkUploader endpoint="/api/bulk/part-numbers" title="件号 Excel 批量导入（经 S1 受控计划）" /></main>;
}
