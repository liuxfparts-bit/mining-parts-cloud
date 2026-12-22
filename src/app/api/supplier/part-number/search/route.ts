import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { resolveSupplierWriteAccess } from "@/lib/supplier-write-access";
import { normalizePartNumber, SUPPLIER_SELECTABLE_PN_WHERE } from "@/lib/part-number";
import { isVerifiedOemReference } from "@/lib/supply-contract";

/**
 * V2.2 Phase 1-B｜Supplier-internal part-number selection.
 *
 * This endpoint is for authenticated, ACTIVE, supplier-bound users only. It lets
 * a supplier attach a product to a part number that is still UNVERIFIED / HOLD,
 * without exposing internal evidence, review notes, or other suppliers' data.
 * The public search endpoint keeps the original G2 (VERIFIED + READY) gate.
 */
export async function GET(req: Request) {
  const access = await resolveSupplierWriteAccess("BUSINESS");
  if (!access.ok) {
    return NextResponse.json(
      { success: false, message: access.message, code: access.code },
      { status: access.status }
    );
  }

  const q = new URL(req.url).searchParams.get("q")?.trim() || "";
  if (q.length < 2) {
    return NextResponse.json({ success: true, items: [] });
  }
  const normalized = normalizePartNumber(q);

  const baseSelect = {
    id: true,
    number: true,
    name: true,
    category: true,
    verificationStatus: true,
    publishStatus: true,
    numberOwnerType: true,
    brand: { select: { name: true } },
    equipmentRelations: {
      where: { verificationStatus: "VERIFIED", equipmentModel: { status: "ACTIVE" } },
      select: { equipmentModel: { select: { model: true } } },
      take: 3,
    },
  } as const;

  // KPY-OPS-04A：标记“已核验的原厂参考件号”（原厂编号 + 已核验 + 可公开）。
  // 历史默认属性不作为依据；未核验件号不会被标成原厂参考件号。
  const withReference = (item: Record<string, unknown> & { numberOwnerType?: string | null; verificationStatus?: string | null; publishStatus?: string | null }) => ({
    ...item,
    oemReference: isVerifiedOemReference(item),
  });
  const respond = (items: unknown[]) => NextResponse.json({ success: true, items: items.map((item) => withReference(item as Parameters<typeof withReference>[0])) });

  // Exact match first: exact input wins over prefix / normalized matches.
  const exact = await prisma.partNumber.findFirst({
    where: {
      ...SUPPLIER_SELECTABLE_PN_WHERE,
      number: { equals: q, mode: "insensitive" },
    },
    select: baseSelect,
  });
  if (exact) {
    return respond([exact]);
  }

  const prefix = await prisma.partNumber.findMany({
    where: {
      ...SUPPLIER_SELECTABLE_PN_WHERE,
      number: { startsWith: q, mode: "insensitive" },
    },
    select: baseSelect,
    take: 10,
    orderBy: { number: "asc" },
  });

  // Normalized collision is never auto-merged: only a unique normalized match is
  // offered as a candidate, and the supplier must still choose it explicitly.
  let normalizedUnique: typeof prefix = [];
  if (normalized) {
    const normalizedMatches = await prisma.partNumber.findMany({
      where: {
        ...SUPPLIER_SELECTABLE_PN_WHERE,
        normalizedPartNumber: { equals: normalized, mode: "insensitive" },
      },
      select: baseSelect,
      take: 2,
      orderBy: { number: "asc" },
    });
    if (normalizedMatches.length === 1) normalizedUnique = normalizedMatches;
  }

  const byId = new Map<number, (typeof prefix)[number]>();
  for (const item of [...prefix, ...normalizedUnique]) byId.set(item.id, item);
  return respond(Array.from(byId.values()).slice(0, 10));
}
