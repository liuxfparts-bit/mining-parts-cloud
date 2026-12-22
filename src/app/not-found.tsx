import Link from "next/link";

/** V2.2 WP2-07：404 页面提供件号提报与搜索入口，避免死路 */
export default function NotFound() {
  return (
    <div className="container py-[64px] max-w-[640px] text-center">
      <p className="text-5xl font-bold text-slate-300">404</p>
      <h1 className="text-xl font-bold mt-3 mb-2">页面或件号不存在</h1>
      <p className="text-sm text-muted mb-6">
        该页面可能已下线，或该件号尚未通过审核公开。您可以搜索件号，或提报件号资料，由平台核实后收录。
      </p>
      <div className="flex flex-wrap justify-center gap-3">
        <Link href="/" className="border border-line rounded-lg px-4 py-2 text-sm hover:bg-gray-50">返回首页</Link>
        <Link href="/part-number/request" className="bg-accent text-ink rounded-lg px-4 py-2 text-sm font-medium hover:bg-[#d49215]">提报件号</Link>
        <Link href="/search" className="border border-line rounded-lg px-4 py-2 text-sm hover:bg-gray-50">搜索件号</Link>
      </div>
    </div>
  );
}
