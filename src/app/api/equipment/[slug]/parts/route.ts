/**
 * P2-B 设备型号 → 零件号 公开查询 API
 * GET /api/equipment/{slug}/parts?page&pageSize&brandId&categoryId
 *
 * 公开门槛（与 P1-A 一致）：
 *   关系 VERIFIED + 设备 ACTIVE + 件号 VERIFIED/READY
 * 非 ACTIVE 设备一律 404，不泄露任何关联数据。
 *
 * KPY-UNIFIED-IMPL-01（ROUND-10 AB-01/AB-02）：
 *  - 不再对全场景做 20000 条上限的复核（大站点会整体 503）；
 *  - 改为只复核"本设备命中的候选关系"，并在同一快照内完成计数与分页；
 *  - total 只统计"已核准且可渲染"的候选，不再出现"总数 10 条、实际只给 8 条"。
 */
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  EQUIPMENT_PARTS_ORDER,
  buildEquipmentPartRelationWhere,
  parseEquipmentPartsParams,
  planPage,
} from "@/lib/equipment-parts";
import {
  ReadBudgetError,
  ReadOverloadedError,
  invalidateFailedProjections,
  readCandidateScopeInTx,
  withApprovedRead,
  type ScopeFailure,
} from "@/lib/s1-read-tx";

export const dynamic = "force-dynamic";

/** 单台设备允许核验的关联件号上限。设备件号列表通常远小于该值。 */
const EQUIPMENT_CANDIDATE_CAP = 2000;

function approvedRenderable(fields: unknown): boolean {
  if (!fields || typeof fields !== "object") return false;
  const value = fields as { number?: unknown; name?: unknown };
  return typeof value.number === "string" && value.number.length > 0 && typeof value.name === "string" && value.name.length > 0;
}

export async function GET(req: NextRequest, context: { params: { slug: string } }) {
  const parsed = parseEquipmentPartsParams(new URL(req.url).searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error, code: "INVALID_PARAM" }, { status: 400 });
  }
  const { page, pageSize, brandId, categoryId } = parsed.query;

  const slug = decodeURIComponent(context.params.slug || "").trim();
  if (!slug) {
    return NextResponse.json({ error: "equipment slug is required", code: "INVALID_PARAM" }, { status: 400 });
  }

  // 仅 ACTIVE 设备可查；不存在或非公开设备统一 404
  const equipment = await prisma.equipment.findFirst({
    where: { slug, status: "ACTIVE" },
    select: { id: true, slug: true, model: true, name: true },
  });
  if (!equipment) {
    return NextResponse.json({ error: "equipment not found", code: "EQUIPMENT_NOT_FOUND" }, { status: 404 });
  }

  const where = buildEquipmentPartRelationWhere(equipment.id, brandId, categoryId);

  type ReadResult =
    | { overflow: true }
    | {
        overflow: false;
        total: number;
        page: number;
        totalPages: number;
        hasMore: boolean;
        items: Record<string, unknown>[];
        failures: ScopeFailure[];
      };

  let read: ReadResult;
  try {
    read = await withApprovedRead<ReadResult>(async (tx) => {
      const relations = await tx.partNumberEquipment.findMany({
        where,
        select: { id: true, partNumberId: true, equipmentModelId: true },
        orderBy: EQUIPMENT_PARTS_ORDER,
        take: EQUIPMENT_CANDIDATE_CAP + 1,
      });
      if (relations.length > EQUIPMENT_CANDIDATE_CAP) return { overflow: true };

      const scope = await readCandidateScopeInTx(
        tx,
        "equipment",
        relations.map((row) => row.partNumberId)
      );

      const surviving = relations.filter((row) => {
        const projection = scope.approved.get(row.partNumberId);
        return projection ? approvedRenderable(projection.fieldsJson) : false;
      });

      const total = surviving.length;
      const plan = planPage(total, page, pageSize);
      const pageRows = plan.take === 0 ? [] : surviving.slice(plan.skip, plan.skip + plan.take);

      const items = pageRows.map((row) => {
        const approved = scope.approved.get(row.partNumberId)!.fieldsJson as any;
        return {
          id: approved.id ?? row.partNumberId,
          number: approved.number,
          slug: approved.slug,
          name: approved.name,
          nameEn: approved.nameEn ?? null,
          category: approved.category,
          categoryId: approved.categoryId ?? null,
          brandId: approved.brandId ?? null,
          verificationStatus: approved.verificationStatus,
          publishStatus: approved.publishStatus,
          brand: approved.brandId
            ? { id: approved.brandId, name: approved.brandName, nameEn: approved.brandNameEn ?? null }
            : null,
          relationId: row.id,
          equipmentModelId: row.equipmentModelId,
        };
      });

      return {
        overflow: false,
        total,
        page,
        totalPages: plan.totalPages,
        hasMore: plan.hasMore,
        items,
        failures: scope.failures,
      };
    });
  } catch (error) {
    if (error instanceof ReadBudgetError || error instanceof ReadOverloadedError) {
      return NextResponse.json(
        { error: "设备件号查询当前繁忙，请稍后重试", code: error.code },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    return NextResponse.json(
      { error: "设备件号查询未能完成一致性复核，请稍后重试", code: "SCOPE_VALIDATION_UNAVAILABLE" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  if (read.overflow) {
    return NextResponse.json(
      {
        error: `该设备关联件号超过单次可核验上限（${EQUIPMENT_CANDIDATE_CAP} 条），请按品牌或分类收窄`,
        code: "SAFETY_BUDGET_EXCEEDED",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  // 治理失效与读取结果分离：提交后执行，不影响本次 total/items。
  await invalidateFailedProjections(read.failures);

  return NextResponse.json(
    {
      items: read.items,
      total: read.total,
      page: read.page,
      pageSize,
      totalPages: read.totalPages,
      hasMore: read.hasMore,
      equipment: { slug: equipment.slug, model: equipment.model, name: equipment.name },
      filters: { brandId, categoryId },
      policyVersion: "S1-01-POLICY-1.0",
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
