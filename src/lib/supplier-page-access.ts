import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

/** Each server entry validates the Node session, including revoked sessions. */
export async function requireSupplierPageUser() {
  const session = await auth();
  const id = Number((session?.user as any)?.id);
  if (!session?.user || !Number.isSafeInteger(id) || id <= 0) redirect("/login");
  const user = await prisma.user.findUnique({
    where: { id },
    select: { id: true, name: true, email: true, role: true, status: true, supplierId: true },
  });
  if (!user || user.status !== "ACTIVE") redirect("/login");
  if (user.role === "ADMIN") redirect("/admin");
  if (user.role === "BUYER") redirect("/dashboard");
  if (user.role !== "SUPPLIER") redirect("/login");
  return user;
}
