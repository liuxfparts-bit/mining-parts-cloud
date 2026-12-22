/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / A04 + B03
 * 投影依赖结构的**统一**解析与判定（纯函数、无 IO）
 * ----------------------------------------------------------------------------
 * 问题：原实现用 `Array.isArray(deps) ? deps : []` 把所有非数组形态都当成
 * "没有依赖"，于是异常结构（对象/字符串/缺字段条目）会被当作合法空依赖放行；
 * 同时 A 线（s1-scope）与 B 线（knowledge-match-service）各自写了一份依赖校验，
 * 存在语义漂移风险。
 *
 * 本模块把"结构是否合法"与"事实是否仍有效"拆开：
 *  1) parseDependencyList：区分三种输入
 *     - null/undefined 或 []  → 合法历史空依赖（historicalEmpty=true）
 *     - 结构合法的数组        → ok，逐条去重
 *     - 其它任何形态/条目     → DEPENDENCY_STRUCTURE_INVALID（不得放行）
 *  2) evaluateDependencies：对已解析依赖逐条核对事实状态
 *
 * 说明：空依赖是历史合法形态（首切片存在无事实依赖的投影），不能与异常结构混为一谈；
 * 但空依赖也不会被"升级"为更强信任——它只是不因依赖而失效。
 * ============================================================================
 */

export interface ParsedDependency {
  factId: string;
  version: string;
}

export type DependencyParse =
  | { ok: true; deps: ParsedDependency[]; historicalEmpty: boolean }
  | { ok: false; reason: "DEPENDENCY_STRUCTURE_INVALID" };

export const DEPENDENCY_STRUCTURE_INVALID = "DEPENDENCY_STRUCTURE_INVALID" as const;

/**
 * 合法历史空依赖的契约依据（AB-05）。
 *
 * 依据：S1 首切片的投影是"逐场景、逐字段、逐实体"的核准快照，
 * 首切片存在**不含事实依赖**的投影（S1-PUBLIC-SAFETY-CONTRACT §1/§2：
 * 投影绑定来源内容指纹，事实依赖为可选增强）。因此：
 *  - `null` / `undefined` / `[]` 视为合法历史空依赖，不因"没有依赖"而失效；
 *  - 但空依赖**不会**被升级为更强信任，也不改变指纹校验；
 *  - 本适用范围**不得扩大**：非数组形态、缺字段条目、空 factId/version
 *    仍然是 DEPENDENCY_STRUCTURE_INVALID，不按"空依赖"放行。
 *
 * 该常量只用于登记依据与供静态检查断言，不参与运行判定。
 */
export const EMPTY_DEPENDENCY_CONTRACT_BASIS =
  "S1-PUBLIC-SAFETY-CONTRACT §1/§2：首切片投影允许无事实依赖；仅 null/undefined/[] 适用，不得扩大。";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalarId(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * 解析投影的 dependenciesJson。
 *
 * 只有 `null` / `undefined` / `[]` 被视为"合法历史空依赖"；
 * 任何非数组形态（含 `{}`、字符串、数字、布尔）以及数组中任一条目
 * 不是对象、缺 factId/version、或 factId/version 为空，都判定为异常结构。
 * 完全相同的重复条目按一条处理（不因重复而拒绝，但也不重复计数）。
 */
export function parseDependencyList(raw: unknown): DependencyParse {
  if (raw === null || raw === undefined) {
    return { ok: true, deps: [], historicalEmpty: true };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, reason: DEPENDENCY_STRUCTURE_INVALID };
  }
  if (raw.length === 0) {
    return { ok: true, deps: [], historicalEmpty: true };
  }

  const deps: ParsedDependency[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (!isPlainObject(item)) return { ok: false, reason: DEPENDENCY_STRUCTURE_INVALID };
    const factId = scalarId(item.factId);
    const version = scalarId(item.version);
    if (!factId || !version) return { ok: false, reason: DEPENDENCY_STRUCTURE_INVALID };
    const key = `${factId}\u0000${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deps.push({ factId, version });
  }

  return { ok: true, deps, historicalEmpty: false };
}

/** 事实版本的最小状态（与 s1FactVersion 的只读字段一致）。 */
export interface FactStatus {
  active: boolean;
  revokedAt: Date | null;
  publicEligibilityStatus: string;
}

export type DependencyVerdict =
  | { ok: true }
  | { ok: false; reason: "DEPENDENCY_MISSING" | "DEPENDENCY_REVOKED" | "DEPENDENCY_NOT_ELIGIBLE" };

export function dependencyKey(factId: string, version: string): string {
  return `${factId}\u0000${version}`;
}

/**
 * 逐条核对依赖：缺失 / 已撤销 / 不再具备公开资格 → 明确原因码。
 * 调用方负责提供按 dependencyKey 建立的事实索引。
 */
export function evaluateDependencies(
  deps: readonly ParsedDependency[],
  factIndex: ReadonlyMap<string, FactStatus>
): DependencyVerdict {
  for (const dep of deps) {
    const hit = factIndex.get(dependencyKey(dep.factId, dep.version));
    if (!hit) return { ok: false, reason: "DEPENDENCY_MISSING" };
    if (!hit.active || hit.revokedAt) return { ok: false, reason: "DEPENDENCY_REVOKED" };
    if (hit.publicEligibilityStatus !== "ELIGIBLE_BY_RULE") {
      return { ok: false, reason: "DEPENDENCY_NOT_ELIGIBLE" };
    }
  }
  return { ok: true };
}

/** 从一批依赖原文中收集 factId（用于一次批量查询事实版本）。 */
export function collectDependencyFactIds(rawList: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const raw of rawList) {
    const parsed = parseDependencyList(raw);
    if (!parsed.ok) continue;
    for (const dep of parsed.deps) out.add(dep.factId);
  }
  return Array.from(out);
}
