export const dynamic = "force-dynamic";

import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { toggleFavorite } from "@/app/favorites/actions";
import { statusLabel } from "@/lib/status-labels";
import { Star } from "lucide-react";

/** V2.2 第三批 WP4-02｜我的收藏（件号） */
export default async function FavoritesPage() {
  const s = await auth();
  if (!s?.user) redirect("/login?next=/dashboard/favorites");
  const email = String((s.user as any).email || "").toLowerCase();
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) redirect("/login?next=/dashboard/favorites");

  const favorites = await prisma.favorite.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    include: {
      partNumber: {
        select: { id: true, number: true, name: true, slug: true, verificationStatus: true, publishStatus: true, brand: { select: { name: true } } },
      },
    },
  });

  return (
    <div className="max-w-3xl space-y-4">
      <div>
        <h1 className="text-xl font-bold text-slate-800 flex items-center gap-2"><Star className="h-5 w-5 text-amber-500" /> 我的收藏</h1>
        <p className="text-sm text-slate-500 mt-0.5">共 {favorites.length} 个件号。收藏仅用于快速回访，不代表供货或适配承诺。</p>
      </div>

      {favorites.length === 0 ? (
        <div className="bg-white border rounded-xl p-10 text-center text-sm text-slate-500">
          还没有收藏件号。在件号详情页点击“收藏该件号”即可加入。
        </div>
      ) : (
        <div className="bg-white border rounded-xl divide-y">
          {favorites.map((f) => (
            <div key={f.id} className="p-4 flex items-center gap-3 flex-wrap">
              <div className="min-w-0 flex-1">
                <Link href={`/part-number/${f.partNumber.slug}`} className="font-mono font-bold text-blue-700 hover:underline">
                  {f.partNumber.number}
                </Link>
                <div className="text-sm text-slate-600 truncate">{f.partNumber.name}</div>
                <div className="text-xs text-slate-400 mt-0.5">
                  {f.partNumber.brand?.name || "品牌未标注"} · 核验状态 {statusLabel(f.partNumber.publishStatus === "READY" ? "publicPartNumberVerification" : "partNumberVerification", f.partNumber.verificationStatus)} · 公开状态 {statusLabel("partNumberPublish", f.partNumber.publishStatus)}
                </div>
              </div>
              <form action={async () => { "use server"; await toggleFavorite(f.partNumber.id, "/dashboard/favorites"); }}>
                <button className="text-xs border border-slate-300 rounded-lg px-3 py-1.5 text-slate-600 hover:bg-slate-50">取消收藏</button>
              </form>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
