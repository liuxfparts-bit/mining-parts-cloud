import { readFile, realpath } from "fs/promises";
import path from "path";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { uploadRoot } from "@/lib/upload-root";
import { prisma } from "@/lib/prisma";
import { canSupplierAccessRfq, type RfqAccessUser } from "@/lib/rfq-supplier-access";
import { isOperatingRfq } from "@/lib/rfq-operating";
import { PUBLIC_PRODUCT_WHERE, PUBLIC_SUPPLIER_IDENTITY_WHERE } from "@/lib/public-product";
import { PUBLIC_PN_WHERE } from "@/lib/part-number";
import {
  canReadQuoteAttachment,
  canReadRfqAttachment,
  uploadRefListed,
  type RfqObjectAccessFacts,
} from "@/lib/rfq-dto";

const MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

type Reader = RfqAccessUser & { status: string };

/** 询价归属判定的最小字段集（C01：真实归属只来自数据库，不来自路径前缀）。 */
const RFQ_REF_SELECT = {
  visibility: true,
  matchedSuppliers: true,
  userID: true,
  companyID: true,
  businessAuthenticity: true,
} as const;

type RfqRef = {
  visibility: unknown;
  matchedSuppliers: unknown;
  userID: number | null;
  companyID: number | null;
  businessAuthenticity: unknown;
};

async function activeReader(): Promise<Reader | null> {
  const session = await auth();
  const id = Number((session?.user as any)?.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const user = await prisma.user.findUnique({
    where: { id },
    select: { id: true, role: true, status: true, buyerCompanyId: true, supplierId: true },
  });
  return user?.status === "ACTIVE" ? user : null;
}

function principalId(value: string, prefix: string): number | null {
  const match = value.match(new RegExp(`^${prefix}-([1-9]\\d*)$`));
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/** 从真实 RFQ 行推导对象级访问事实（不看请求路径、不看公共可见性）。 */
function rfqFacts(rfq: RfqRef, reader: Reader | null): RfqObjectAccessFacts {
  const isAdmin = reader?.role === "ADMIN";
  const isOwner = !!reader && rfq.userID !== null && rfq.userID !== undefined && rfq.userID === reader.id;
  const isCompanyMember =
    !!reader &&
    reader.role === "BUYER" &&
    rfq.companyID !== null &&
    rfq.companyID !== undefined &&
    rfq.companyID === reader.buyerCompanyId;
  const isMatchedSupplier =
    !!reader && reader.role === "SUPPLIER" && canSupplierAccessRfq(rfq as any, reader.supplierId);
  return { isAdmin, isOwner, isCompanyMember, isMatchedSupplier };
}

/**
 * 询价图片/附件下载（C01）。
 *
 * 修复前：`images/attachments contains url` + `canUserReadRfq`（公共需求匿名可读）
 *          → 任何访客都能下载公共询价的私有附件；同企业前缀还能绕过真实归属。
 * 修复后：
 *  1) 匿名一律拒绝；
 *  2) 引用必须逐项全等（不做子串匹配）；
 *  3) 授权依据是数据库中的真实归属（发布者/同企业成员/被授权供应商/管理员）。
 */
async function canReadRfqUpload(url: string, reader: Reader | null): Promise<boolean> {
  if (!reader) return false;
  if (reader.role === "ADMIN") return true;

  const items = await prisma.rFQItem.findMany({
    where: { images: { contains: url } },
    select: { images: true, rfq: { select: RFQ_REF_SELECT } },
    take: 20,
  });
  for (const item of items) {
    if (!uploadRefListed(item.images, url)) continue;
    const facts = rfqFacts(item.rfq, reader);
    // C-F02：非管理员访问非正式经营记录的附件，仅发布者本人（审计恢复）可读。
    if (!isOperatingRfq(item.rfq) && !facts.isOwner) continue;
    if (canReadRfqAttachment(facts)) return true;
  }

  const rfqs = await prisma.rFQ.findMany({
    where: { OR: [{ images: { contains: url } }, { attachments: { contains: url } }] },
    select: { ...RFQ_REF_SELECT, images: true, attachments: true },
    take: 20,
  });
  for (const rfq of rfqs) {
    if (!uploadRefListed(rfq.images, url) && !uploadRefListed(rfq.attachments, url)) continue;
    const facts = rfqFacts(rfq, reader);
    if (!isOperatingRfq(rfq) && !facts.isOwner) continue;
    if (canReadRfqAttachment(facts)) return true;
  }
  return false;
}

/**
 * 报价附件下载（C01 + C-F01 / D11）：管理员 / 该报价所属供应商 / 询价发布者本人。
 *
 * 同企业非发布者成员**不再**自动取得报价附件权限：报价内容本身也不对该角色开放，
 * 附件授权必须与内容授权一致。也不因"询价是公共的"而放行任何登录用户。
 */
async function canReadQuoteUpload(url: string, reader: Reader | null): Promise<boolean> {
  if (!reader) return false;
  if (reader.role === "ADMIN") return true;

  // Bind URL as a value. JSON membership is exact and has no fuzzy candidate limit.
  // Malformed legacy JSON fails closed; no historical row or link is rewritten.
  const matches = await prisma.$queryRaw<{ id: number }[]>`
    SELECT q."id" FROM "Quote" q JOIN "RFQ" r ON r."id" = q."rfqId"
    WHERE (r."userID" = ${reader.id} OR
      (${reader.role} = 'SUPPLIER' AND q."supplierId" = ${reader.supplierId}))
      AND CASE WHEN q."attachments" IS JSON ARRAY
        THEN q."attachments"::jsonb ? ${url}
        WHEN left(ltrim(q."attachments"), 1) = '[' THEN false
        ELSE EXISTS (SELECT 1 FROM unnest(string_to_array(q."attachments", ',')) ref
          WHERE btrim(ref) = ${url}) END`;
  const quotes = await prisma.quote.findMany({
    where: { id: { in: matches.map(quote => quote.id) } },
    select: { supplierId: true, attachments: true, rfq: { select: RFQ_REF_SELECT } },
  });
  for (const quote of quotes) {
    if (!uploadRefListed(quote.attachments, url)) continue;
    const facts = rfqFacts(quote.rfq, reader);
    // C-F02：非正式经营记录的报价附件，非管理员仅发布者本人可读（审计恢复）。
    if (!isOperatingRfq(quote.rfq) && !facts.isOwner) continue;
    const isQuoteSupplier = reader.role === "SUPPLIER" && reader.supplierId === quote.supplierId;
    if (canReadQuoteAttachment({ ...facts, isQuoteSupplier })) return true;
  }
  return false;
}

async function canReadProductUpload(url: string, reader: Reader | null, previewSupplierId?: number | null) {
  if (reader?.role === "ADMIN") return true;
  if (previewSupplierId && reader?.role === "SUPPLIER" && reader.supplierId === previewSupplierId) return true;
  const productUrlWhere = {
    OR: [{ images: { contains: url } }, { datasheet: url }, { drawing: url }],
  };
  const publicProduct = await prisma.product.findFirst({
    where: { AND: [PUBLIC_PRODUCT_WHERE, productUrlWhere] },
    select: { id: true },
  });
  if (publicProduct) return true;
  if (reader?.role === "SUPPLIER" && reader.supplierId) {
    const own = await prisma.product.findFirst({
      where: { supplierId: reader.supplierId, ...productUrlWhere },
      select: { id: true },
    });
    return !!own;
  }
  return false;
}

async function canReadBuyerLicense(url: string, reader: Reader | null, previewUserId?: number | null) {
  if (reader?.role === "ADMIN") return true;
  if (previewUserId && reader?.id === previewUserId) return true;
  if (reader?.role !== "BUYER" || !reader.buyerCompanyId) return false;
  const company = await prisma.buyerCompany.findFirst({
    where: { id: reader.buyerCompanyId, licenseImage: url },
    select: { id: true },
  });
  return !!company;
}

async function canReadPartNumberUpload(url: string, reader: Reader | null) {
  if (reader?.role === "ADMIN") return true;
  const trusted = await prisma.partNumber.findFirst({
    where: {
      AND: [
        PUBLIC_PN_WHERE,
        { OR: [{ drawing: url }, { images: { contains: url } }, { sourceFiles: { contains: url } }] },
      ],
    },
    select: { id: true },
  });
  return !!trusted;
}

async function canReadSupplierUpload(url: string, reader: Reader | null) {
  if (reader?.role === "ADMIN") return true;
  if (reader?.role === "SUPPLIER" && reader.supplierId) {
    const own = await prisma.supplier.findFirst({
      where: {
        id: reader.supplierId,
        OR: [
          { logo: url },
          { factoryImages: { contains: url } },
          { certificates: { contains: url } },
          { businessLicense: url },
        ],
      },
      select: { id: true },
    });
    if (own) return true;
  }
  const publicSupplierAsset = await prisma.supplier.findFirst({
    where: {
      AND: [
        PUBLIC_SUPPLIER_IDENTITY_WHERE,
        { OR: [{ logo: url }, { factoryImages: { contains: url } }] },
      ],
    },
    select: { id: true },
  });
  return !!publicSupplierAsset;
}

function evidenceUrlListed(value: unknown, url: string): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((item) => {
    if (!item || typeof item !== "object") return false;
    return (item as { url?: unknown }).url === url;
  });
}

async function canReadRelationEvidenceUpload(url: string, reader: Reader | null, supplierId: number) {
  if (reader?.role === "ADMIN") return true;
  if (reader?.role !== "SUPPLIER" || !reader.supplierId || reader.supplierId !== supplierId) return false;
  const [fitmentFiles, crossReferenceFiles] = await Promise.all([
    prisma.partNumberFitmentApplication.findMany({
      where: { supplierId },
      select: { evidenceFiles: true },
    }),
    prisma.partNumberCrossReferenceApplication.findMany({
      where: { supplierId },
      select: { evidenceFiles: true },
    }),
  ]);
  return [...fitmentFiles, ...crossReferenceFiles].some((application) =>
    evidenceUrlListed(application.evidenceFiles, url),
  );
}

async function canReadSupplierRequestUpload(url: string, reader: Reader | null) {
  if (reader?.role === "ADMIN") return true;
  if (reader?.role !== "SUPPLIER" || !reader.supplierId) return false;
  const [pnRequest, equipmentRequest] = await Promise.all([
    prisma.partNumberRequest.findFirst({
      where: { supplierId: reader.supplierId, images: { contains: url } },
      select: { id: true },
    }),
    prisma.equipmentRequest.findFirst({
      where: { supplierId: reader.supplierId, imageUrl: url },
      select: { id: true },
    }),
  ]);
  return !!pnRequest || !!equipmentRequest;
}

async function canReadLegacyUpload(url: string, reader: Reader | null) {
  const publicAdminAsset = await Promise.all([
    prisma.banner.findFirst({ where: { imageUrl: url }, select: { id: true } }),
    prisma.brand.findFirst({ where: { logo: url }, select: { id: true } }),
    prisma.equipment.findFirst({ where: { OR: [{ imageUrl: url }, { brochure: url }] }, select: { id: true } }),
  ]);
  if (publicAdminAsset.some(Boolean)) return true;
  if (await canReadProductUpload(url, reader)) return true;
  if (await canReadPartNumberUpload(url, reader)) return true;
  if (await canReadSupplierUpload(url, reader)) return true;
  if (await canReadSupplierRequestUpload(url, reader)) return true;
  if (await canReadRfqUpload(url, reader)) return true;
  if (await canReadQuoteUpload(url, reader)) return true;
  if (await canReadBuyerLicense(url, reader)) return true;
  return false;
}

export async function GET(_req: Request, { params }: { params: { path: string[] } }) {
  const segments = params.path;
  if (
    !Array.isArray(segments) ||
    segments.length < 2 ||
    segments.length > 3 ||
    segments.some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment) || segment === "." || segment === "..")
  ) {
    return new NextResponse("not found", { status: 404 });
  }

  const root = uploadRoot();
  const rootReal = await realpath(root).catch(() => null);
  if (!rootReal) return new NextResponse("not found", { status: 404 });
  const fp = await realpath(path.join(root, ...segments)).catch(() => null);
  if (!fp || !fp.startsWith(rootReal + path.sep)) return new NextResponse("not found", { status: 404 });

  const name = segments.join("/");
  const url = `/uploads/${name}`;
  const scope = segments[0];
  const reader = scope === "admin-image" ? null : await activeReader();

  let allowed = false;
  let publicAsset = false;
  if (scope === "admin-image" && segments.length === 3) {
    allowed = true;
    publicAsset = true;
  } else if (scope === "product-image" && segments.length === 3) {
    const supplierId = principalId(segments[1], "supplier");
    allowed = !!supplierId && (await canReadProductUpload(url, reader, supplierId));
    publicAsset = !!(await prisma.product.findFirst({
      where: { AND: [PUBLIC_PRODUCT_WHERE, { images: { contains: url } }] },
      select: { id: true },
    }));
  } else if (scope === "rfq-image" && segments.length === 3) {
    // 路径前缀只做形态校验；真实归属与授权由数据库精确引用决定（C01）。
    const companyId = principalId(segments[1], "buyer");
    allowed = !!companyId && (await canReadRfqUpload(url, reader));
    publicAsset = false;
  } else if (scope === "quote-attachment" && segments.length === 3) {
    const supplierId = principalId(segments[1], "supplier");
    allowed = !!supplierId && (await canReadQuoteUpload(url, reader));
  } else if (scope === "buyer-license" && segments.length === 3) {
    const userId = principalId(segments[1], "buyer");
    allowed = !!userId && (await canReadBuyerLicense(url, reader, userId));
  } else if (scope === "supplier-license" && segments.length === 3) {
    const supplierId = principalId(segments[1], "supplier");
    const adminId = principalId(segments[1], "admin");
    if (supplierId || adminId) {
      allowed = await canReadSupplierUpload(url, reader);
      if (!allowed && adminId) allowed = reader?.role === "ADMIN" && reader.id === adminId;
    }
  } else if (scope === "relation-evidence" && segments.length === 3) {
    const supplierId = principalId(segments[1], "supplier");
    allowed = !!supplierId && (await canReadRelationEvidenceUpload(url, reader, supplierId));
  } else if ((scope === "rfq" || scope === "quote") && segments.length === 2) {
    // Legacy flat paths are read only when an existing database record references them.
    allowed = await canReadLegacyUpload(url, reader);
  }

  if (!allowed) return new NextResponse("not found", { status: 404 });

  try {
    const buf = await readFile(fp);
    const ext = segments[segments.length - 1].split(".").pop()?.toLowerCase() || "";
    const type = MIME[ext] || "application/octet-stream";
    const isDocument = ["pdf", "doc", "docx", "xls", "xlsx"].includes(ext);
    return new NextResponse(buf, {
      headers: {
        "Content-Type": type,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": publicAsset ? "public, max-age=86400" : "private, no-store",
        ...(isDocument ? { "Content-Disposition": `attachment; filename="${segments[segments.length - 1]}"` } : {}),
      },
    });
  } catch {
    return new NextResponse("not found", { status: 404 });
  }
}
