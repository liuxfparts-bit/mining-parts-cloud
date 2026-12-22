import { readFile, realpath } from "fs/promises";
import path from "path";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { uploadRoot } from "@/lib/upload-root";
import { SOURCE_EVIDENCE_SCOPE, parseSourceEvidence } from "@/lib/supply-contract";

/**
 * KPY-OPS-04A：原厂来源证据的私有读取接口。
 *
 * - 证据文件存放在应用数据目录下的私有用途目录，通用附件路由 /uploads/[...path] 不处理该用途，
 *   任何人都无法通过公开或普通上传路径直接读取。
 * - 仅允许：所属供应商的在职账号、管理员。采购商、其他供应商、未登录访问一律 404。
 * - 管理员只能读取已经绑定到某个产品的证据；供应商在编辑过程中可读取自己刚上传、尚未保存的文件。
 */

const MIME: Record<string, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

const NAME_RE = /^[0-9]+-[a-f0-9]{12}\.(jpg|png|webp|pdf|doc|docx|xls|xlsx)$/;

type Reader = { id: number; role: string; supplierId: number | null };

async function activeReader(): Promise<Reader | null> {
  const session = await auth();
  const id = Number((session?.user as any)?.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const user = await prisma.user.findUnique({
    where: { id },
    select: { id: true, role: true, status: true, supplierId: true },
  });
  if (!user || user.status !== "ACTIVE") return null;
  return { id: user.id, role: user.role, supplierId: user.supplierId };
}

export async function GET(req: Request) {
  const notFound = () => new NextResponse("not found", { status: 404 });
  const url = new URL(req.url).searchParams.get("u") || "";
  const prefix = `/uploads/${SOURCE_EVIDENCE_SCOPE}/`;
  if (!url.startsWith(prefix) || url.length > 200) return notFound();

  const rest = url.slice(prefix.length);
  const parts = rest.split("/");
  if (parts.length !== 2) return notFound();
  const match = parts[0].match(/^supplier-([1-9]\d*)$/);
  if (!match || !NAME_RE.test(parts[1])) return notFound();
  const ownerSupplierId = Number(match[1]);

  const reader = await activeReader();
  if (!reader) return notFound();

  const bound = { supplierId: ownerSupplierId };
  if (reader.role === "ADMIN") {
    // KPY-V2-S1-01：绑定判定改用统一的来源证据解析器（元素为 {url,name,size,mime,uploadedAt}，
    // 精确 array_contains 无法命中）；只放宽到"同一供应商名下且证据清单确实含该 URL"，不改变可见范围。
    const candidates = await prisma.product.findMany({ where: bound, select: { id: true, sourceEvidence: true } });
    const product = candidates.find((p) => parseSourceEvidence(p.sourceEvidence).some((item) => item.url === url));
    if (!product) return notFound();
  } else if (reader.role === "SUPPLIER" && reader.supplierId === ownerSupplierId) {
    // 在职供应商账号：只能读自己供应商名下上传的证据（已保存的，或正在编辑尚未保存的）。
  } else {
    return notFound();
  }

  const root = uploadRoot();
  const rootReal = await realpath(root).catch(() => null);
  if (!rootReal) return notFound();
  const fp = await realpath(path.join(root, SOURCE_EVIDENCE_SCOPE, parts[0], parts[1])).catch(() => null);
  if (!fp || !fp.startsWith(rootReal + path.sep)) return notFound();

  try {
    const buf = await readFile(fp);
    const ext = parts[1].split(".").pop() || "";
    const type = MIME[ext] || "application/octet-stream";
    const inline = ["jpg", "png", "webp", "pdf"].includes(ext);
    return new NextResponse(buf, {
      headers: {
        "Content-Type": type,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${parts[1]}"`,
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch {
    return notFound();
  }
}

