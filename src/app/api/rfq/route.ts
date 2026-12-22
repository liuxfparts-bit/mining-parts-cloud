import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { PUBLIC_RFQ_WHERE, RFQ_PUBLIC_LIST_SELECT, toPublicRfqListItem } from "@/lib/rfq-dto";

/**
 * 旧创建入口保持停用（410），不恢复为第二创建通道（D06）。
 */
export async function POST() {
  return NextResponse.json(
    { error: "此询价创建接口已停用，请使用 /rfq/create" },
    { status: 410 }
  );
}

/**
 * 公共询价大厅 API。
 *
 * KPY-UNIFIED-IMPL-01（C 线）修复：
 *  1) 仅枚举 REAL + PUBLIC（原实现只过滤 visibility，TEST/UNKNOWN 会混入公共枚举）；
 *  2) 显式字段白名单 + DTO，禁止整行序列化（原实现返回 RFQ 全字段）；
 *  3) 有界分页，禁止无界全量；
 *  4) private,no-store，避免公共缓存与跨身份复用。
 */
export const dynamic = "force-dynamic";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

function parsePositiveInt(raw: string | null, fallback: number, max: number): number {
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const page = parsePositiveInt(sp.get("page"), 1, 1_000_000);
  const pageSize = parsePositiveInt(sp.get("pageSize"), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);

  const where = PUBLIC_RFQ_WHERE;

  const [total, rows] = await Promise.all([
    prisma.rFQ.count({ where }),
    prisma.rFQ.findMany({
      where,
      select: RFQ_PUBLIC_LIST_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

  return NextResponse.json(
    {
      items: rows.map(toPublicRfqListItem),
      total,
      page,
      pageSize,
      totalPages,
      hasMore: page < totalPages,
    },
    { headers: { "Cache-Control": "private, no-store" } }
  );
}
