export const dynamic = "force-dynamic";

import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import NewProductClient from "./NewProductClient";
import { SUPPLIER_SELECTABLE_PN_WHERE, PUBLIC_FITMENT_WHERE } from "@/lib/part-number";

const MAX_IMG: Record<string, number> = { FREE: 1, BRONZE: 2, SILVER: 3, GOLD: 4 };

export default async function NewProduct({ searchParams }: { searchParams: { partNumber?: string } }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if ((session.user as any).role === "ADMIN") redirect("/admin/part-numbers/requests");
  const user = await prisma.user.findUnique({ where: { email: (session.user as any).email } });
  const supplier = user?.supplierId ? await prisma.supplier.findUnique({ where: { id: user.supplierId } }) : null;
  if (!supplier) redirect("/supplier");

  let preselect = null;
  if (searchParams.partNumber) {
    preselect = await prisma.partNumber.findFirst({
      where: { slug: searchParams.partNumber.toLowerCase(), ...SUPPLIER_SELECTABLE_PN_WHERE },
      include: {
        brand: true,
        equipmentRelations: { where: PUBLIC_FITMENT_WHERE, include: { equipmentModel: true } },
      },
    });
  }
  const maxImages = MAX_IMG[supplier.memberLevel] || 1;
  return (
    <div className="p-6 max-w-3xl mx-auto">
      <h1 className="text-2xl font-bold mb-4">新增产品</h1>
      <NewProductClient maxImages={maxImages} memberLevel={supplier.memberLevel} preselect={preselect} />
    </div>
  );
}
