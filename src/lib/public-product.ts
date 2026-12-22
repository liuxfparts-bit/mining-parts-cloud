import type { Prisma } from "@prisma/client";
import {
  G1_SUPPLIER_IDENTITY_WHERE,
  G2_PART_NUMBER_WHERE,
  G3_PUBLIC_PRODUCT_WHERE,
  G3_PUBLIC_PRODUCT_WHERE_NESTED,
  G3_TRUSTED_PRODUCT_CORE_WHERE,
  G3_TRUSTED_PRODUCT_WHERE,
  G4_PUBLIC_SUPPLIER_WHERE,
} from "@/lib/public-qualification";

/**
 * ============================================================
 * V2.2 Phase 1 — Canonical public product visibility
 *
 * G1-plus (supplier): VERIFIED + approvedAt + approvedBy + businessLicense + no disabled user
 * G2 (part number):   VERIFIED + READY for product trust; public PN pages
 *                     additionally display UNVERIFIED + READY as “待核实”.
 * G3 (product):       PUBLISHED + VERIFIED + G1-plus supplier + G2 part number
 * G4 (supplier page): G1-plus + at least one G3 product
 *
 * ACTIVE is legacy data and is never public. Missing dependencies fail closed.
 * The single source of truth is @/lib/public-qualification.
 * ============================================================
 */

/** Canonical public Supplier identity rule (G1-plus). */
export const PUBLIC_SUPPLIER_IDENTITY_WHERE = G1_SUPPLIER_IDENTITY_WHERE;

/**
 * Nested query form used when including products from a PartNumber / Equipment.
 * It still enforces strict G2 on the linked part number, even though the
 * public PN display gate also permits UNVERIFIED + READY.
 */
export const TRUSTED_CAPABILITY_PRODUCT_WHERE_NESTED = {
  ...G3_TRUSTED_PRODUCT_CORE_WHERE,
  partNumber: G2_PART_NUMBER_WHERE,
} satisfies Prisma.ProductWhereInput;

/** Canonical trusted Supplier x PartNumber capability evidence (G1 + G2 + product VERIFIED). */
export const TRUSTED_CAPABILITY_PRODUCT_WHERE = G3_TRUSTED_PRODUCT_WHERE;

/** Public capability = trusted evidence + PUBLISHED. */
export const PUBLIC_PRODUCT_WHERE_NESTED = G3_PUBLIC_PRODUCT_WHERE_NESTED;

/** Direct public Product query: G3. */
export const PUBLIC_PRODUCT_WHERE = G3_PUBLIC_PRODUCT_WHERE;

/** Canonical public Supplier visibility rule (G4). */
export const PUBLIC_SUPPLIER_WHERE = G4_PUBLIC_SUPPLIER_WHERE satisfies Prisma.SupplierWhereInput;
