"use server";

import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireSupplierWriteAccess } from "@/lib/supplier-write-access";
import { SUPPLIER_SELECTABLE_PN_WHERE } from "@/lib/part-number";

async function getMySupplierId() {
  const access = await requireSupplierWriteAccess("BUSINESS");
  return access.supplierId;
}

export async function createProduct(formData: FormData) {
  const supplierId = await getMySupplierId();
  const partNumberId = parseInt(formData.get("partNumberId") as string);
  if (!partNumberId) throw new Error("未选件号");
  const partNumber = await prisma.partNumber.findFirst({
    where: { id: partNumberId, ...SUPPLIER_SELECTABLE_PN_WHERE },
    select: { id: true },
  });
  if (!partNumber) throw new Error("件号不存在或不可选择");
  const name = (formData.get("name") as string).trim();
  const price = parseFloat(formData.get("price") as string) || null;
  await prisma.product.create({
    // D14: the legacy creation path must also start at DRAFT / UNVERIFIED.
    data: { name, partNumberId, supplierId, price, status: "DRAFT", verificationStatus: "UNVERIFIED", images: (formData.get("imageUrl") as string) || "" },
  });
  revalidatePath("/supplier/products");
  redirect("/supplier/products");
}

