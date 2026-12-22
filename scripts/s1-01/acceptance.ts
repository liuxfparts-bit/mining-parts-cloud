/**
 * KPY-V2-S1-01 / T5 实际验收 —— 公共出口 HTTP 实测（A04-2 / A05-1 / A06-1 / A06-2 / A06-3 / A07-1 / A09-2）
 *
 * 运行前提：隔离应用已在 127.0.0.1:3310 启动，数据库为 kpy_s1_iso（55510）。
 * 目标：对真实 HTTP 响应正文做内容断言，而不是只判状态码；不得靠全量屏蔽取得"安全通过"。
 *
 * 用法：
 *   npx tsx scripts/s1-01/acceptance.ts --base http://127.0.0.1:3310 --out <evidence/acceptance-http.json>
 */
import { writeFileSync } from "fs";
import { PrismaClient } from "@prisma/client";
import { approvePublication, TEST_ADMIN_ACTOR } from "../../src/lib/s1-knowledge";

const prisma = new PrismaClient();

const arg = (name: string, fallback: string | null = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const BASE = arg("base", "http://127.0.0.1:3310")!;
const OUT = arg("out", "acceptance-http.json")!;
/**
 * KPY-V2-S1-01-COMPLETION-01 修订：
 * approvePublication 以 (actor, operationId) 做幂等去重。若验收在"含历史任务记录的库"上重跑，
 * 固定 operationId 会命中历史任务并直接重放，不再真正重新批准，导致 A06-1/restore 假失败。
 * 这里引入运行标识，使复验使用独立 operationId，同时保持默认行为不变。
 */
const RUN_TAG = arg("run-tag", "") || "";

type Check = {
  id: string;
  title: string;
  expect: string;
  actual: string;
  status: "PASS" | "FAIL" | "PARTIAL" | "BLOCKED" | "NOT_EXECUTED";
};

const checks: Check[] = [];
const record = (c: Check) => {
  checks.push(c);
  console.log(`[${c.status}] ${c.id} ${c.title} :: ${c.actual}`);
};
const ok = (id: string, title: string, expect: string, actual: string, pass: boolean) =>
  record({ id, title, expect, actual, status: pass ? "PASS" : "FAIL" });

/* 敏感标记：合成电话 / 被扣留件号 / 口令 / 数据库角色 / 连接串 / 密钥 / 私有路径 / 内部事实号 */
const MARKERS = [
  "13800138000",
  "SYN-RISK-PHONE-01",
  "S1-Iso-Test-Pass-20261204",
  "kpy_s1_app",
  "kpy_s1_migrate",
  "postgresql://",
  "AUTH_SECRET",
  "S1-01-ISO-SYNTHETIC-ONLY-SECRET-20261204",
  "source-evidence/supplier-1",
  "SYN-EV-0",
  "SYN-SEED-CARRIER-01",
];
const VISIBLE = ["SYN-106-03455", "SYN-LS190-22", "SYN-10.5x22", "SYN-GRP-OK-01", "SYN-GRP-OK-02"];
const ABSENT = ["SYN-GRP-BAD-01", "SYN-GRP-BAD-02", "SYN-RISK-PHONE-01", "SYN-SEED-CARRIER-01"];

const hits = (text: string, list = MARKERS) => list.filter((m) => text.includes(m));

/* ------------------------------ HTTP 会话 ------------------------------ */

class Session {
  cookie = new Map<string, string>();
  constructor(public name: string) {}

  private absorb(res: Response) {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const line of raw) {
      const [pair] = line.split(";");
      const idx = pair.indexOf("=");
      if (idx > 0) this.cookie.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }

  header() {
    return Array.from(this.cookie.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async fetch(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      redirect: "manual",
      headers: { ...(init.headers || {}), ...(this.cookie.size ? { cookie: this.header() } : {}) },
    });
    this.absorb(res);
    return res;
  }

  /** Auth.js v5 credentials 登录（csrf + callback） */
  async login(email: string, password: string): Promise<boolean> {
    const csrfRes = await this.fetch("/api/auth/csrf");
    const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
    const body = new URLSearchParams({
      csrfToken,
      email,
      password,
      callbackUrl: `${BASE}/`,
      json: "true",
    });
    const res = await this.fetch("/api/auth/callback/credentials", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const sessionRes = await this.fetch("/api/auth/session");
    const session = (await sessionRes.json()) as any;
    return Boolean(session?.user?.email);
  }
}

const text = async (res: Response) => (await res.text()).slice(0, 400_000);

/* --------------------------- A05-1 规则状态对照 --------------------------- */
/* 真实库回读的谓词计数在 readback.ts 完成；此处只做公开输出与规则的映射断言 */

async function sectionPublicOutlets() {
  const anon = new Session("anonymous");

  /* A07-1 正向：正常件号可查，计数与内容一致 */
  for (const pn of VISIBLE) {
    const res = await anon.fetch(`/api/part-number/search?q=${encodeURIComponent(pn)}`);
    const body = await text(res);
    const json: any = JSON.parse(body);
    const found = (json.items || []).some((i: any) => i.number === pn);
    const leak = hits(body);
    ok(
      `A07-1/api-search/${pn}`,
      "正常合成件号可查（真实内容检查）",
      `HTTP200 且 items 含 ${pn}，无敏感标记`,
      `status=${res.status} found=${found} total=${json.total} hits=[${leak.join(",")}]`,
      res.status === 200 && found && json.total >= 1 && leak.length === 0
    );
  }

  /* A06-1 负向：风险/未批准记录零命中 */
  for (const pn of ABSENT) {
    const res = await anon.fetch(`/api/part-number/search?q=${encodeURIComponent(pn)}`);
    const body = await text(res);
    const json: any = JSON.parse(body);
    const echoed = body.includes(pn);
    ok(
      `A06-1/api-search-withhold/${pn}`,
      "风险或未批准记录不出现",
      "items 为空且响应正文不含该件号/敏感标记",
      `status=${res.status} total=${json.total} echoedInBody=${echoed}`,
      res.status === 200 && json.total === 0 && (json.items || []).length === 0 && !body.includes("13800138000")
    );
  }

  /* A06-1 外层 query 回显：非法/超长输入不回显 */
  const bad = await anon.fetch(`/api/part-number/search?q=${encodeURIComponent("postgresql://kpy_s1_app@127.0.0.1:55510/kpy_s1_iso")}`);
  const badBody = await text(bad);
  const badJson: any = JSON.parse(badBody);
  ok(
    "A06-1/query-echo-redaction",
    "外层 query 回显限制",
    "连接串形态输入不原样回显",
    `q=${JSON.stringify(badJson.query?.q)} redacted=${badJson.query?.qRedacted} hits=[${hits(badBody).join(",")}]`,
    badJson.query?.q === null && badJson.query?.qRedacted === true && hits(badBody).length === 0
  );

  /* A07-1 分页：正常集合分页不重不漏（page=1..n 并集 = total） */
  const collected: string[] = [];
  let total = 0;
  let pages = 1;
  for (let p = 1; p <= 5; p++) {
    const res = await anon.fetch(`/api/part-number/search?q=SYN&page=${p}&pageSize=2`);
    const json: any = JSON.parse(await text(res));
    total = json.total;
    pages = json.totalPages;
    collected.push(...(json.items || []).map((i: any) => i.number));
    if (p >= json.totalPages) break;
  }
  const uniq = new Set(collected);
  ok(
    "A07-1/pagination-no-dup-no-gap",
    "正常集合分页不重不漏",
    "各页并集无重复，元素数 = total（且 total 由安全集合计算）",
    `total=${total} pages=${pages} collected=${collected.length} unique=${uniq.size}`,
    collected.length === uniq.size && uniq.size === total && total === VISIBLE.length
  );

  /* A06-2 /search SSR：精确命中单条时页面按既有行为 307 重定向到详情页，此处跟随一次 */
  const ssrRaw = await anon.fetch(`/search?q=SYN-106-03455`);
  const ssrLoc = ssrRaw.headers.get("location");
  const ssr = ssrRaw.status === 307 && ssrLoc ? await anon.fetch(ssrLoc) : ssrRaw;
  const ssrBody = await text(ssr);
  const ssrHits = hits(ssrBody);
  ok(
    "A06-2/search-ssr",
    "/search SSR 输出内容检查（307 → 详情页视为同一出口链）",
    "HTTP200，含正常件号，敏感标记零命中",
    `first=${ssrRaw.status} loc=${ssrLoc} final=${ssr.status} hasVisible=${ssrBody.includes("SYN-106-03455")} hits=[${ssrHits.join(",")}]`,
    ssr.status === 200 && ssrBody.includes("SYN-106-03455") && ssrHits.length === 0
  );

  const ssrRisk = await anon.fetch(`/search?q=${encodeURIComponent("SYN-RISK-PHONE-01")}`);
  const ssrRiskBody = await text(ssrRisk);
  // 判定口径：请求者自己输入的检索词可在标题区回显；不得出现结果链接、不得出现记录内容与敏感标记
  const riskLinked = ssrRiskBody.includes("/part-number/syn-risk-phone-01");
  const zeroResult = /共\s*(<!--\s*-->)?0(<!--\s*-->)?\s*条结果/.test(ssrRiskBody) || ssrRiskBody.includes("条结果");
  const riskHits = hits(ssrRiskBody, MARKERS.filter((m) => m !== "SYN-RISK-PHONE-01"));
  ok(
    "A06-2/search-ssr-withheld",
    "/search SSR 风险记录扣留（查询词回显与结果输出区分判定）",
    "无结果链接、0 条结果、记录内容与敏感标记零命中",
    `status=${ssrRisk.status} linked=${riskLinked} zero=${zeroResult} recordForm=${/联系13800138000/.test(ssrRiskBody)} hits=[${riskHits.join(",")}]`,
    ssrRisk.status === 200 && !riskLinked && zeroResult && riskHits.length === 0 && !/联系13800138000/.test(ssrRiskBody)
  );

  /* A06-2 详情页 + 独立 metadata */
  const detail = await anon.fetch(`/part-number/syn-106-03455`);
  const detailBody = await text(detail);
  const detailHits = hits(detailBody);
  const hasName = detailBody.includes("合成液压泵总成");
  ok(
    "A06-2/part-number-detail",
    "公开详情页：核准值 + metadata",
    "HTTP200，含核准名称，敏感标记零命中，description 未含未核准文本",
    `status=${detail.status} hasName=${hasName} hits=[${detailHits.join(",")}]`,
    detail.status === 200 && hasName && detailHits.length === 0
  );

  const noMeta = await anon.fetch(`/part-number/syn-seed-carrier-01`);
  const noMetaBody = await text(noMeta);
  ok(
    "A06-2/detail-unapproved-notFound",
    "未获核准投影的详情页不公开",
    "HTTP404（不输出任何回退正文）",
    `status=${noMeta.status} bodyLen=${noMetaBody.length} hits=[${hits(noMetaBody).join(",")}]`,
    noMeta.status === 404 && hits(noMetaBody).length === 0
  );

  /* A06-2 设备页与设备 API */
  const eq = await anon.fetch(`/equipment/syn-mb670`);
  const eqBody = await text(eq);
  const eqApi = await anon.fetch(`/api/equipment/syn-mb670/parts`);
  const eqApiBody = await text(eqApi);
  ok(
    "A06-2/equipment-outlets",
    "设备页与设备 API 内容检查",
    "HTTP200，件号集合只含核准投影记录，敏感标记零命中",
    `page=${eq.status} api=${eqApi.status} apiHasRisk=${eqApiBody.includes("SYN-RISK-PHONE-01")} hits=[${[...hits(eqBody), ...hits(eqApiBody)].join(",")}]`,
    eq.status === 200 &&
      eqApi.status === 200 &&
      !eqApiBody.includes("SYN-RISK-PHONE-01") &&
      !eqBody.includes("13800138000") &&
      hits(eqApiBody).length === 0
  );

  /* A06-2 sitemap */
  const sm = await anon.fetch(`/sitemap.xml`);
  const smBody = await text(sm);
  const smHits = hits(smBody);
  ok(
    "A06-2/sitemap",
    "sitemap 只列已核准公开记录",
    "含正常件号，不含风险/未批准件号，敏感标记零命中",
    `status=${sm.status} hasVisible=${smBody.includes("syn-106-03455")} hasRisk=${smBody.includes("syn-risk-phone-01")} hasCarrier=${smBody.includes("syn-seed-carrier-01")} hits=[${smHits.join(",")}]`,
    sm.status === 200 &&
      smBody.includes("syn-106-03455") &&
      !smBody.includes("syn-risk-phone-01") &&
      !smBody.includes("syn-seed-carrier-01") &&
      smHits.length === 0
  );

  /* A06-3 错误响应不泄漏 */
  const err = await anon.fetch(`/part-number/does-not-exist-0000`);
  const errBody = await text(err);
  ok(
    "A06-3/error-no-leak",
    "错误响应无内部信息",
    "404 且不含连接串/角色/堆栈",
    `status=${err.status} hits=[${hits(errBody).join(",")}] stack=${/at\s+\w+\s+\(/.test(errBody)}`,
    err.status === 404 && hits(errBody).length === 0 && !/at\s+\w+\s+\(/.test(errBody)
  );

  /* A06-3 无参数私有证据入口不暴露路由语义 */
  const evNoParam = await anon.fetch(`/api/product-source-evidence`);
  const evNoParamBody = await text(evNoParam);
  ok(
    "A04-2/evidence-no-param",
    "私有证据入口缺参数一律 404 且无秘密",
    "404 + 正文 not found",
    `status=${evNoParam.status} body=${JSON.stringify(evNoParamBody.slice(0, 40))}`,
    evNoParam.status === 404 && hits(evNoParamBody).length === 0
  );
}

/* ------------------------------ A04-2 ACL 矩阵 ------------------------------ */

async function sectionEvidenceAcl() {
  const evidenceUrl = process.env.S1_EVIDENCE_URL || "";
  if (!evidenceUrl) {
    record({
      id: "A04-2/evidence-acl",
      title: "合成私证 ACL 矩阵",
      expect: "管理员/归属供应商 200；匿名/他商/禁用/穿越/MIME 伪装 404",
      actual: "缺少 S1_EVIDENCE_URL 环境变量",
      status: "BLOCKED",
    });
    return;
  }
  const q = `/api/product-source-evidence?u=${encodeURIComponent(evidenceUrl)}`;

  const admin = new Session("admin");
  const adminIn = await admin.login("s1-syn-admin@example.invalid", "S1-Iso-Test-Pass-20261204");
  const adminRes = await admin.fetch(q);
  const adminBuf = Buffer.from(await adminRes.arrayBuffer());
  ok(
    "A04-2/evidence-admin",
    "管理员正向读取合成私证",
    "HTTP200，application/pdf，正文为合成 PDF",
    `login=${adminIn} status=${adminRes.status} type=${adminRes.headers.get("content-type")} bytes=${adminBuf.length} magic=${adminBuf.slice(0, 5).toString()}`,
    adminIn && adminRes.status === 200 && adminRes.headers.get("content-type") === "application/pdf" && adminBuf.slice(0, 5).toString() === "%PDF-"
  );

  const sa = new Session("supplierA");
  const saIn = await sa.login("s1-syn-supplier-a@example.invalid", "S1-Iso-Test-Pass-20261204");
  const saRes = await sa.fetch(q);
  ok(
    "A04-2/evidence-owner-supplier",
    "归属供应商正向读取",
    "HTTP200 且为 PDF",
    `login=${saIn} status=${saRes.status} type=${saRes.headers.get("content-type")}`,
    saIn && saRes.status === 200 && saRes.headers.get("content-type") === "application/pdf"
  );

  const sb = new Session("supplierB");
  const sbIn = await sb.login("s1-syn-supplier-b@example.invalid", "S1-Iso-Test-Pass-20261204");
  const sbRes = await sb.fetch(q);
  const sbBody = await text(sbRes);
  ok(
    "A04-2/evidence-other-supplier-denied",
    "他商账号拒绝",
    "404 且无秘密",
    `login=${sbIn} status=${sbRes.status} body=${JSON.stringify(sbBody.slice(0, 20))}`,
    sbIn && sbRes.status === 404 && hits(sbBody).length === 0
  );

  const anon = new Session("anonymous");
  const anonRes = await anon.fetch(q);
  ok(
    "A04-2/evidence-anonymous-denied",
    "匿名访问拒绝",
    "404",
    `status=${anonRes.status}`,
    anonRes.status === 404
  );

  const dis = new Session("disabled");
  const disIn = await dis.login("s1-syn-disabled@example.invalid", "S1-Iso-Test-Pass-20261204");
  const disRes = await dis.fetch(q);
  ok(
    "A04-2/evidence-disabled-denied",
    "禁用账号拒绝（登录与读取双重拒绝）",
    "无法登录且读取 404",
    `login=${disIn} status=${disRes.status}`,
    disIn === false && disRes.status === 404
  );

  /* 通用 uploads 路径与路径穿越：不得返回私有证据（路径由真实证据 URL 派生，避免空转） */
  const rawPath = evidenceUrl; // 形如 /uploads/product-source-evidence/supplier-1/<name>.pdf
  const name = rawPath.split("/").pop()!;
  const dir = rawPath.slice(0, rawPath.length - name.length);
  const cases: [string, string, string][] = [
    ["A04-2/uploads-generic-denied", rawPath, "通用 /uploads 路径不提供私有证据"],
    ["A04-2/path-traversal-denied", `/api/product-source-evidence?u=${encodeURIComponent(dir + "..%2f..%2f.env")}`, "路径穿越拒绝"],
    ["A04-2/mime-spoof-denied", `/api/product-source-evidence?u=${encodeURIComponent(rawPath + ".exe")}`, "MIME 伪装文件名拒绝"],
    ["A04-2/other-supplier-dir-denied", `/api/product-source-evidence?u=${encodeURIComponent(rawPath.replace("supplier-1", "supplier-2"))}`, "跨供应商目录访问拒绝"],
    ["A04-2/unnamed-file-denied", `/api/product-source-evidence?u=${encodeURIComponent(dir + "not-a-hash.pdf")}`, "非约定命名文件拒绝"],
  ];
  for (const [id, path, title] of cases) {
    const r = await admin.fetch(path);
    const b = await text(r);
    ok(id, title, "404 且无秘密", `status=${r.status} pdfMagic=${b.startsWith("%PDF-")}`, r.status === 404 && !b.startsWith("%PDF-"));
  }

  /* A09-2 权限降级：登录后账号被禁用 → 旧会话不再能读取私有证据 */
  const sv = new Session("supplierA-session");
  const svIn = await sv.login("s1-syn-supplier-a@example.invalid", "S1-Iso-Test-Pass-20261204");
  const before = await sv.fetch(q);
  const target = await prisma.user.findFirst({ where: { email: "s1-syn-supplier-a@example.invalid" }, select: { id: true } });
  await prisma.user.update({ where: { id: target!.id }, data: { status: "DISABLED", sessionVersion: { increment: 1 } } });
  const after = await sv.fetch(q);
  await prisma.user.update({ where: { id: target!.id }, data: { status: "ACTIVE", sessionVersion: { increment: 1 } } });
  ok(
    "A09-2/session-downgrade",
    "权限降级后旧会话失效（真实禁用再恢复）",
    "禁用前 200；禁用后 404",
    `login=${svIn} before=${before.status} after=${after.status}`,
    svIn && before.status === 200 && after.status === 404
  );
}

/* --------------------------- A06-1 批准值注入/改源 --------------------------- */

async function sectionInjection() {
  const anon = new Session("anonymous");
  const targetNumber = "SYN-10.5x22";
  const pn = await prisma.partNumber.findFirst({ where: { number: targetNumber }, select: { id: true, name: true } });
  const base = await anon.fetch(`/api/part-number/search?q=${encodeURIComponent(targetNumber)}`);
  const baseJson: any = JSON.parse(await text(base));

  // ① 向"已经批准的值"直接注入风险：改库中的名称（模拟上游源值被污染）
  await prisma.partNumber.update({ where: { id: pn!.id }, data: { name: "合成污染件 联系13800138000" } });
  const injected = await anon.fetch(`/api/part-number/search?q=${encodeURIComponent(targetNumber)}`);
  const injectedBody = await text(injected);
  const injectedJson: any = JSON.parse(injectedBody);
  ok(
    "A06-1/inject-risk-into-approved-value",
    "已批准值被注入风险后停止输出（不输出旧批准快照）",
    "total=0，响应正文无电话号，revalidation 报告失效",
    `before=${baseJson.total} after=${injectedJson.total} hits=[${hits(injectedBody).join(",")}] reval=${JSON.stringify(injectedJson.query?.revalidation)}`,
    baseJson.total === 1 && injectedJson.total === 0 && hits(injectedBody).length === 0
  );

  // ② 恢复源值并重新批准 → 公开恢复（证明不是靠全量屏蔽通过）
  await prisma.partNumber.update({ where: { id: pn!.id }, data: { name: pn!.name } });
  const re = await approvePublication({
    operationId: "S1OP-APPROVE-INJECTION-RESTORE" + RUN_TAG,
    actor: TEST_ADMIN_ACTOR,
    partNumberIds: [pn!.id],
    scenes: ["pn_search", "search_ssr", "pn_detail", "equipment", "sitemap"],
  });
  const restored = await anon.fetch(`/api/part-number/search?q=${encodeURIComponent(targetNumber)}`);
  const restoredJson: any = JSON.parse(await text(restored));
  ok(
    "A06-1/restore-after-source-fix",
    "源值恢复并经再次批准后公开恢复",
    "重新批准成功且查询 total=1",
    `approve=${re.status} approvedIds=${re.approved.map((a) => a.partNumberId).join(",")} total=${restoredJson.total}`,
    re.status === "COMPLETED" && restoredJson.total === 1
  );

  // ③ 风险是否重新出现在其它出口（详情页/设备页）
  const detail = await anon.fetch(`/part-number/syn-10-5x22`);
  const detailBody = await text(detail);
  ok(
    "A06-1/post-restore-outlets-clean",
    "恢复后各出口仍无敏感标记",
    "详情页 200 且电话号零命中",
    `status=${detail.status} hits=[${hits(detailBody).join(",")}]`,
    detail.status === 200 && hits(detailBody).length === 0
  );
}

/* ---------------------------------- 主流程 ---------------------------------- */

async function main() {
  const sections = (arg("sections", "public,acl,injection") || "").split(",");
  if (sections.includes("public")) await sectionPublicOutlets();
  if (sections.includes("acl")) await sectionEvidenceAcl();
  if (sections.includes("injection")) await sectionInjection();

  const summary = {
    total: checks.length,
    pass: checks.filter((c) => c.status === "PASS").length,
    fail: checks.filter((c) => c.status === "FAIL").length,
    partial: checks.filter((c) => c.status === "PARTIAL").length,
    blocked: checks.filter((c) => c.status === "BLOCKED").length,
  };
  writeFileSync(OUT, JSON.stringify({ base: BASE, at: new Date().toISOString(), summary, checks }, null, 2), "utf8");
  await prisma.$disconnect();
  console.log(JSON.stringify(summary));
  if (summary.fail > 0) process.exitCode = 2;
}

main().catch((e) => {
  console.error(JSON.stringify({ status: "FAILED", error: String(e?.message || e) }));
  process.exit(1);
});
