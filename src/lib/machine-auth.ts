/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / B 线
 * 最小独立机器认证（不新增表、不复用管理员凭据、不复用 ND-AI 登录密钥）
 * ----------------------------------------------------------------------------
 * 设计依据：01-KNOWLEDGE-API-DESIGN §B、D02（专用 service scope、只读）。
 *
 * 凭据形态（环境变量，仅服务端可读）：
 *   KPY_MACHINE_CREDENTIALS = JSON 数组
 *     [{ "service_id": "ndai-rfq",
 *        "token_sha256": "<64 hex>",
 *        "scopes": ["knowledge:match"] }]
 *   或单条简写：
 *     KPY_MACHINE_SERVICE_ID / KPY_MACHINE_TOKEN_SHA256 / KPY_MACHINE_SCOPES
 *
 * 纪律：
 *  - 只保存 token 的 SHA-256 摘要，不保存明文；
 *  - 比较使用 timingSafeEqual，长度不等直接失败；
 *  - 未配置凭据 → 503（fail closed，不降级为"匿名可用"）；
 *  - 携带浏览器会话 Cookie 的请求一律拒绝，避免把人类会话当机器身份；
 *  - 身份/scope 失败统一 401/403，不回显 token 片段或配置细节。
 * ============================================================================
 */
import { createHash, timingSafeEqual } from "crypto";

export const MACHINE_SCOPE_KNOWLEDGE_MATCH = "knowledge:match";

export interface MachineCredential {
  serviceId: string;
  tokenSha256: string;
  scopes: string[];
}

export type MachineAuthResult =
  | { ok: true; serviceId: string; scopes: string[] }
  | { ok: false; status: 401 | 403 | 503; code: string; message: string };

const SERVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const TOKEN_MIN = 16;
const TOKEN_MAX = 512;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeCredential(raw: unknown): MachineCredential | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const serviceId = typeof item.service_id === "string" ? item.service_id.trim() : "";
  const tokenSha256 = typeof item.token_sha256 === "string" ? item.token_sha256.trim().toLowerCase() : "";
  const scopes = Array.isArray(item.scopes)
    ? item.scopes.filter((s): s is string => typeof s === "string").map((s) => s.trim())
    : [];
  if (!SERVICE_ID_RE.test(serviceId)) return null;
  if (!SHA256_RE.test(tokenSha256)) return null;
  if (scopes.length === 0) return null;
  return { serviceId, tokenSha256, scopes: Array.from(new Set(scopes)) };
}

/**
 * 解析凭据配置。返回 null 表示"未配置"；抛错表示"已配置但不合法"。
 * 两者都必须 fail closed，只是对外错误码不同。
 */
export function parseMachineCredentials(env: Record<string, string | undefined>): MachineCredential[] | null {
  const raw = env.KPY_MACHINE_CREDENTIALS;
  if (raw && raw.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("MACHINE_AUTH_MISCONFIGURED");
    }
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("MACHINE_AUTH_MISCONFIGURED");
    const list = parsed.map(normalizeCredential);
    if (list.some((c) => c === null)) throw new Error("MACHINE_AUTH_MISCONFIGURED");
    const ids = (list as MachineCredential[]).map((c) => c.serviceId);
    if (new Set(ids).size !== ids.length) throw new Error("MACHINE_AUTH_MISCONFIGURED");
    return list as MachineCredential[];
  }

  const serviceId = (env.KPY_MACHINE_SERVICE_ID || "").trim();
  const tokenSha256 = (env.KPY_MACHINE_TOKEN_SHA256 || "").trim().toLowerCase();
  if (!serviceId && !tokenSha256) return null;
  const scopes = (env.KPY_MACHINE_SCOPES || MACHINE_SCOPE_KNOWLEDGE_MATCH)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const single = normalizeCredential({ service_id: serviceId, token_sha256: tokenSha256, scopes });
  if (!single) throw new Error("MACHINE_AUTH_MISCONFIGURED");
  return [single];
}

function readBearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function hasSessionCookie(cookieHeader: string | null): boolean {
  if (!cookieHeader) return false;
  return /(^|;\s*)(__Secure-)?(next-auth|authjs)\.session-token=/.test(cookieHeader);
}

/**
 * 校验机器请求。header 传入 Request.headers（大小写不敏感）。
 */
export function verifyMachineRequest(
  headers: Headers,
  env: Record<string, string | undefined> = process.env
): MachineAuthResult {
  if (hasSessionCookie(headers.get("cookie"))) {
    return { ok: false, status: 403, code: "MACHINE_SESSION_NOT_ALLOWED", message: "机器接口不接受浏览器会话" };
  }

  let credentials: MachineCredential[] | null;
  try {
    credentials = parseMachineCredentials(env);
  } catch {
    return { ok: false, status: 503, code: "MACHINE_AUTH_MISCONFIGURED", message: "机器认证配置无效" };
  }
  if (!credentials) {
    return { ok: false, status: 503, code: "MACHINE_AUTH_NOT_CONFIGURED", message: "机器认证尚未配置" };
  }

  const serviceId = (headers.get("x-kpy-service-id") || "").trim();
  const token = readBearer(headers.get("authorization"));
  if (!serviceId || !token) {
    return { ok: false, status: 401, code: "MACHINE_IDENTITY_REQUIRED", message: "缺少机器身份" };
  }
  if (!SERVICE_ID_RE.test(serviceId)) {
    return { ok: false, status: 401, code: "MACHINE_IDENTITY_INVALID", message: "机器身份无效" };
  }
  if (token.length < TOKEN_MIN || token.length > TOKEN_MAX) {
    return { ok: false, status: 401, code: "MACHINE_IDENTITY_INVALID", message: "机器身份无效" };
  }

  const credential = credentials.find((c) => c.serviceId === serviceId);
  if (!credential) {
    return { ok: false, status: 401, code: "MACHINE_IDENTITY_UNKNOWN", message: "机器身份无效" };
  }

  const presented = Buffer.from(sha256Hex(token), "hex");
  const expected = Buffer.from(credential.tokenSha256, "hex");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return { ok: false, status: 401, code: "MACHINE_IDENTITY_INVALID", message: "机器身份无效" };
  }

  if (!credential.scopes.includes(MACHINE_SCOPE_KNOWLEDGE_MATCH)) {
    return { ok: false, status: 403, code: "MACHINE_SCOPE_REQUIRED", message: "机器身份缺少所需权限" };
  }

  return { ok: true, serviceId: credential.serviceId, scopes: credential.scopes };
}

/* ==========================================================================
 * 进程内限流（无新增表、无 Redis 依赖）。
 * 单实例语义，多实例部署时需由网关/共享存储另行承担；本层只做最低限度保护。
 * ========================================================================== */
const RATE_LIMIT_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60_000;
const rateBuckets = new Map<string, number[]>();

export function checkMachineRate(serviceId: string, now = Date.now()): { ok: boolean; retryAfterSeconds: number } {
  const cutoff = now - RATE_WINDOW_MS;
  const hits = (rateBuckets.get(serviceId) || []).filter((t) => t > cutoff);
  if (hits.length >= RATE_LIMIT_PER_MINUTE) {
    const retryAfterSeconds = Math.max(1, Math.ceil((hits[0] + RATE_WINDOW_MS - now) / 1000));
    rateBuckets.set(serviceId, hits);
    return { ok: false, retryAfterSeconds };
  }
  hits.push(now);
  rateBuckets.set(serviceId, hits);
  if (rateBuckets.size > 1000) {
    for (const [key, value] of rateBuckets) {
      if (value.every((t) => t <= cutoff)) rateBuckets.delete(key);
    }
  }
  return { ok: true, retryAfterSeconds: 0 };
}

/** 仅测试使用：清空限流状态，避免用例之间互相影响。 */
export function resetMachineRateForTest(): void {
  rateBuckets.clear();
}
