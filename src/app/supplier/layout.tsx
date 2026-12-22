export const dynamic = "force-dynamic";

import { requireSupplierPageUser } from "@/lib/supplier-page-access";
import { prisma } from "@/lib/prisma";
import { getSupplierProductTodoCount } from "@/lib/supplier-product-todo";
import SupplierShell from "./SupplierShell";

export default async function SupplierLayout({ children }: { children: React.ReactNode }) {
  const user = await requireSupplierPageUser();

  const supplier = user.supplierId
    ? await prisma.supplier.findUnique({
        where: { id: user.supplierId },
        select: { name: true, shortName: true, memberLevel: true, verifiedStatus: true },
      })
    : null;

  const unread = await prisma.notification.count({ where: { userId: user.id, readAt: null } });
  // KPY-OPS-03：产品待处理数取自产品状态与审核记录，与通知已读状态相互独立。
  const productTodoCount = user.supplierId ? await getSupplierProductTodoCount(user.supplierId) : 0;
  const recentNotifications = await prisma.notification.findMany({
    where: { userId: user.id, readAt: null },
    orderBy: { createdAt: "desc" },
    take: 5,
    select: { id: true, title: true, link: true },
  });

  return (
    <SupplierShell
      user={{ name: user.name, email: user.email }}
      supplier={supplier}
      unreadCount={unread}
      productTodoCount={productTodoCount}
      recentNotifications={recentNotifications}
    >
      {children}
    </SupplierShell>
  );
}
