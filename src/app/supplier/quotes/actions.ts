"use server";

import { withdrawQuoteForSupplier } from "@/lib/quote-selection";
import { revalidatePath } from "next/cache";
import { requireSupplierWriteAccess } from "@/lib/supplier-write-access";

export async function withdrawMyQuote(quoteId: number) {
  const access = await requireSupplierWriteAccess("BUSINESS");
  const { rfqId } = await withdrawQuoteForSupplier(quoteId, access.supplierId);
  revalidatePath(`/supplier/quotes/${quoteId}`);
  revalidatePath("/supplier/quotes");
  revalidatePath("/supplier/rfqs");
  revalidatePath("/supplier/quotes/bulk");
  revalidatePath(`/supplier/rfqs/${rfqId}`);
  revalidatePath(`/rfq/${rfqId}/quote`);
  revalidatePath("/dashboard/rfqs");
  revalidatePath(`/dashboard/rfqs/${rfqId}`);
  revalidatePath(`/dashboard/quotes/${quoteId}`);
}
