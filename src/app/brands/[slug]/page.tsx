import Link from "next/link";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import EquipmentCard from "@/components/EquipmentCard";
import StatusBadge from "@/components/StatusBadge";
import { PUBLIC_PN_WHERE, PUBLIC_FITMENT_WHERE } from "@/lib/part-number";

export const dynamic = "force-dynamic";

export default async function BrandDetailPage({ params }: { params: { slug: string } }) {
  const brand = await prisma.brand.findFirst({
    where: { slug: params.slug, status: "ACTIVE" },
    include: {
      equipment: {
        where: { status: "ACTIVE" },
        include: {
          _count: { select: { partNumberRelations: { where: { partNumber: PUBLIC_PN_WHERE } } } },
        },
      },
      partNumbers: {
        where: PUBLIC_PN_WHERE,
        include: {
          brand: true,
          equipmentRelations: {
            where: PUBLIC_FITMENT_WHERE,
            include: { equipmentModel: true },
          },
        },
        take: 20,
        orderBy: { number: "asc" },
      },
    },
  });
  if (!brand) notFound();

  return (
    <div className="container py-[42px]">
      <h1 className="text-3xl font-bold mb-2">{brand.name}</h1>
      <p className="text-muted mb-8">{brand.nameEn} · {brand.country}</p>

      <h2 className="text-xl font-bold mb-4">设备型号（{brand.equipment.length}）</h2>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[14px] mb-10">
        {brand.equipment.map((e) => (
          <EquipmentCard key={e.id} slug={e.slug} brandName={brand.name} model={e.model} equipmentType={e.equipmentType} description={e.description} partCount={e._count.partNumberRelations} />
        ))}
      </div>

      <h2 className="text-xl font-bold mb-4">件号（{brand.partNumbers.length}）</h2>
      <div className="bg-white border border-line rounded-lg overflow-hidden">
        {brand.partNumbers.map((p) => (
          <div key={p.id} className="flex items-center justify-between p-4 border-b border-line last:border-0">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/part-number/${p.slug}`} className="font-mono font-bold text-accent hover:underline">{p.number}</Link>
                {p.verificationStatus !== "VERIFIED" && (
                  <StatusBadge domain="publicPartNumberVerification" value={p.verificationStatus} />
                )}
              </div>
              <p className="text-sm text-muted">{p.name}</p>
            </div>
            {p.equipmentRelations.length > 0 && <span className="text-xs text-muted">{p.equipmentRelations.map((r) => r.equipmentModel.model).join(" / ")}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
