import crypto from "crypto";
import * as XLSX from "xlsx";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export const BULK_MAX_ROWS = 1000;

export type BulkActor = {
  id: number;
  role: string;
  supplierId: number | null;
  buyerCompanyId: number | null;
};

/** Server-derived identity only; never trust client-supplied actor fields. */
export async function bulkActor(): Promise<BulkActor | null> {
  const s = await auth();
  if (!s?.user) return null;
  const email = String((s.user as any).email || "").toLowerCase();
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, role: true, status: true, supplierId: true, buyerCompanyId: true },
  });
  if (!user || user.status !== "ACTIVE") return null;
  return {
    id: user.id,
    role: user.role,
    supplierId: user.supplierId ?? null,
    buyerCompanyId: user.buyerCompanyId ?? null,
  };
}

export async function readRows(file: File): Promise<Record<string, unknown>[]> {
  const wb = XLSX.read(Buffer.from(await file.arrayBuffer()), { type: "buffer" });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });
}

export function templateWorkbook(headers: string[], sample: (string | number)[]) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, sample]), "批量导入模板");
  return Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
}

export function newBatchToken(prefix: string) {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
}

export function num(value: unknown, fallback = 0): number {
  const n = Number(String(value ?? "").trim());
  return Number.isFinite(n) ? n : fallback;
}

export function str(value: unknown): string {
  return String(value ?? "").trim();
}

export function validateRowCount(rows: unknown[]) {
  if (rows.length === 0) return "Excel 无有效数据行";
  if (rows.length > BULK_MAX_ROWS) return `单次最多 ${BULK_MAX_ROWS} 条，收到 ${rows.length} 条；请分批上传，不静默截断`;
  return null;
}
