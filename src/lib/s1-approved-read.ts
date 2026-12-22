/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / A04 + B03
 * A/B 两线共用的"已核准值投影"安全读适配
 * ----------------------------------------------------------------------------
 * 目的：消除两套依赖/指纹校验的语义差异。
 *  - A 线（s1-scope：搜索、设备、SSR、sitemap）与
 *  - B 线（knowledge-match-service：机器匹配）
 * 必须对"同一条投影是否可输出"给出**完全相同**的判定，否则同一知识对象在
 * 公共页面与机器接口上会出现"一个放行、一个扣留"的分裂。
 *
 * 本适配只做判定，不决定副作用：
 *  - A 线在判定失败时走既有治理失效路径（active=false + 固定原因码）；
 *  - B 线只读，判定失败仅在内存中记为不可输出（BLOCKED），不写任何表。
 * ============================================================================
 */
import { fingerprintOfRow } from "@/lib/s1-projection";
import {
  collectDependencyFactIds,
  dependencyKey,
  evaluateDependencies,
  parseDependencyList,
  type FactStatus,
} from "@/lib/s1-dependency";

export interface ApprovalProjection {
  sourceFingerprint: string;
  dependenciesJson: unknown;
}

export type ApprovalVerdict =
  | { approved: true }
  | { approved: false; reason: string };

/** 由事实版本行建立索引（A/B 共用同一键格式；version 允许数据库的数值形态）。 */
export function buildFactIndex(
  rows: readonly {
    factId: string;
    version: string | number;
    active: boolean;
    revokedAt: Date | null;
    publicEligibilityStatus: string;
  }[]
): Map<string, FactStatus> {
  const index = new Map<string, FactStatus>();
  for (const row of rows) {
    index.set(dependencyKey(row.factId, String(row.version)), {
      active: row.active,
      revokedAt: row.revokedAt,
      publicEligibilityStatus: row.publicEligibilityStatus,
    });
  }
  return index;
}

export { collectDependencyFactIds };

/**
 * 单条投影判定：
 *  1) 依赖结构必须合法（异常结构直接失败，不当作空依赖）；
 *  2) 依赖事实必须仍 active / 未撤销 / 仍具公开资格；
 *  3) 来源行必须存在，且内容指纹与投影登记一致。
 *
 * `row` 传入 null/undefined 表示来源已不存在。
 */
export function evaluateProjectionApproval(input: {
  projection: ApprovalProjection;
  row: unknown;
  factIndex: ReadonlyMap<string, FactStatus>;
}): ApprovalVerdict {
  const parsed = parseDependencyList(input.projection.dependenciesJson);
  if (!parsed.ok) return { approved: false, reason: parsed.reason };

  const deps = evaluateDependencies(parsed.deps, input.factIndex);
  if (!deps.ok) return { approved: false, reason: deps.reason };

  if (!input.row) return { approved: false, reason: "SOURCE_MISSING" };
  if (fingerprintOfRow(input.row) !== input.projection.sourceFingerprint) {
    return { approved: false, reason: "SOURCE_CONTENT_CHANGED" };
  }
  return { approved: true };
}
