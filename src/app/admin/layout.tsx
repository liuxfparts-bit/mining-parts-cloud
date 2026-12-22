import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import AdminShell from "@/components/AdminShell";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if ((session.user as any).role !== "ADMIN") redirect("/dashboard");

  const pendingProductCount = await prisma.product.count({ where: { status: "PENDING" } });

  return (
    <AdminShell userName={(session.user as any)?.name} pendingProductCount={pendingProductCount}>
      {children}
    </AdminShell>
  );
}
