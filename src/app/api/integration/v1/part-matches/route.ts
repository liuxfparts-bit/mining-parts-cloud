import { NextRequest, NextResponse } from "next/server";
import { checkMachineRate, verifyMachineRequest } from "@/lib/machine-auth";
import { validateMatchRequest } from "@/lib/knowledge-match-core";
import { MatchTimeoutError, runKnowledgeMatch } from "@/lib/knowledge-match-service";
import { ReadOverloadedError } from "@/lib/s1-read-tx";

/**
 * POST /api/integration/v1/part-matches
 *
 * 受控机器知识接口（B 线）：业务只读、无治理副写、不创建 RFQ/商品/证据/报价/订单。
 * 认证：专用 service scope `knowledge:match`（见 machine-auth.ts），不接受浏览器会话。
 * 契约：1–100 行，单行 raw_pn ≤ 200 字符，请求体 ≤ 64 KiB，
 *       单次读取时间预算（与公共查询共用 4s 快照预算）/ 查询次数 / 并发上限三重边界。
 * 失败语义：401/403/405/413/415/422/429/503，技术失败不得被当作 UNKNOWN。
 *
 * B04：
 *  - 请求体按流式读取并**硬截断**（不信任 Content-Length，chunked 也无法绕过）；
 *  - 数据域（KPY_KNOWLEDGE_DATASET_ID）必须显式配置，未配置时拒绝产生可持久化匹配引用；
 *  - 引用密钥与数据域任一缺失都 fail closed，不编造引用。
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 64 * 1024;
const DATASET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$/;

const NO_STORE = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

function fail(status: number, code: string, message: string, extraHeaders?: Record<string, string>) {
  return NextResponse.json({ code, message }, { status, headers: { ...NO_STORE, ...(extraHeaders || {}) } });
}

type BodyRead =
  | { ok: true; text: string }
  | { ok: false; reason: "TOO_LARGE" | "READ_FAILED" };

/** 流式读取并按字节上限硬截断；超限立即取消读取，不把整个请求体读进内存。 */
async function readBoundedText(req: NextRequest, max: number): Promise<BodyRead> {
  const body = req.body;
  if (!body) return { ok: true, text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) {
        try {
          await reader.cancel();
        } catch {
          // 取消失败不影响拒绝结果。
        }
        return { ok: false, reason: "TOO_LARGE" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "READ_FAILED" };
  }
  return { ok: true, text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8") };
}

export async function GET() {
  return fail(405, "METHOD_NOT_ALLOWED", "仅支持 POST", { Allow: "POST" });
}

export async function POST(req: NextRequest) {
  const auth = verifyMachineRequest(req.headers);
  if (!auth.ok) return fail(auth.status, auth.code, auth.message);

  const rate = checkMachineRate(auth.serviceId);
  if (!rate.ok) {
    return fail(429, "RATE_LIMITED", "请求过于频繁，请稍后重试", {
      "Retry-After": String(rate.retryAfterSeconds),
    });
  }

  const contentType = (req.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    return fail(415, "UNSUPPORTED_MEDIA_TYPE", "请求体必须为 application/json");
  }

  const declaredLength = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return fail(413, "PAYLOAD_TOO_LARGE", "请求体超出大小上限");
  }

  const read = await readBoundedText(req, MAX_BODY_BYTES);
  if (!read.ok) {
    if (read.reason === "TOO_LARGE") return fail(413, "PAYLOAD_TOO_LARGE", "请求体超出大小上限");
    return fail(400, "INVALID_BODY", "请求体读取失败");
  }
  const text = read.text;

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(400, "INVALID_JSON", "请求体不是合法 JSON");
  }

  const validation = validateMatchRequest(body);
  if (!validation.ok) {
    return fail(validation.status, validation.code, validation.message);
  }

  const refKey = process.env.KPY_KNOWLEDGE_REF_KEY || "";
  if (refKey.length < 32) {
    // 无法生成稳定安全引用时阻断可持久化匹配，不编造引用。
    return fail(503, "REF_KEY_NOT_CONFIGURED", "知识引用密钥尚未配置");
  }
  const datasetId = (process.env.KPY_KNOWLEDGE_DATASET_ID || "").trim();
  if (!DATASET_ID_RE.test(datasetId)) {
    // 数据域未明确配置：不得产生"看起来可持久化"的匹配引用。
    return fail(503, "DATASET_NOT_CONFIGURED", "知识数据域尚未明确配置");
  }

  try {
    const response = await runKnowledgeMatch(validation.value, { datasetId, refKey });
    return NextResponse.json(response, { status: 200, headers: NO_STORE });
  } catch (e) {
    if (e instanceof MatchTimeoutError) {
      return fail(503, "MATCH_BUDGET_EXCEEDED", "匹配超出单次预算，请缩小批量后重试");
    }
    if (e instanceof ReadOverloadedError) {
      return fail(503, "MATCH_CONCURRENCY_LIMITED", "匹配并发已满，请稍后重试");
    }
    // 不返回堆栈、内部 ID 或输入体。
    console.error("[integration] part-matches failed", { code: "MATCH_UNAVAILABLE" });
    return fail(503, "MATCH_UNAVAILABLE", "知识匹配当前不可用，请稍后重试");
  }
}
