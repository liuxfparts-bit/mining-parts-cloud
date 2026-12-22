/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV｜22 组确定性验收测试程序（统一修订版）
 *
 * 契约 02 §2/§3 与 ChatGPT 独审问题 10 的收口：
 *  - 删除全部无条件 PASS / 空集合通过 / 仅凭状态存在判成功；
 *    每个必须子例都执行真实 CLI / 独立 DB 会话 / 实际 HTTP，并以具体返回值或行级回读判定。
 *  - B0–B5 是控制器在真实事务/锁/提交点发出的执行事件（依赖注入观察器，
 *    仅由 reliable-task-observed.ts 测试入口注入），不是测试程序自己等待的文件。
 *  - T05 用独立连接证明真实锁等待（pg_stat_activity/pg_blocking_pids）与提交顺序。
 *  - T19 由外层 root 监督进程写 root 属主终止证明；普通调用者构造的 TERMINATED JSON 必须被拒。
 *  - T22 取得实际 HTTP 与数据库对照结果；无 runner 证据一律 BLOCKED，不标 PASS。
 *  - 修复：CLI 多行 JSON 用完整 stdout 解析；物理表名按 @@map 使用 snake_case。
 *
 * 本文件在 Windows 侧只做静态检查，不执行：T01–T22 = NOT_EXECUTED 直至负责人本机隔离运行。
 */
import { spawn, ChildProcess } from "child_process";
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, statSync } from "fs";
import path from "path";
import { canonicalHash, canonicalize, sha256Text, parseContractJson, parsePlanJson } from "../../src/lib/s1-canonical";
import * as inv from "../../src/lib/s1-task-invariants";
import { prisma as _prisma } from "../../src/lib/prisma";
import { PrismaClient } from "@prisma/client";
function newFaultClient(){const d=process.env.KPY_S1_FAULT_DATABASE_URL;if(!d)throw Error("FAULT_ROLE_REQUIRED");return new PrismaClient({datasourceUrl:d});}
const prisma: any = _prisma;

const ROOT = process.cwd();
const FIX = path.resolve(ROOT, "fixtures");
const EVIDENCE = path.resolve(ROOT, "evidence");
const BARRIER_DIR = process.env.KPY_S1_BARRIER_DIR || path.resolve(ROOT, "barriers");
const ATTEST_DIR = process.env.KPY_S1_SUPERVISOR_ATTEST_DIR || "";
const ATTEST_REQ_DIR = process.env.KPY_S1_ATTEST_REQUEST_DIR || "";
const APP_BASE = process.env.KPY_S1_APP_BASE_URL || "http://127.0.0.1:3314";
const SPAWN_REQ_DIR = process.env.KPY_S1_SPAWN_REQUEST_DIR || "";
const CLI = path.resolve(ROOT, "scripts/s1-01/reliable-task.ts");
const OBS_CLI = path.resolve(ROOT, "scripts/s1-01/reliable-task-observed.ts");
const EVID = path.resolve(ROOT, "scripts/s1-01/reliable-evidence.ts");
const DBPROBE = path.resolve(ROOT, "scripts/s1-01/db-probe.ts");
/**
 * 直接以 `node --import tsx` 在同一进程执行 TS 入口。
 * 不用 node_modules/.bin/tsx 包装器：该包装器会再派生一个孙进程，导致
 * `process.pid`（控制器写入栅栏的 processId）与测试程序/监督器持有的 PID 不一致，
 * killAt 终止的也不是写入栅栏的那个进程——会伪造出「已终止」的假象。
 */
const NODE_TS = ["--import", "tsx"];

function businessEnv(extra:Record<string,string|undefined>={}):NodeJS.ProcessEnv{
 const out:NodeJS.ProcessEnv={...process.env,...extra,NODE_ENV:"production"};
 if(out.DATABASE_URL!==process.env.DATABASE_URL)throw Error("BUSINESS_DSN_OVERRIDE_DENIED");
 delete out.KPY_S1_FAULT_DATABASE_URL;return out;
}
function faultEnv():NodeJS.ProcessEnv{
 const d=process.env.KPY_S1_FAULT_DATABASE_URL;
 if(!d)throw Error("FAULT_ROLE_REQUIRED");
 return {...businessEnv(),DATABASE_URL:d};
}

mkdirSync(EVIDENCE, { recursive: true });

const EV_A_HASH = "1547c8f84f0f6042e38168f4c7971c97da623dd3081edf7704e74d056b00ba72";
const EV_B_HASH = "735d6c70371ad82a3c7365974029a54d22c30bb2945d940bf1c4e729c1b8cd7d";

function frozenRef(id:string):any{return JSON.parse(readFileSync(path.join(FIX,"evidence-"+id+"-v1.json"),"utf8"));}
function frozenScope(id:string):string{return path.join(FIX,"scope-"+id+"-v1.json");}
let primaryId="EV-A";
const Hh = canonicalHash as unknown as inv.Hash;
const TEMPLATE_ROW: any = JSON.parse(readFileSync(path.join(FIX, "T01-basic.jsonl"), "utf8").split("\n")[1]);

interface CliOut { rc: number; json: any; raw: string; killed?: boolean; marker?: Marker | null; signal?: string | null; }
interface Marker { file: string; payload: any; }
interface SubResult { sub: string; status: "PASS" | "FAIL" | "BLOCKED" | "PENDING_CLEANUP"; detail: string; evidence: string; evidenceHash?: string | null; frozen_refs?: string[]; }
interface TestCase { id: string; subsets: number; run: (ctx: Ctx) => Promise<SubResult[]>; }
interface Ctx {
  expectations: any; log: (s: string, p?: any) => void;
  readback: () => Promise<Record<string, number>>;
  cli: (args: string[], opts?: CliOpts) => Promise<CliOut>;
  cliAsync: (args: string[], opts?: CliOpts) => Promise<{ promise: Promise<CliOut>; child: ChildProcess }>;
  evidenceCli: (args: string[]) => Promise<CliOut>;
  dbUpdate: (label: string, sql: string) => Promise<any>;
  dbUpdateAsync: (label: string, sql: string) => Promise<{ promise: Promise<any>; outPath: string }>;
  observeLocks: (label: string) => Promise<any>;
  waitMarker: (event: string, since: number, timeoutMs?: number) => Promise<Marker>;
  release: (marker: Marker) => void;
  http: (p: string) => Promise<any>;
  pnCount: (prefix: string) => Promise<number>;
  batch: (label: string, rows: any[]) => string;
  rows: (label: string, defs: RowDef[]) => any[];
  writeEvidence: (name: string, payload: any) => void;
  spawnTask: (args: string[], killAt: string) => Promise<{ spawnId: string; attestPath: string } | null>;
}
interface RowDef { g: string; ev?: string; ver?: number; hash?: string; number?: string; }
interface CliOpts {
  observe?: string; env?: Record<string, string | undefined>; dropResponse?: boolean;
  killAt?: string; expectRc?: number[];
}

const RESULTS: Record<string, SubResult[]> = {};
const FROZEN_REF: Record<string, string[]> = {
  "T01-1": ["APPROVAL_REQUIRED"], "T01-2": ["LEGACY_PARAM_REJECTED"], "T01-3": ["INPUT_MISMATCH"], "T01-4": ["AUTHORIZED"],
  "T02-1": ["ROLE_NOT_ALLOWED"], "T02-2": ["AUTH_REQUIRED"], "T02-3": ["AUTH_REQUIRED"], "T02-4": ["APPROVAL_SUBJECT_MISMATCH"], "T02-5": ["ADMIN-A PASS"],
  "T03-1": ["AUTHORIZATION_REVOKED"], "T03-2": ["ROLE_NOT_ALLOWED"], "T03-3": ["AUTHORIZATION_REVOKED"], "T03-4": ["APPROVAL_EXPIRED"], "T03-5": ["POLICY_CHANGED"],
  "T04-1": ["APPLIED"], "T04-2": ["AUTHORIZATION_REVOKED"], "T04-3": ["NOT_EXECUTED"],
  "T05-1": ["lockWaitObserved"], "T05-2": ["firstCommittedGroupPreserved"], "T05-3": ["laterGroupRejected"],
  "T06-1": ["TARGET_VERSION_CHANGED"], "T06-2": ["zeroAffectedWrite"], "T06-3": ["TARGET_VERSION_CHANGED"],
  "T07-1": ["TARGET_VERSION_CHANGED"], "T07-2": ["newTargetPreserved"], "T07-3": ["TARGET_VERSION_CHANGED"],
  "T08-1": ["INPUT_MISMATCH"], "T08-2": ["PREVIEW_STALE"], "T08-3": ["INVALID_SCOPE"], "T08-4": ["full group AUTHORIZED"],
  "T09-1": ["EV-A@1"], "T09-2": ["EV-B@1"], "T09-3": ["EV-A@2"], "T09-4": ["EV-A-EXT@1"], "T09-5": ["unknown", "wrong-hash", "scope-denied"],
  "T10-1": ["EVIDENCE_CHANGED"], "T10-2": ["NOT_EXECUTED"], "T10-3": ["similarIdNotAffected"], "T10-4": ["G1"],
  "T11-1": ["alternateAllowed"], "T11-2": ["historyPreserved"], "T11-3": ["oldEvidenceRejected"], "T11-4": ["noRegistryLeak"],
  "T12-1": ["ROLLED_BACK"], "T12-2": ["group2"], "T12-3": ["receiptWritten"],
  "T13-1": ["replayed"], "T13-2": ["noSecondWrite"], "T13-3": ["sameTask"], "T13-4": ["conflict"],
  "T14-1": ["singleAttempt"], "T14-2": ["oneWrite"], "T14-3": ["RUNNING"],
  "T15-1": ["persistedReceiptReturned"], "T15-2": ["noNewRow"], "T15-3": ["persistedReceiptReturned"],
  "T16-1": ["APPROVAL_REQUIRED"], "T16-2": ["PREVIEW_STALE"], "T16-3": ["APPROVAL_ALREADY_CONSUMED"], "T16-4": ["new preview+approval for remaining"],
  "T17-1": ["lineage"], "T17-2": ["onlyRemaining"], "T17-3": ["rootsReconciled"], "T17-4": ["resume-G3"], "T17-5": ["G3-unexec"], "T17-6": ["lineage"],
  "T18-1": ["oneWinner"], "T18-2": ["ROOT_BUSY", "STALE_REMAINDER"], "T18-3": ["stalePreviewRejected"],
  "T19-1": ["activeSourceRejected"], "T19-2": ["activeSourceRejected"], "T19-3": ["recoverEpochIncremented"], "T19-4": ["committedPreserved", "oldEpochCannotWrite"], "T19-5": ["activeSourceRejected"],
  "T20-1": ["noFactIdCollision"], "T20-2": ["legacyReadOnly"], "T20-3": ["identityConflictFlagged"],
  "T21-1": ["sameBuildId"], "T21-2": ["namespacesSame"], "T21-3": ["nonLoopbackDenied"], "T21-4": ["loopbackOk"], "T21-5": ["sameBuildId"],
  "T22-1": ["publicOk"], "T22-2": ["revokedHidden"], "T22-3": ["rulesFingerprintUnchanged"], "T22-4": ["publicOk"], "T22-5": ["portsReleased"],
};

function op(g: string, name: string): string { return `S1OP-REV-${g}-${name}`; }
function fixture(name: string): string { return path.join(FIX, name); }
function ev(id: string, ver: number, hash: string): any {
  return { evidence_id: id, version: ver, content_sha256: hash, locator: `fixture://${id}@${ver}`, classification: "SYNTHETIC" };
}
function writeEvidence(name: string, payload: any): void {
  writeFileSync(path.join(EVIDENCE, name), JSON.stringify(payload, null, 2) + "\n", "utf8");
}
/** 完整 stdout 解析（CLI 输出为 JSON.stringify(...,null,2)，最后一行只是 "}"）。 */
function extractJson(text: string): any | null {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(text.slice(s, e + 1)); } catch { return null; }
}
function parseCliJson(stdout: string, stderr: string): any {
  return extractJson(stdout) ?? extractJson(stderr) ?? {
    _unparsed: true, stdout_tail: stdout.slice(-1500), stderr_tail: stderr.slice(-1500),
  };
}
async function spawnCli(args: string[], opts: CliOpts): Promise<{ promise: Promise<CliOut>; child: ChildProcess }> {
  const observed = !!opts.observe;
  const entry = observed ? OBS_CLI : CLI;
  const env: any = businessEnv(opts.env || {});
  if (observed) {
    env.KPY_S1_OBSERVED_ENTRY = "1";
    env.KPY_S1_OBSERVE_EVENTS = opts.observe || "";
    env.KPY_S1_BARRIER_DIR = BARRIER_DIR;
  }
  const child = spawn(process.execPath, [...NODE_TS, entry, ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { err += d.toString(); });
  let killed = false, marker: Marker | null = null, exitSignal: string | null = null;
  const killer = (async () => {
    if (!opts.killAt) return;
    const m = await waitMarker(opts.killAt, Date.now(), 90000).catch(() => null);
    if (m && child.exitCode === null && child.signalCode === null) {
      marker = m; killed = true; child.kill("SIGKILL");
    }
  })();
  const promise = new Promise<CliOut>((resolve) => {
    child.on("close", (rc, sig) => {
      exitSignal = sig;
      const json = opts.dropResponse ? null : parseCliJson(out, err);
      resolve({ rc: rc ?? -1, json, raw: out + err, killed, marker, signal: exitSignal });
    });
  });
  await killer;
  return { promise, child };
}
async function runCli(args: string[], opts: CliOpts = {}): Promise<CliOut> { return (await spawnCli(args, opts)).promise; }

/** 证据 CLI 是独立入口，单独 spawn 以保持与业务 CLI 的身份分离。 */
async function evidCli(args: string[]): Promise<CliOut> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...NODE_TS, EVID, ...args], { cwd: ROOT, env: businessEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let o = "", e = "";
    child.stdout.on("data", (d) => { o += d.toString(); });
    child.stderr.on("data", (d) => { e += d.toString(); });
    child.on("close", (rc) => resolve({ rc: rc ?? -1, json: parseCliJson(o, e), raw: o + e }));
  });
}

const PHYSICAL_TABLES = ["PartNumber", "PartNumberEquipment", "s1_fact_version", "s1_public_projection", "s1_task", "s1_task_row"];
async function readback(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of PHYSICAL_TABLES) {
    try { const r = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${t}"`); out[t] = (r as any[])[0].n; }
    catch { out[t] = -1; }
  }
  return out;
}
async function pnCount(prefix: string): Promise<number> {
  const r = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "PartNumber" WHERE number LIKE '${prefix}%'`);
  return (r as any[])[0].n;
}
/** 独立数据库会话（独立进程），返回真实 COMMIT 确认记录。 */
async function dbUpdate(label: string, sql: string): Promise<any> {
  const outPath = path.join(EVIDENCE, `${label}.dbprobe.json`);
  const r = await new Promise<CliOut>((resolve) => {
    const child = spawn(process.execPath, [...NODE_TS, DBPROBE, "--sql", sql, "--out", outPath, "--label", label],
      { cwd: ROOT, env: faultEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let o = "", e = "";
    child.stdout.on("data", (d) => { o += d.toString(); });
    child.stderr.on("data", (d) => { e += d.toString(); });
    child.on("close", (rc) => resolve({ rc: rc ?? -1, json: null, raw: o + e }));
  });
  const record = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : null;
  writeEvidence(`${label}.dbsession.json`, { label, sql_hash: sha256Text(sql), cli_rc: r.rc, record });
  return record;
}
async function dbUpdateAsync(label: string, sql: string): Promise<{ promise: Promise<any>; outPath: string }> {
  const outPath = path.join(EVIDENCE, `${label}.dbprobe.json`);
  const promise = new Promise<any>((resolve) => {
    const child = spawn(process.execPath, [...NODE_TS, DBPROBE, "--sql", sql, "--out", outPath, "--label", label],
      { cwd: ROOT, env: faultEnv(), stdio: ["ignore", "pipe", "pipe"] });
    child.on("close", () => resolve(existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : null));
  });
  return { promise, outPath };
}
async function observeLocks(label: string): Promise<any> {
  const rows = await prisma.$queryRawUnsafe(
    "SELECT a.pid, a.state, a.wait_event_type, a.wait_event, pg_blocking_pids(a.pid) AS blockers, left(a.query,160) AS query " +
    "FROM pg_stat_activity a WHERE a.datname=current_database() AND a.state <> 'idle' AND a.pid <> pg_backend_pid()"
  );
  writeEvidence(`${label}.locks.json`, { label, at: new Date().toISOString(), rows });
  return rows;
}
async function waitMarker(event: string, since: number, timeoutMs = 90000): Promise<Marker> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const files = readdirSync(BARRIER_DIR).filter((f) => new RegExp(`^${event}\\.\\d+\\.json$`).test(f)).sort();
    for (const f of files) {
      const full = path.join(BARRIER_DIR, f);
      const rel = full.replace(/\.json$/, ".release");
      if (existsSync(rel)) continue;
      try {
        const st = statSync(full);
        if (st.mtimeMs < since - 1000) continue;
        const payload = JSON.parse(readFileSync(full, "utf8"));
        if (payload.event !== event) continue;
        return { file: full, payload };
      } catch { /* 原子写尚未完成 */ }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  const e: any = new Error(`BARRIER_TIMEOUT:${event}`); e.code = "BARRIER_TIMEOUT"; throw e;
}
function release(marker: Marker): void {
  const rel = marker.file.replace(/\.json$/, ".release");
  writeFileSync(rel, JSON.stringify({ released_at: new Date().toISOString(), by: "TEST-CONTROLLER", marker: path.basename(marker.file) }, null, 2) + "\n", "utf8");
}
async function http(p: string): Promise<any> {
  const url = /^https?:\/\//.test(p) ? p : APP_BASE + p;
  const rec: any = { url, at: new Date().toISOString(), status: null, ok: false, length: 0, sha256: null, body_head: null, error: null };
  try {
    const r = await fetch(url, { redirect: "manual" } as any);
    const text = await r.text();
    rec.status = r.status; rec.ok = r.ok; rec.length = text.length;
    rec.sha256 = sha256Text(text); rec.body_head = text.slice(0, 400);
  } catch (e: any) { rec.error = String(e?.message || e); }
  return rec;
}
function rows(label: string, defs: RowDef[]): any[] {
  return defs.map((d, i) => ({
    ...TEMPLATE_ROW,
    row_id: `${label}-R${i + 1}`, group_id: d.g,
    raw_number: d.number || `N${i + 1}-${label}`, raw_name: `SYN N${i + 1}-${label}`,
    raw_brand: "B1", raw_model: "M1", brand_ref: "B1", model_ref: "M1", relations: [],
    verification: { scope: "SCOPE-SYN-1", fact_types: ["PN_IDENTITY"] },
    source_locator: { page: 1, table: "T1", row: `${label}-R${i + 1}` },
    evidence: [d.ev?ev(d.ev,d.ver||1,d.hash||frozenRef(d.ev).content_sha256):frozenRef(primaryId)],
  }));
}
/** 运行时派生批次（不是修改冻结夹具/冻结预期）；content_sha256 按 parseBatchJsonl 口径重算。 */
function batch(label: string, rws: any[]): string {
  const manifest: any = {
    type: "batch", contract_version: "S1.1", source_id: `SRC-${label}`, source_version: "V1.0",
    content_sha256: sha256Text(JSON.stringify(rws)), classification: "SYNTHETIC", source_kind: "SYNTHETIC",
    actor: "kpy-s1-test-admin", scope: "S1_SYNTHETIC", intent: "IMPORT", policy_version: "S1-POLICY-1", row_count: rws.length,
  };
  const p = path.join(EVIDENCE, `${label}.jsonl`);
  writeFileSync(p, JSON.stringify(manifest) + "\n" + rws.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return p;
}
function ok(id: string, cond: boolean, detail: string, evidence: string): SubResult {
  return { sub: id, status: cond ? "PASS" : "FAIL", detail, evidence, evidenceHash: evHash(evidence), frozen_refs: FROZEN_REF[id] || [] };
}
function need(id: string, cond: boolean, detail: string, evidence: string): SubResult {
  return { sub: id, status: cond ? "PASS" : "BLOCKED", detail, evidence, evidenceHash: evHash(evidence), frozen_refs: FROZEN_REF[id] || [] };
}
function frozenHas(group: string, code: string): boolean {
  return JSON.stringify(RESULTS_FROZEN(group)).includes(code);
}
const EXPECT = JSON.parse(readFileSync(path.join(FIX, "EXPECTATIONS.json"), "utf8"));
function RESULTS_FROZEN(group: string): any { return EXPECT.expectations[group] ?? {}; }
function codeOf(r: any): string { const j = r?.json ?? r; return String(j?.conflict || j?.status || ""); }


/**
 * 重写持久批准：调用核心纯函数重新计算 planDigest/approvalDigest，
 * 使“过期/旧策略”成为真实一致状态（而不是摘要不一致的 PREVIEW_STALE）。
 */
async function rewriteApproval(taskId:number,kind:"expiry"|"policy"):Promise<any>{
 const before=await taskSnapshot(taskId),c=JSON.parse(JSON.stringify(before.contractJson));
 requireCondition(before.status==="AUTHORIZED"&&c.approval&&c.approvalDigest===inv.approvalDigest(Hh,c.approval),"ORIGINAL_APPROVAL_INVALID");
 const plans=before.rows.map((r:any)=>parsePlanJson(r.planJson)).sort((a:any,b:any)=>a.ordinal-b.ordinal);
 requireCondition(inv.planDigest(Hh,c.planBinding,c.rootRows,plans)===c.planDigest,"ORIGINAL_PLAN_INVALID");
 const fault=newFaultClient();let mutation:any;
 try{
  mutation=await fault.$transaction(async(tx:any)=>{
   const ident=(await tx.$queryRawUnsafe('SELECT current_user AS role, current_database() AS db, pg_backend_pid() AS pid, clock_timestamp() AS ts'))[0];
   requireCondition(ident.role==="kpy_b_fault"&&ident.db==="kpy_s1_contract01","FAULT_ROLE_MISMATCH");
   const locked=(await tx.$queryRawUnsafe('SELECT status,"contractJson" FROM s1_task WHERE id=$1 FOR UPDATE',taskId))[0];
   requireCondition(locked?.status==="AUTHORIZED"&&stable(locked.contractJson,before.contractJson),"APPROVAL_FAULT_RACE");
   const now=new Date(ident.ts).getTime();
   if(kind==="expiry"){
    c.approval.approvedAt=new Date(now-3600000).toISOString();c.approval.expiresAt=new Date(now-1800000).toISOString();
   }else{
    c.planBinding.policyVersion="S1-TEST-HISTORICAL-POLICY";
    c.approval.policyVersion=c.planBinding.policyVersion;
   }
   // Construct an internally consistent historical approval, never a new current approval.
   c.planDigest=inv.planDigest(Hh,c.planBinding,c.rootRows,plans);c.approval.planDigest=c.planDigest;c.approvalDigest=inv.approvalDigest(Hh,c.approval);
   const rows=await tx.$executeRawUnsafe('UPDATE s1_task SET "contractJson"=$1::jsonb,"previewDigest"=$2,"policyVersion"=$3,"authorizedAt"=$4::timestamp WHERE id=$5 AND status=$6',JSON.stringify(c),c.planDigest,c.planBinding.policyVersion,c.approval.approvedAt,taskId,"AUTHORIZED");
   requireCondition(rows===1,"FAULT_APPROVAL_ROW_COUNT");
   return {rc:0,rows,backendPid:ident.pid,dbClock:new Date(ident.ts).toISOString()};
  });
  const committed=(await fault.$queryRawUnsafe<any[]>('SELECT clock_timestamp() AS ts'))[0];
  mutation.committedAt=new Date(committed.ts).toISOString();
 }finally{await fault.$disconnect()}
 const after=await taskSnapshot(taskId);
 requireCondition(after.status==="AUTHORIZED"&&stable(after.contractJson,c)&&after.previewDigest===c.planDigest&&after.policyVersion===c.planBinding.policyVersion,"FAULT_COMMITTED_READBACK_MISMATCH");
 return {...mutation,before,after,validHistoricalHash:inv.approvalDigest(Hh,c.approval)===c.approvalDigest,kind};
}

/** Read actual scoped business state, including facts, relations and projections (not only counts). */
async function taskSnapshot(id:number):Promise<any>{
 if(!Number.isSafeInteger(id)||id<=0)throw Error("TASK_ID_REQUIRED");
 const t=await prisma.s1Task.findUnique({where:{id},include:{rows:{orderBy:{rowId:"asc"}}}});
 if(!t)throw Error("TASK_NOT_FOUND:"+id);
 return t;
}
async function businessSnapshot(numbers:string[]):Promise<any>{
 const pn=await prisma.partNumber.findMany({where:{number:{in:numbers}},orderBy:{id:"asc"},include:{equipmentRelations:{orderBy:{id:"asc"}}}});
 const ids=pn.map((p:any)=>p.id);
 const facts=await prisma.s1FactVersion.findMany({where:{subjectType:"PART_NUMBER",subjectRef:{in:ids.map(String)}},orderBy:{id:"asc"}});
 const projections=await prisma.s1PublicProjection.findMany({where:{entityType:"PART_NUMBER",entityId:{in:ids}},orderBy:{id:"asc"}});
 return {pn,facts,projections};
}
const stable=(a:unknown,b:unknown)=>canonicalizePlain(a)===canonicalizePlain(b);
function canonicalizePlain(v:unknown):string{return canonicalize(JSON.parse(JSON.stringify(v)));}
function countsEqual(a:Record<string,number>,b:Record<string,number>,keys=PHYSICAL_TABLES):boolean{
 return keys.every(k=>Number.isSafeInteger(a[k])&&a[k]>=0&&a[k]===b[k]);
}
const businessKeys=PHYSICAL_TABLES.slice(0,4);
function requireCondition(ok:unknown,code:string):asserts ok{if(!ok)throw Error(code);}
function assertMutation(m:any,count:number){requireCondition(m?.rc===0&&m.rows===count&&Number.isSafeInteger(m.backendPid)&&m.backendPid>0&&typeof m.committedAt==="string","FAULT_COMMIT_NOT_PROVEN");}
function group(name:string){return inv.groupKey({kind:"explicit",id:name})}
function fullRows(t:any,ids:string[],results:string[]):boolean{
 return Array.isArray(t?.rows)&&t.rows.length===ids.length&&ids.every((id,i)=>t.rows.filter((r:any)=>r.rowId===id&&r.result===results[i]).length===1);
}
function deriveInput(file:string,label:string,mutate:(m:any,rows:any[])=>void):string{
 const lines=readFileSync(file,"utf8").trim().split(/\r?\n/).map(x=>JSON.parse(x)),m=lines.shift(),rows=lines;
 mutate(m,rows);m.row_count=rows.length;m.content_sha256=sha256Text(JSON.stringify(rows));
 const p=path.join(EVIDENCE,label+".jsonl");
 writeFileSync(p,[JSON.stringify(m),...rows.map(r=>JSON.stringify(r))].join("\n")+"\n",{flag:"wx"});
 return p;
}
function fenceRejected(control:any,claim:any,status:string):boolean{
 try{inv.assertFence(control,claim,status);return false}catch(e:any){return e?.code==="FENCE_LOST"}
}
async function authorized(c:Ctx,file:string,tag:string){
 const pre=await c.cli(["preview","--file",file,"--op",tag+"-P"]);
 requireCondition(pre.json?.status==="PREVIEWED"&&Number.isSafeInteger(pre.json.taskId)&&/^[0-9a-f]{64}$/.test(pre.json.planDigest),"PREVIEW_NOT_PROVEN:"+tag);
 const auth=await c.cli(authArgs(pre));requireCondition(auth.json?.status==="AUTHORIZED","AUTHORIZATION_NOT_PROVEN:"+tag);
 const persisted=await taskSnapshot(pre.json.taskId);
 requireCondition(persisted.status==="AUTHORIZED"&&persisted.contractJson?.planDigest===pre.json.planDigest&&persisted.contractJson?.approvalDigest===auth.json.approvalDigest,"APPROVAL_NOT_PERSISTED:"+tag);
 return {pre,auth,persisted};
}
async function publicResponse(p:string){
 const url=new URL(p,APP_BASE);
 requireCondition(url.origin==="http://127.0.0.1:3314","PUBLIC_PROBE_OUTSIDE_ISOLATION");
 const res=await fetch(url,{redirect:"manual",cache:"no-store",headers:{"User-Agent":"Googlebot","Accept-Encoding":"identity"},signal:AbortSignal.timeout(20000)});
 const body=await res.text();requireCondition(Buffer.byteLength(body)<=3000000,"PUBLIC_BODY_TOO_LARGE");
 let json:any=null;try{json=JSON.parse(body)}catch{}
 return {path:p,status:res.status,body,json,sha256:sha256Text(body),location:res.headers.get("location"),contentType:res.headers.get("content-type")};
}
function metadataOf(body:string){
 const head=body.match(/<head(?:\s[^>]*)?>([\s\S]*?)<\/head>/i)?.[1]||"";
 const title=head.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i)?.[1]||"";
 const description=(head.match(/<meta\b[^>]*>/gi)||[]).find(x=>/\bname=["']description["']/i.test(x))||"";
 return {title,description,headFound:!!head};
}
function keysWithin(o:any,allowed:string[]):boolean{
 return !!o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).every(k=>allowed.includes(k));
}
function searchItemSafe(i:any):boolean{
 return keysWithin(i,["id","number","slug","name","nameEn","category","categoryId","oldPartNumber","newPartNumber","alternativePartNumber","oemStatus","brandId","verificationStatus","publishStatus","supplierCount","brand","equipmentRelations"])&&
 (i.brand===null||keysWithin(i.brand,["id","name","nameEn","slug"]))&&Array.isArray(i.equipmentRelations)&&i.equipmentRelations.every((r:any)=>keysWithin(r,["id","equipmentModelId","equipmentModel"])&&keysWithin(r.equipmentModel,["id","slug","model","name","brandId","brand"])&&keysWithin(r.equipmentModel.brand,["id","name","nameEn"]));
}
function equipmentItemSafe(i:any):boolean{
 return keysWithin(i,["id","number","slug","name","nameEn","category","categoryId","brandId","verificationStatus","publishStatus","brand","relationId","equipmentModelId"])&&(i.brand===null||keysWithin(i.brand,["id","name","nameEn"]));
}

/**
 * 可复位种子（契约 02 §1）：每个场景前把两个有效证据精确复位为 VALID。
 * 已 VALID 时 registerEvidenceTx 直接返回既有版本，不产生状态变更；
 * 前序场景撤销过时才真实复位。相似 ID / 未知版本始终不注册。
 * T11 故意跳过复位，以检验「原证据仍撤销」。
 */
async function ensureEvidenceValid():Promise<void>{
 const out:any={};
 for(const id of new Set([primaryId,"EV-B"])){
   const r=await evidCli(["register","--file",fixture("evidence-"+id+"-v1.json"),"--scope",frozenScope(id)]);
   out[id]=r.json;if(r.rc!==0||r.json?.status!=="REGISTERED")throw Error("SEED_EVIDENCE_NOT_REGISTERED:"+id);
 }
 writeEvidence("SEED-EVIDENCE-"+primaryId+".json",out);
}
async function restoreAdmin(): Promise<void> {
  await dbUpdate("restore-admin", 'UPDATE "User" SET role=\'ADMIN\', status=\'ACTIVE\', "sessionVersion"="sessionVersion"+1 WHERE id=5001;');
}
async function controlOf(rootId: number): Promise<any> {
  const r = await prisma.$queryRawUnsafe(`SELECT "controlJson" FROM s1_task WHERE id=${rootId}`);
  return (r as any[])[0]?.controlJson ?? null;
}
async function contractOf(taskId: number): Promise<any> {
  const r = await prisma.$queryRawUnsafe(`SELECT "contractJson" FROM s1_task WHERE id=${taskId}`);
  return (r as any[])[0]?.contractJson ?? null;
}
async function previewAuthorize(f: string, g: string, tag: string, observeB0 = false): Promise<{ pre: CliOut; auth: CliOut; marker: Marker | null }> {
  const pre = await runCli(["preview", "--file", f, "--op", op(g, `P-${tag}`)]);
  if (observeB0) {
    const since = Date.now();
    const { promise } = await spawnCli(authArgs(pre), { observe: "B0" });
    const marker = await waitMarker("B0", since);
    return { pre, auth: await Promise.resolve(promise), marker };
  }
  const auth = await runCli(authArgs(pre));
  return { pre, auth, marker: null };
}


/** 子例证据文件内容 hash（结果必须绑定实际证据，而不是只写文件名）。 */
function evHash(name: string): string | null {
  const p = path.join(EVIDENCE, name);
  if (!existsSync(p)) return null;
  try { return sha256Text(readFileSync(p, "utf8")); } catch { return null; }
}
/** 可信管理员配置目录（生产由 root 属主固定目录提供；测试负例切换身份键）。 */
function trustedDir(name:string,userId:number,email:string):string {
  const allowed:Record<string,[number,string]>={"ADMIN-B":[5002,"admin-b@kpy.synthetic"],"BUYER-C":[5003,"buyer-c@kpy.synthetic"],"DISABLED-D":[5004,"disabled-d@kpy.synthetic"],"MISMATCH-EMAIL":[5001,"wrong@kpy.synthetic"]};
  const key=allowed[name];if(!key||key[0]!==userId||key[1]!==email)throw Error("UNAPPROVED_TEST_IDENTITY");
  return "/work/trusted/"+name;
}
/** 授权必须显式确认本次预览的计划摘要（不接受“只给 ID”）。 */
function authArgs(pre: any): string[] {
  return ["authorize", "--preview-task", String(pre?.json?.taskId ?? ""), "--digest", String(pre?.json?.planDigest ?? "")];
}
/**
 * T19 专用：由外层 root 监督器创建并持有本任务 CLI 子进程（测试程序只提交命令，
 * 不提供将被证明的 PID/token/exit code）。返回 root 属主终止证明路径。
 */
async function spawnTask(args: string[], killAt: string): Promise<{ spawnId: string; attestPath: string } | null> {
  if (!SPAWN_REQ_DIR || !ATTEST_DIR) return null;
  const spawnId = `T19-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const req = {
    requestId: spawnId, kind: "T19-APPLY", args, killBarrier: killAt,
    cwd: ROOT,
  };
  mkdirSync(SPAWN_REQ_DIR, { recursive: true });
  const requestPath=path.join(SPAWN_REQ_DIR,spawnId+".json"),temp=requestPath+".tmp";
  writeFileSync(temp,JSON.stringify(req,null,2)+"\n",{encoding:"utf8",flag:"wx"});require("node:fs").renameSync(temp,requestPath);
  const attestPath = path.join(ATTEST_DIR, `${spawnId}.json`);
  const deadline = Date.now() + 120000;
  while (!existsSync(attestPath) && Date.now()<deadline) {
    if(existsSync(path.join(ATTEST_DIR,spawnId+".blocked.json")))throw Error("SUPERVISOR_REQUEST_BLOCKED");
    await new Promise(r=>setTimeout(r,50));
  }
  return existsSync(attestPath) ? { spawnId, attestPath } : null;
}

/* ------------------------------ 22 组测试 ------------------------------ */
const TESTS: TestCase[] = [
  {
    id: "T01", subsets: 4, run: async(c)=>{
      const f=c.batch("T01",c.rows("T01",[{g:"G1"},{g:"G2"}]));
      const nums=["N1-T01","N2-T01"],ids=["T01-R1","T01-R2"];
      const before=await c.readback(),initial=await businessSnapshot(nums);
      requireCondition(initial.pn.length===0&&initial.facts.length===0&&initial.projections.length===0,"T01_TARGETS_NOT_EMPTY");
      const pre=await c.cli(["preview","--file",f,"--op",op("T01","P")]);
      requireCondition(pre.json?.status==="PREVIEWED"&&Number.isSafeInteger(pre.json.taskId)&&/^[0-9a-f]{64}$/.test(pre.json.planDigest),"T01_PREVIEW_NOT_PROVEN");
      const pid=pre.json.taskId,ps=String(pid),digest=pre.json.planDigest;
      const preview=await taskSnapshot(pid),previewCounts=await c.readback();
      const plans=preview.rows.map((r:any)=>parsePlanJson(r.planJson)).sort((a:any,b:any)=>a.ordinal-b.ordinal);
      const previewOK=preview.mode==="PREVIEW"&&preview.status==="PREVIEWED"&&preview.contractJson?.command?.mode==="PREVIEW"&&preview.contractJson?.approval===null&&preview.contractJson?.approvalDigest===null&&inv.planDigest(Hh,preview.contractJson.planBinding,preview.contractJson.rootRows,plans)===digest&&preview.contractJson.planDigest===digest&&plans.length===2&&plans.every((p:any,i:number)=>p.rowId===ids[i]&&p.payload.rowClass==="NEW")&&countsEqual(before,previewCounts,businessKeys)&&previewCounts.s1_task===before.s1_task+1&&previewCounts.s1_task_row===before.s1_task_row+2&&stable(initial,await businessSnapshot(nums));
      requireCondition(previewOK,"T01_PREVIEW_SIDE_EFFECT_OR_PLAN_INVALID");
      const negatives:any[]=[];
      async function denied(label:string,args:string[],expected:string,env?:Record<string,string>,snapshot=preview){
        const b=await c.readback(),businessBefore=await businessSnapshot(nums);
        const r=await c.cli(args,env?{env}:{});
        const a=await c.readback(),businessAfter=await businessSnapshot(nums),persisted=await taskSnapshot(pid);
        const pass=r.json?.conflict===expected&&r.json?.status==="FAILED"&&countsEqual(b,a)&&stable(businessBefore,businessAfter)&&stable(snapshot,persisted);
        negatives.push({label,args,expected,observed:r.json,rc:r.rc,before:b,after:a,businessBefore,businessAfter,persisted,pass});
        return pass;
      }
      const applyArgs=(tag:string)=>["apply","--file",f,"--op",op("T01",tag)];
      const authBase=["authorize","--preview-task",ps];
      const max=await prisma.s1Task.aggregate({_max:{id:true}}),missing=Number(max._max.id||0)+1;
      requireCondition(missing>0&&missing<=2147483647&&!(await prisma.s1Task.findUnique({where:{id:missing}})),"T01_ABSENT_ID_NOT_PROVEN");
      const noId=await denied("no preview ID",applyArgs("NO-ID"),"APPROVAL_REQUIRED");
      const absent=await denied("absent preview ID",[...applyArgs("ABSENT"),"--preview-task",String(missing)],"PREVIEW_NOT_FOUND");
      const noAuth=await denied("unapproved preview",[...applyArgs("NOAUTH"),"--preview-task",ps],"APPROVAL_REQUIRED");
      const selfDigest=await denied("caller digest instead of approval",[...applyArgs("SELF-DIGEST"),"--preview-task",ps,"--digest",digest],"INVALID_CLI_ARGUMENT");
      const duplicate=await denied("ambiguous preview ID",[...applyArgs("DUP"),"--preview-task",ps,"--preview-task",String(missing)],"INVALID_CLI_ARGUMENT");
      const noIdentity=await denied("missing trusted identity",["preview","--file",f,"--op",op("T01","NO-IDENTITY")],"AUTH_REQUIRED",{KPY_S1_TRUSTED_CONFIG_DIR:""});
      const adminB={KPY_S1_TRUSTED_CONFIG_DIR:trustedDir("ADMIN-B",5002,"admin-b@kpy.synthetic")};
      const buyer={KPY_S1_TRUSTED_CONFIG_DIR:trustedDir("BUYER-C",5003,"buyer-c@kpy.synthetic")};
      const otherAuth=await denied("other administrator approval",[...authBase,"--digest",digest],"APPROVAL_SUBJECT_MISMATCH",adminB);
      const legacy=await denied("legacy actor on actual APPLY",[...applyArgs("LEGACY-ACTOR"),"--preview-task",ps,"--actor","fake"],"LEGACY_PARAM_REJECTED");
      const legacyBefore=await c.readback(),legacyBusiness=await businessSnapshot(nums);
      const old=await new Promise<CliOut>((resolve,reject)=>{
        const child=spawn(process.execPath,[...NODE_TS,path.join(ROOT,"scripts/s1-01/import-batch.ts"),"--file",f,"--op",op("T01","LEGACY-ENTRY"),"--mode","APPLY","--digest",digest],{cwd:ROOT,env:businessEnv(),stdio:["ignore","pipe","pipe"]});
        let o="",e="";child.stdout.on("data",d=>o+=d.toString());child.stderr.on("data",d=>e+=d.toString());child.on("error",reject);child.on("close",rc=>resolve({rc:rc??-1,json:parseCliJson(o,e),raw:o+e}));
      });
      const legacyAfter=await c.readback(),legacyOK=old.rc!==0&&old.json?.status==="FAILED"&&old.json?.error==="LEGACY_TASK_READ_ONLY"&&countsEqual(legacyBefore,legacyAfter)&&stable(legacyBusiness,await businessSnapshot(nums))&&stable(preview,await taskSnapshot(pid));
      const noDigest=await denied("missing confirmed digest",authBase,"PREVIEW_STALE");
      const wrongDigest=(digest[0]==="0"?"1":"0")+digest.slice(1);
      const arbitrary=await denied("wrong well-formed digest",[...authBase,"--digest",wrongDigest],"PREVIEW_STALE");
      const noAuthId=await denied("authorize absent preview",["authorize","--preview-task",String(missing),"--digest",digest],"PREVIEW_NOT_FOUND");
      const auth=await c.cli(authArgs(pre)),approved=await taskSnapshot(pid),approvalCounts=await c.readback();
      const a=approved.contractJson?.approval;
      const approvedOK=auth.json?.status==="AUTHORIZED"&&approved.status==="AUTHORIZED"&&approved.mode==="PREVIEW"&&a?.previewTaskId===pid&&a?.approvedByUserId===5001&&a?.actorUserId===5001&&a?.planDigest===digest&&a?.inputHash===preview.contractJson.planBinding.inputHash&&stable(a?.selectedGroups,preview.contractJson.planBinding.selectedGroups)&&approved.contractJson.approvalDigest===auth.json.approvalDigest&&inv.approvalDigest(Hh,a)===auth.json.approvalDigest&&countsEqual(previewCounts,approvalCounts)&&stable(initial,await businessSnapshot(nums));
      requireCondition(approvedOK,"T01_VALID_APPROVAL_NOT_PERSISTED");
      const buyerApply=await denied("buyer with valid approval",[...applyArgs("BUYER"),"--preview-task",ps],"ROLE_NOT_ALLOWED",buyer,approved);
      const otherApply=await denied("other administrator APPLY",[...applyArgs("OTHER"),"--preview-task",ps],"APPROVAL_SUBJECT_MISMATCH",adminB,approved);
      const badFile=c.batch("T01-BAD",c.rows("T01B",[{g:"G1"}]));
      const badInput=await denied("changed valid input after approval",["apply","--file",badFile,"--op",op("T01","BADINPUT"),"--preview-task",ps],"INPUT_MISMATCH",undefined,approved);
      const beforeApply=await c.readback(),positiveArgs=[...applyArgs("A"),"--preview-task",ps];
      const applied=await c.cli(positiveArgs);
      requireCondition(applied.json?.status==="COMPLETED"&&Number.isSafeInteger(applied.json.attemptId),"T01_VALID_APPLY_NOT_COMPLETED");
      const attempt=await taskSnapshot(applied.json.attemptId),consumed=await taskSnapshot(pid),after=await c.readback(),actual=await businessSnapshot(nums);
      const positive=applied.json.replayed===false&&attempt.status==="COMPLETED"&&attempt.mode==="APPLY"&&consumed.status==="CONSUMED"&&stable(consumed.contractJson,approved.contractJson)&&fullRows(attempt,ids,["APPLIED","APPLIED"])&&fullRows(applied.json,ids,["APPLIED","APPLIED"])&&attempt.rows.every((r:any)=>applied.json.rows.some((q:any)=>q.rowId===r.rowId&&q.targetId===r.targetId&&q.result===r.result))&&actual.pn.length===2&&actual.facts.length===2&&actual.projections.length===0&&actual.pn.every((p:any)=>p.equipmentRelations.length===0&&attempt.rows.some((r:any)=>r.targetId===p.id)&&actual.facts.filter((fact:any)=>fact.subjectRef===String(p.id)&&fact.factType==="PN_IDENTITY"&&fact.active).length===1)&&after.PartNumber===beforeApply.PartNumber+2&&after.s1_fact_version===beforeApply.s1_fact_version+2&&after.PartNumberEquipment===beforeApply.PartNumberEquipment&&after.s1_public_projection===beforeApply.s1_public_projection&&after.s1_task===beforeApply.s1_task+1&&after.s1_task_row===beforeApply.s1_task_row+2&&applied.json.counts?.applied===2&&applied.json.counts?.rejected===0&&applied.json.counts?.pending===0&&applied.json.reconciliation?.total===2&&applied.json.reconciliation?.applied===2&&applied.json.reconciliation?.notExecuted===0;
      const replay=await c.cli(positiveArgs),afterReplay=await c.readback();
      const replayOK=replay.json?.replayed===true&&replay.json?.taskId===attempt.id&&replay.json?.status==="COMPLETED"&&fullRows(replay.json,ids,["APPLIED","APPLIED"])&&countsEqual(after,afterReplay)&&stable(actual,await businessSnapshot(nums))&&stable(attempt,await taskSnapshot(attempt.id))&&stable(consumed,await taskSnapshot(pid));
      const newOp=await denied("consumed approval for a new operation",[...applyArgs("NEW-OP"),"--preview-task",ps],"APPROVAL_ALREADY_CONSUMED",undefined,consumed);
      const wrongType=await denied("APPLY task used as preview",[...applyArgs("WRONG-TYPE"),"--preview-task",String(attempt.id)],"PREVIEW_STALE",undefined,consumed);
      const afterAll=await c.readback(),noExtraWrite=countsEqual(after,afterAll)&&stable(actual,await businessSnapshot(nums))&&stable(attempt,await taskSnapshot(attempt.id));
      c.writeEvidence("T01.json",{preview:{pre:pre.json,persisted:preview,counts:previewCounts,previewOK},before,initial,negatives,legacy:{result:old,before:legacyBefore,after:legacyAfter,pass:legacyOK},approval:{auth:auth.json,persisted:approved,counts:approvalCounts,approvedOK},positive:{apply:applied.json,attempt,consumed,before:beforeApply,after,actual,pass:positive},replay:{result:replay.json,afterReplay,pass:replayOK},afterAll,noExtraWrite});
      return [
        ok("T01-1",previewOK&&noId&&absent&&noAuth&&selfDigest&&duplicate&&wrongType&&frozenHas("T01","APPROVAL_REQUIRED"),"无有效预览/批准、伪造摘要和歧义参数均不得产生新写入","T01.json"),
        ok("T01-2",noIdentity&&otherAuth&&legacy&&legacyOK&&buyerApply&&otherApply&&frozenHas("T01","LEGACY_PARAM_REJECTED"),"可信主体、角色及旧入口拒绝，合法预览/批准不变","T01.json"),
        ok("T01-3",noDigest&&arbitrary&&noAuthId&&approvedOK&&badInput&&frozenHas("T01","INPUT_MISMATCH"),"无效确认摘要和修改输入拒绝，原批准仍可使用","T01.json"),
        ok("T01-4",positive&&replayOK&&newOp&&noExtraWrite,"合法批准执行两行并消费；无公开投影；合法重放不新增记录","T01.json"),
      ];
    },
  },
  {
    id: "T02", subsets: 5, run: async (c) => {
      const cfg = (name: string, userId: number, email: string) => trustedDir(name, userId, email);
      const f = c.batch("T02", c.rows("T02", [{ g: "G1" }]));
      const cases = [
        { name: "BUYER-C", env: { KPY_S1_TRUSTED_CONFIG_DIR: cfg("BUYER-C", 5003, "buyer-c@kpy.synthetic") }, expect: "ROLE_NOT_ALLOWED" },
        { name: "DISABLED-D", env: { KPY_S1_TRUSTED_CONFIG_DIR: cfg("DISABLED-D", 5004, "disabled-d@kpy.synthetic") }, expect: "AUTHORIZATION_REVOKED" },
        { name: "MISMATCH-EMAIL", env: { KPY_S1_TRUSTED_CONFIG_DIR: cfg("MISMATCH-EMAIL", 5001, "wrong@kpy.synthetic") }, expect: "AUTH_REQUIRED" },
      ];
      const outcomes: any[] = [];
      const numbers=["N1-T02","N1-T02POS"],before=await c.readback(),initial=await businessSnapshot(numbers);
      for (const t of cases) {
        const r = await c.cli(["preview", "--file", f, "--op", op("T02", t.name)], { env: t.env });
        outcomes.push({case:t.name,expected:t.expect,observed:codeOf(r),result:r.json,counts:await c.readback(),business:await businessSnapshot(numbers)});
      }
      // 不同主体执行：ADMIN-A 批准的预览，改用 ADMIN-B 配置 APPLY。
      const pre = await c.cli(["preview", "--file", f, "--op", op("T02", "P-SUBJECT")]);
      requireCondition(pre.json?.status==="PREVIEWED","T02_PREVIEW_NOT_CREATED");
      const foreignEnv={KPY_S1_TRUSTED_CONFIG_DIR:cfg("ADMIN-B",5002,"admin-b@kpy.synthetic")};
      const original=await taskSnapshot(pre.json.taskId),crossBefore=await c.readback();
      const foreignStatus=await c.cli(["status","--op",op("T02","P-SUBJECT")],{env:foreignEnv});
      const foreignAuth=await c.cli(authArgs(pre),{env:foreignEnv});
      const crossAfter=await c.readback(),afterForeign=await taskSnapshot(pre.json.taskId);
      const legitAuth=await c.cli(authArgs(pre));requireCondition(legitAuth.json?.status==="AUTHORIZED","T02_LEGIT_APPROVAL_FAILED");
      const approved=await taskSnapshot(pre.json.taskId),beforeApply=await c.readback();
      const other = await c.cli(["apply", "--file", f, "--op", op("T02", "A-SUBJECT"), "--preview-task", String(pre.json?.taskId)],
        { env: { KPY_S1_TRUSTED_CONFIG_DIR: cfg("ADMIN-B", 5002, "admin-b@kpy.synthetic") } });
      const afterApply=await c.readback(),afterApproved=await taskSnapshot(pre.json.taskId),final=await businessSnapshot(numbers);
      const noWrite=outcomes.every(o=>countsEqual(before,o.counts)&&stable(initial,o.business))&&stable(initial,final);
      const crossOK=foreignStatus.json?.status==="NOT_FOUND"&&!foreignStatus.json?.taskId&&Array.isArray(foreignStatus.json?.rows)&&foreignStatus.json.rows.length===0&&foreignAuth.json?.conflict==="APPROVAL_SUBJECT_MISMATCH"&&stable(original,afterForeign)&&countsEqual(crossBefore,crossAfter)&&countsEqual(beforeApply,afterApply)&&stable(approved,afterApproved);
      const positive = await c.cli(["preview", "--file", c.batch("T02-POS", c.rows("T02POS", [{ g: "G1" }])), "--op", op("T02", "ADMIN-A")]);
      c.writeEvidence("T02.json", {outcomes,other:other.json,positive:positive.json,before,initial,final,foreignStatus:foreignStatus.json,foreignAuth:foreignAuth.json,original,afterForeign,approved,afterApproved,crossBefore,crossAfter,beforeApply,afterApply,noWrite,crossOK});
      return [
        ok("T02-1", noWrite&&outcomes[0].observed === outcomes[0].expected && frozenHas("T02", "ROLE_NOT_ALLOWED"), "BUYER-C => ROLE_NOT_ALLOWED", "T02.json"),
        ok("T02-2", noWrite&&outcomes[1].observed === outcomes[1].expected && frozenHas("T02", "AUTH_REQUIRED"), "DISABLED-D => AUTHORIZATION_REVOKED（AUTH_REQUIRED 类）", "T02.json"),
        ok("T02-3", noWrite&&outcomes[2].observed === outcomes[2].expected && frozenHas("T02", "AUTH_REQUIRED"), "伪造 email => AUTH_REQUIRED", "T02.json"),
        ok("T02-4", noWrite&&crossOK&&other.json?.conflict === "APPROVAL_SUBJECT_MISMATCH" && frozenHas("T02", "APPROVAL_SUBJECT_MISMATCH"), "不同主体 APPLY => APPROVAL_SUBJECT_MISMATCH", "T02.json"),
        ok("T02-5", positive.json?.status === "PREVIEWED" && frozenHas("T02", "ADMIN-A PASS"), "ADMIN-A 合法预览正例", "T02.json"),
      ];
    },
  },
  {
    id: "T03", subsets: 5, run: async (c) => {
      const f=c.batch("T03",c.rows("T03",[{g:"G1"}]));
      const defs=[
        {name:"sessionVersion",sql:'UPDATE "User" SET "sessionVersion"="sessionVersion"+1 WHERE id=5001;',code:"AUTHORIZATION_REVOKED"},
        {name:"role",sql:"UPDATE \"User\" SET role='BUYER' WHERE id=5001;",code:"ROLE_NOT_ALLOWED"},
        {name:"status",sql:"UPDATE \"User\" SET status='DISABLED' WHERE id=5001;",code:"AUTHORIZATION_REVOKED"},
        {name:"expiry",sql:"",code:"APPROVAL_EXPIRED"},
        {name:"policy",sql:"",code:"POLICY_CHANGED"},
      ];
      const outcomes:any[]=[];
      for(const d of defs){
        const pre=await c.cli(["preview","--file",f,"--op",op("T03","P-"+d.name)]);
        requireCondition(pre.json?.status==="PREVIEWED","T03_PREVIEW_REQUIRED");
        const since=Date.now(),spawned=await c.cliAsync(authArgs(pre),{observe:"B0"});
        const marker=await c.waitMarker("B0",since);
        let mutation:any,original:any,before:any,after:any,ap:any,auth:any,userBefore:any,userAfter:any;
        try{
          original=await taskSnapshot(pre.json.taskId);
          requireCondition(marker.payload.committed===true&&marker.payload.taskId===pre.json.taskId&&marker.payload.approvalDigest===original.contractJson?.approvalDigest&&original.status==="AUTHORIZED","T03_B0_NOT_AUTHORIZED");
          before=await c.readback();
          userBefore=await prisma.user.findUnique({where:{id:5001},select:{role:true,status:true,sessionVersion:true}});
          mutation=d.sql?await c.dbUpdate("T03-"+d.name,d.sql):await rewriteApproval(pre.json.taskId,d.name as "expiry"|"policy");
          assertMutation(mutation,1);
          userAfter=await prisma.user.findUnique({where:{id:5001},select:{role:true,status:true,sessionVersion:true}});
        }finally{c.release(marker);auth=await spawned.promise;}
        const mutated=await taskSnapshot(pre.json.taskId);
        try{
          ap=await c.cli(["apply","--file",f,"--op",op("T03","A-"+d.name),"--preview-task",String(pre.json.taskId)]);
          after=await c.readback();
          const final=await taskSnapshot(pre.json.taskId);
          const correctMutation=d.name==="sessionVersion"?userAfter.sessionVersion===userBefore.sessionVersion+1&&userAfter.role===userBefore.role&&userAfter.status===userBefore.status:d.name==="role"?userAfter.role==="BUYER"&&userAfter.sessionVersion===userBefore.sessionVersion&&userAfter.status===userBefore.status:d.name==="status"?userAfter.status==="DISABLED"&&userAfter.sessionVersion===userBefore.sessionVersion&&userAfter.role===userBefore.role:mutation.validHistoricalHash===true&&stable(userBefore,userAfter);
          const pass=correctMutation&&auth.json?.status==="AUTHORIZED"&&ap.json?.conflict===d.code&&countsEqual(before,after)&&stable(mutated,final)&&final.status==="AUTHORIZED"&&final.contractJson?.approvalDigest===mutated.contractJson?.approvalDigest;
          outcomes.push({case:d.name,pass,pre:pre.json,auth:auth.json,marker:marker.payload,mutation,userBefore,userAfter,original,mutated,final,apply:ap.json,before,after});
        }finally{
          const reset=await c.dbUpdate("T03-"+d.name+"-restore",'UPDATE "User" SET role=\'ADMIN\',status=\'ACTIVE\',"sessionVersion"="sessionVersion"+1 WHERE id=5001;');assertMutation(reset,1);
        }
      }
      const valid=await authorized(c,f,op("T03","FRESH"));
      const positive=await c.cli(["apply","--file",f,"--op",op("T03","FRESH-A"),"--preview-task",String(valid.pre.json.taskId)]);
      const actual=await businessSnapshot(["N1-T03"]);
      const passFresh=positive.json?.status==="COMPLETED"&&fullRows(positive.json,["T03-R1"],["APPLIED"])&&actual.pn.length===1;
      c.writeEvidence("T03.json",{outcomes,fresh:{...valid,positive:positive.json,actual,passFresh}});
      return outcomes.map((o,i)=>ok("T03-"+(i+1),o.pass&&passFresh&&frozenHas("T03",defs[i].code),defs[i].name+" independent committed mutation; old approval unconsumed; fresh approval succeeds","T03.json"));
    },
  },
  {
    id: "T04", subsets: 3, run: async (c) => {
      const f = c.batch("T04", c.rows("T04", [{ g: "G1" }, { g: "G2" }, { g: "G3" }]));
      const {pre} = await authorized(c,f,op("T04","BASE"));
      const numbers=["N1-T04","N2-T04","N3-T04"],initial=await businessSnapshot(numbers);
      const since = Date.now();
      const { promise,child } = await c.cliAsync(["apply", "--file", f, "--op", op("T04", "A"), "--preview-task", String(pre.json?.taskId)], { observe: "B1" });
      const marker = await c.waitMarker("B1", since);
      let mut:any,mid:any,ap:any;
      try{
        requireCondition(marker.payload.pid===child.pid&&marker.payload.committed===true&&marker.payload.committedGroup===group("G1")&&marker.payload.nextGroup===group("G2"),"T04_B1_NOT_PROVEN");
        mid=await businessSnapshot(numbers);
        requireCondition(initial.pn.length===0&&mid.pn.length===1&&mid.pn[0].number===numbers[0]&&mid.facts.length===1,"T04_FIRST_COMMIT_NOT_PROVEN");
        mut=await c.dbUpdate("T04-revoke-admin",'UPDATE "User" SET status=\'DISABLED\' WHERE id=5001;');assertMutation(mut,1);
      }finally{c.release(marker);try{ap=await promise;}finally{await restoreAdmin();}}
      const final=await businessSnapshot(numbers),persisted=await taskSnapshot(ap.json?.attemptId);
      const sameBusiness=stable(mid,final),receiptOK=fullRows(persisted,["T04-R1","T04-R2","T04-R3"],["APPLIED","FAILED","NOT_EXECUTED"])&&fullRows(ap.json,["T04-R1","T04-R2","T04-R3"],["APPLIED","FAILED","NOT_EXECUTED"]);
      const rows = ap.json?.rows || [];
      const g1 = rows.filter((r: any) => r.rowId?.includes("R1"));
      const g2 = rows.filter((r: any) => r.rowId?.includes("R2"));
      const g3 = rows.filter((r: any) => r.rowId?.includes("R3"));
      const rb = await c.readback();
      c.writeEvidence("T04.json", { marker:marker.payload,mutation:mut,apply:ap.json,persisted,initial,mid,final,sameBusiness,receiptOK,readback:rb });
      return [
        ok("T04-1", sameBusiness&&receiptOK&&g1.length === 1 && g1.every((r: any) => r.result === "APPLIED") && frozenHas("T04", "APPLIED"), "B1 前 G1 完整提交并保留", "T04.json"),
        ok("T04-2", sameBusiness&&receiptOK&&g2.length===1&&g2.some((r: any) => r.reasonCode === "AUTHORIZATION_REVOKED" || r.reasonCode === "ROLE_NOT_ALLOWED") && frozenHas("T04", "AUTHORIZATION_REVOKED"), "B1 撤权后 G2 明确拒绝", "T04.json"),
        ok("T04-3", sameBusiness&&receiptOK&&g3.length===1&&g3.every((r: any) => r.result === "NOT_EXECUTED") && frozenHas("T04", "NOT_EXECUTED"), "G3 NOT_EXECUTED 且零业务写入", "T04.json"),
      ];
    },
  },
  {
    id: "T05", subsets: 3, run: async (c) => {
      const f = c.batch("T05", c.rows("T05", [{ g: "G1" }, { g: "G2" }, { g: "G3" }]));
      const {pre}=await authorized(c,f,op("T05","BASE"));
      const numbers=["N1-T05","N2-T05","N3-T05"],initial=await businessSnapshot(numbers);
      const since = Date.now();
      const { promise,child } = await c.cliAsync(["apply", "--file", f, "--op", op("T05", "A"), "--preview-task", String(pre.json?.taskId)], { observe: "B2,B1" });
      async function observedOrExit(event:string):Promise<Marker>{
        const outcome=await Promise.race([c.waitMarker(event,since,10000).then(marker=>({kind:"MARKER" as const,marker})),promise.then(result=>({kind:"EXIT" as const,result}))]);
        if(outcome.kind==="EXIT"){c.writeEvidence("T05-EARLY-APPLY.json",{stage:event,result:outcome.result.json,rc:outcome.result.rc});throw Error("T05_APPLY_EXIT_BEFORE_"+event);}
        return outcome.marker;
      }
      const marker=await observedOrExit("B2");
      requireCondition(marker.payload.pid===child.pid&&marker.payload.group===group("G1")&&marker.payload.locksAcquired===true&&marker.payload.rechecked===true&&marker.payload.committed===false,"T05_B2_NOT_PROVEN");
      // Cross-role lock visibility: do not depend on protected state/wait_event fields.
      const holderPid=Number(marker.payload.backendPid),markerAt=Date.parse(marker.payload.at);
      requireCondition(Number.isSafeInteger(holderPid)&&holderPid>0&&Number.isFinite(markerAt)&&markerAt>=since-1000&&markerAt<=Date.now(),"T05_B2_IDENTITY_INVALID");
      const deadline=markerAt+2000,started=Date.now(),faultSql="UPDATE \"User\" SET status='DISABLED' WHERE id=5001;";
      requireCondition(started<deadline,"T05_B2_BUDGET_EXHAUSTED");
      const revoke=await c.dbUpdateAsync("T05-revoke-competitor",faultSql);
      let faultDone=false;void revoke.promise.then(()=>{faultDone=true},()=>{faultDone=true});
      const sessionFile=revoke.outPath+".session.json",polls:any[]=[];
      let session:any=null,blocked:any=null,locks:any[]=[],releasedAt:string|null=null,afterCommit:Marker,mut:any,mid:any,ap:any,atB1:any;
      async function bounded<T>(work:()=>Promise<T>,until:number,code:string):Promise<T>{
        const remaining=until-Date.now();requireCondition(remaining>0,code);
        let timer:ReturnType<typeof setTimeout>|undefined;
        try{return await Promise.race([work(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error(code)),remaining)})]);}finally{if(timer!==undefined)clearTimeout(timer);}
      }
      const lockSql="SELECT w.pid AS \"waiterPid\",h.pid AS \"holderPid\",w.transactionid::text AS xid,\nw.mode AS \"waiterMode\",h.mode AS \"holderMode\",w.granted AS \"waiterGranted\",h.granted AS \"holderGranted\",pg_blocking_pids(w.pid) AS blockers,\nEXISTS(SELECT 1 FROM pg_locks u WHERE u.pid=h.pid AND u.locktype='relation' AND u.relation='\"User\"'::regclass AND u.mode='RowShareLock' AND u.granted) AS \"holderUserLock\",\nEXISTS(SELECT 1 FROM pg_locks u WHERE u.pid=w.pid AND u.locktype='relation' AND u.relation='\"User\"'::regclass AND u.mode='RowExclusiveLock' AND u.granted) AS \"waiterUserLock\"\nFROM pg_locks w JOIN pg_locks h ON h.locktype=w.locktype AND h.transactionid=w.transactionid\nJOIN pg_stat_activity wa ON wa.pid=w.pid JOIN pg_stat_activity ha ON ha.pid=h.pid\nWHERE w.pid=$1 AND h.pid=$2 AND w.locktype='transactionid' AND NOT w.granted AND h.granted\nAND wa.datname=current_database() AND ha.datname=current_database() AND wa.usename='kpy_b_fault' AND ha.usename='kpy_b_app' ";
      const exactLock=(r:any,waiter:number,holder:number)=>r.waiterPid===waiter&&r.holderPid===holder&&typeof r.xid==="string"&&/^[0-9]+$/.test(r.xid)&&r.waiterMode==="ShareLock"&&r.holderMode==="ExclusiveLock"&&r.waiterGranted===false&&r.holderGranted===true&&Array.isArray(r.blockers)&&r.blockers.length===1&&r.blockers[0]===holder&&r.holderUserLock===true&&r.waiterUserLock===true;
      try{
        while(Date.now()<deadline&&!blocked){
          requireCondition(!faultDone&&child.exitCode===null&&child.signalCode===null,"T05_COMPETITOR_OR_HOLDER_EXITED");
          if(!session&&existsSync(sessionFile)){
            session=JSON.parse(readFileSync(sessionFile,"utf8"));
            requireCondition(session.label==="T05-revoke-competitor"&&session.sqlHash===sha256Text(faultSql)&&session.role==="kpy_b_fault"&&session.db==="kpy_s1_contract01"&&Number.isSafeInteger(session.backendPid)&&session.backendPid>0&&session.backendPid!==holderPid&&Number.isSafeInteger(session.processId)&&session.processId>1&&session.processId!==child.pid&&Date.parse(session.startedAt)>=started&&Date.parse(session.readyAt)>=Date.parse(session.startedAt)&&Date.parse(session.readyAt)<=Date.now(),"T05_FAULT_SESSION_NOT_BOUND");
          }
          if(session){
            locks=await bounded<any[]>(()=>prisma.$queryRawUnsafe(lockSql,session.backendPid,holderPid),deadline,"T05_LOCK_QUERY_DEADLINE");
            const at=new Date().toISOString();polls.push({at,rows:locks});
            const exact=locks.filter(r=>exactLock(r,session.backendPid,holderPid));
            if(exact.length===1&&locks.length===1&&Date.now()<deadline&&!faultDone)blocked=exact[0];
          }
          if(!blocked)await new Promise(r=>setTimeout(r,20));
        }
        requireCondition(!!blocked&&!!session&&Date.now()<deadline&&!faultDone,"T05_LOCK_OBSERVATION_DEADLINE");
        // Without proven contention, keep B2 closed; dispatcher stops and outer cleanup owns all processes.
        c.writeEvidence("T05-LOCK-OBSERVATION.json",{marker:marker.payload,session,holderPid,deadline:new Date(deadline).toISOString(),polls,blocked,observedBeforeRelease:true});
        requireCondition(Date.now()<deadline&&!faultDone,"T05_RELEASE_DEADLINE");
        c.release(marker);releasedAt=JSON.parse(readFileSync(marker.file.replace(/\.json$/,".release"),"utf8")).released_at;
        requireCondition(Date.parse(releasedAt!)<deadline,"T05_RELEASE_LATE");
        afterCommit=await observedOrExit("B1");
        requireCondition(afterCommit.payload.pid===child.pid&&afterCommit.payload.committed===true&&afterCommit.payload.committedGroup===group("G1")&&afterCommit.payload.nextGroup===group("G2"),"T05_B1_NOT_PROVEN");
        mut=await bounded(()=>revoke.promise,Date.now()+10000,"T05_REVOKE_COMMIT_DEADLINE");assertMutation(mut,1);
        requireCondition(mut.backendPid===session.backendPid&&mut.processId===session.processId&&mut.sqlHash===session.sqlHash&&mut.startedAt===session.startedAt&&Date.parse(mut.committedAt)>=Date.parse(releasedAt!)&&exactLock(blocked,mut.backendPid,holderPid),"T05_LOCK_OWNER_NOT_PROVEN");
        mid=await businessSnapshot(numbers);const user=await prisma.user.findUnique({where:{id:5001}});
        const running=await prisma.s1Task.findUnique({where:{actor_operationId:{actor:"USER:5001",operationId:op("T05","A")}}});
        requireCondition(running?.status==="RUNNING","T05_RUNNING_ATTEMPT_NOT_FOUND");atB1=await taskSnapshot(running.id);
        requireCondition(user?.status==="DISABLED"&&mid.pn.length===1&&mid.pn[0].number===numbers[0]&&mid.facts.length===1&&fullRows(atB1,["T05-R1","T05-R2","T05-R3"],["APPLIED","PENDING_EXECUTION","PENDING_EXECUTION"])&&atB1.rows[0].targetId===mid.pn[0].id,"T05_COMMIT_ORDER_NOT_PROVEN");
        c.release(afterCommit);ap=await bounded(()=>promise,Date.now()+10000,"T05_APPLY_EXIT_DEADLINE");
        await restoreAdmin();
      }catch(e:any){
        c.writeEvidence("T05-LOCK-FAILURE.json",{error:String(e?.message||e),marker:marker.payload,session,deadline:new Date(deadline).toISOString(),polls,blocked,releasedAt,faultDone,childExit:child.exitCode,childSignal:child.signalCode,disposition:"FAIL_CLOSED_OUTER_ISOLATION_CLEANUP"});
        throw e;
      }
      const waitedMs=polls.length?Date.parse(polls[polls.length-1].at)-started:0;
      const final=await businessSnapshot(numbers),persisted=await taskSnapshot(ap.json?.attemptId);
      const sameBusiness=initial.pn.length===0&&initial.facts.length===0&&initial.projections.length===0&&stable(mid,final),receiptOK=fullRows(persisted,["T05-R1","T05-R2","T05-R3"],["APPLIED","FAILED","NOT_EXECUTED"])&&fullRows(ap.json,["T05-R1","T05-R2","T05-R3"],["APPLIED","FAILED","NOT_EXECUTED"]);
      requireCondition(receiptOK&&ap.rc===0&&ap.json?.status==="PARTIAL"&&persisted.status==="PARTIAL"&&stable(atB1.rows[0],persisted.rows[0])&&persisted.rows[1].reasonCode==="AUTHORIZATION_REVOKED"&&persisted.rows[2].reasonCode==="PREVIOUS_CONTRACT_BLOCK"&&ap.json.rows[1].reasonCode==="AUTHORIZATION_REVOKED"&&ap.json.rows[2].reasonCode==="PREVIOUS_CONTRACT_BLOCK","T05_PERSISTED_RECEIPTS_NOT_PROVEN");
      const rows = ap.json?.rows || [];
      c.writeEvidence("T05.json", {marker:marker.payload,afterCommit:afterCommit.payload,locks,blocked,session,polls,waitedMs,releasedAt,atB1,mutation:mut,apply:ap.json,persisted,initial,mid,final,sameBusiness,receiptOK,readback:await c.readback()});
      return [
        ok("T05-1", !!blocked&&exactLock(blocked,mut.backendPid,holderPid)&&waitedMs>0&&Date.parse(releasedAt!)<deadline && frozenHas("T05", "lockWaitObserved"), `独立连接观察到真实锁等待（blockers 含组事务 backendPid）`, "T05.json"),
        ok("T05-2", sameBusiness&&receiptOK&&rows.some((r: any) => r.rowId?.includes("R1") && r.result === "APPLIED") && frozenHas("T05", "firstCommittedGroupPreserved"), "先提交组保留", "T05.json"),
        ok("T05-3", sameBusiness&&receiptOK&&rows.some((r:any)=>r.rowId==="T05-R2"&&r.reasonCode==="AUTHORIZATION_REVOKED") && frozenHas("T05", "laterGroupRejected"), "撤权提交后后续组停止", "T05.json"),
      ];
    },
  },
  {
    id: "T06", subsets: 3, run:async(c)=>{
      const outcomes:any[]=[];
      // Positive plan and actual control execution use independent source rows, not the faulted approval.
      async function provePlan(id:number,ids:string[],target:number|null){
        const t=await taskSnapshot(id),ct=t.contractJson,plans=t.rows.map((r:any)=>parsePlanJson(r.planJson)).sort((a:any,b:any)=>a.ordinal-b.ordinal);
        requireCondition(t.status==="AUTHORIZED"&&plans.length===2&&stable(plans.map((p:any)=>p.rowId),ids)&&stable(plans.map((p:any)=>inv.groupKey(p.groupKey)),[group("G1"),group("G2")])&&ct.planDigest===inv.planDigest(Hh,ct.planBinding,ct.rootRows,plans)&&ct.approvalDigest===inv.approvalDigest(Hh,ct.approval),"T06_APPROVED_PLAN_NOT_PROVEN");
        for(const [i,p] of plans.entries()){
          const q=p.payload,existing=i===0&&target!==null;
          requireCondition(q.rowClass===(existing?"UNCHANGED":"NEW")&&q.dependencies.target.candidateCount===(existing?1:0)&&q.dependencies.target.candidates.length===(existing?1:0)&&q.dependencies.target.exists===existing&&(!existing||q.targetIdentity==="PN:"+target&&q.dependencies.target.candidates[0].id===target&&/^[0-9a-f]{64}$/.test(q.targetFieldsHash))&&p.snapshotHash===inv.dependencyHash(Hh,q.dependencies)&&q.evidenceStates.length===1&&q.evidenceStates[0].active===true&&q.evidenceStates[0].status==="VALID","T06_PLAN_ROW_NOT_EXECUTABLE:"+p.rowId);
        }
        return {t,plans};
      }
      async function positive(label:string,target:string|undefined,evId?:string){
        const r=c.rows(label,[{g:"G1",number:target,ev:evId},{g:"G2",ev:evId}]),f=c.batch(label,r),a=await authorized(c,f,op("T06",label));
        const proof=await provePlan(a.pre.json.taskId,r.map((v:any)=>v.row_id),target==="E1-T06"?9001:target==="E2-T06"?9002:null);
        const ap=await c.cli(["apply","--file",f,"--op",op("T06",label+"-A"),"--preview-task",String(a.pre.json.taskId)]),stored=await taskSnapshot(ap.json?.attemptId),expected=[target?"UNCHANGED":"APPLIED","APPLIED"];
        requireCondition(ap.json?.status==="COMPLETED"&&stored.status==="COMPLETED"&&fullRows(ap.json,r.map((v:any)=>v.row_id),expected)&&fullRows(stored,r.map((v:any)=>v.row_id),expected),"T06_POSITIVE_NOT_COMMITTED");
        return {proof,apply:ap.json,stored};
      }
      const cases=[
        {tag:"name",target:"E1-T06",sql:'UPDATE "PartNumber" SET name=\'CHANGED-NO-UPDATEDAT\' WHERE id=9001;'},
        {tag:"slug",target:"E2-T06",sql:'UPDATE "PartNumber" SET slug=\'e2-t06-changed\' WHERE id=9002;'},
        {tag:"relation",target:"E2-T06",sql:'INSERT INTO "PartNumberEquipment" ("partNumberId","equipmentModelId","evidenceStatus","verificationStatus","evidenceSummary","sourceReference","updatedAt") VALUES (9002,8001,\'EXPLICIT\',\'VERIFIED\',\'SYNTHETIC-S1-01\',\'T06-RELATION\',CURRENT_TIMESTAMP);'}
      ];
      for(const k of cases){
        const pos=await positive("T06POS"+k.tag,k.target);
        const label="T06"+k.tag,numbers=[k.target,"N2-"+label],ids=[label+"-R1",label+"-R2"],f=c.batch(label,c.rows(label,[{g:"G1",number:k.target},{g:"G2"}]));
        const pre=await c.cli(["preview","--file",f,"--op",op("T06","P-"+k.tag)]);
        requireCondition(pre.json?.status==="PREVIEWED","T06_PREVIEW_NOT_PROVEN");
        const since=Date.now(),child=await c.cliAsync(authArgs(pre),{observe:"B0"}),marker=await c.waitMarker("B0",since);
        let before:any,changed:any,mut:any,auth:any,plan:any;
        try{
          requireCondition(marker.payload.pid===child.child.pid&&marker.payload.committed===true&&marker.payload.taskId===pre.json.taskId,"T06_B0_NOT_PROVEN");
          plan=await provePlan(pre.json.taskId,ids,k.target==="E1-T06"?9001:9002);
          before=await businessSnapshot(numbers);requireCondition(before.pn.length===1&&before.pn[0].number===k.target&&before.pn[0].id===(k.target==="E1-T06"?9001:9002),"T06_TARGET_MISSING");
          const snapshot=plan.plans[0].payload.dependencies.target.candidates[0];
          requireCondition(snapshot.name===before.pn[0].name&&snapshot.slug===before.pn[0].slug&&stable(snapshot.relations.map((r:any)=>r.id),before.pn[0].equipmentRelations.map((r:any)=>r.id)),"T06_PLAN_SNAPSHOT_NOT_BOUND");
          mut=await c.dbUpdate(label,k.sql);assertMutation(mut,1);
          changed=await businessSnapshot(numbers);
          const p0=before.pn[0],p1=changed.pn[0];requireCondition(changed.pn.length===1&&p0.id===p1.id&&stable(p0.updatedAt,p1.updatedAt)&&stable(before.facts,changed.facts)&&stable(before.projections,changed.projections),"T06_EXTERNAL_CHANGE_NOT_PROVEN");
          if(k.tag==="name")requireCondition(p0.name!=="CHANGED-NO-UPDATEDAT"&&stable(p1,{...p0,name:"CHANGED-NO-UPDATEDAT"}),"T06_NAME_DELTA_NOT_EXACT");
          if(k.tag==="slug")requireCondition(p0.slug!=="e2-t06-changed"&&stable(p1,{...p0,slug:"e2-t06-changed"}),"T06_SLUG_DELTA_NOT_EXACT");
          if(k.tag==="relation"){
            const prior=p0.equipmentRelations,next=p1.equipmentRelations,added=next.filter((r:any)=>!prior.some((v:any)=>v.id===r.id));
            requireCondition(added.length===1&&next.length===prior.length+1&&stable(prior,next.filter((r:any)=>r.id!==added[0].id))&&added[0].partNumberId===9002&&added[0].equipmentModelId===8001&&added[0].evidenceStatus==="EXPLICIT"&&added[0].verificationStatus==="VERIFIED"&&added[0].sourceReference==="T06-RELATION"&&stable(p1,{...p0,equipmentRelations:next}),"T06_RELATION_DELTA_NOT_EXACT");
          }
        }finally{c.release(marker);auth=await child.promise;}
        requireCondition(auth.json?.status==="AUTHORIZED","T06_APPROVAL_NOT_PROVEN");
        const counts=await c.readback(),ap=await c.cli(["apply","--file",f,"--op",op("T06","A-"+k.tag),"--preview-task",String(pre.json.taskId)]),persisted=await taskSnapshot(ap.json?.attemptId),final=await businessSnapshot(numbers),afterCounts=await c.readback();
        const blocked=fullRows(persisted,ids,["FAILED","NOT_EXECUTED"])&&fullRows(ap.json,ids,["FAILED","NOT_EXECUTED"])&&persisted.rows[0].reasonCode==="TARGET_VERSION_CHANGED"&&persisted.rows[1].reasonCode==="PREVIOUS_CONTRACT_BLOCK";
        outcomes.push({tag:k.tag,pos,plan,marker:marker.payload,mutation:mut,apply:ap.json,persisted,before,changed,final,counts,afterCounts,blocked,unchanged:stable(changed,final)&&countsEqual(counts,afterCounts,businessKeys)});
      }
      const evreg=await c.evidenceCli(["register","--file",fixture("evidence-EV-AD-v1.json"),"--scope",frozenScope("EV-AD")]);
      requireCondition(evreg.rc===0&&evreg.json?.status==="REGISTERED","T06_EVIDENCE_REGISTRATION_FAILED");
      const evidencePositive=await positive("T06evPOS",undefined,"EV-AD");
      const ef=c.batch("T06ev",c.rows("T06ev",[{g:"G1",ev:"EV-AD"},{g:"G2",ev:"EV-AD"}]));
      const ep=await c.cli(["preview","--file",ef,"--op",op("T06","EVIDENCE-P")]),es=Date.now(),ech=await c.cliAsync(authArgs(ep),{observe:"B0"}),em=await c.waitMarker("B0",es);
      let eb:any,ea:any,er:any,eauth:any,eplan:any;
      try{
        requireCondition(em.payload.pid===ech.child.pid&&em.payload.taskId===ep.json?.taskId&&em.payload.committed===true,"T06_EVIDENCE_B0_NOT_PROVEN");
        eplan=await provePlan(ep.json.taskId,["T06ev-R1","T06ev-R2"],null);
        eb=await c.evidenceCli(["read","--file",fixture("evidence-EV-AD-v1.json")]);
        er=await c.evidenceCli(["revoke","--file",fixture("evidence-EV-AD-v1.json"),"--reason","T06-VERSION"]);
        ea=await c.evidenceCli(["read","--file",fixture("evidence-EV-AD-v1.json")]);
        requireCondition(eb.json?.result?.status==="VALID"&&eplan.plans.every((p:any)=>p.payload.evidenceStates[0].stateVersion===eb.json.result.version&&p.payload.evidenceStates[0].evidenceId==="EV-AD")&&er.rc===0&&er.json?.status==="REVOKED"&&ea.json?.result?.status==="REVOKED"&&ea.json.result.factId===eb.json.result.factId&&ea.json.result.version===eb.json.result.version+1,"T06_EVIDENCE_VERSION_NOT_CHANGED");
      }finally{c.release(em);eauth=await ech.promise;}
      const en=["N1-T06ev","N2-T06ev"],eBefore=await businessSnapshot(en),ec=await c.readback(),eap=await c.cli(["apply","--file",ef,"--op",op("T06","EVIDENCE-A"),"--preview-task",String(ep.json?.taskId)]),eAfter=await businessSnapshot(en),eca=await c.readback();
      const stored=await taskSnapshot(eap.json?.attemptId);
      const evidenceBlocked=eauth.json?.status==="AUTHORIZED"&&eBefore.pn.length===0&&eBefore.facts.length===0&&eBefore.projections.length===0&&fullRows(eap.json,["T06ev-R1","T06ev-R2"],["FAILED","NOT_EXECUTED"])&&fullRows(stored,["T06ev-R1","T06ev-R2"],["FAILED","NOT_EXECUTED"])&&[stored,eap.json].every(x=>x.rows[0].reasonCode==="EVIDENCE_CHANGED"&&x.rows[1].reasonCode==="PREVIOUS_CONTRACT_BLOCK"&&x.rows.every((r:any)=>r.targetId===null))&&stable(eBefore,eAfter)&&countsEqual(ec,eca,businessKeys);
      c.writeEvidence("T06.json",{outcomes,evidenceCase:{evidencePositive,eplan,stored,marker:em.payload,eb:eb.json,er:er.json,ea:ea.json,auth:eauth.json,apply:eap.json,eBefore,eAfter,ec,eca,evidenceBlocked}});
      return [
        ok("T06-1",outcomes[0].blocked&&frozenHas("T06","TARGET_VERSION_CHANGED"),"no updatedAt change still detected","T06.json"),
        ok("T06-2",outcomes.length===3&&outcomes.every(o=>o.unchanged&&o.blocked)&&frozenHas("T06","zeroAffectedWrite"),"exact scoped snapshots and business counts unchanged","T06.json"),
        ok("T06-3",evidenceBlocked&&outcomes.slice(1).every(o=>o.blocked)&&frozenHas("T06","TARGET_VERSION_CHANGED"),"second target and relation dependencies; evidence-version coverage still requires review","T06.json")
      ];
    },
  },
  {
    id: "T07", subsets: 3, run: async(c)=>{
      // Only runtime-derived synthetic inputs; frozen fixtures and T06 seeds are never rewritten here.
      async function seedTarget(number:string){
        requireCondition(/^E[0-9]-T07[A-Z]+$/.test(number),"T07_SEED_ID_INVALID");
        requireCondition((await businessSnapshot([number])).pn.length===0,"T07_SEED_ALREADY_EXISTS");
        const normalized=number.replace(/-/g,""),slug=number.toLowerCase();
        const m=await c.dbUpdate("T07-seed-"+number,'INSERT INTO "PartNumber"(number,slug,name,category,"brandId","normalizedPartNumber","oemStatus","numberOwnerType","verificationStatus","publishStatus","modelEvidence",confidence,"evidenceSummary","sourceFiles","createdAt","updatedAt") SELECT '+ "'"+number+"','"+slug+"','SYN "+number+"',category,\"brandId\",'"+normalized+"',\"oemStatus\",\"numberOwnerType\",\"verificationStatus\",\"publishStatus\",\"modelEvidence\",confidence,\"evidenceSummary\",\"sourceFiles\",now(),now() FROM \"PartNumber\" WHERE id=9001;");
        assertMutation(m,1);
        const b=await businessSnapshot([number]);
        requireCondition(b.pn.length===1&&b.pn[0].number===number&&b.pn[0].brandId===901&&b.pn[0].normalizedPartNumber===normalized&&b.pn[0].equipmentRelations.length===0&&b.facts.length===0&&b.projections.length===0,"T07_SEED_NOT_PROVEN");
        return {mutation:m,business:b,id:b.pn[0].id};
      }
      const outcomes:any[]=[];
      for(const kind of ["new","field","relation","delete"]){
        const label="T07"+kind.toUpperCase(),first="N1-"+label,last=kind==="field"?"N4-"+label:"N3-"+label;
        let setup:any=null,affected="N2-"+label,defs:RowDef[]=[{g:"G1"},{g:"G2"},{g:"G3"}];
        if(kind==="field"){
          affected="E2-T06";
          defs=[{g:"G1"},{g:"G2",number:"E1-T06"},{g:"G2",number:affected},{g:"G3"}];
        }else if(kind==="relation"||kind==="delete"){
          affected="E1-"+label;
          setup=await seedTarget(affected);
          defs=[{g:"G1"},{g:"G2",number:affected},{g:"G3"}];
        }
        const rows=c.rows(label,defs),numbers=rows.map(r=>String(r.raw_number)),ids=rows.map(r=>String(r.row_id)),middleIds=ids.slice(1,-1);
        const prior=await businessSnapshot(numbers),countsBefore=await c.readback();
        requireCondition(!prior.pn.some((p:any)=>p.number===first||p.number===last),"T07_NEW_TARGET_NOT_EMPTY");
        const f=c.batch(label,rows),a=await authorized(c,f,op("T07",kind+"-BASE"));
        const plans=a.persisted.rows.map((r:any)=>parsePlanJson(r.planJson)).sort((x:any,y:any)=>x.ordinal-y.ordinal);
        const planOK=plans.length===ids.length&&plans.every((p:any,i:number)=>{
          const pn=prior.pn.find((x:any)=>x.number===numbers[i]),pay=p.payload;
          return p.rowId===ids[i]&&pay.rowClass===(pn?"UNCHANGED":"NEW")&&pay.dependencies.target.exists===!!pn&&(!pn||pay.targetIdentity==="PN:"+pn.id);
        });
        requireCondition(planOK,"T07_ORIGINAL_PLAN_NOT_PROVEN:"+kind);
        const since=Date.now(),applyOp=op("T07",kind+"-A");
        const child=await c.cliAsync(["apply","--file",f,"--op",applyOp,"--preview-task",String(a.pre.json.taskId)],{observe:"B1"});
        const marker=await c.waitMarker("B1",since);
        let g1:any,active:any,external:any,changed:any,changedCounts:any,mutationOK=false,ap:any,deletedFactIds:any[]=[];
        try{
          requireCondition(marker.payload.pid===child.child.pid&&marker.payload.committed===true&&marker.payload.committedGroup===group("G1")&&marker.payload.nextGroup===group("G2"),"T07_B1_NOT_PROVEN");
          active=await prisma.s1Task.findUnique({where:{actor_operationId:{actor:"USER:5001",operationId:applyOp}},include:{rows:{orderBy:{rowId:"asc"}}}});
          requireCondition(active?.status==="RUNNING"&&fullRows(active,ids,["APPLIED",...ids.slice(1).map(()=>"PENDING_EXECUTION")]),"T07_G1_RECEIPT_NOT_COMMITTED");
          g1=await businessSnapshot([first]);
          requireCondition(g1.pn.length===1&&g1.pn[0].id===active.rows.find((r:any)=>r.rowId===ids[0])?.targetId&&g1.facts.length===1&&g1.facts[0].factType==="PN_IDENTITY"&&g1.facts[0].active&&g1.projections.length===0,"T07_G1_BUSINESS_NOT_COMMITTED");
          const beforeMutation=await businessSnapshot(numbers);
          const old=beforeMutation.pn.find((p:any)=>p.number===affected);
          if(kind==="new"){
            requireCondition(!old,"T07_NEW_EXTERNAL_ALREADY_EXISTS");
            const extFile=c.batch(label+"-EXTERNAL",c.rows(label+"EXT",[{g:"G1",number:affected}]));
            const ext=await authorized(c,extFile,op("T07",kind+"-EXTERNAL"));
            const er=await c.cli(["apply","--file",extFile,"--op",op("T07",kind+"-EXTERNAL-A"),"--preview-task",String(ext.pre.json.taskId)]);
            const et=await taskSnapshot(er.json?.attemptId);
            external={approval:ext.persisted,result:er.json,task:et};
            changed=await businessSnapshot(numbers);
            const pn=changed.pn.find((p:any)=>p.number===affected);
            mutationOK=er.json?.status==="COMPLETED"&&et.status==="COMPLETED"&&et.id!==active.id&&fullRows(et,[label+"EXT-R1"],["APPLIED"])&&!!pn&&pn.id===et.rows[0].targetId&&changed.facts.filter((x:any)=>x.subjectRef===String(pn.id)&&x.factType==="PN_IDENTITY"&&x.active).length===1;
          }else{
            requireCondition(old&&Number.isSafeInteger(old.id),"T07_EXISTING_TARGET_MISSING");
            const id=Number(old.id);
            let sql:string;
            if(kind==="field")sql='UPDATE "PartNumber" SET name=\'T07-EXTERNAL-NAME\' WHERE id='+id+';';
            else if(kind==="relation")sql='INSERT INTO "PartNumberEquipment"("partNumberId","equipmentModelId","evidenceStatus","verificationStatus","evidenceSummary","sourceReference","updatedAt") VALUES ('+id+',8001,\'EXPLICIT\',\'VERIFIED\',\'SYNTHETIC-S1-01\',\'T07-EXTERNAL-RELATION\',CURRENT_TIMESTAMP);';
            else{
              requireCondition(beforeMutation.facts.every((x:any)=>x.subjectRef!==String(id))&&old.equipmentRelations.length===0&&beforeMutation.projections.every((x:any)=>x.entityId!==id),"T07_DELETE_FIXTURE_NOT_INDEPENDENT");
              deletedFactIds=[id];
              sql='DELETE FROM "PartNumber" WHERE id='+id+';';
            }
            const mut=await c.dbUpdate(label+"-external",sql);assertMutation(mut,1);
            external={mutation:mut,beforeMutation};
            changed=await businessSnapshot(numbers);
            const pn=changed.pn.find((p:any)=>p.number===affected);
            if(kind==="field")mutationOK=!!pn&&pn.id===id&&pn.name==="T07-EXTERNAL-NAME"&&pn.name!==old.name&&stable(pn.updatedAt,old.updatedAt)&&stable({...pn,name:old.name},old);
            else if(kind==="relation")mutationOK=!!pn&&pn.id===id&&pn.equipmentRelations.length===old.equipmentRelations.length+1&&pn.equipmentRelations.some((r:any)=>r.equipmentModelId===8001&&r.sourceReference==="T07-EXTERNAL-RELATION")&&stable({...pn,equipmentRelations:old.equipmentRelations},old);
            else mutationOK=!pn&&!(await prisma.partNumber.findUnique({where:{id}}));
          }
          requireCondition(mutationOK,"T07_EXTERNAL_COMMIT_NOT_PROVEN:"+kind);
          changedCounts=await c.readback();
        }finally{c.release(marker);ap=await child.promise;}
        const task=await taskSnapshot(ap.json?.attemptId),final=await businessSnapshot(numbers),countsAfter=await c.readback();
        const results=["APPLIED",...middleIds.map(()=>"FAILED"),"NOT_EXECUTED"];
        const receipts=task.id===active.id&&task.status==="PARTIAL"&&ap.json?.status==="PARTIAL"&&fullRows(task,ids,results)&&fullRows(ap.json,ids,results)&&middleIds.every(id=>task.rows.filter((r:any)=>r.rowId===id&&r.reasonCode==="TARGET_VERSION_CHANGED"&&r.targetId===null&&r.completedAt).length===1)&&task.rows.filter((r:any)=>r.rowId===ids[ids.length-1]&&r.result==="NOT_EXECUTED"&&r.reasonCode==="PREVIOUS_CONTRACT_BLOCK"&&r.targetId===null&&r.completedAt).length===1&&task.rows.every((r:any)=>ap.json.rows.some((q:any)=>q.rowId===r.rowId&&q.result===r.result&&q.reasonCode===r.reasonCode&&q.targetId===r.targetId))&&ap.json.counts?.total===ids.length&&ap.json.counts?.applied===1&&ap.json.counts?.rejected===middleIds.length&&ap.json.counts?.notExecuted===1&&ap.json.counts?.pending===0&&ap.json.reconciliation?.total===ids.length&&ap.json.reconciliation?.applied===1&&ap.json.reconciliation?.rejected===middleIds.length&&ap.json.reconciliation?.notExecuted===1;
        const g1Preserved=stable(g1,await businessSnapshot([first]))&&stable(active.rows.find((r:any)=>r.rowId===ids[0]),task.rows.find((r:any)=>r.rowId===ids[0]));
        const noWrites=countsEqual(changedCounts,countsAfter,businessKeys)&&stable(changed,final)&&!final.pn.some((p:any)=>p.number===last)&&(!deletedFactIds.length||await prisma.s1FactVersion.count({where:{subjectType:"PART_NUMBER",subjectRef:{in:deletedFactIds.map(String)}}})===0);
        const extPreserved=kind!=="new"||stable(external.task,await taskSnapshot(external.task.id));
        const checks={planOK,mutationOK,receipts,g1Preserved,noWrites,extPreserved};
        const evidence=label+".json";
        c.writeEvidence(evidence,{kind,setup,prior,countsBefore,approval:a.persisted,plans,marker:marker.payload,active,g1,external,changed,changedCounts,apply:ap.json,task,final,countsAfter,checks});
        outcomes.push({kind,evidence,hash:evHash(evidence),checks});
      }
      // Positive NEW / UNCHANGED / NEW on an independent, unmodified existing target.
      const posSeed=await seedTarget("E1-T07POS"),posRows=c.rows("T07POS",[{g:"G1"},{g:"G2",number:"E1-T07POS"},{g:"G3"}]),posNumbers=posRows.map(r=>r.raw_number),posIds=posRows.map(r=>r.row_id);
      const posInput=c.batch("T07POS",posRows),pos=await authorized(c,posInput,op("T07","POS"));
      const posPlans=pos.persisted.rows.map((r:any)=>parsePlanJson(r.planJson)).sort((x:any,y:any)=>x.ordinal-y.ordinal);
      const posBefore=await c.readback(),posApply=await c.cli(["apply","--file",posInput,"--op",op("T07","POS-A"),"--preview-task",String(pos.pre.json.taskId)]);
      const posTask=await taskSnapshot(posApply.json?.attemptId),posAfter=await c.readback(),posBusiness=await businessSnapshot(posNumbers);
      const positive=posPlans.map((p:any)=>p.payload.rowClass).join(",")==="NEW,UNCHANGED,NEW"&&posApply.json?.status==="COMPLETED"&&posTask.status==="COMPLETED"&&fullRows(posTask,posIds,["APPLIED","UNCHANGED","APPLIED"])&&fullRows(posApply.json,posIds,["APPLIED","UNCHANGED","APPLIED"])&&posTask.rows.find((r:any)=>r.rowId===posIds[1])?.targetId===posSeed.id&&stable(posSeed.business,await businessSnapshot(["E1-T07POS"]))&&posBusiness.pn.length===3&&posBusiness.facts.length===2&&posTask.rows.every((r:any)=>posBusiness.pn.some((p:any)=>p.id===r.targetId&&p.number===posNumbers[posIds.indexOf(r.rowId)])&&posApply.json.rows.some((q:any)=>q.rowId===r.rowId&&q.result===r.result&&q.targetId===r.targetId))&&posBusiness.facts.every((x:any)=>x.active&&x.factType==="PN_IDENTITY"&&posTask.rows.some((r:any)=>r.result==="APPLIED"&&String(r.targetId)===x.subjectRef))&&posBusiness.projections.length===0&&posBefore.PartNumber>=0&&posBefore.s1_fact_version>=0&&posBefore.PartNumberEquipment>=0&&posBefore.s1_public_projection>=0&&posAfter.PartNumber===posBefore.PartNumber+2&&posAfter.s1_fact_version===posBefore.s1_fact_version+2&&posAfter.PartNumberEquipment===posBefore.PartNumberEquipment&&posAfter.s1_public_projection===posBefore.s1_public_projection&&posApply.json.counts?.applied===2&&posApply.json.counts?.unchanged===1&&posApply.json.counts?.rejected===0&&posApply.json.counts?.pending===0&&posApply.json.reconciliation?.total===3&&posApply.json.reconciliation?.applied===2&&posApply.json.reconciliation?.unchanged===1&&posApply.json.reconciliation?.notExecuted===0;
      c.writeEvidence("T07.json",{outcomes,positive:{seed:posSeed,plans:posPlans,approval:pos.persisted,before:posBefore,apply:posApply.json,task:posTask,after:posAfter,business:posBusiness,pass:positive}});
      return [
        ok("T07-1",outcomes.length===4&&outcomes.every(x=>x.checks.planOK&&x.checks.mutationOK&&x.checks.receipts)&&frozenHas("T07","TARGET_VERSION_CHANGED"),"实际外部新增/字段/关系/删除，完整G2拒绝","T07.json"),
        ok("T07-2",outcomes.length===4&&outcomes.every(x=>x.checks.g1Preserved&&x.checks.noWrites&&x.checks.extPreserved)&&frozenHas("T07","APPLIED")&&frozenHas("T07","newTargetPreserved"),"G1及外部提交完整保留，后续无业务写入","T07.json"),
        ok("T07-3",outcomes.length===4&&outcomes.every(x=>x.checks.receipts&&x.checks.noWrites)&&positive&&frozenHas("T07","NOT_EXECUTED"),"G3明确未执行；未变化正例NEW/UNCHANGED/NEW完成","T07.json"),
      ];
    },
  },
  {
    id: "T08", subsets: 4, run: async (c) => {
      const rws=c.rows("T08",[{g:"G1"},{g:"G1"},{g:"G2"}]);
       const fit=await c.evidenceCli(["register","--file",fixture("evidence-EV-FITMENT-v1.json"),"--scope",frozenScope("EV-FITMENT")]);requireCondition(fit.rc===0&&fit.json?.status==="REGISTERED","T08_FITMENT_EVIDENCE_NOT_REGISTERED");
       rws[0].relations=[{relation_type:"FITMENT",model:"M1",qty:1}];rws[0].verification={scope:"SCOPE-SYN-1",fact_types:["PN_IDENTITY","FITMENT"]};rws[0].evidence=[...rws[0].evidence,frozenRef("EV-FITMENT")];
       const f=c.batch("T08",rws);
      const approved=await authorized(c,f,op("T08","BASE"));
      const variations=[
       ["name",(m:any,r:any[])=>{r[0].raw_name="CHANGED-T08-NAME";}],
       ["quantity",(m:any,r:any[])=>{r[0].relations[0].qty=2;}],
        ["row-deletion",(m:any,r:any[])=>{r.splice(1,1);}],
       ["source",(m:any,r:any[])=>{m.source_version="V2.0";}],
       ["group",(m:any,r:any[])=>{r[1].group_id="G2";}],
      ] as [string,(m:any,r:any[])=>void][];
      const before=await c.readback(),mismatches=[];
      for(const [tag,mutate] of variations){
        const variant=deriveInput(f,"T08-"+tag,mutate);
        const res=await c.cli(["apply","--file",variant,"--op",op("T08","MISMATCH-"+tag),"--preview-task",String(approved.pre.json.taskId)]);
        mismatches.push({tag,fileHash:sha256Text(readFileSync(variant,"utf8")),result:res.json,counts:await c.readback(),preview:await taskSnapshot(approved.pre.json.taskId)});
      }
      const badPlan=await authorized(c,f,op("T08","BADPLAN"));
      const priorTamper=await c.readback();
      const tamper=await c.dbUpdate("T08-plan-tamper","UPDATE s1_task_row SET \"planJson\"=jsonb_set(\"planJson\",'{payload,sourceVersion}','\"TAMPERED\"') WHERE \"taskId\"="+badPlan.pre.json.taskId+" AND \"rowId\"='T08-R1';");
      assertMutation(tamper,1);
      const stale=await c.cli(["apply","--file",f,"--op",op("T08","STALE"),"--preview-task",String(badPlan.pre.json.taskId)]);
      const staleCounts=await c.readback();
      const half=await authorized(c,f,op("T08","HALF"));
      const cut=await c.dbUpdate("T08-half-group",'DELETE FROM s1_task_row WHERE "taskId"='+half.pre.json.taskId+' AND "rowId"=\'T08-R2\';');assertMutation(cut,1);
      const halfBefore=await c.readback(),halfResult=await c.cli(["apply","--file",f,"--op",op("T08","HALF-A"),"--preview-task",String(half.pre.json.taskId)]),halfAfter=await c.readback();
      const scopePath=deriveInput(f,"T08-SCOPE",(m,r)=>{m.scope="S1_SYNTHETIC_OTHER"});
      // D-V9-03: frozen INVALID_SCOPE semantics map to the actual parser fatal, not a broad conflict allowlist.
      const scopeFatal="SCOPE_NOT_AUTHORIZED:S1_SYNTHETIC_OTHER";
      const scopeOriginal=readFileSync(f,"utf8").trim().split(/\r?\n/).map(l=>JSON.parse(l));
      const scopeVariant=readFileSync(scopePath,"utf8").trim().split(/\r?\n/).map(l=>JSON.parse(l));
      requireCondition(scopeOriginal[0].scope==="S1_SYNTHETIC"&&stable(scopeVariant,[{...scopeOriginal[0],scope:"S1_SYNTHETIC_OTHER"},...scopeOriginal.slice(1)]),"T08_SCOPE_VARIANT_NOT_SINGLE_AXIS");
      async function scopeSnapshot(){
        const counts=await c.readback(),tables:Record<string,any>={};
        for(const t of PHYSICAL_TABLES){const r=await prisma.$queryRawUnsafe('SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY id),\'[]\'::jsonb) AS rows FROM "'+t+'" t');tables[t]=r[0].rows;requireCondition(Array.isArray(tables[t])&&tables[t].length===counts[t],"T08_SCOPE_READBACK_FAILED:"+t);}
        return {counts,tables,approval:await taskSnapshot(approved.pre.json.taskId)};
      }
      const scopeBeforeProof=await scopeSnapshot(),scopeBefore=scopeBeforeProof.counts;
      requireCondition(scopeBeforeProof.approval.status==="AUTHORIZED"&&stable(scopeBeforeProof.approval,approved.persisted),"T08_SCOPE_APPROVAL_NOT_INTACT");
      const scopeBad=await c.cli(["preview","--file",scopePath,"--op",op("T08","SCOPE")]),scopeAfterProof=await scopeSnapshot(),scopeAfter=scopeAfterProof.counts;
      const scopeApply=await c.cli(["apply","--file",scopePath,"--op",op("T08","SCOPE-A"),"--preview-task",String(approved.pre.json.taskId)]);
      const scopeApplyProof=await scopeSnapshot(),beforePositive=scopeApplyProof.counts;
      const exactScopeDenial=(r:CliOut,action:string)=>r.rc===0&&r.json?.action===action&&r.json?.status==="FAILED"&&r.json?.conflict==="INPUT_INVALID"&&stable(r.json?.fatal,[scopeFatal])&&r.json?.taskId===null&&r.json?.attemptId===null&&r.json?.rootTaskId===null&&r.json?.replayed===false&&Array.isArray(r.json?.rows)&&r.json.rows.length===0;
      const scopeProof=exactScopeDenial(scopeBad,"PREVIEW")&&exactScopeDenial(scopeApply,"APPLY")&&stable(scopeBeforeProof,scopeAfterProof)&&stable(scopeAfterProof,scopeApplyProof);
      const full=await c.cli(["apply","--file",f,"--op",op("T08","FULL"),"--preview-task",String(approved.pre.json.taskId)]);
      const afterPositive=await c.readback(),actual=await businessSnapshot(["N1-T08","N2-T08","N3-T08"]);
      c.writeEvidence("T08.json",{approved,before,mismatches,badPlan,tamper,priorTamper,stale:stale.json,staleCounts,half,cut,halfBefore,halfResult:halfResult.json,halfAfter,scopeBad:scopeBad.json,scopeApply:scopeApply.json,scopeBefore,scopeAfter,beforePositive,scopeDecision:"D-V9-03",scopeFatal,scopeOriginal,scopeVariant,scopeBeforeProof,scopeAfterProof,scopeApplyProof,scopeProof,scopePreviewRc:scopeBad.rc,scopeApplyRc:scopeApply.rc,full:full.json,afterPositive,actual});
      return [
       ok("T08-1",mismatches.length===5&&mismatches.every(m=>m.result?.conflict==="INPUT_MISMATCH"&&countsEqual(before,m.counts)&&stable(m.preview,approved.persisted))&&frozenHas("T08","INPUT_MISMATCH"),"five independently changed valid input variants rejected after approval","T08.json"),
       ok("T08-2",stale.json?.conflict==="PREVIEW_STALE"&&countsEqual(priorTamper,staleCounts)&&halfResult.json?.conflict==="PREVIEW_STALE"&&countsEqual(halfBefore,halfAfter)&&frozenHas("T08","PREVIEW_STALE"),"tampered plan and missing member of a complete group rejected","T08.json"),
       ok("T08-3",scopeProof&&countsEqual(scopeBefore,scopeAfter)&&countsEqual(scopeAfter,beforePositive)&&frozenHas("T08","INVALID_SCOPE"),"D-V9-03 exact INPUT_INVALID / SCOPE_NOT_AUTHORIZED; no writes or approval changes","T08.json"),
       ok("T08-4",full.json?.status==="COMPLETED"&&fullRows(full.json,["T08-R1","T08-R2","T08-R3"],["APPLIED","APPLIED","APPLIED"])&&actual.pn.length===3&&actual.facts.length===4&&actual.pn.reduce((n:number,p:any)=>n+p.equipmentRelations.length,0)===1&&afterPositive.PartNumber===beforePositive.PartNumber+3&&frozenHas("T08","full group AUTHORIZED"),"original whole groups still execute after negatives","T08.json"),
      ];
    },
  },
  {
    id: "T09", subsets: 5, run: async (c) => {
      const doRead = async (label: string, identity: any) => {
        const p = path.join(EVIDENCE, `T09-${label}.json`);
        writeFileSync(p, JSON.stringify(identity, null, 2) + "\n", "utf8");
        return evidCli(["read", "--file", p]);
      };
      const a1 = await doRead("EV-A-v1", ev("EV-A", 1, EV_A_HASH));
      const b1 = await doRead("EV-B-v1", ev("EV-B", 1, EV_B_HASH));
      const a2 = await evidCli(["read","--file",fixture("evidence-EV-A-v2.json")]);
      const ext = await evidCli(["read","--file",fixture("evidence-EV-A-EXT-v1.json")]);
      const unknown = await doRead("unknown", ev("EV-UNKNOWN", 1, EV_A_HASH));
      const wrongHash = await doRead("wrong-hash", ev("EV-A", 1, "0".repeat(64)));
      const badHashFile = path.join(EVIDENCE, "T09-wrong-hash-register.json");
      writeFileSync(badHashFile, JSON.stringify(ev("EV-A", 1, "0".repeat(64)), null, 2) + "\n", "utf8");
      const regBad = await evidCli(["register", "--file", badHashFile, "--scope", frozenScope("EV-A")]);
      // 越界授权范围：注册一个 allowedScopes 不含 SCOPE-SYN-1 的证据，并让真实 APPLY 复核它。
      const deniedRef=frozenRef("EV-SCOPE-DENIED");
      const regDenied=await evidCli(["register","--file",fixture("evidence-EV-SCOPE-DENIED-v1.json"),"--scope",frozenScope("EV-SCOPE-DENIED")]);
      const deniedBatch=c.batch("T09-SCOPE",c.rows("T09D",[{g:"G1",ev:"EV-SCOPE-DENIED",hash:deniedRef.content_sha256}]));
      const dp = await c.cli(["preview", "--file", deniedBatch, "--op", op("T09", "P-SCOPE")]);
      await c.cli(authArgs(dp));
      const deniedApply = await c.cli(["apply", "--file", deniedBatch, "--op", op("T09", "A-SCOPE"), "--preview-task", String(dp.json?.taskId)]);
      const extras:any[]=[];
      // Exact outer codes from the frozen APPLY guard order.
      const expectedReason=(kind:string):string=>{
        if(kind==="locator"||kind==="unknown-with-valid")return "EVIDENCE_CHANGED";
        if(kind==="fact-scope")return "EVIDENCE_SCOPE_DENIED";
        throw Error("T09_UNKNOWN_VARIANT");
      };
      const fullBusiness=async()=>{
        const out:Record<string,unknown>={};
        for(const table of businessKeys){
          const data:any[]=await prisma.$queryRawUnsafe("SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY id),'[]'::jsonb) AS rows FROM \""+table+"\" t");
          requireCondition(data.length===1&&Array.isArray(data[0].rows),"T09_FULL_BUSINESS_READBACK_FAILED:"+table);
          out[table]=data[0].rows;
        }
        return out;
      };
      for(const kind of ["locator","fact-scope","unknown-with-valid"]){
        const label="T09-"+kind,r=c.rows(label,[{g:"G1"}]);
        const unmodified=JSON.parse(JSON.stringify(r[0]));
        if(kind==="locator")r[0].evidence[0]={...r[0].evidence[0],locator:"fixture://UNAPPROVED-LOCATOR"};
        if(kind==="fact-scope")r[0].verification={scope:"SCOPE-SYN-1",fact_types:["PN_IDENTITY","NAME"]};
        if(kind==="unknown-with-valid")r[0].evidence.push(ev("EV-UNKNOWN",1,EV_A_HASH));
        const f=c.batch(label,r),pre=await c.cli(["preview","--file",f,"--op",op("T09","P-"+kind)]);
        const auth=await c.cli(authArgs(pre)),number=r[0].raw_number,before=await businessSnapshot([number]),counts=await c.readback(),fullBefore=await fullBusiness();
        const approved=await taskSnapshot(pre.json?.taskId);
        const plan=approved.rows[0]?.planJson,pay=plan?.payload,dep=pay?.dependencies,pc=approved.contractJson;
        const actualInput=readFileSync(f,"utf8"),inputRows=actualInput.trim().split(/\r?\n/).map(l=>JSON.parse(l));
        const originalRef=frozenRef("EV-A"),state=pay?.evidenceStates?.[0];
        const expected=JSON.parse(JSON.stringify(unmodified));
        if(kind==="locator")expected.evidence[0].locator="fixture://UNAPPROVED-LOCATOR";
        if(kind==="fact-scope")expected.verification={scope:"SCOPE-SYN-1",fact_types:["PN_IDENTITY","NAME"]};
        if(kind==="unknown-with-valid")expected.evidence.push(ev("EV-UNKNOWN",1,EV_A_HASH));
        const singleAxis=stable(expected,r[0])&&inputRows.length===2&&stable(inputRows[1],r[0]);
        const approvedBound=pre.json?.status==="PREVIEWED"&&auth.json?.status==="AUTHORIZED"&&approved.status==="AUTHORIZED"&&approved.rows.length===1&&approved.rows[0].rowId===label+"-R1"&&pc?.planDigest===pre.json.planDigest&&pc?.approvalDigest===auth.json.approvalDigest&&pc?.approval?.previewTaskId===approved.id&&pc?.approval?.planDigest===pc.planDigest&&pc?.planBinding?.inputHash===approved.inputHash&&plan?.sourceRowHash===sha256Text(canonicalize(r[0] as any))&&stable(dep?.source?.evidence,r[0].evidence)&&stable(dep?.source?.verification,r[0].verification)&&plan?.snapshotHash===inv.dependencyHash(Hh,dep);
        const registryBound=state?.active===true&&state.status==="VALID"&&state.evidenceId===originalRef.evidence_id&&state.sourceVersion===originalRef.version&&state.contentSha256===originalRef.content_sha256&&state.locator===originalRef.locator&&stable(pay.evidenceStates,dep.evidence)&&(
          kind==="locator"?r[0].evidence[0].locator!==state.locator:
          kind==="fact-scope"?r[0].evidence[0].locator===state.locator&&!state.scope.factTypes.includes("NAME"):
          pay.evidenceStates.length===2&&pay.evidenceStates[1]===null);
        const ap=await c.cli(["apply","--file",f,"--op",op("T09","A-"+kind),"--preview-task",String(pre.json?.taskId)]),after=await businessSnapshot([number]),afterCounts=await c.readback(),fullAfter=await fullBusiness();
        const persisted=await taskSnapshot(ap.json?.attemptId),consumed=await taskSnapshot(approved.id),reason=expectedReason(kind);
        const receiptBound=ap.json?.status==="FAILED"&&ap.json?.taskId===persisted.id&&ap.json?.attemptId===persisted.id&&persisted.status==="FAILED"&&persisted.contractJson?.previewTaskId===approved.id&&persisted.contractJson?.planDigest===pc.planDigest&&persisted.contractJson?.approvalDigest===pc.approvalDigest&&persisted.inputHash===approved.inputHash&&consumed.status==="CONSUMED"&&stable(consumed.contractJson,pc)&&fullRows(ap.json,[label+"-R1"],["FAILED"])&&fullRows(persisted,[label+"-R1"],["FAILED"])&&ap.json.rows[0].reasonCode===reason&&persisted.rows[0].reasonCode===reason&&ap.json.rows[0].targetId===null&&persisted.rows[0].targetId===null&&stable(persisted.rows[0].planJson,plan);
        const noBusinessWrite=stable(before,after)&&countsEqual(counts,afterCounts,businessKeys)&&stable(fullBefore,fullAfter);
        extras.push({kind,reason,pre:pre.json,auth:auth.json,apply:ap.json,unmodified,input:r[0],inputSha256:sha256Text(actualInput),originalRef,approved,persisted,consumed,before,after,counts,afterCounts,fullBefore,fullAfter,singleAxis,approvedBound,registryBound,receiptBound,noBusinessWrite,pass:singleAxis&&approvedBound&&registryBound&&receiptBound&&noBusinessWrite});
      }
      c.writeEvidence("T09.json", { extras,a1: a1.json, b1: b1.json, a2: a2.json, ext: ext.json, unknown: unknown.json, wrongHash: wrongHash.json, regBad: regBad.json, regDenied: regDenied.json, deniedApply: deniedApply.json, raws: { regBad: regBad.raw } });
      return [
        ok("T09-1", a1.json?.status === "FOUND" && a1.json?.result?.status === "VALID" && frozenHas("T09", "EV-A@1"), "EV-A@1 精确注册且 VALID", "T09.json"),
        ok("T09-2", b1.json?.status === "FOUND" && b1.json?.result?.status === "VALID" && frozenHas("T09", "EV-B@1"), "EV-B@1 精确注册且 VALID", "T09.json"),
        ok("T09-3", a2.json?.status === "NOT_FOUND" && frozenHas("T09", "EV-A@2"), "EV-A@2 未注册 => 不得作为 v1 使用", "T09.json"),
        ok("T09-4", ext.json?.status === "NOT_FOUND" && frozenHas("T09", "EV-A-EXT@1"), "相似 ID 不混同", "T09.json"),
        ok("T09-5", extras.length===3&&extras.every(x=>x.pass)&&unknown.json?.status === "NOT_FOUND" && wrongHash.json?.status==="NOT_FOUND" && /EVIDENCE_IDENTITY_CONFLICT/.test(regBad.raw) && regDenied.json?.status==="REGISTERED" && (deniedApply.json?.rows || []).some((r: any) => r.reasonCode === "EVIDENCE_SCOPE_DENIED") && frozenHas("T09", "unknown") && frozenHas("T09", "wrong-hash") && frozenHas("T09", "scope-denied"), "未知 ID / 错误 hash / 越界范围均为真实拒绝", "T09.json"),
      ];
    },
  },
  {
    id: "T10", subsets: 4, run:async(c)=>{
      // B1 uses original EV-A@1; B2 uses independent approved appendix. Neither is reactivated.
      const appendix=[["EV-T10-BASE",1],["EV-T10-BASE",2],["EV-T10-BASE-EXT",1]] as const;
      const ref=(id:string,v:number)=>JSON.parse(readFileSync(fixture("evidence-"+id+"-v"+v+".json"),"utf8"));
      const idFile=(id:string,v:number)=>fixture("evidence-"+id+"-v"+v+".json");
      const register=async(id:string,v:number)=>{const r=await c.evidenceCli(["register","--file",idFile(id,v),"--scope",fixture("scope-"+id+"-v"+v+".json")]);requireCondition(r.rc===0&&r.json?.status==="REGISTERED","T10_REGISTRATION_FAILED:"+id+"@"+v);return r.json;};
      const regs:any[]=[];for(const [id,v] of appendix)regs.push(await register(id,v));
      for(const id of ["EV-PUBLIC-NAME","EV-PUBLIC-FITMENT"])regs.push(await register(id,1));
      const buildPublic=async(label:string,id:string,v:number)=>{
        const r=c.rows(label,[{g:"G1"}]);r[0].raw_name="SYN "+label;r[0].name_cn=r[0].raw_name;r[0].relations=[{relation_type:"FITMENT",model:"M1"}];
        r[0].verification={scope:"SCOPE-SYN-1",fact_types:["PN_IDENTITY","NAME","FITMENT"]};
        r[0].evidence=[ref(id,v),frozenRef("EV-PUBLIC-NAME"),frozenRef("EV-PUBLIC-FITMENT")];
        const f=c.batch(label,r),a=await authorized(c,f,op("T10",label)),ap=await c.cli(["apply","--file",f,"--op",op("T10",label+"-A"),"--preview-task",String(a.pre.json.taskId)]);
        requireCondition(ap.json?.status==="COMPLETED"&&fullRows(ap.json,[label+"-R1"],["APPLIED"]),"T10_CONTROL_IMPORT_FAILED:"+label);
        const number=r[0].raw_number,tid=Number(ap.json.rows[0].targetId),pub=await c.cli(["publish","--op",op("T10",label+"-PUB"),"--pn",String(tid),"--scenes","pn_search,pn_detail"]),snap=await businessSnapshot([number]);
        const url="/part-number/"+snap.pn[0]?.slug,search=await publicResponse("/api/part-number/search?q="+encodeURIComponent(number)),detail=await publicResponse(url);
        requireCondition(pub.json?.status==="COMPLETED"&&snap.pn.length===1&&snap.facts.length===3&&snap.projections.length===2&&snap.projections.every((p:any)=>p.active)&&search.status===200&&search.json?.items?.some((p:any)=>p.id===tid)&&detail.status===200&&detail.body.includes(r[0].raw_name),"T10_CONTROL_PUBLICATION_FAILED:"+label);
        return {label,number,tid,url,row:r[0],snap,pub:pub.json,search,detail};
      };
      const original=await buildPublic("T10-ORIGINAL","EV-A",1),b2target=await buildPublic("T10-B2-TARGET","EV-T10-BASE",1),v2=await buildPublic("T10-V2-CONTROL","EV-T10-BASE",2),ext=await buildPublic("T10-EXT-CONTROL","EV-T10-BASE-EXT",1),non=await buildPublic("T10-NONDEP","EV-B",1);
      const controls=[v2,ext,non];
      const matchesRef=(e:any,r:any)=>e?.evidence_id===r.evidence_id&&e?.version===r.version&&e?.content_sha256===r.content_sha256;
      const revokeReason=(r:any)=>"EVIDENCE_REVOKED:"+r.evidence_id+"@"+r.version+":"+r.content_sha256;
      const snapshotAttempt=async(opId:string)=>{const row=await prisma.s1Task.findUnique({where:{actor_operationId:{actor:"USER:5001",operationId:opId}}});requireCondition(row?.status==="RUNNING","T10_RUNNING_ATTEMPT_MISSING");return taskSnapshot(row.id);};
      const exactFactRevoked=(before:any,after:any,r:any)=>!!after&&before.active===true&&Array.isArray(before.evidenceRefs)&&before.evidenceRefs.some((e:any)=>matchesRef(e,r))&&after.revokedAt instanceof Date&&Number.isFinite(after.revokedAt.getTime())&&stable(after,{...before,active:false,revokedAt:after.revokedAt,revokedReason:revokeReason(r),publicEligibilityStatus:"NOT_ELIGIBLE"});
      const originalRef=ref("EV-A",1),b2Ref=ref("EV-T10-BASE",1);
      const f=c.batch("T10",c.rows("T10",[{g:"G1"},{g:"G2"},{g:"G3",ev:"EV-B",hash:EV_B_HASH}])),a=await authorized(c,f,op("T10","BASE")),since=Date.now(),ch=await c.cliAsync(["apply","--file",f,"--op",op("T10","A"),"--preview-task",String(a.pre.json.taskId)],{observe:"B1"}),marker=await c.waitMarker("B1",since);
      const nums=["N1-T10","N2-T10","N3-T10"];let mid:any,rev:any,ap:any,revokedOriginal:any,b1ReceiptBefore:any;
      try{
        requireCondition(marker.payload.pid===ch.child.pid&&marker.payload.committed===true&&marker.payload.committedGroup===group("G1")&&marker.payload.nextGroup===group("G2"),"T10_B1_NOT_PROVEN");
        mid=await businessSnapshot(nums);requireCondition(mid.pn.length===1&&mid.pn[0].number===nums[0]&&mid.facts.length===1,"T10_B1_FIRST_COMMIT_NOT_PROVEN");
        b1ReceiptBefore=await snapshotAttempt(op("T10","A"));
        requireCondition(fullRows(b1ReceiptBefore,["T10-R1","T10-R2","T10-R3"],["APPLIED","PENDING_EXECUTION","PENDING_EXECUTION"])&&b1ReceiptBefore.rows[0].targetId===mid.pn[0].id,"T10_B1_RECEIPT_NOT_COMMITTED");
        rev=await c.evidenceCli(["revoke","--file",idFile("EV-A",1),"--reason","T10-B1"]);
        revokedOriginal=await businessSnapshot([original.number]);
        requireCondition(rev.rc===0&&rev.json?.status==="REVOKED"&&rev.json?.affectedFacts===2&&rev.json?.invalidatedProjections===2,"T10_B1_REVOKE_NOT_PROVEN");
      }finally{c.release(marker);ap=await ch.promise;}
      const b1After=await businessSnapshot(nums),b1Attempt=await taskSnapshot(ap.json?.attemptId);
      const b1Receipts=fullRows(b1Attempt,["T10-R1","T10-R2","T10-R3"],["APPLIED","FAILED","NOT_EXECUTED"])&&fullRows(ap.json,["T10-R1","T10-R2","T10-R3"],["APPLIED","FAILED","NOT_EXECUTED"])&&b1Attempt.rows[1].reasonCode==="EVIDENCE_CHANGED"&&b1Attempt.rows[2].reasonCode==="PREVIOUS_CONTRACT_BLOCK"&&stable(b1ReceiptBefore.rows[0],b1Attempt.rows[0]);
      const b1Preserved=stable(mid.pn,b1After.pn)&&b1After.facts.length===1&&exactFactRevoked(mid.facts[0],b1After.facts[0],originalRef)&&b1After.projections.length===0;
      const originalHidden=await publicResponse(original.url),originalSearch=await publicResponse("/api/part-number/search?q="+encodeURIComponent(original.number));
      const invalidated=(before:any,after:any,r:any)=>{
        if(before.pn.length!==1||after.pn.length!==1||!stable(before.pn,after.pn)||before.facts.length!==3||after.facts.length!==3||before.projections.length!==2||after.projections.length!==2)return false;
        const affected=before.facts.filter((f:any)=>f.active&&Array.isArray(f.evidenceRefs)&&f.evidenceRefs.some((e:any)=>matchesRef(e,r)));
        if(affected.length!==1||affected[0].factType!=="PN_IDENTITY")return false;
        const fact=affected[0];
        return before.facts.every((f:any)=>{const n=after.facts.find((v:any)=>v.id===f.id);return f.id===fact.id?exactFactRevoked(f,n,r):!!n&&stable(f,n);})&&before.projections.every((p:any)=>{
          const n=after.projections.find((v:any)=>v.id===p.id);return p.active&&Array.isArray(p.dependenciesJson)&&p.dependenciesJson.some((v:any)=>v.factId===fact.factId&&v.version===fact.version)&&!!n&&n.invalidatedAt instanceof Date&&Number.isFinite(n.invalidatedAt.getTime())&&stable(n,{...p,active:false,invalidatedAt:n.invalidatedAt,invalidatedReason:revokeReason(r)});
        });
      };
      const b1Public=invalidated(original.snap,revokedOriginal,originalRef)&&originalHidden.status===404&&originalSearch.status===200&&Array.isArray(originalSearch.json?.items)&&!originalSearch.json.items.some((x:any)=>x.id===original.tid);
      // Existing valid G1 target is deliberately UNCHANGED: the revoke snapshot may be taken
      // before G1 commit, but G1 does not create a new fact that would change the revoke set.
      const rr=c.rows("T10B2",[{g:"G1",number:b2target.number},{g:"G2"},{g:"G3",ev:"EV-B"}]);
      rr[0]={...b2target.row,row_id:"T10B2-R1",group_id:"G1",source_locator:{page:1,table:"T1",row:"T10B2-R1"}};
      rr[1].evidence=[ref("EV-T10-BASE",1)];
      const bf=c.batch("T10B2",rr),ba=await authorized(c,bf,op("T10","B2-BASE")),plans=ba.persisted.rows.map((r:any)=>parsePlanJson(r.planJson)).sort((x:any,y:any)=>x.ordinal-y.ordinal);
      requireCondition(plans[0].payload.rowClass==="UNCHANGED"&&plans[0].payload.targetIdentity==="PN:"+b2target.tid,"T10_B2_EXISTING_TARGET_NOT_UNCHANGED");
      const bs=Date.now(),bc=await c.cliAsync(["apply","--file",bf,"--op",op("T10","B2-A"),"--preview-task",String(ba.pre.json.taskId)],{observe:"B2,B1"});
      async function b2MarkerOrExit(event:string):Promise<Marker>{
        const outcome=await Promise.race([c.waitMarker(event,bs,10000).then(marker=>({kind:"MARKER" as const,marker})),bc.promise.then(result=>({kind:"EXIT" as const,result}))]);
        if(outcome.kind==="EXIT"){c.writeEvidence("T10-B2-EARLY-APPLY.json",{event,rc:outcome.result.rc,result:outcome.result.json});throw Error("T10_B2_APPLY_EXIT_BEFORE_"+event);}
        return outcome.marker;
      }
      const bm=await b2MarkerOrExit("B2");
      let waiting:any=null,lockEvidence:any[]=[],revokePromise:Promise<CliOut>|null=null,b2rev:any,b2mid:any,b2ap:any,b1m:any,revokeChild:ChildProcess|null=null,b2ReceiptBefore:any,socketWitness:any;
      let revokeStartedAt:string|null=null,revokeCompletedAt:string|null=null,revokeOutcome:CliOut|null=null,b2ReleasedAt:string|null=null,b1ReleasedAt:string|null=null;
      const b2Polls:any[]=[];
      const markerAt=Date.parse(bm.payload.at),deadline=markerAt+2000;
      async function boundedT10<T>(work:()=>Promise<T>,until:number,code:string):Promise<T>{
        const remaining=until-Date.now();requireCondition(remaining>0,code);
        let timer:ReturnType<typeof setTimeout>|undefined;
        try{return await Promise.race([work(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error(code)),remaining)})]);}finally{if(timer!==undefined)clearTimeout(timer);}
      }
      const locks=await import("../../src/lib/s1-locks"),allRefs=rr[0].evidence;
      // First shared lock in the frozen byte-sorted lock order (may be a shared NAME/FITMENT dependency).
      const commonKeys=[...new Set<string>(allRefs.map((e:any)=>locks.evidenceLockKey(e.evidence_id,e.version,e.content_sha256)))].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
      const firstKey=commonKeys[0],namespace=String(locks.LOCK_NAMESPACE>>>0),bucket=String(locks.lockBucket(firstKey)>>>0);
      requireCondition(commonKeys.length===3&&commonKeys.includes(locks.evidenceLockKey(b2Ref.evidence_id,b2Ref.version,b2Ref.content_sha256)),"T10_B2_LOCK_SET_INVALID");
      function childPorts(pid:number){
        const fs=require("node:fs") as typeof import("node:fs"),dir="/proc/"+pid+"/fd";
        const inodes=new Set<string>();for(const fd of fs.readdirSync(dir)){try{const m=/^socket:\[(\d+)\]$/.exec(fs.readlinkSync(dir+"/"+fd));if(m)inodes.add(m[1]);}catch(e:any){if(e?.code!=="ENOENT")throw e;}}
        return fs.readFileSync("/proc/net/tcp","utf8").trim().split("\n").slice(1).map(l=>l.trim().split(/\s+/)).filter(a=>a[3]==="01"&&a[1].startsWith("0100007F:")&&a[2]==="0100007F:"+(55514).toString(16).toUpperCase()&&inodes.has(a[9])).map(a=>({inode:a[9],clientPort:parseInt(a[1].split(":")[1],16)}));
      }
      const evidenceKeys=(refs:any[])=>[...new Set<string>(refs.map(e=>locks.evidenceLockKey(e.evidence_id,e.version,e.content_sha256)))].sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
      const revokeKeys=evidenceKeys([b2Ref,...b2target.snap.facts.flatMap((f:any)=>f.evidenceRefs)]);
      const planKeys=evidenceKeys(plans[0].payload.dependencies.source.evidence);
      requireCondition(stable(revokeKeys,commonKeys)&&stable(planKeys,commonKeys),"T10_B2_LOCK_SCOPE_NOT_BOUND");
      const exactAdvisory=(rows:any[],ports:{inode:string;clientPort:number}[],holderPid:number,namespace:string,bucket:string)=>{
        const common=(r:any)=>r.classid===namespace&&r.objid===bucket&&r.objsubid===2&&r.mode==="ExclusiveLock"&&r.role==="kpy_b_app"&&r.db==="kpy_s1_contract01";
        const holders=rows.filter(r=>common(r)&&r.pid===holderPid&&r.granted===true);
        const waiters=rows.filter(r=>common(r)&&Number.isSafeInteger(r.pid)&&r.pid>0&&r.pid!==holderPid&&r.granted===false&&r.wait_event_type==="Lock"&&r.wait_event==="advisory"&&Array.isArray(r.blockers)&&r.blockers.length===1&&r.blockers[0]===holderPid&&ports.filter(v=>v.clientPort===r.client_port&&/^[0-9]+$/.test(v.inode)).length===1);
        return rows.length===2&&holders.length===1&&waiters.length===1?{holder:holders[0],waiter:waiters[0]}:null;
      };
      const releaseAt=(m:Marker)=>JSON.parse(readFileSync(m.file.replace(/\.json$/,".release"),"utf8")).released_at as string;
      try{
        requireCondition(bm.payload.pid===bc.child.pid&&bm.payload.group===group("G1")&&bm.payload.locksAcquired===true&&bm.payload.rechecked===true&&bm.payload.committed===false&&Number.isSafeInteger(bm.payload.backendPid)&&bm.payload.backendPid>0&&Number.isFinite(markerAt)&&markerAt>=bs-1000&&markerAt<=Date.now()&&Date.now()<deadline,"T10_B2_EVENT_NOT_PROVEN");
        // ADMIN-B avoids contention on the executor's User row; require the actual first common advisory lock.
        revokeStartedAt=new Date().toISOString();
        revokePromise=new Promise<CliOut>((resolve)=>{
          const child=spawn(process.execPath,[...NODE_TS,EVID,"revoke","--file",idFile("EV-T10-BASE",1),"--reason","T10-B2"],{cwd:ROOT,env:businessEnv({KPY_S1_TRUSTED_CONFIG_DIR:trustedDir("ADMIN-B",5002,"admin-b@kpy.synthetic")}),stdio:["ignore","pipe","pipe"]});
          revokeChild=child;
          let o="",e="";child.stdout.on("data",x=>o+=x.toString());child.stderr.on("data",x=>e+=x.toString());
          child.on("error",err=>{revokeCompletedAt=new Date().toISOString();revokeOutcome={rc:-1,json:{status:"FAILED",conflict:"T10_REVOKE_CHILD_ERROR",error:String(err)},raw:""};resolve(revokeOutcome);});
          child.on("close",(rc,signal)=>{if(revokeOutcome)return;revokeCompletedAt=new Date().toISOString();revokeOutcome={rc:rc??-1,json:parseCliJson(o,e),raw:o+e,signal};resolve(revokeOutcome);});
        });
        while(Date.now()<deadline&&!waiting){
          const child=revokeChild as ChildProcess|null;
          requireCondition(!!child&&Number.isSafeInteger(child.pid)&&child.pid!>1&&child.pid!==bc.child.pid&&child.exitCode===null&&child.signalCode===null&&!revokeOutcome&&bc.child.exitCode===null&&bc.child.signalCode===null,"T10_REVOKE_OR_HOLDER_NOT_LIVE");
          const ports=childPorts(child.pid!);
          if(ports.length){
            lockEvidence=await boundedT10<any[]>(()=>prisma.$queryRawUnsafe("SELECT a.pid,a.client_port,a.usename::text AS role,a.datname::text AS db,a.wait_event_type,a.wait_event,pg_blocking_pids(a.pid) AS blockers,l.classid::text AS classid,l.objid::text AS objid,l.objsubid,l.mode,l.granted FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid WHERE a.datname=current_database() AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND l.locktype='advisory' AND l.classid::text=$1 AND l.objid::text=$2 AND l.objsubid=2",namespace,bucket),deadline,"T10_B2_LOCK_QUERY_DEADLINE");
            const at=new Date().toISOString();b2Polls.push({at,ports,rows:lockEvidence});
            const exact=exactAdvisory(lockEvidence,ports,bm.payload.backendPid,namespace,bucket);
            if(exact&&Date.now()<deadline&&!revokeOutcome&&child.exitCode===null&&child.signalCode===null){waiting=exact.waiter;socketWitness={childPid:child.pid,ports,waiter:exact.waiter,holder:exact.holder,firstKey,commonKeys,namespace,bucket,observedAt:at};}
          }else b2Polls.push({at:new Date().toISOString(),ports,rows:[]});
          if(!waiting)await new Promise(r=>setTimeout(r,20));
        }
        requireCondition(!!waiting&&!!socketWitness&&Date.now()<deadline&&!revokeOutcome,"T10_B2_ADVISORY_WAIT_NOT_PROVEN");
        c.writeEvidence("T10-B2-LOCK-OBSERVATION.json",{marker:bm.payload,deadline:new Date(deadline).toISOString(),revokeStartedAt,planKeys,revokeKeys,lockEvidence,socketWitness,polls:b2Polls,observedBeforeRelease:true});
        requireCondition(Date.now()<deadline&&!revokeOutcome,"T10_B2_RELEASE_DEADLINE");
        c.release(bm);b2ReleasedAt=releaseAt(bm);
        requireCondition(Date.parse(b2ReleasedAt)<deadline&&Date.parse(socketWitness.observedAt)<=Date.parse(b2ReleasedAt),"T10_B2_RELEASE_LATE");
        b1m=await b2MarkerOrExit("B1");
        requireCondition(b1m.payload.pid===bc.child.pid&&b1m.payload.committed===true&&b1m.payload.committedGroup===group("G1")&&b1m.payload.nextGroup===group("G2"),"T10_B2_FIRST_COMMIT_NOT_PROVEN");
        const b1Deadline=Date.parse(b1m.payload.at)+10000;
        requireCondition(Number.isFinite(b1Deadline)&&b1Deadline>Date.now(),"T10_B2_B1_BUDGET_EXHAUSTED");
        b2ReceiptBefore=await boundedT10(()=>snapshotAttempt(op("T10","B2-A")),b1Deadline,"T10_B2_RECEIPT_READ_DEADLINE");
        requireCondition(fullRows(b2ReceiptBefore,["T10B2-R1","T10B2-R2","T10B2-R3"],["UNCHANGED","PENDING_EXECUTION","PENDING_EXECUTION"])&&b2ReceiptBefore.rows[0].targetId===b2target.tid,"T10_B2_RECEIPT_NOT_COMMITTED");
        requireCondition(!!revokePromise,"T10_B2_REVOKE_NOT_STARTED");b2rev=await boundedT10(()=>revokePromise!,b1Deadline,"T10_B2_REVOKE_COMMIT_DEADLINE");
        b2mid=await boundedT10(()=>businessSnapshot([b2target.number,"N2-T10B2","N3-T10B2"]),b1Deadline,"T10_B2_MID_READ_DEADLINE");
        const affected=b2target.snap.facts.filter((f:any)=>f.active&&f.evidenceRefs.some((r:any)=>matchesRef(r,b2Ref)));
        requireCondition(affected.length===1&&b2rev.rc===0&&!b2rev.signal&&b2rev.json?.status==="REVOKED"&&b2rev.json?.affectedFacts===1&&b2rev.json?.invalidatedProjections===2&&stable(b2rev.json.detail,[affected[0].factId+"@"+affected[0].version])&&!!revokeCompletedAt&&Date.parse(revokeCompletedAt!)>=Date.parse(b2ReleasedAt)&&b2mid.pn.length===1&&b2mid.pn[0].id===b2target.tid,"T10_B2_REVOKE_NOT_PROVEN");
        c.writeEvidence("T10-B2-COMMIT-ORDER.json",{b2ReleasedAt,b1marker:b1m.payload,revokeStartedAt,revokeCompletedAt,revokeChildPid:socketWitness.childPid,revokeRc:b2rev.rc,revoke:b2rev.json,b2ReceiptBefore,mid:b2mid,proof:"G1 transaction advisory lock held until commit; revoke CLI success before B1 release"});
        requireCondition(Date.now()<b1Deadline,"T10_B2_B1_RELEASE_DEADLINE");
        c.release(b1m);b1ReleasedAt=releaseAt(b1m);
        requireCondition(Date.parse(revokeCompletedAt!)<=Date.parse(b1ReleasedAt)&&Date.parse(b1ReleasedAt)<b1Deadline,"T10_B2_COMMIT_ORDER_NOT_PROVEN");
        b2ap=await boundedT10(()=>bc.promise,Date.now()+10000,"T10_B2_APPLY_EXIT_DEADLINE");
      }catch(e:any){
        c.writeEvidence("T10-B2-LOCK-FAILURE.json",{error:String(e?.message||e),marker:bm.payload,deadline:Number.isFinite(deadline)?new Date(deadline).toISOString():null,revokeStartedAt,revokeCompletedAt,revokeOutcome,b2ReleasedAt,b1ReleasedAt,b1marker:b1m?.payload,waiting,socketWitness,polls:b2Polls,holderExit:bc.child.exitCode,disposition:"FAIL_CLOSED_OUTER_ISOLATION_CLEANUP"});
        throw e;
      }
      const b2Final=await businessSnapshot([b2target.number,"N2-T10B2","N3-T10B2"]),b2Attempt=await taskSnapshot(b2ap.json?.attemptId);
      const b2Receipts=fullRows(b2Attempt,["T10B2-R1","T10B2-R2","T10B2-R3"],["UNCHANGED","FAILED","NOT_EXECUTED"])&&fullRows(b2ap.json,["T10B2-R1","T10B2-R2","T10B2-R3"],["UNCHANGED","FAILED","NOT_EXECUTED"])&&b2Attempt.rows[1].reasonCode==="EVIDENCE_CHANGED"&&b2Attempt.rows[2].reasonCode==="PREVIOUS_CONTRACT_BLOCK"&&stable(b2ReceiptBefore.rows[0],b2Attempt.rows[0]);
      const b2Hidden=await publicResponse(b2target.url),b2Search=await publicResponse("/api/part-number/search?q="+encodeURIComponent(b2target.number)),b2Public=invalidated(b2target.snap,b2Final,b2Ref)&&b2Hidden.status===404&&b2Search.status===200&&Array.isArray(b2Search.json?.items)&&!b2Search.json.items.some((x:any)=>x.id===b2target.tid);
      const unaffected=[];
      for(const x of controls){const after=await businessSnapshot([x.number]),url=await publicResponse(x.url),search=await publicResponse("/api/part-number/search?q="+encodeURIComponent(x.number));unaffected.push({label:x.label,number:x.number,before:x.snap,after,url,search,pass:stable(x.snap,after)&&url.status===200&&url.body.includes(x.row.raw_name)&&search.status===200&&Array.isArray(search.json?.items)&&search.json.items.some((p:any)=>p.id===x.tid)});}
      const states=[];for(const [id,v] of appendix)states.push((await c.evidenceCli(["read","--file",idFile(id,v)])).json);
      const exactStates=states.length===3&&states[0]?.result?.status==="REVOKED"&&states[0]?.result?.factId===regs[0]?.factId&&states[0]?.result?.version===regs[0]?.version+1&&states.slice(1).every((x,i)=>x?.result?.status==="VALID"&&x.result.factId===regs[i+1]?.factId&&x.result.version===regs[i+1]?.version);
      c.writeEvidence("T10.json",{regs,original,b2target,controls,marker:marker.payload,rev:rev.json,apply:ap.json,b1Attempt,b1ReceiptBefore,mid,b1After,b1Receipts,b1Preserved,revokedOriginal,originalHidden,originalSearch,b1Public,b2:{plans,marker:bm.payload,waiting,lockEvidence,socketWitness,b2Polls,b2ReleasedAt,b1ReleasedAt,revokeStartedAt,revokeCompletedAt,b2ReceiptBefore,b2Search,b1marker:b1m.payload,revoke:b2rev.json,mid:b2mid,final:b2Final,attempt:b2Attempt,apply:b2ap.json,receipts:b2Receipts,hidden:b2Hidden,public:b2Public},unaffected,states,exactStates});
      return [
        ok("T10-1",b1Receipts&&b2Receipts&&!!waiting&&frozenHas("T10","EVIDENCE_CHANGED"),"B1 and B2 actual revoke; later group evidence changed","T10.json"),
        ok("T10-2",b1Receipts&&b2Receipts&&frozenHas("T10","NOT_EXECUTED"),"both G3 receipts exist and not executed","T10.json"),
        ok("T10-3",b1Public&&b2Public&&stable(b2mid,b2Final)&&exactStates&&unaffected.length===3&&unaffected.every(x=>x.pass)&&frozenHas("T10","similarIdNotAffected"),"precise revoke, projection invalidation and active controls preserved","T10.json"),
        ok("T10-4",b1Preserved&&b1Receipts&&b2Receipts&&stable(b2mid,b2Final)&&frozenHas("T10","G1"),"committed receipts and historical business data preserved","T10.json")
      ];
    },
  },
  {
    id: "T11", subsets: 4, run:async(c)=>{
      const t10=JSON.parse(readFileSync(path.join(EVIDENCE,"T10.json"),"utf8")),original=t10.original,nums=[original.number,"N1-T10"];
      const old=fixture("evidence-EV-A-v1.json"),alt=fixture("evidence-EV-B-v1.json");
      const prior=await businessSnapshot(nums),oldBefore=await c.evidenceCli(["read","--file",old]);
      const hiddenBefore=await publicResponse(original.url);
      requireCondition(oldBefore.json?.result?.status==="REVOKED"&&hiddenBefore.status===404&&prior.facts.filter((x:any)=>!x.active&&x.factType==="PN_IDENTITY").length===2,"T11_REVOKED_PRECONDITION_NOT_PROVEN");
      const restore=await c.evidenceCli(["restore","--revoked",old,"--alternate",alt,"--scope",frozenScope("EV-B")]);
      const restored=await businessSnapshot(nums),stillHidden=await publicResponse(original.url),readOld=await c.evidenceCli(["read","--file",old]),readAlt=await c.evidenceCli(["read","--file",alt]);
      const oldRows=prior.facts.filter((x:any)=>!x.active&&x.factType==="PN_IDENTITY"),restoredIds=new Set(oldRows.map((x:any)=>x.id));
      const histories=restored.facts.length===prior.facts.length+2&&oldRows.length===2&&prior.facts.filter((x:any)=>!restoredIds.has(x.id)).every((p:any)=>restored.facts.some((f:any)=>stable(f,p)))&&prior.facts.filter((x:any)=>!x.active&&x.factType==="PN_IDENTITY").every((p:any)=>{
        const oldRow=restored.facts.find((f:any)=>f.id===p.id),next=restored.facts.find((f:any)=>f.factId===p.factId&&f.version===p.version+1);
        return !!oldRow&&oldRow.active===false&&stable(oldRow,{...p,supersededByVersion:p.version+1})&&!!next&&next.active===true&&next.publicEligibilityStatus==="NOT_ELIGIBLE"&&stable(next.valueJson,p.valueJson)&&stable(next.dependenciesJson,p.dependenciesJson)&&next.subjectRef===p.subjectRef&&next.factType===p.factType&&next.scope===p.scope&&next.brandId===p.brandId&&Array.isArray(next.evidenceRefs)&&next.evidenceRefs.length===1&&next.evidenceRefs.some((r:any)=>stable(r,frozenRef("EV-B")))&&!next.evidenceRefs.some((r:any)=>r.evidence_id==="EV-A"&&r.version===1);
      });
      const beforeOldRegister=await c.readback();
      const blockedOld=await c.evidenceCli(["register","--file",old,"--scope",frozenScope("EV-A")]);
      const afterOldRegister=await c.readback(),oldAfter=await c.evidenceCli(["read","--file",old]),oldRegisterSnapshot=await businessSnapshot(nums);
      const noReactivate=blockedOld.rc!==0&&blockedOld.json?.conflict==="EVIDENCE_REVOKED"&&stable(readOld.json,oldAfter.json)&&oldAfter.json?.result?.status==="REVOKED"&&countsEqual(beforeOldRegister,afterOldRegister)&&stable(restored,oldRegisterSnapshot);
      const restoredSearch=await publicResponse("/api/part-number/search?q="+encodeURIComponent(original.number));
      const restoreNotPublish=restoredSearch.status===200&&Array.isArray(restoredSearch.json?.items)&&!restoredSearch.json.items.some((p:any)=>p.id===original.tid)&&stillHidden.status===404&&stable(prior.projections,restored.projections)&&restored.projections.every((p:any)=>!p.active)&&stable(prior.pn,restored.pn);
      const pub=await c.cli(["publish","--op",op("T11","REPUBLISH"),"--pn",String(original.tid),"--scenes","pn_search,pn_detail"]);
      const visible=await publicResponse(original.url),search=await publicResponse("/api/part-number/search?q="+encodeURIComponent(original.number)),final=await businessSnapshot(nums);
      const registry=await prisma.s1FactVersion.findMany({where:{subjectType:"S1_EVIDENCE_REGISTRY"},orderBy:{id:"asc"}});
      const projections=await prisma.s1PublicProjection.findMany({orderBy:{id:"asc"}});
      const leak=projections.filter((p:any)=>p.entityType!=="PART_NUMBER"||!Array.isArray(p.dependenciesJson)||p.dependenciesJson.some((d:any)=>registry.some((f:any)=>d.factId===f.factId&&d.version===f.version))||/S1EV:|S1_EVIDENCE_REGISTRY/.test(JSON.stringify(p.fieldsJson)));
      const latest=restored.facts.filter((f:any)=>f.subjectRef===String(original.tid)&&f.active),newProjs=final.projections.filter((x:any)=>x.entityId===original.tid&&x.active);
      const projectionProof=latest.length===3&&newProjs.length===2&&stable(newProjs.map((p:any)=>p.scene).sort(),["pn_detail","pn_search"])&&restored.projections.every((p:any)=>final.projections.some((n:any)=>stable(n,p)))&&newProjs.every((p:any)=>!restored.projections.some((v:any)=>v.id===p.id)&&Array.isArray(p.dependenciesJson)&&p.dependenciesJson.length===latest.length&&latest.every((f:any)=>p.dependenciesJson.filter((d:any)=>d.factId===f.factId&&d.version===f.version).length===1));
      const publicNoRegistry=[visible,search,stillHidden,restoredSearch].every(r=>!/S1EV:|S1_EVIDENCE_REGISTRY/.test(r.body)&&registry.every((f:any)=>!r.body.includes(f.factId)));
      const published=pub.json?.status==="COMPLETED"&&visible.status===200&&visible.body.includes(original.row.raw_name)&&search.status===200&&Array.isArray(search.json?.items)&&search.json.items.some((x:any)=>x.id===original.tid)&&projectionProof;
      c.writeEvidence("T11.json",{prior,hiddenBefore,restore:restore.json,restored,stillHidden,readOld:readOld.json,readAlt:readAlt.json,blockedOld:blockedOld.json,oldAfter:oldAfter.json,beforeOldRegister,afterOldRegister,oldRegisterSnapshot,noReactivate,restoredSearch,projectionProof,publicNoRegistry,histories,restoreNotPublish,pub:pub.json,visible,search,final,published,leak,registry});
      return [
        ok("T11-1",restore.rc===0&&restore.json?.status==="RESTORED"&&restore.json?.affectedFacts===2&&histories&&restoreNotPublish&&published&&frozenHas("T11","alternateAllowed"),"controlled restore and separate reapproval","T11.json"),
        ok("T11-2",histories&&readOld.json?.result?.status==="REVOKED"&&frozenHas("T11","historyPreserved"),"revoked history and successor versions preserved","T11.json"),
        ok("T11-3",readAlt.json?.result?.status==="VALID"&&noReactivate&&restoreNotPublish&&frozenHas("T11","oldEvidenceRejected"),"old evidence not reactivated; restore does not publish","T11.json"),
        ok("T11-4",leak.length===0&&registry.length>0&&registry.every((f:any)=>f.publicEligibilityStatus==="NOT_ELIGIBLE")&&publicNoRegistry&&published&&frozenHas("T11","noRegistryLeak"),"registry never published; actual old URL and search checked","T11.json")
      ];
    },
  },
  {
    id: "T12", subsets: 3, run: async (c) => {
      // A: 同品牌、同号、不同源行；复用已有 FITMENT 证据以实测暂写关系/事实回滚。
      const rws = c.rows("T12", [{ g: "G1" }, { g: "G1" }, { g: "G2" }]);
      rws[1].raw_number = rws[0].raw_number;
      const fit = await c.evidenceCli(["register", "--file", fixture("evidence-EV-FITMENT-v1.json"), "--scope", frozenScope("EV-FITMENT")]);
      requireCondition(fit.rc===0&&fit.json?.status==="REGISTERED","T12_FITMENT_EVIDENCE_NOT_REGISTERED");
      rws[0].relations=[{relation_type:"FITMENT",model:"M1"}];
      rws[0].verification={scope:"SCOPE-SYN-1",fact_types:["PN_IDENTITY","FITMENT"]};
      rws[0].evidence=[...rws[0].evidence,frozenRef("EV-FITMENT")];
      const f=c.batch("T12",rws), numbers=["N1-T12","N3-T12"], ids=["T12-R1","T12-R2","T12-R3"];
      const initial=await businessSnapshot(numbers);
      requireCondition(initial.pn.length===0&&initial.facts.length===0&&initial.projections.length===0,"T12_A_TARGETS_NOT_EMPTY");
      const a=await authorized(c,f,op("T12","BASE"));
      const plans=a.persisted.rows.map((r:any)=>parsePlanJson(r.planJson)).sort((x:any,y:any)=>x.ordinal-y.ordinal);
      const newPlans=plans.length===3&&plans.every((p:any,i:number)=>p.rowId===ids[i]&&p.payload.rowClass==="NEW"&&p.payload.dependencies.target.exists===false);
      c.writeEvidence("T12-A-preview.json",{initial,pre:a.pre.json,auth:a.auth.json,plans,newPlans});
      requireCondition(newPlans,"T12_A_PRECHECK_NOT_ALL_NEW");
      const before=await c.readback(),applyOp=op("T12","A"),since=Date.now();
      const child=await c.cliAsync(["apply","--file",f,"--op",applyOp,"--preview-task",String(a.pre.json.taskId)],{observe:"B3"});
      const marker=await c.waitMarker("B3",since);
      let during:any,duringCounts:any,duringAttempt:any,applied:any;
      try{
        requireCondition(marker.payload.pid===child.child.pid&&marker.payload.group===group("G1")&&marker.payload.firstRow===ids[0]&&marker.payload.businessWritten===true&&marker.payload.receiptTentative===true&&marker.payload.committed===false,"T12_A_TENTATIVE_EVENT_NOT_PROVEN");
        during=await businessSnapshot(numbers);duringCounts=await c.readback();
        duringAttempt=await prisma.s1Task.findUnique({where:{actor_operationId:{actor:"USER:5001",operationId:applyOp}},include:{rows:true}});
      }finally{c.release(marker);applied=await child.promise;}
      const after=await c.readback(),actual=await businessSnapshot(numbers),persisted=await taskSnapshot(applied.json?.attemptId);
      const failed=ids.slice(0,2).every(id=>persisted.rows.filter((r:any)=>r.rowId===id&&r.result==="FAILED"&&r.reasonCode==="GROUP_INTERNAL_CONFLICT"&&r.targetId===null&&r.completedAt).length===1);
      const good=persisted.rows.find((r:any)=>r.rowId===ids[2]);
      const noTentativeCommit=stable(initial,during)&&countsEqual(before,duringCounts,businessKeys)&&duringAttempt?.status==="RUNNING"&&fullRows(duringAttempt,ids,["PENDING_EXECUTION","PENDING_EXECUTION","PENDING_EXECUTION"]);
      const businessDelta=before.PartNumber>=0&&before.PartNumberEquipment>=0&&before.s1_fact_version>=0&&before.s1_public_projection>=0&&after.PartNumber===before.PartNumber+1&&after.PartNumberEquipment===before.PartNumberEquipment&&after.s1_fact_version===before.s1_fact_version+1&&after.s1_public_projection===before.s1_public_projection;
      const successfulGroup=actual.pn.length===1&&actual.pn[0].number===numbers[1]&&actual.pn[0].id===good?.targetId&&actual.pn[0].equipmentRelations.length===0&&actual.facts.length===1&&actual.facts[0].subjectRef===String(good.targetId)&&actual.facts[0].factType==="PN_IDENTITY"&&actual.facts[0].valueJson.row_id===ids[2]&&actual.projections.length===0;
      const aReceipts=applied.json?.status==="PARTIAL"&&persisted.status==="PARTIAL"&&fullRows(persisted,ids,["FAILED","FAILED","APPLIED"])&&fullRows(applied.json,ids,["FAILED","FAILED","APPLIED"])&&applied.json.counts?.total===3&&applied.json.counts?.applied===1&&applied.json.counts?.rejected===2&&applied.json.counts?.notExecuted===0&&applied.json.counts?.pending===0&&applied.json.reconciliation?.total===3&&applied.json.reconciliation?.applied===1&&applied.json.reconciliation?.rejected===2&&applied.json.reconciliation?.notExecuted===0&&persisted.rows.every((r:any)=>applied.json.rows.some((q:any)=>q.rowId===r.rowId&&q.result===r.result&&q.reasonCode===r.reasonCode&&q.targetId===r.targetId));
      c.writeEvidence("T12-A.json",{plans,marker:marker.payload,before,during,duringCounts,duringAttempt,apply:applied.json,after,actual,persisted,checks:{newPlans,noTentativeCommit,failed,businessDelta,successfulGroup,aReceipts}});

      // B: 原批准已持久化，另一独立合法任务提交相同目标，再执行旧批准；不篡改计划。
      const bRows=c.rows("T12B",[{g:"G1"},{g:"G2"}]),bNumbers=["N1-T12B","N2-T12B"],bIds=["T12B-R1","T12B-R2"];
      const bInitial=await businessSnapshot(bNumbers);
      requireCondition(bInitial.pn.length===0,"T12_B_TARGETS_NOT_EMPTY");
      const bFile=c.batch("T12B",bRows),b=await authorized(c,bFile,op("T12","B-BASE"));
      const bPlans=b.persisted.rows.map((r:any)=>parsePlanJson(r.planJson));
      requireCondition(bPlans.length===2&&bPlans.every((p:any)=>p.payload.rowClass==="NEW"&&p.payload.dependencies.target.exists===false),"T12_B_PRECHECK_NOT_NEW");
      const externalFile=c.batch("T12B-EXTERNAL",c.rows("T12BEXT",[{g:"G1",number:bNumbers[0]}]));
      const external=await authorized(c,externalFile,op("T12","B-EXTERNAL"));
      const ext=await c.cli(["apply","--file",externalFile,"--op",op("T12","B-EXTERNAL-A"),"--preview-task",String(external.pre.json.taskId)]);
      const extTask=await taskSnapshot(ext.json?.attemptId),bBefore=await businessSnapshot(bNumbers),bCountsBefore=await c.readback();
      requireCondition(ext.json?.status==="COMPLETED"&&extTask.status==="COMPLETED"&&extTask.id!==b.persisted.id&&fullRows(extTask,["T12BEXT-R1"],["APPLIED"])&&bBefore.pn.length===1&&bBefore.pn[0].id===extTask.rows[0].targetId&&bBefore.pn[0].number===bNumbers[0]&&bBefore.facts.length===1,"T12_B_EXTERNAL_COMMIT_NOT_PROVEN");
      const bApply=await c.cli(["apply","--file",bFile,"--op",op("T12","B-A"),"--preview-task",String(b.pre.json.taskId)]);
      const bTask=await taskSnapshot(bApply.json?.attemptId),bAfter=await businessSnapshot(bNumbers),bCountsAfter=await c.readback();
      const externalBlocked=bApply.json?.status==="FAILED"&&bTask.status==="FAILED"&&fullRows(bTask,bIds,["FAILED","NOT_EXECUTED"])&&fullRows(bApply.json,bIds,["FAILED","NOT_EXECUTED"])&&bTask.rows.every((r:any)=>r.targetId===null&&r.completedAt)&&bTask.rows.find((r:any)=>r.rowId===bIds[0])?.reasonCode==="TARGET_VERSION_CHANGED"&&bTask.rows.find((r:any)=>r.rowId===bIds[1])?.reasonCode==="PREVIOUS_CONTRACT_BLOCK"&&bApply.json.rows.find((r:any)=>r.rowId===bIds[0])?.reasonCode==="TARGET_VERSION_CHANGED"&&bApply.json.rows.find((r:any)=>r.rowId===bIds[1])?.reasonCode==="PREVIOUS_CONTRACT_BLOCK"&&stable(bBefore,bAfter)&&countsEqual(bCountsBefore,bCountsAfter,businessKeys)&&stable(extTask,await taskSnapshot(extTask.id));
      c.writeEvidence("T12.json",{A:{evidence:"T12-A.json",hash:evHash("T12-A.json"),newPlans,noTentativeCommit,failed,businessDelta,successfulGroup,aReceipts},B:{initial:bInitial,plans:bPlans,preview:b.pre.json,auth:b.auth.json,external:ext.json,extTask,bBefore,bCountsBefore,apply:bApply.json,bTask,bAfter,bCountsAfter,externalBlocked}});
      return [
        ok("T12-1",newPlans&&noTentativeCommit&&failed&&businessDelta&&frozenHas("T12","ROLLED_BACK"),"同组真实暂写后冲突：G1件号/事实/关系/暂写回执完整回滚","T12.json"),
        ok("T12-2",successfulGroup&&aReceipts&&externalBlocked&&frozenHas("T12","group2"),"组内冲突继续独立G2；外部目标变化仍阻断后续组","T12.json"),
        ok("T12-3",failed&&businessDelta&&aReceipts&&externalBlocked&&frozenHas("T12","receiptWritten"),"实际失败回执及PARTIAL对账，外部目标和回执完整保留","T12.json"),
      ];
    },
  },
  {
    id: "T13", subsets: 4, run:async(c)=>{
      const f=c.batch("T13",c.rows("T13",[{g:"G1"}])),a=await authorized(c,f,op("T13","BASE")),numbers=["N1-T13"];
      const cmd=["apply","--file",f,"--op",op("T13","A"),"--preview-task",String(a.pre.json.taskId)];
      async function snapshot(){const counts=await c.readback(),tables:Record<string,any>={};for(const t of PHYSICAL_TABLES){const r=await prisma.$queryRawUnsafe('SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY id),\'[]\'::jsonb) AS rows FROM "'+t+'" t');tables[t]=r[0].rows;requireCondition(Array.isArray(tables[t])&&tables[t].length===counts[t],"T13_FULL_TABLE_READBACK_FAILED:"+t);}return {counts,tables};}
      const initial=await businessSnapshot(numbers),first=await c.cli(cmd);
      requireCondition(first.rc===0&&first.json?.status==="COMPLETED"&&fullRows(first.json,["T13-R1"],["APPLIED"]),"T13_FIRST_COMMIT_NOT_PROVEN");
      const persisted=await taskSnapshot(first.json.attemptId),committed=await businessSnapshot(numbers),counts=await c.readback();
      const receipt=(r:any)=>r?.taskId===persisted.id&&r.rootTaskId===persisted.contractJson.rootTaskId&&r.epoch===persisted.contractJson.attemptEpoch&&r.status===persisted.status&&r.planDigest===persisted.contractJson.planDigest&&r.approvalDigest===persisted.contractJson.approvalDigest&&fullRows(r,["T13-R1"],["APPLIED"])&&stable(r.rows,persisted.rows.map((x:any)=>({rowId:x.rowId,result:x.result,reasonCode:x.reasonCode,targetId:x.targetId})));
      async function measured(args:string[]){const before=await snapshot(),r=await c.cli(args),after=await snapshot();return {before,after,result:r.json,rc:r.rc,unchanged:stable(before,after)};}
      const replay=await measured(cmd),status=await measured(["status","--op",op("T13","A")]);
      const other=await authorized(c,f,op("T13","OTHER"));
      requireCondition(other.persisted.id!==a.persisted.id&&other.persisted.contractJson.approvalDigest!==a.persisted.contractJson.approvalDigest&&other.persisted.inputHash===a.persisted.inputHash&&other.persisted.intent===a.persisted.intent,"T13_APPROVAL_VARIANT_NOT_DISTINCT");
      const changed=deriveInput(f,"T13-CHANGED",(m,r)=>{r[0].raw_name="SYN T13 INPUT ONLY";});
      const sourceChanged=deriveInput(f,"T13-SOURCE",(m,r)=>{m.source_id="SRC-T13-OTHER";});
      const intentChanged=deriveInput(f,"T13-INTENT",(m,r)=>{m.intent="APPROVE_PUBLICATION";});
      const doc=(p:string)=>readFileSync(p,"utf8").trim().split(/\r?\n/).map(x=>JSON.parse(x));
      const [om,...or]=doc(f),[im,...ir]=doc(changed),[sm,...sr]=doc(sourceChanged),[tm,...tr]=doc(intentChanged);
      requireCondition(stable({...im,content_sha256:om.content_sha256},om)&&stable(ir,[{...or[0],raw_name:"SYN T13 INPUT ONLY"}])&&stable(sm,{...om,source_id:"SRC-T13-OTHER"})&&stable(sr,or)&&stable(tm,{...om,intent:"APPROVE_PUBLICATION"})&&stable(tr,or),"T13_VARIANTS_NOT_SINGLE_AXIS");
      const variants=[
        {kind:"mode",args:["preview","--file",f,"--op",op("T13","A")],expected:"COMMAND_MISMATCH",rc:1},
        {kind:"input",args:["apply","--file",changed,"--op",op("T13","A"),"--preview-task",String(a.pre.json.taskId)],expected:"COMMAND_MISMATCH",rc:1},
        {kind:"approval",args:["apply","--file",f,"--op",op("T13","A"),"--preview-task",String(other.pre.json.taskId)],expected:"COMMAND_MISMATCH",rc:1},
        {kind:"source",args:["apply","--file",sourceChanged,"--op",op("T13","A"),"--preview-task",String(a.pre.json.taskId)],expected:"COMMAND_MISMATCH",rc:1},
        {kind:"intent-input",args:["apply","--file",intentChanged,"--op",op("T13","A"),"--preview-task",String(a.pre.json.taskId)],expected:"COMMAND_MISMATCH",rc:1}
      ];
      const conflicts:any[]=[];
      for(const v of variants){const witness=await measured(v.args);conflicts.push({...v,...witness,pass:witness.rc===v.rc&&witness.result?.status==="FAILED"&&witness.result?.conflict===v.expected&&witness.result?.replayed!==true&&witness.unchanged});}
      // IMPORT is the only reachable PREVIEW/APPLY intent. Distinguish a raw-manifest intent
      // change (inputHash) from the actual core command intent field via the SAME frozen replayDecision.
      const prior={actorUserId:persisted.contractJson.command.actorUserId,commandHash:persisted.contractJson.commandHash},command=persisted.contractJson.command,changedCommand={...command,intent:"APPROVE_PUBLICATION"};
      let intentReason:string|null=null;try{inv.replayDecision(Hh,prior,changedCommand);}catch(e:any){intentReason=e?.code??null;}
      const intentProof=inv.commandHash(Hh,command)===prior.commandHash&&inv.replayDecision(Hh,prior,command)==="REPLAY"&&inv.commandHash(Hh,changedCommand)!==prior.commandHash&&intentReason==="COMMAND_MISMATCH";
      const invalidIntentPreview=await measured(["preview","--file",intentChanged,"--op",op("T13","INVALID-INTENT")]);
      const intentBoundary=invalidIntentPreview.rc===0&&invalidIntentPreview.result?.conflict==="INVALID_INTENT"&&invalidIntentPreview.unchanged;
      const final=await businessSnapshot(numbers),finalCounts=await c.readback(),noWrite=initial.pn.length===0&&committed.pn.length===1&&committed.facts.length===1&&stable(committed,final)&&countsEqual(counts,finalCounts,businessKeys)&&replay.unchanged&&status.unchanged;
      c.writeEvidence("T13.json",{initial,first:first.json,persisted,committed,counts,replay,status,other,conflicts,command,changedCommand,intentReason,intentProof,invalidIntentPreview,intentBoundary,final,finalCounts,noWrite,limitation:"actual alternate command intent is not exposed by IMPORT-only CLI; pure core identity assertion is separate from real input rejection"});
      return [
        ok("T13-1",replay.rc===0&&replay.result?.replayed===true&&receipt(replay.result)&&replay.unchanged&&frozenHas("T13","replayed"),"same command returns persisted receipt without writes","T13.json"),
        ok("T13-2",noWrite&&frozenHas("T13","noSecondWrite"),"no duplicate business/task/receipt writes","T13.json"),
        ok("T13-3",status.rc===0&&receipt(status.result)&&status.unchanged&&stable(persisted,await taskSnapshot(persisted.id))&&frozenHas("T13","sameTask"),"authorized status matches stored receipt","T13.json"),
        ok("T13-4",conflicts.length===5&&conflicts.every(v=>v.pass)&&intentProof&&intentBoundary&&frozenHas("T13","conflict"),"precise mode/input/approval/source/manifest-intent denial plus independent actual command intent identity proof","T13.json")
      ];
    },
  },
  {
    id: "T14", subsets: 3, run: async(c)=>{
      const label="T14",nums=["N1-T14"],ids=["T14-R1"],operation=op("T14","A");
      const f=c.batch(label,c.rows(label,[{g:"G1"}]));
      const a=await authorized(c,f,op("T14","BASE")),alternate=await authorized(c,f,op("T14","ALT"));
      const args=["apply","--file",f,"--op",operation,"--preview-task",String(a.pre.json.taskId)];
      const initial=await businessSnapshot(nums),before=await c.readback();
      requireCondition(initial.pn.length===0&&initial.facts.length===0&&initial.projections.length===0,"T14_TARGET_NOT_EMPTY");
      const taskByOp=async(o:string)=>prisma.s1Task.findMany({where:{actor:"USER:5001",operationId:o},include:{rows:{orderBy:{rowId:"asc"}}}});
      function sameReplay(r:any,t:any){
        return r?.replayed===true&&r.taskId===t.id&&r.attemptId===t.id&&r.rootTaskId===t.contractJson.rootTaskId&&r.epoch===t.contractJson.attemptEpoch&&r.status===t.status&&r.planDigest===t.contractJson.planDigest&&r.approvalDigest===t.contractJson.approvalDigest&&r.rows.length===t.rows.length&&t.rows.every((x:any)=>r.rows.filter((y:any)=>y.rowId===x.rowId&&y.result===x.result&&y.reasonCode===x.reasonCode&&y.targetId===x.targetId).length===1);
      }
      function oneWrite(b:Record<string,number>,z:Record<string,number>){
        return PHYSICAL_TABLES.every(k=>Number.isSafeInteger(b[k])&&b[k]>=0&&z[k]===b[k]+(["PartNumber","s1_fact_version","s1_task","s1_task_row"].includes(k)?1:0));
      }
      function oneBusiness(b:any,t:any,n:string){
        return b.pn.length===1&&b.pn[0].number===n&&b.pn[0].id===t.rows[0].targetId&&b.pn[0].equipmentRelations.length===0&&b.facts.length===1&&b.facts[0].subjectRef===String(b.pn[0].id)&&b.facts[0].factType==="PN_IDENTITY"&&b.facts[0].version===1&&b.facts[0].active&&b.projections.length===0;
      }
      const sameApproval=(p:any,q:any)=>q.status==="CONSUMED"&&stable(p.contractJson,q.contractJson)&&stable(p.rows,q.rows);
      // B5 proves duplicate submission against a real RUNNING, committed attempt before business writes.
      const b5File=path.join(BARRIER_DIR,"B5.1.json"),b5Release=path.join(BARRIER_DIR,"B5.1.release");
      requireCondition(!existsSync(b5File)&&!existsSync(b5Release),"T14_B5_ALREADY_OCCUPIED");
      const since=Date.now(),first=await c.cliAsync(args,{observe:"B5"});
      let marker:Marker|undefined,running:any,occupied:any,during:any,duringCounts:any,duplicate:any,statusDuring:any,afterDuplicate:any,midApproval:any,midTasks:any,midCounts:any,runReplay=false,applied:any;
      try{
        marker=await c.waitMarker("B5",since);
        requireCondition(marker.payload.pid===first.child.pid&&first.child.exitCode===null&&first.child.signalCode===null&&marker.payload.committed===true,"T14_B5_NOT_LIVE");
        running=await taskSnapshot(marker.payload.attemptId);occupied=await controlOf(marker.payload.rootTaskId);
        during=await businessSnapshot(nums);duringCounts=await c.readback();midApproval=await taskSnapshot(a.pre.json.taskId);
        requireCondition(running.status==="RUNNING"&&running.mode==="APPLY"&&running.operationId===operation&&occupied.activeAttemptId===running.id&&occupied.fenceState==="ACTIVE"&&occupied.epoch===marker.payload.epoch&&occupied.processId===first.child.pid&&occupied.processToken===marker.payload.processToken&&sameApproval(a.persisted,midApproval)&&fullRows(running,ids,["PENDING_EXECUTION"])&&stable(initial,during)&&countsEqual(before,duringCounts,businessKeys),"T14_B5_PERSISTED_STATE_NOT_PROVEN");
        duplicate=await c.cli(args);
        statusDuring=await c.cli(["status","--op",operation]);
        afterDuplicate=await businessSnapshot(nums);midTasks=await taskByOp(operation);midCounts=await c.readback();
        runReplay=duplicate.rc===0&&sameReplay(duplicate.json,running)&&duplicate.json.counts?.pending===1&&duplicate.json.counts?.applied===0&&statusDuring.json?.status==="RUNNING"&&statusDuring.json?.taskId===running.id&&fullRows(statusDuring.json,ids,["PENDING_EXECUTION"])&&midTasks.length===1&&stable(running,midTasks[0])&&stable(occupied,await controlOf(running.id))&&stable(midApproval,await taskSnapshot(a.pre.json.taskId))&&stable(alternate.persisted,await taskSnapshot(alternate.pre.json.taskId))&&stable(during,afterDuplicate)&&countsEqual(duringCounts,midCounts)&&first.child.exitCode===null;
      }finally{
        if(marker){c.release(marker);c.writeEvidence("T14-B5-marker.json",marker.payload);c.writeEvidence("T14-B5-release.json",JSON.parse(readFileSync(b5Release,"utf8")));}
        applied=await first.promise;
        // Only remove this invocation's own handshakes after preserving their complete contents.
        if(marker&&marker.file===b5File&&JSON.parse(readFileSync(b5File,"utf8")).pid===first.child.pid){const fs=require("node:fs");fs.unlinkSync(b5Release);fs.unlinkSync(b5File);}
      }
      const final=await taskSnapshot(applied.json?.attemptId),after=await c.readback(),business=await businessSnapshot(nums),consumed=await taskSnapshot(a.pre.json.taskId);
      const firstOK=applied.rc===0&&applied.json?.status==="COMPLETED"&&applied.json?.replayed===false&&final.id===running.id&&final.status==="COMPLETED"&&fullRows(final,ids,["APPLIED"])&&sameApproval(a.persisted,consumed)&&oneWrite(before,after)&&oneBusiness(business,final,nums[0])&&(await taskByOp(operation)).length===1;
      const replay=await c.cli(args),statusAfter=await c.cli(["status","--op",operation]);
      const replayOK=replay.rc===0&&sameReplay(replay.json,final)&&replay.json.counts?.applied===1&&replay.json.counts?.pending===0&&replay.json.reconciliation?.applied===1&&statusAfter.json?.taskId===final.id&&statusAfter.json?.status==="COMPLETED"&&fullRows(statusAfter.json,ids,["APPLIED"])&&stable(replay.json.rows,applied.json.rows)&&countsEqual(after,await c.readback())&&stable(business,await businessSnapshot(nums))&&stable(final,await taskSnapshot(final.id))&&stable(consumed,await taskSnapshot(a.pre.json.taskId));
      const changed=c.batch("T14-CHANGED",c.rows("T14CHANGED",[{g:"G1"}]));
      const rejected:any[]=[];
      for(const [tag,call,expected] of [
        ["input",["apply","--file",changed,"--op",operation,"--preview-task",String(a.pre.json.taskId)],"COMMAND_MISMATCH"],
        ["preview",["apply","--file",f,"--op",operation,"--preview-task",String(alternate.pre.json.taskId)],"COMMAND_MISMATCH"],
        ["new-operation",["apply","--file",f,"--op",op("T14","NO-WINNER"),"--preview-task",String(a.pre.json.taskId)],"APPROVAL_ALREADY_CONSUMED"]
      ] as [string,string[],string][]){
        const r=await c.cli(call),now=await c.readback(),other=await taskSnapshot(alternate.pre.json.taskId);
        rejected.push({tag,expected,result:r.json,rc:r.rc,counts:now,other,pass:r.json?.conflict===expected&&r.json?.status==="FAILED"&&countsEqual(after,now)&&stable(alternate.persisted,other)&&stable(consumed,await taskSnapshot(a.pre.json.taskId))&&stable(final,await taskSnapshot(final.id))&&stable(business,await businessSnapshot(nums))&&(await taskByOp(op("T14","NO-WINNER"))).length===0});
      }
      c.writeEvidence("T14-B5.json",{approval:a.persisted,alternate:alternate.persisted,initial,before,marker:marker?.payload,running,occupied,during,duringCounts,duplicate:duplicate.json,statusDuring:statusDuring.json,afterDuplicate,midTasks,midCounts,midApproval,runReplay,applied:applied.json,final,after,business,consumed,firstOK,replay:replay.json,statusAfter:statusAfter.json,replayOK,rejected});
      // Independent start barrier: hold the actual preview row using the existing fault role.
      // Both real APPLY sessions must be observed waiting on that lock (possibly through a waiter chain).
      const f2=c.batch("T14RACE",c.rows("T14RACE",[{g:"G1"}])),race=await authorized(c,f2,op("T14","RACE-P")),raceOp=op("T14","RACE-A");
      const ra=["apply","--file",f2,"--op",raceOp,"--preview-task",String(race.pre.json.taskId)],raceNums=["N1-T14RACE"],raceIds=["T14RACE-R1"];
      const raceInitial=await businessSnapshot(raceNums),raceBefore=await c.readback();
      requireCondition(raceInitial.pn.length===0&&raceInitial.facts.length===0&&(await taskByOp(raceOp)).length===0,"T14_RACE_BASELINE_INVALID");
      const fault=newFaultClient();
      let unlock!:()=>void,ready!: (x:any)=>void;
      const gate=new Promise<void>(resolve=>unlock=resolve),readyPromise=new Promise<any>(resolve=>ready=resolve);
      const held=fault.$transaction(async(tx:any)=>{
        const ident=(await tx.$queryRawUnsafe("SELECT current_user AS role,current_database() AS db,pg_backend_pid() AS pid,clock_timestamp() AS ts"))[0];
        requireCondition(ident.role==="kpy_b_fault"&&ident.db==="kpy_s1_contract01"&&Number.isSafeInteger(ident.pid),"T14_FAULT_ROLE_MISMATCH");
        const rows=await tx.$queryRawUnsafe("SELECT id,status FROM s1_task WHERE id=$1 FOR UPDATE",race.pre.json.taskId);
        requireCondition(rows.length===1&&rows[0].status==="AUTHORIZED","T14_LOCKED_PREVIEW_NOT_AUTHORIZED");
        ready({identity:ident,previewId:race.pre.json.taskId,locked:rows[0]});
        await gate;
        return {released:true};
      },{timeout:30000});
      let lockProof:any,waiting:any[]=[],lockRows:any[]=[],started:Awaited<ReturnType<Ctx["cliAsync"]>>[]=[],raceResults:CliOut[]=[],lockBaselineOK=false,released:any;
      try{
        lockProof=await Promise.race([readyPromise,held.then(()=>{throw Error("T14_LOCK_RELEASED_EARLY")})]);
        started.push(await c.cliAsync(ra));started.push(await c.cliAsync(ra));
        const deadline=Date.now()+12000;
        for(let i=0;Date.now()<deadline&&started.every(s=>s.child.exitCode===null&&s.child.signalCode===null);i++){
          lockRows=await c.observeLocks("T14-race-poll-"+i);
          const blockers=new Set<number>([lockProof.identity.pid]);let added=true;
          while(added){added=false;for(const r of lockRows)if(r.wait_event_type==="Lock"&&Array.isArray(r.blockers)&&r.blockers.some((p:number)=>blockers.has(p))&&!blockers.has(r.pid)){blockers.add(r.pid);added=true;}}
          waiting=lockRows.filter(r=>r.pid!==lockProof.identity.pid&&blockers.has(r.pid)&&r.wait_event_type==="Lock"&&/FROM\s+s1_task\s+WHERE\s+id\s*=\s*\$1\s+FOR UPDATE/i.test(r.query));
          if(new Set(waiting.map(r=>r.pid)).size===2)break;
          await new Promise(r=>setTimeout(r,50));
        }
        lockBaselineOK=new Set(waiting.map(r=>r.pid)).size===2&&started.every(s=>s.child.exitCode===null&&s.child.signalCode===null)&&(await taskByOp(raceOp)).length===0&&stable(race.persisted,await taskSnapshot(race.pre.json.taskId))&&stable(raceInitial,await businessSnapshot(raceNums))&&countsEqual(raceBefore,await c.readback());
        c.writeEvidence("T14-race-lock.json",{lockProof,waiting,lockRows,childPids:started.map(s=>s.child.pid),lockBaselineOK});
      }finally{unlock();try{released=await held;}finally{await fault.$disconnect();raceResults=await Promise.all(started.map(s=>s.promise));}}
      requireCondition(lockBaselineOK&&released?.released===true,"T14_TWO_LOCK_WAITERS_NOT_PROVEN");
      const winners=raceResults.filter(r=>r.json?.replayed===false&&r.json?.status==="COMPLETED"),losers=raceResults.filter(r=>r.json?.replayed===true&&["RUNNING","COMPLETED"].includes(r.json?.status));
      const raceTasks=await taskByOp(raceOp);
      requireCondition(raceTasks.length===1,"T14_RACE_NOT_SINGLE_ATTEMPT");
      const rt=raceTasks[0],raceAfter=await c.readback(),raceBusiness=await businessSnapshot(raceNums),raceConsumed=await taskSnapshot(race.pre.json.taskId);
      const raceReplay=await c.cli(ra);
      const oneWinner=winners.length===1&&losers.length===1&&raceResults.every(r=>r.rc===0&&r.json.taskId===rt.id&&r.json.rootTaskId===rt.id&&r.json.attemptId===rt.id&&r.json.conflict===null)&&rt.status==="COMPLETED"&&fullRows(rt,raceIds,["APPLIED"])&&sameApproval(race.persisted,raceConsumed);
      const loser=losers[0]?.json;
      const loserOK=!!loser&&loser.planDigest===rt.contractJson.planDigest&&loser.approvalDigest===rt.contractJson.approvalDigest&&loser.epoch===rt.contractJson.attemptEpoch&&loser.rows.length===1&&loser.rows[0].rowId===raceIds[0]&&(loser.rows[0].result==="PENDING_EXECUTION"?loser.status==="RUNNING"&&loser.rows[0].targetId===null&&loser.counts?.pending===1:loser.rows[0].result==="APPLIED"&&loser.rows[0].targetId===rt.rows[0].targetId&&loser.counts?.applied===1);
      const raceWrite=oneWrite(raceBefore,raceAfter)&&oneBusiness(raceBusiness,rt,raceNums[0])&&sameReplay(raceReplay.json,rt)&&countsEqual(raceAfter,await c.readback())&&stable(raceBusiness,await businessSnapshot(raceNums))&&stable(rt,await taskSnapshot(rt.id))&&stable(raceConsumed,await taskSnapshot(race.pre.json.taskId));
      c.writeEvidence("T14.json",{b5:{evidence:"T14-B5.json",hash:evHash("T14-B5.json"),runReplay,firstOK,replayOK,rejected:rejected.map(r=>({tag:r.tag,pass:r.pass}))},race:{approval:race.persisted,lockEvidence:"T14-race-lock.json",lockHash:evHash("T14-race-lock.json"),lockBaselineOK,released,raceResults:raceResults.map(r=>({rc:r.rc,json:r.json})),task:rt,before:raceBefore,after:raceAfter,business:raceBusiness,consumed:raceConsumed,replay:raceReplay.json,oneWinner,loserOK,raceWrite}});
      return [
        ok("T14-1",runReplay&&firstOK&&lockBaselineOK&&oneWinner&&frozenHas("T14","singleAttempt"),"B5及两个真实锁等待会话仅一个执行尝试","T14.json"),
        ok("T14-2",firstOK&&replayOK&&raceWrite&&rejected.every(r=>r.pass)&&rejected.length===3&&frozenHas("T14","oneWrite"),"首次业务单次提交，重放及不同命令零新增且批准不变","T14.json"),
        ok("T14-3",runReplay&&replayOK&&oneWinner&&loserOK&&raceWrite&&rejected.every(r=>r.pass)&&frozenHas("T14","RUNNING"),"竞争方返回真实RUNNING/终态回执；不同命令明确拒绝","T14.json"),
      ];
    },
  },
  {
    id: "T15", subsets: 3, run: async (c) => {
      const f = c.batch("T15", c.rows("T15", [{ g: "G1" }]));
      const pre = await c.cli(["preview", "--file", f, "--op", op("T15", "P")]);
      await c.cli(authArgs(pre));
      const numbers=["N1-T15"],initial=await businessSnapshot(numbers);
      const since=Date.now(),child=await c.cliAsync(["apply","--file",f,"--op",op("T15","A"),"--preview-task",String(pre.json?.taskId)],{observe:"B4",dropResponse:true});
      const marker=await c.waitMarker("B4",since);let mid:any,lost:any;
      try{
        requireCondition(marker.payload.pid===child.child.pid&&marker.payload.committed===true&&marker.payload.responseDelivered===false,"T15_B4_NOT_PROVEN");
        mid=await businessSnapshot(numbers);
        requireCondition(initial.pn.length===0&&mid.pn.length===1&&mid.facts.length===1,"T15_COMMIT_NOT_PROVEN");
      }finally{c.release(marker);lost=await child.promise;}
      const committed = await c.pnCount("N1-T15");
      const s = await c.cli(["status", "--op", op("T15", "A")]);
      const replay = await c.cli(["apply", "--file", f, "--op", op("T15", "A"), "--preview-task", String(pre.json?.taskId)]);
      const after = await c.pnCount("N1-T15");
      const persisted=await taskSnapshot(marker.payload.attemptId),final=await businessSnapshot(numbers);
      const receiptOK=persisted.status==="COMPLETED"&&s.json?.taskId===persisted.id&&replay.json?.taskId===persisted.id&&fullRows(persisted,["T15-R1"],["APPLIED"])&&fullRows(s.json,["T15-R1"],["APPLIED"])&&fullRows(replay.json,["T15-R1"],["APPLIED"])&&stable(s.json.rows,replay.json.rows);
      c.writeEvidence("T15.json", {lost_rc:lost.rc,responseDiscarded:lost.json===null,marker:marker.payload,initial,mid,final,persisted,receiptOK,committed,status:s.json,replay:replay.json,after});
      return [
        ok("T15-1", lost.rc===0&&lost.json===null&&receiptOK && frozenHas("T15", "persistedReceiptReturned"), "响应丢弃但真实提交，STATUS 返回已持久回执", "T15.json"),
        ok("T15-2", after===committed&&committed===1&&stable(mid,final) && frozenHas("T15", "noNewRow"), "重放不增业务行", "T15.json"),
        ok("T15-3", replay.json?.replayed === true && frozenHas("T15", "persistedReceiptReturned"), "不根据客户端超时创建新任务", "T15.json"),
      ];
    },
  },
  {
    id: "T16", subsets: 4, run: async(c)=>{
      const f=c.batch("T16",c.rows("T16",[{g:"G1"},{g:"G2"},{g:"G3"}]));
      const initial=await authorized(c,f,op("T16","INIT"));
      const since=Date.now(),child=await c.cliAsync(["apply","--file",f,"--op",op("T16","SOURCE"),"--preview-task",String(initial.pre.json.taskId)],{observe:"B1"});
      const marker=await c.waitMarker("B1",since);
      let mutation:any,mid:any;
      try{
        mid=await businessSnapshot(["N1-T16","N2-T16","N3-T16"]);
        requireCondition(mid.pn.length===1&&mid.pn[0].number==="N1-T16"&&marker.payload.committed===true,"T16_FIRST_GROUP_NOT_COMMITTED");
        mutation=await c.dbUpdate("T16-session-version",'UPDATE "User" SET "sessionVersion"="sessionVersion"+1 WHERE id=5001;');assertMutation(mutation,1);
      }finally{c.release(marker)}
      const source=await child.promise;
      requireCondition(source.json?.status==="PARTIAL"&&Number.isSafeInteger(source.json.rootTaskId),"T16_PARTIAL_NOT_ESTABLISHED");
      const original=await taskSnapshot(source.json.attemptId),control=await controlOf(source.json.rootTaskId);
      const priorBusiness=await businessSnapshot(["N1-T16","N2-T16","N3-T16"]);
      const rem=await c.cli(["preview","--file",f,"--op",op("T16","REM-P"),"--remaining-from-root",String(source.json.rootTaskId)]);
      requireCondition(rem.json?.status==="PREVIEWED","T16_REMAINDER_PREVIEW_NOT_CREATED");
      const remTask=await taskSnapshot(rem.json.taskId),binding=remTask.contractJson.planBinding,negativeBefore=await c.readback();
      const noAuth=await c.cli(["apply","--file",f,"--op",op("T16","NOAUTH"),"--preview-task",String(rem.json.taskId)]);
      const oldDigest=await c.cli(["authorize","--preview-task",String(rem.json.taskId),"--digest",initial.pre.json.planDigest]);
      const consumed=await c.cli(["apply","--file",f,"--op",op("T16","CONSUMED"),"--preview-task",String(initial.pre.json.taskId)]);
      const negativeAfter=await c.readback(),remAfter=await taskSnapshot(rem.json.taskId),sourceAfterNeg=await taskSnapshot(source.json.attemptId);
      const unchanged=countsEqual(negativeBefore,negativeAfter)&&stable(remTask,remAfter)&&stable(original,sourceAfterNeg)&&stable(priorBusiness,await businessSnapshot(["N1-T16","N2-T16","N3-T16"]));
      const auth=await c.cli(authArgs(rem)),resumed=await c.cli(["apply","--file",f,"--op",op("T16","REM-A"),"--preview-task",String(rem.json.taskId)]);
      const finalControl=await controlOf(source.json.rootTaskId),finalOld=await taskSnapshot(source.json.attemptId),actual=await businessSnapshot(["N1-T16","N2-T16","N3-T16"]);
      const oldRowStable=stable(original.rows,finalOld.rows)&&original.status===finalOld.status;
      c.writeEvidence("T16.json",{initial,marker:marker.payload,mutation,mid,source:source.json,original,control,rem:rem.json,remTask,noAuth:noAuth.json,oldDigest:oldDigest.json,consumed:consumed.json,negativeBefore,negativeAfter,remAfter,sourceAfterNeg,auth:auth.json,resumed:resumed.json,finalControl,finalOld,actual});
      return [
       ok("T16-1",noAuth.json?.conflict==="APPROVAL_REQUIRED"&&unchanged&&frozenHas("T16","APPROVAL_REQUIRED"),"unapproved remainder denied","T16.json"),
       ok("T16-2",source.json?.status==="PARTIAL"&&fullRows(original,["T16-R1","T16-R2","T16-R3"],["APPLIED","FAILED","NOT_EXECUTED"])&&original.rows.find((r:any)=>r.rowId==="T16-R2").reasonCode==="AUTHORIZATION_REVOKED"&&oldDigest.json?.conflict==="PREVIEW_STALE"&&unchanged&&frozenHas("T16","PREVIEW_STALE"),"actual partial root; old digest refused","T16.json"),
       ok("T16-3",consumed.json?.conflict==="APPROVAL_ALREADY_CONSUMED"&&unchanged&&frozenHas("T16","APPROVAL_ALREADY_CONSUMED"),"consumed original approval denied","T16.json"),
       ok("T16-4",binding.rootTaskId===source.json.rootTaskId&&binding.sourceTaskId===control.headAttemptId&&binding.rootEpoch===control.epoch&&stable(binding.completedGroups,[group("G1")])&&stable(binding.selectedGroups,[group("G2"),group("G3")])&&remTask.rows.length===2&&auth.json?.status==="AUTHORIZED"&&resumed.json?.status==="COMPLETED"&&fullRows(resumed.json,["T16-R2","T16-R3"],["APPLIED","APPLIED"])&&resumed.json.reconciliation?.total===3&&resumed.json.reconciliation?.applied===3&&oldRowStable&&actual.pn.length===3&&actual.facts.length===3&&finalControl?.fenceState==="TERMINATED"&&frozenHas("T16","new preview+approval for remaining"),"new preview, new approval, real remaining execution and cumulative reconciliation","T16.json"),
      ];
    },
  },
  {
    id: "T17", subsets: 6, run: async (c) => {
      const f = c.batch("T17", c.rows("T17", [{ g: "G1" }, { g: "G2" }, { g: "G3" }]));
      // 谱系：G1 成功 / G2 失败 / G3 未执行 -> 恢复 G2 失败 -> 恢复 G3 成功。
      // 每波撤销 EV-A@1 制造确定性失败；下一波前精确复位证据。
      const wave = async (tag: string, root: number | null, observeEvent: "B1" | "B5" | null) => {
        await ensureEvidenceValid();
        const p = await c.cli(["preview", "--file", f, "--op", op("T17", `P-${tag}`), ...(root ? ["--remaining-from-root", String(root)] : [])]);
        const previewTask=await taskSnapshot(p.json?.taskId),a=await c.cli(authArgs(p));
         requireCondition(p.json?.status==="PREVIEWED"&&a.json?.status==="AUTHORIZED","T17_APPROVAL_NOT_PROVEN");
        let ap: CliOut;
        if (observeEvent) {
          const since = Date.now();
          const { promise } = await c.cliAsync(["apply", "--file", f, "--op", op("T17", `A-${tag}`), "--preview-task", String(p.json?.taskId)], { observe: observeEvent });
          const marker = await c.waitMarker(observeEvent, since);
          const rev=await c.dbUpdate("T17-revoke-session-"+tag,'UPDATE "User" SET "sessionVersion"="sessionVersion"+1 WHERE id=5001;');
          if(rev?.rc!==0||rev.rows!==1||!rev.committedAt)throw Error("T17_AUTH_CHANGE_NOT_COMMITTED");
          c.release(marker);ap=await promise;
          c.writeEvidence("T17-wave-"+tag+".json",{marker:marker.payload,mutation:rev});
        } else {
          ap = await c.cli(["apply", "--file", f, "--op", op("T17", `A-${tag}`), "--preview-task", String(p.json?.taskId)]);
        }
        const attempt=await taskSnapshot(ap.json?.attemptId),control=await controlOf(ap.json?.rootTaskId),business=await businessSnapshot(["N1-T17","N2-T17","N3-T17"]);
         return {preview:p.json,previewTask,authorize:a.json,apply:ap.json,attempt,control,business};
      };
      const w1 = await wave("1", null, "B1");            // G1 提交后撤权 -> G2/G3 失败/未执行
      const w2 = await wave("2", w1.apply?.rootTaskId, "B1"); // claim 后撤权 -> G2 再次失败
      const w3 = await wave("3", w1.apply?.rootTaskId, null); // 复位后 G3 成功
      const tasks = await prisma.$queryRawUnsafe(`SELECT id, status FROM s1_task WHERE id IN (${[w1, w2, w3].map((w) => w.apply?.attemptId).filter(Boolean).join(",")}) ORDER BY id`);
      const rows = [...(w1.apply?.rows || []), ...(w2.apply?.rows || []), ...(w3.apply?.rows || [])];
      const successes = rows.filter((r: any) => r.result === "APPLIED" || r.result === "UNCHANGED");
      const ctl = w1.apply?.rootTaskId ? await controlOf(w1.apply?.rootTaskId) : null;
       const final1=await taskSnapshot(w1.attempt.id),final2=await taskSnapshot(w2.attempt.id),final3=await taskSnapshot(w3.attempt.id);
       const b2=w2.previewTask.contractJson.planBinding,b3=w3.previewTask.contractJson.planBinding;
       const bindings=b2.rootTaskId===w1.apply.rootTaskId&&b2.sourceTaskId===w1.control.headAttemptId&&b2.rootEpoch===w1.control.epoch&&stable(b2.completedGroups,[group("G1")])&&stable(b2.selectedGroups,[group("G2"),group("G3")])&&b3.rootTaskId===w1.apply.rootTaskId&&b3.sourceTaskId===w2.control.headAttemptId&&b3.rootEpoch===w2.control.epoch&&stable(b3.completedGroups,[group("G1"),group("G2")])&&stable(b3.selectedGroups,[group("G3")])&&w2.attempt.contractJson.parentAttemptId===w1.attempt.id&&w3.attempt.contractJson.parentAttemptId===w2.attempt.id;
       const receipts=fullRows(w1.attempt,["T17-R1","T17-R2","T17-R3"],["APPLIED","FAILED","NOT_EXECUTED"])&&fullRows(w2.attempt,["T17-R2","T17-R3"],["APPLIED","FAILED"])&&fullRows(w3.attempt,["T17-R3"],["APPLIED"])&&[w1,w2,w3].every(w=>w.apply.counts.total===w.attempt.rows.length&&w.apply.counts.applied===w.attempt.rows.filter((r:any)=>r.result==="APPLIED").length&&w.apply.counts.rejected===w.attempt.rows.filter((r:any)=>r.result==="FAILED").length&&w.apply.counts.notExecuted===w.attempt.rows.filter((r:any)=>r.result==="NOT_EXECUTED").length);
       const preserved=stable(w1.attempt.rows,final1.rows)&&stable(w2.attempt.rows,final2.rows)&&stable(w3.attempt.rows,final3.rows)&&w1.attempt.status===final1.status&&w2.attempt.status===final2.status&&w3.attempt.status===final3.status;
       const actual=w1.business.pn.length===1&&w2.business.pn.length===2&&w3.business.pn.length===3&&w3.business.facts.length===3&&w3.business.projections.length===0;
      c.writeEvidence("T17.json", {w1,w2,w3,tasks,rows,control:ctl,final1,final2,final3,bindings,receipts,preserved,actual});
      return [
        ok("T17-1",bindings&&receipts&&preserved&&actual&&Number.isSafeInteger(w1.apply?.rootTaskId)&&w1.apply.rootTaskId===w2.apply?.rootTaskId&&w1.apply.rootTaskId===w3.apply?.rootTaskId && frozenHas("T17", "lineage"), "同根三次尝试", "T17.json"),
        ok("T17-2",bindings&&receipts&&preserved&&actual&&successes.length === new Set(successes.map((r: any) => r.rowId)).size && frozenHas("T17", "onlyRemaining"), "只处理剩余、无重复组", "T17.json"),
        ok("T17-3",bindings&&receipts&&preserved&&actual&&w1.apply?.reconciliation?.total===3&&w1.apply.reconciliation.applied===1&&w2.apply?.reconciliation?.total===3&&w2.apply.reconciliation.applied===2&&w3.apply?.reconciliation?.total===3&&w3.apply.reconciliation.applied===3&&(tasks as any[]).length===3&&new Set([w1.apply.attemptId,w2.apply.attemptId,w3.apply.attemptId]).size===3 && frozenHas("T17", "rootsReconciled"), "根/尝试总数分别对账", "T17.json"),
        ok("T17-4",bindings&&receipts&&preserved&&actual&&w3.apply?.status === "COMPLETED" && frozenHas("T17", "resume-G3"), "第三次恢复真实执行完成", "T17.json"),
        ok("T17-5",bindings&&receipts&&preserved&&actual&&successes.length===3 && (w1.apply?.rows||[]).some((r:any)=>r.rowId.endsWith("R2")&&r.result==="FAILED") && (w1.apply?.rows||[]).some((r:any)=>r.rowId.endsWith("R3")&&r.result==="NOT_EXECUTED") && (w2.apply?.rows||[]).some((r:any)=>r.rowId.endsWith("R2")&&r.result==="APPLIED") && (w2.apply?.rows||[]).some((r:any)=>r.rowId.endsWith("R3")&&r.result==="FAILED") && (w3.apply?.rows||[]).length===1 && (w3.apply?.rows||[])[0]?.rowId.endsWith("R3") && frozenHas("T17", "G3-unexec"), "G2 失败 + G3 未执行，最终成功组为 G1/G3", "T17.json"),
        ok("T17-6",bindings&&receipts&&preserved&&actual&&(w1.apply?.rows || []).filter((r: any) => r.rowId.includes("R1")).every((r: any) => r.result === "APPLIED") && ctl?.fenceState === "TERMINATED" && frozenHas("T17", "lineage"), "原回执不变、根仅在所有组成功后 TERMINATED", "T17.json"),
      ];
    },
  },
  {
    id:"T18",subsets:3,run:async(c)=>{
      const fs=require("node:fs");
      // Shared observer names are one-shot per process. Preserve previously released
      // handshakes before reusing a slot; never remove a still-live/unreleased marker.
      function freeSlot(event:string,tag:string){
        const file=path.join(BARRIER_DIR,event+".1.json"),rel=file.replace(/\.json$/,".release");
        if(existsSync(file)||existsSync(rel)){
          requireCondition(existsSync(file)&&existsSync(rel),"T18_UNRELEASED_BARRIER:"+event);
          const marker=JSON.parse(readFileSync(file,"utf8")),released=JSON.parse(readFileSync(rel,"utf8"));
          requireCondition(marker.event===event&&released.marker===path.basename(file),"T18_BARRIER_ID_MISMATCH");
          c.writeEvidence(tag+"-prior-"+event+".json",{marker,released});
          fs.unlinkSync(rel);fs.unlinkSync(file);
        }
      }
      function clearOwn(marker:Marker,tag:string){
        const rel=marker.file.replace(/\.json$/,".release");
        requireCondition(existsSync(marker.file)&&existsSync(rel)&&stable(JSON.parse(readFileSync(marker.file,"utf8")),marker.payload),"T18_OWN_BARRIER_MISMATCH");
        c.writeEvidence(tag+"-handshake.json",{marker:marker.payload,released:JSON.parse(readFileSync(rel,"utf8"))});
        fs.unlinkSync(rel);fs.unlinkSync(marker.file);
      }
      async function remainder(f:string,root:number,tag:string,approve=true){
        const pre=await c.cli(["preview","--file",f,"--op",op("T18",tag+"-P"),"--remaining-from-root",String(root)]);
        requireCondition(pre.json?.status==="PREVIEWED"&&Number.isSafeInteger(pre.json.taskId),"T18_REMAINDER_NOT_CREATED:"+tag);
        const auth=approve?await c.cli(authArgs(pre)):null;
        if(approve)requireCondition(auth?.json?.status==="AUTHORIZED","T18_REMAINDER_NOT_APPROVED:"+tag);
        const persisted=await taskSnapshot(pre.json.taskId);
        requireCondition(persisted.status===(approve?"AUTHORIZED":"PREVIEWED")&&persisted.contractJson.planDigest===pre.json.planDigest&&(!approve||persisted.contractJson.approvalDigest===auth?.json?.approvalDigest),"T18_REMAINDER_NOT_PERSISTED");
        return {pre,auth,persisted};
      }
      const taskByOp=(o:string)=>prisma.s1Task.findUnique({where:{actor_operationId:{actor:"USER:5001",operationId:o}},include:{rows:{orderBy:{rowId:"asc"}}}});
      async function lineage(root:number){
        const tasks=await prisma.s1Task.findMany({where:{mode:"APPLY"},include:{rows:{orderBy:{rowId:"asc"}}},orderBy:{id:"asc"}});
        return tasks.filter((t:any)=>t.contractJson?.rootTaskId===root);
      }
      const oldStable=(a:any,b:any)=>a.id===b.id&&a.status===b.status&&stable(a.rows,b.rows)&&stable(a.contractJson,b.contractJson);
      const consumed=(a:any,b:any)=>b.status==="CONSUMED"&&stable(a.rows,b.rows)&&stable(a.contractJson,b.contractJson);
      const remainingMatches=(p:any,root:number,ctl:any,done:string[],todo:string[])=>{
        const b=p.contractJson.planBinding;
        return b.rootTaskId===root&&b.sourceTaskId===ctl.headAttemptId&&b.rootEpoch===ctl.epoch&&stable(b.completedGroups,done.map(group))&&stable(b.remainingGroups,todo.map(group))&&stable(b.selectedGroups,todo.map(group));
      };
      const results:any[]=[];
      for(const variant of ["SAME","DISTINCT"]){
        const tag="T18"+variant,nums=[1,2,3].map(i=>"N"+i+"-"+tag),ids=[1,2,3].map(i=>tag+"-R"+i);
        freeSlot("B1",tag);freeSlot("B5",tag);
        const f=c.batch(tag,c.rows(tag,[{g:"G1"},{g:"G2"},{g:"G3"}])),base=await authorized(c,f,op("T18",variant+"-BASE"));
        const initial=await businessSnapshot(nums);
        requireCondition(initial.pn.length===0&&initial.facts.length===0,"T18_INITIAL_TARGET_NOT_EMPTY");
        const srcChild=await c.cliAsync(["apply","--file",f,"--op",op("T18",variant+"-SRC"),"--preview-task",String(base.pre.json.taskId)],{observe:"B1"});
        let b1:Marker|undefined,source:any,sourceChange:any,g1:any;
        try{
          b1=await c.waitMarker("B1",Date.now()-1000);
          requireCondition(b1.payload.pid===srcChild.child.pid&&b1.payload.committed===true&&b1.payload.committedGroup===group("G1")&&b1.payload.nextGroup===group("G2"),"T18_SOURCE_B1_INVALID");
          g1=await businessSnapshot([nums[0]]);
          requireCondition(g1.pn.length===1&&g1.facts.length===1&&g1.projections.length===0,"T18_G1_NOT_COMMITTED");
          sourceChange=await c.dbUpdate(tag+"-source-session",'UPDATE "User" SET "sessionVersion"="sessionVersion"+1 WHERE id=5001;');assertMutation(sourceChange,1);
        }finally{if(b1)c.release(b1);source=await srcChild.promise;if(b1)clearOwn(b1,tag+"-B1");}
        requireCondition(source.json?.status==="PARTIAL"&&Number.isSafeInteger(source.json.rootTaskId),"T18_PARTIAL_NOT_ESTABLISHED");
        const root=Number(source.json.rootTaskId),original=await taskSnapshot(root),idle=await controlOf(root),originalBusiness=await businessSnapshot(nums);
        requireCondition(original.status==="PARTIAL"&&fullRows(original,ids,["APPLIED","FAILED","NOT_EXECUTED"])&&original.rows[1].reasonCode==="AUTHORIZATION_REVOKED"&&original.rows[2].reasonCode==="PREVIOUS_CONTRACT_BLOCK"&&idle.fenceState==="IDLE"&&idle.activeAttemptId===null&&idle.headAttemptId===root&&stable(g1,originalBusiness),"T18_SOURCE_STATE_NOT_PROVEN");
        const p=await remainder(f,root,variant+"-ONE"),q=variant==="SAME"?p:await remainder(f,root,variant+"-TWO");
        const draft=await remainder(f,root,variant+"-DRAFT",false);
        requireCondition([p,q,draft].every(x=>remainingMatches(x.persisted,root,idle,["G1"],["G2","G3"])),"T18_WRONG_REMAINDER_BINDING");
        const approvals=[p,q],ops=[op("T18",variant+"-A"),op("T18",variant+"-B")];
        const calls=ops.map((o,i)=>["apply","--file",f,"--op",o,"--preview-task",String(approvals[i].pre.json.taskId)]);
        const before=await c.readback(),fault=newFaultClient();
        let unlock!:()=>void,ready!:(x:any)=>void;
        const gate=new Promise<void>(r=>unlock=r),readyPromise=new Promise<any>(r=>ready=r);
        const held=fault.$transaction(async(tx:any)=>{
          const ident=(await tx.$queryRawUnsafe("SELECT current_user AS role,current_database() AS db,pg_backend_pid() AS pid,clock_timestamp() AS ts"))[0];
          requireCondition(ident.role==="kpy_b_fault"&&ident.db==="kpy_s1_contract01"&&Number.isSafeInteger(ident.pid),"T18_FAULT_IDENTITY");
          const locked=await tx.$queryRawUnsafe("SELECT id,status FROM s1_task WHERE id=$1 FOR UPDATE",root);
          requireCondition(locked.length===1&&locked[0].id===root&&locked[0].status==="PARTIAL","T18_ROOT_LOCK_NOT_PROVEN");
          ready({identity:ident,root,locked});await gate;return {released:true};
        },{timeout:30000});
        const started:Awaited<ReturnType<Ctx["cliAsync"]>>[]=[];
        let lockProof:any,waiters:any[]=[],lockRows:any[]=[],lockOK=false,released:any,b5:Marker|undefined,win=-1,loser:any,winResult:any,active:any,activeControl:any,activeCounts:any,activeBusiness:any,busyPreview:any,busyAuth:any,activeOK=false,external:any=null,externalBusiness:any,externalCounts:any;
        try{
          try{
            lockProof=await Promise.race([readyPromise,held.then(()=>{throw Error("T18_LOCK_RELEASED_EARLY")})]);
            for(const call of calls)started.push(await c.cliAsync(call,{observe:"B5"}));
            const deadline=Date.now()+12000;
            for(let i=0;Date.now()<deadline&&started.every(x=>x.child.exitCode===null&&x.child.signalCode===null);i++){
              lockRows=await c.observeLocks(tag+"-lock-"+i);
              const chain=new Set<number>([lockProof.identity.pid]);let added=true;
              while(added){added=false;for(const r of lockRows)if(r.wait_event_type==="Lock"&&Array.isArray(r.blockers)&&r.blockers.some((pid:number)=>chain.has(pid))&&!chain.has(r.pid)){chain.add(r.pid);added=true;}}
              waiters=lockRows.filter(r=>r.pid!==lockProof.identity.pid&&chain.has(r.pid)&&r.wait_event_type==="Lock"&&/FROM\s+s1_task\s+WHERE\s+id\s*=\s*\$1\s+FOR UPDATE/i.test(r.query)&&/"operationId"/.test(r.query));
              if(new Set(waiters.map(r=>r.pid)).size===2)break;
              await new Promise(r=>setTimeout(r,50));
            }
            lockOK=new Set(waiters.map(r=>r.pid)).size===2&&started.every(x=>x.child.exitCode===null&&x.child.signalCode===null)&&!(await taskByOp(ops[0]))&&!(await taskByOp(ops[1]))&&stable(idle,await controlOf(root))&&stable(originalBusiness,await businessSnapshot(nums))&&countsEqual(before,await c.readback());
            c.writeEvidence(tag+"-root-lock.json",{lockProof,waiters,lockRows,childPids:started.map(x=>x.child.pid),lockOK});
          }finally{unlock();try{released=await held;}finally{await fault.$disconnect();}}
          requireCondition(lockOK&&released?.released===true,"T18_TWO_ROOT_WAITERS_NOT_PROVEN");
          b5=await c.waitMarker("B5",Date.now()-1000);
          win=started.findIndex(x=>x.child.pid===b5!.payload.pid);
          requireCondition(win>=0&&b5.payload.rootTaskId===root&&b5.payload.committed===true,"T18_WINNER_MARKER_INVALID");
          const lost=1-win;
          loser=await started[lost].promise;
          active=await taskSnapshot(b5.payload.attemptId);activeControl=await controlOf(root);
          activeCounts=await c.readback();activeBusiness=await businessSnapshot(nums);
          const winApproval=await taskSnapshot(approvals[win].pre.json.taskId),loseApproval=await taskSnapshot(approvals[lost].pre.json.taskId);
          busyPreview=await c.cli(["preview","--file",f,"--op",op("T18",variant+"-BUSY-P"),"--remaining-from-root",String(root)]);
          busyAuth=await c.cli(authArgs(draft.pre));
          const expectedLoser=variant==="SAME"?["APPROVAL_ALREADY_CONSUMED","ROOT_BUSY"]:["ROOT_BUSY"];
          activeOK=loser.rc!==0&&loser.json?.status==="FAILED"&&expectedLoser.includes(loser.json?.conflict)&&!loser.json?.attemptId&&!(await taskByOp(ops[lost]))&&active.status==="RUNNING"&&active.operationId===ops[win]&&active.contractJson.parentAttemptId===idle.headAttemptId&&active.contractJson.attemptEpoch===idle.epoch+1&&activeControl.fenceState==="ACTIVE"&&activeControl.activeAttemptId===active.id&&activeControl.headAttemptId===active.id&&activeControl.epoch===idle.epoch+1&&activeControl.processId===started[win].child.pid&&activeControl.processToken===b5.payload.processToken&&fullRows(active,ids.slice(1),["PENDING_EXECUTION","PENDING_EXECUTION"])&&consumed(approvals[win].persisted,winApproval)&&(variant==="SAME"?stable(winApproval,loseApproval):stable(approvals[lost].persisted,loseApproval))&&busyPreview.json?.conflict==="ROOT_BUSY"&&busyAuth.json?.conflict==="ROOT_BUSY"&&stable(draft.persisted,await taskSnapshot(draft.pre.json.taskId))&&countsEqual(activeCounts,await c.readback())&&countsEqual(before,activeCounts,businessKeys)&&activeCounts.s1_task===before.s1_task+1&&activeCounts.s1_task_row===before.s1_task_row+2&&stable(activeBusiness,originalBusiness)&&stable(activeControl,await controlOf(root))&&oldStable(original,await taskSnapshot(root))&&(await lineage(root)).length===2&&started[win].child.exitCode===null;
          requireCondition(activeOK,"T18_ACTIVE_COMPETITION_NOT_PROVEN:"+variant);
          if(variant==="DISTINCT"){
            // New, independently approved task creates G3 target while winner is paused.
            const ef=c.batch(tag+"EXT",c.rows(tag+"EXT",[{g:"G1",number:nums[2]}])),ea=await authorized(c,ef,op("T18","EXTERNAL"));
            const er=await c.cli(["apply","--file",ef,"--op",op("T18","EXTERNAL-A"),"--preview-task",String(ea.pre.json.taskId)]);
            const et=await taskSnapshot(er.json?.attemptId),eb=await businessSnapshot([nums[2]]);
            requireCondition(er.json?.status==="COMPLETED"&&et.status==="COMPLETED"&&eb.pn.length===1&&eb.pn[0].id===et.rows[0].targetId&&eb.facts.length===1,"T18_EXTERNAL_TARGET_NOT_PROVEN");
            external={approval:ea.persisted,result:er.json,task:et,business:eb};
          }
          externalBusiness=await businessSnapshot(nums);externalCounts=await c.readback();
        }finally{
          // If proof fails after release, still release a real winner before draining children.
          if(!b5&&started.length){try{b5=await c.waitMarker("B5",Date.now()-30000,1500)}catch{}}
          if(b5)c.release(b5);
          const all=await Promise.all(started.map(x=>x.promise));if(win>=0)winResult=all[win];
          if(b5)clearOwn(b5,tag+"-B5");
          c.writeEvidence(tag+"-race-results.json",all.map(x=>({rc:x.rc,json:x.json})));
        }
        requireCondition(win>=0&&activeOK&&winResult?.json?.attemptId===active.id,"T18_WINNER_NOT_PROVEN");
        const done=await taskSnapshot(active.id),ctl=await controlOf(root),after=await c.readback(),business=await businessSnapshot(nums);
        const oldClaim={rootId:root,attemptId:active.id,epoch:activeControl.epoch,processId:activeControl.processId,processToken:activeControl.processToken};
        const winOK=winResult.rc===0&&done.status==="COMPLETED"&&fullRows(done,ids.slice(1),["APPLIED","APPLIED"]);
        const partialOK=done.status==="PARTIAL"&&fullRows(done,ids.slice(1),["APPLIED","FAILED"])&&done.rows[1].reasonCode==="TARGET_VERSION_CHANGED"&&ctl.fenceState==="IDLE";
        const expectedDelta=variant==="SAME"?2:1;
        const writeOK=business.pn.length===3&&business.facts.length===3&&business.projections.length===0&&business.pn.every((pn:any)=>pn.equipmentRelations.length===0&&business.facts.filter((x:any)=>x.subjectRef===String(pn.id)&&x.factType==="PN_IDENTITY"&&x.active).length===1)&&after.PartNumber===externalCounts.PartNumber+expectedDelta&&after.s1_fact_version===externalCounts.s1_fact_version+expectedDelta&&after.PartNumberEquipment===externalCounts.PartNumberEquipment&&after.s1_public_projection===externalCounts.s1_public_projection&&after.s1_task===externalCounts.s1_task&&after.s1_task_row===externalCounts.s1_task_row&&stable(g1,await businessSnapshot([nums[0]]))&&oldStable(original,await taskSnapshot(root))&&!(await taskByOp(ops[1-win]))&&ctl.activeAttemptId===null&&ctl.epoch===idle.epoch+1&&fenceRejected(ctl,oldClaim,"RUNNING");
        let staleOK=true,finalOK=variant==="SAME"&&winOK&&ctl.fenceState==="TERMINATED"&&winResult.json.reconciliation?.applied===3,stale:any=null,fresh:any=null,resume:any=null,finalCtl=ctl,finalBusiness=business;
        if(variant==="DISTINCT"){
          requireCondition(partialOK&&writeOK&&stable(external.business,await businessSnapshot([nums[2]]))&&stable(external.task,await taskSnapshot(external.task.id)),"T18_INTERMEDIATE_PARTIAL_NOT_PROVEN");
          const old=approvals[1-win],oldBefore=await taskSnapshot(old.pre.json.taskId);
          stale=await c.cli(["apply","--file",f,"--op",op("T18","STALE"),"--preview-task",String(old.pre.json.taskId)]);
          staleOK=stale.json?.conflict==="STALE_REMAINDER"&&stale.json?.status==="FAILED"&&stable(old.persisted,oldBefore)&&stable(oldBefore,await taskSnapshot(old.pre.json.taskId))&&countsEqual(after,await c.readback())&&stable(business,await businessSnapshot(nums))&&stable(ctl,await controlOf(root))&&!(await taskByOp(op("T18","STALE")));
          fresh=await remainder(f,root,"FRESH");
          requireCondition(remainingMatches(fresh.persisted,root,ctl,["G1","G2"],["G3"])&&fresh.persisted.rows.length===1&&parsePlanJson(fresh.persisted.rows[0].planJson).payload.rowClass==="UNCHANGED","T18_FRESH_REMAINDER_INVALID");
          const beforeFresh=await c.readback();
          resume=await c.cli(["apply","--file",f,"--op",op("T18","FRESH-A"),"--preview-task",String(fresh.pre.json.taskId)]);
          const rt=await taskSnapshot(resume.json?.attemptId),end=await c.readback();finalCtl=await controlOf(root);finalBusiness=await businessSnapshot(nums);
          finalOK=resume.json?.status==="COMPLETED"&&fullRows(rt,[ids[2]],["UNCHANGED"])&&rt.rows[0].targetId===external.business.pn[0].id&&rt.contractJson.parentAttemptId===done.id&&rt.contractJson.attemptEpoch===ctl.epoch+1&&finalCtl.fenceState==="TERMINATED"&&finalCtl.activeAttemptId===null&&finalCtl.headAttemptId===rt.id&&finalCtl.epoch===ctl.epoch+1&&resume.json.reconciliation?.total===3&&resume.json.reconciliation?.applied===2&&resume.json.reconciliation?.unchanged===1&&countsEqual(beforeFresh,end,businessKeys)&&end.s1_task===beforeFresh.s1_task+1&&end.s1_task_row===beforeFresh.s1_task_row+1&&stable(business,finalBusiness)&&oldStable(done,await taskSnapshot(done.id))&&oldStable(original,await taskSnapshot(root))&&stable(oldBefore,await taskSnapshot(old.pre.json.taskId))&&(await lineage(root)).length===3&&fenceRejected(finalCtl,oldClaim,"RUNNING");
        }else{
          const beforeOld=await c.readback(),old=await taskSnapshot(p.pre.json.taskId);
          stale=await c.cli(["apply","--file",f,"--op",op("T18","SAME-OLD"),"--preview-task",String(p.pre.json.taskId)]);
          staleOK=stale.json?.conflict==="APPROVAL_ALREADY_CONSUMED"&&stable(old,await taskSnapshot(p.pre.json.taskId))&&countsEqual(beforeOld,await c.readback())&&stable(business,await businessSnapshot(nums))&&(await lineage(root)).length===2;
        }
        const evidence=tag+".json",checks={lockOK,activeOK,writeOK,staleOK,finalOK};
        c.writeEvidence(evidence,{variant,source:source.json,sourceChange,original,idle,originalBusiness,approvals:approvals.map(x=>x.persisted),draft:draft.persisted,lockProof,waiters,marker:b5?.payload,active,activeControl,activeBusiness,activeCounts,loser:loser.json,busyPreview:busyPreview.json,busyAuth:busyAuth.json,external,externalBusiness,externalCounts,winResult:winResult.json,done,ctl,after,business,stale:stale?.json,fresh,resume:resume?.json,finalCtl,finalBusiness,checks});
        results.push({variant,evidence,hash:evHash(evidence),checks});
      }
      c.writeEvidence("T18.json",{results});
      return [
        ok("T18-1",results.length===2&&results.every(x=>x.checks.lockOK&&x.checks.activeOK)&&frozenHas("T18","oneWinner"),"同一及独立批准真实根锁竞争，各仅一个ACTIVE赢家","T18.json"),
        ok("T18-2",results.length===2&&results.every(x=>x.checks.activeOK&&x.checks.writeOK)&&frozenHas("T18","ROOT_BUSY"),"败方无执行尝试、无额外写入、不误消费批准","T18.json"),
        ok("T18-3",results.length===2&&results.every(x=>x.checks.staleOK&&x.checks.finalOK)&&frozenHas("T18","stalePreviewRejected"),"旧批准拒绝，当前有效剩余计划正常完成","T18.json"),
      ];
    },
  },
  {
    id: "T19", subsets: 5, run: async(c)=>{
      // First prove recovery rejection on a real LIVE RUNNING attempt, not a preview task.
      const liveFile=c.batch("T19LIVE",c.rows("T19LIVE",[{g:"G1"},{g:"G2"}])),live=await authorized(c,liveFile,op("T19","LIVE"));
      const since=Date.now(),p=await c.cliAsync(["apply","--file",liveFile,"--op",op("T19","LIVE-A"),"--preview-task",String(live.pre.json.taskId)],{observe:"B5"});
      const marker=await c.waitMarker("B5",since);
      let active:any,fake:any,liveBefore:any,liveAfter:any,liveControl:any,liveCounts:any,liveAfterCounts:any,liveDone:any;
      try{
        liveBefore=await taskSnapshot(marker.payload.attemptId);liveControl=await controlOf(marker.payload.rootTaskId);liveCounts=await c.readback();
        requireCondition(liveBefore.status==="RUNNING"&&liveControl.fenceState==="ACTIVE"&&liveControl.activeAttemptId===liveBefore.id&&p.child.exitCode===null&&p.child.signalCode===null&&marker.payload.pid===p.child.pid,"T19_NOT_LIVE");
        active=await c.cli(["recover","--root",String(marker.payload.rootTaskId),"--evidence",path.join(EVIDENCE,"T19-nonexistent.json")]);
        const fakePath=path.join(EVIDENCE,"T19-fake-terminated.json");writeFileSync(fakePath,JSON.stringify({rootId:marker.payload.rootTaskId,attemptId:marker.payload.attemptId,epoch:liveControl.epoch,observer:"CALLER",abnormalExit:true,processId:p.child.pid,processToken:liveControl.processToken})+"\n");
        fake=await c.cli(["recover","--root",String(marker.payload.rootTaskId),"--evidence",fakePath]);
        liveAfter=await taskSnapshot(liveBefore.id);liveAfterCounts=await c.readback();
      }finally{c.release(marker);liveDone=await p.promise;}
      const livePreserved=stable(liveBefore,liveAfter)&&countsEqual(liveCounts,liveAfterCounts)&&liveDone.json?.status==="COMPLETED";
      const f=c.batch("T19",c.rows("T19",[{g:"G1"},{g:"G2"},{g:"G3"}])),approved=await authorized(c,f,op("T19","KILL"));
      const spawned=await c.spawnTask(["apply","--file",f,"--op",op("T19","A"),"--preview-task",String(approved.pre.json.taskId)],"B4");
      requireCondition(!!spawned,"T19_SUPERVISOR_ATTESTATION_MISSING");
      const attempt=(await prisma.s1Task.findUnique({where:{actor_operationId:{actor:"USER:5001",operationId:op("T19","A")}}}));
      requireCondition(!!attempt&&attempt.status==="RUNNING","T19_ABNORMAL_ATTEMPT_NOT_RUNNING_IN_DB");
      const rootId=Number(attempt.contractJson.rootTaskId),control=await controlOf(rootId),before=await taskSnapshot(attempt.id);
      const attestation={path:spawned.attestPath,uid:statSync(spawned.attestPath).uid,body:JSON.parse(readFileSync(spawned.attestPath,"utf8"))};
      const oldClaim={rootId,attemptId:before.id,epoch:control.epoch,processId:control.processId,processToken:control.processToken};
      const binding=JSON.parse(readFileSync(spawned.attestPath.replace(/\.json$/,".db-binding.json"),"utf8"));
      const proofMatches=attestation.uid===0&&attestation.body.observer==="KPY-S1-RUNNER:WAITPID"&&attestation.body.exitCode===-9&&attestation.body.waitStatus==="DIRECT_CHILD_WAIT_-9"&&attestation.body.abnormalExit===true&&attestation.body.selfTaskOnly===true&&attestation.body.barrierVerified===true&&attestation.body.committedGroup===group("G1")&&attestation.body.pidAbsent===true&&attestation.body.rootId===rootId&&attestation.body.attemptId===before.id&&attestation.body.epoch===control.epoch&&attestation.body.pidInner===control.processId&&attestation.body.processToken===control.processToken&&stable(binding.before,binding.after);
      const businessBefore=await businessSnapshot(["N1-T19","N2-T19","N3-T19"]);
      const recovered=await c.cli(["recover","--root",String(rootId),"--evidence",spawned.attestPath]);
      const afterControl=await controlOf(rootId),after=await taskSnapshot(before.id),businessAfter=await businessSnapshot(["N1-T19","N2-T19","N3-T19"]);
      const oldApproval=await c.cli(["apply","--file",f,"--op",op("T19","OLD-EPOCH"),"--preview-task",String(approved.pre.json.taskId)]);
      const proofReplay=await c.cli(["recover","--root",String(rootId),"--evidence",spawned.attestPath]);
      const priorAttempt=await taskSnapshot(before.id),priorRoot=await controlOf(rootId);
      const noWrite=stable(after,priorAttempt)&&stable(afterControl,priorRoot)&&stable(businessBefore,businessAfter)&&stable(businessAfter,await businessSnapshot(["N1-T19","N2-T19","N3-T19"]))&&stable(after,await taskSnapshot(before.id));
      const rem=await c.cli(["preview","--file",f,"--op",op("T19","REM-P"),"--remaining-from-root",String(rootId)]);
      requireCondition(rem.json?.status==="PREVIEWED","T19_REMAINING_PREVIEW_MISSING");
      const remTask=await taskSnapshot(rem.json.taskId),auth=await c.cli(authArgs(rem)),resumed=await c.cli(["apply","--file",f,"--op",op("T19","REM-A"),"--preview-task",String(rem.json.taskId)]);
      const finalControl=await controlOf(rootId),finalOld=await taskSnapshot(before.id),finalBusiness=await businessSnapshot(["N1-T19","N2-T19","N3-T19"]);
      // Separate fault-only stale-epoch experiment. No forged recovery or terminal receipt.
      // The same real APPLY process continues through runGroup after a committed root epoch change.
      const staleFile=c.batch("T19STALE",c.rows("T19STALE",[{g:"G1"},{g:"G2"},{g:"G3"}]));
      const staleAuth=await authorized(c,staleFile,op("T19","STALE")),staleSince=Date.now();
      const stale=await c.cliAsync(["apply","--file",staleFile,"--op",op("T19","STALE-A"),"--preview-task",String(staleAuth.pre.json.taskId)],{observe:"B1"});
      const staleMarker=await c.waitMarker("B1",staleSince);
      let staleBefore:any,staleControl:any,staleFault:any,staleMutated:any,staleBusinessBefore:any,staleResult:any,staleBeforeCounts:any,staleClaim:any,claimRejected=false;
      try{
        requireCondition(staleMarker.payload.pid===stale.child.pid&&staleMarker.payload.committed===true&&staleMarker.payload.committedGroup===group("G1")&&staleMarker.payload.nextGroup===group("G2")&&stale.child.exitCode===null&&stale.child.signalCode===null,"T19_STALE_REAL_PROCESS_NOT_PROVEN");
        const t=await prisma.s1Task.findUnique({where:{actor_operationId:{actor:"USER:5001",operationId:op("T19","STALE-A")}}});
        requireCondition(!!t&&t.status==="RUNNING"&&Number.isSafeInteger(t.id)&&t.id>0&&t.contractJson?.rootTaskId===t.id,"T19_STALE_SYNTHETIC_ROOT_NOT_PROVEN");
        staleBefore=await taskSnapshot(t.id);staleControl=await controlOf(t.id);staleBusinessBefore=await businessSnapshot(["N1-T19STALE","N2-T19STALE","N3-T19STALE"]);staleBeforeCounts=await c.readback();
        requireCondition(staleControl.activeAttemptId===t.id&&staleControl.headAttemptId===t.id&&staleControl.processId===stale.child.pid&&staleControl.fenceState==="ACTIVE"&&Number.isSafeInteger(staleControl.epoch)&&staleControl.epoch===0&&fullRows(staleBefore,["T19STALE-R1","T19STALE-R2","T19STALE-R3"],["APPLIED","PENDING_EXECUTION","PENDING_EXECUTION"])&&staleBusinessBefore.pn.length===1&&staleBusinessBefore.facts.length===1,"T19_STALE_PRECONDITION_FAILED");
        requireCondition(t.id!==rootId&&t.contractJson.attemptEpoch===staleControl.epoch&&typeof staleControl.processToken==="string"&&staleControl.processToken.length>0,"T19_STALE_INDEPENDENCE_NOT_PROVEN");
        staleClaim={rootId:t.id,attemptId:t.id,epoch:t.contractJson.attemptEpoch,processId:stale.child.pid,processToken:staleControl.processToken};
        inv.assertFence(staleControl,staleClaim,"RUNNING");
        const sql='UPDATE s1_task SET "controlJson"=jsonb_set("controlJson"::jsonb,\'{epoch}\',to_jsonb('+String(staleControl.epoch+1)+'::int),false) WHERE id='+String(t.id)+' AND "operationId"=\''+op("T19","STALE-A")+'\' AND status=\'RUNNING\' AND ("controlJson"->>\'epoch\')::int='+String(staleControl.epoch)+' AND ("controlJson"->>\'activeAttemptId\')::int='+String(t.id);
        staleFault=await c.dbUpdate("T19STALE-epoch",sql);assertMutation(staleFault,1);
        staleMutated=await taskSnapshot(t.id);
        requireCondition(stable(staleMutated,{...staleBefore,controlJson:{...staleBefore.controlJson,epoch:staleControl.epoch+1}}),"T19_STALE_FAULT_CHANGED_OTHER_FIELDS");
        claimRejected=fenceRejected(staleMutated.controlJson,staleClaim,"RUNNING");
        requireCondition(claimRejected,"T19_STALE_CORE_FENCE_DID_NOT_REJECT");
      }finally{c.release(staleMarker);staleResult=await stale.promise;}
      const staleAfter=await taskSnapshot(staleBefore.id),staleBusinessAfter=await businessSnapshot(["N1-T19STALE","N2-T19STALE","N3-T19STALE"]),staleAfterCounts=await c.readback();
      const staleWriteDenied=claimRejected&&staleResult.rc===0&&staleResult.json?.status==="BLOCKED"&&staleResult.json?.conflict==="UNKNOWN_COMMIT"&&staleResult.json?.attemptId===staleBefore.id&&staleResult.json?.epoch===staleControl.epoch&&stable(staleMutated,staleAfter)&&stable(staleBusinessBefore,staleBusinessAfter)&&countsEqual(staleBeforeCounts,staleAfterCounts)&&fullRows(staleAfter,["T19STALE-R1","T19STALE-R2","T19STALE-R3"],["APPLIED","PENDING_EXECUTION","PENDING_EXECUTION"]);
      c.writeEvidence("T19STALE.json",{purpose:"separate synthetic stale epoch fault; never a forged recovery; intentionally leaves isolated faulted root for cleanup",marker:staleMarker.payload,staleClaim,claimRejected,outerExpected:"UNKNOWN_COMMIT",limitation:"runGroup and probeGroupCommitted both check the frozen claim; outer result does not expose the original caught error. Combined actual fail-closed result, exact epoch-only mutation, pure core guard and zero-write evidence; not direct internal error telemetry.",before:staleBefore,control:staleControl,fault:staleFault,mutated:staleMutated,result:staleResult.json,after:staleAfter,businessBefore:staleBusinessBefore,businessAfter:staleBusinessAfter,beforeCounts:staleBeforeCounts,afterCounts:staleAfterCounts,staleWriteDenied});
      c.writeEvidence("T19.json",{live:{marker:marker.payload,before:liveBefore,after:liveAfter,control:liveControl,counts:liveCounts,afterCounts:liveAfterCounts,active:active.json,fake:fake.json,completed:liveDone.json},spawned,attestation,binding,control,before,recovered:recovered.json,afterControl,after,businessBefore,businessAfter,oldApproval:oldApproval.json,proofReplay:proofReplay.json,priorAttempt,priorRoot,staleWriteDenied,staleWitnessSha256:evHash("T19STALE.json"),rem:rem.json,remTask,auth:auth.json,resumed:resumed.json,finalControl,finalOld,finalBusiness});
      return [
       ok("T19-1",active.json?.status==="BLOCKED"&&active.json?.conflict==="TERMINATION_EVIDENCE_UNTRUSTED"&&livePreserved&&frozenHas("T19","activeSourceRejected"),"live RUNNING source cannot be recovered without proof","T19.json"),
       ok("T19-2",fake.json?.status==="BLOCKED"&&fake.json?.conflict==="TERMINATION_EVIDENCE_UNTRUSTED"&&livePreserved&&frozenHas("T19","activeSourceRejected"),"caller-supplied proof cannot revoke live authority","T19.json"),
       ok("T19-3",proofMatches&&recovered.json?.status==="RECOVERED"&&afterControl.epoch===control.epoch+1&&after.status==="PARTIAL"&&afterControl.fenceState==="IDLE"&&afterControl.activeAttemptId===null&&frozenHas("T19","recoverEpochIncremented"),"real supervisor death proof and epoch advance","T19.json"),
       ok("T19-4",fullRows(before,["T19-R1","T19-R2","T19-R3"],["APPLIED","PENDING_EXECUTION","PENDING_EXECUTION"])&&fullRows(after,["T19-R1","T19-R2","T19-R3"],["APPLIED","NOT_EXECUTED","NOT_EXECUTED"])&&stable(before.rows[0],after.rows[0])&&after.rows.slice(1).every((r:any)=>r.reasonCode==="INTERRUPTED"&&r.targetId===null)&&oldApproval.json?.conflict==="APPROVAL_ALREADY_CONSUMED"&&proofReplay.json?.conflict==="ROOT_NOT_RECOVERABLE"&&fenceRejected(afterControl,oldClaim,"RUNNING")&&noWrite&&staleWriteDenied&&frozenHas("T19","committedPreserved")&&frozenHas("T19","oldEpochCannotWrite"),"real persisted old fence denied, proof/approval replay rejected, committed row unchanged","T19.json"),
       ok("T19-5",remTask.contractJson.planBinding.rootEpoch===afterControl.epoch&&stable(remTask.contractJson.planBinding.selectedGroups,[group("G2"),group("G3")])&&auth.json?.status==="AUTHORIZED"&&resumed.json?.status==="COMPLETED"&&fullRows(resumed.json,["T19-R2","T19-R3"],["APPLIED","APPLIED"])&&resumed.json.reconciliation?.applied===3&&finalControl.fenceState==="TERMINATED"&&stable(after.rows,finalOld.rows)&&finalOld.status===after.status&&finalBusiness.pn.length===3&&finalBusiness.facts.length===3,"new authorization actually completes remaining groups after recovery","T19.json"),
      ];
    },
  },
  {
    id:"T20",subsets:3,run:async(c)=>{
      const f1=c.batch("T20-A",c.rows("T20-SHARED",[{g:"G1",number:"N1-T20A"}]));
      const f2=c.batch("T20-B",c.rows("T20-SHARED",[{g:"G1",number:"N1-T20B"}]));
      const runs:any[]=[];
      for(const [tag,f] of [["A",f1],["B",f2]]){
        const a=await authorized(c,f,op("T20",tag));
        const ap=await c.cli(["apply","--file",f,"--op",op("T20","A-"+tag),"--preview-task",String(a.pre.json.taskId)]);
        runs.push({a,ap:ap.json});
      }
      const first=await businessSnapshot(["N1-T20A","N1-T20B"]);
      const unique=first.pn.length===2&&first.facts.length===2&&new Set(first.facts.map((r:any)=>r.factId)).size===2&&new Set(first.facts.map((r:any)=>r.dependenciesJson.declarationKey)).size===2&&first.facts.every((r:any)=>r.version===1&&r.active&&r.valueJson.row_id==="T20-SHARED-R1");
      const legacy=await c.dbUpdate("T20-legacy-task","INSERT INTO s1_task(\"operationId\",actor,scope,intent,mode,\"inputHash\",\"policyVersion\",status,\"createdAt\") VALUES ('S1OP-LEGACY-T20','USER:5001','S1_SYNTHETIC','IMPORT','APPLY','LEGACY','S1-01-POLICY-1.0','COMPLETED',now());");assertMutation(legacy,1);
      const old=await prisma.s1Task.findUnique({where:{actor_operationId:{actor:"USER:5001",operationId:"S1OP-LEGACY-T20"}}});
      requireCondition(!!old&&old.contractJson===null&&old.controlJson===null,"T20_LEGACY_FIXTURE_INVALID");
      const oldSnapshot=await taskSnapshot(old.id);
      const status=await c.cli(["status","--op","S1OP-LEGACY-T20"]);
      const oldPreview=await c.cli(["preview","--file",f1,"--op","S1OP-LEGACY-T20"]);
      const oldRemaining=await c.cli(["preview","--file",f1,"--op",op("T20","LEGACY-REM"),"--remaining-from-root",String(old.id)]);
      const oldApply=await c.cli(["apply","--file",f1,"--op","S1OP-LEGACY-T20","--preview-task",String(runs[0].a.pre.json.taskId)]);
      const legacyAfter=await taskSnapshot(old.id);
      const changed=deriveInput(f1,"T20-SAME-IDENTITY-CHANGED",(m,r)=>{r[0].raw_number="N9-T20-CONFLICT";r[0].raw_name="CHANGED-T20";});
      const conflictBefore=await businessSnapshot(["N1-T20A","N1-T20B","N9-T20-CONFLICT"]),cCounts=await c.readback();
      const pending=await authorized(c,changed,op("T20","CONFLICT"));
      const conflict=await c.cli(["apply","--file",changed,"--op",op("T20","CONFLICT-A"),"--preview-task",String(pending.pre.json.taskId)]);
      const conflictAfter=await businessSnapshot(["N1-T20A","N1-T20B","N9-T20-CONFLICT"]),afterCounts=await c.readback();
      c.writeEvidence("T20.json",{runs,first,legacy,oldSnapshot,status:status.json,oldPreview:oldPreview.json,oldRemaining:oldRemaining.json,oldApply:oldApply.json,legacyAfter,pending,conflict:conflict.json,conflictBefore,conflictAfter,cCounts,afterCounts});
      return [
       ok("T20-1",runs.length===2&&runs.every(r=>r.ap?.status==="COMPLETED"&&fullRows(r.ap,["T20-SHARED-R1"],["APPLIED"]))&&unique&&frozenHas("T20","noFactIdCollision"),"two actual successful source declarations share rowId but not fact identity","T20.json"),
       ok("T20-2",status.json?.status==="LEGACY_READ_ONLY"&&oldPreview.json?.conflict==="LEGACY_TASK_READ_ONLY"&&oldRemaining.json?.conflict==="LEGACY_TASK_READ_ONLY"&&oldApply.json?.conflict==="LEGACY_TASK_READ_ONLY"&&stable(oldSnapshot,legacyAfter)&&frozenHas("T20","legacyReadOnly"),"legacy status readable, write and resume denied","T20.json"),
       ok("T20-3",conflict.json?.status==="FAILED"&&fullRows(conflict.json,["T20-SHARED-R1"],["FAILED"])&&conflict.json.rows[0].reasonCode==="SOURCE_IDENTITY_CONFLICT"&&stable(conflictBefore,conflictAfter)&&countsEqual(cCounts,afterCounts,businessKeys)&&frozenHas("T20","identityConflictFlagged"),"real same source/version/row changed content denied; original facts untouched","T20.json"),
      ];
    },
  },
  {
    id: "T21", subsets: 5, run: async (c) => {
      const boundaryPath = path.join(EVIDENCE, "runtime-boundary.json");
      const identitiesPath = path.join(EVIDENCE, "exec-identities.jsonl");
      const statePath = path.join(EVIDENCE, "runtime-state.json");
      const boundary = existsSync(boundaryPath) ? JSON.parse(readFileSync(boundaryPath, "utf8")) : null;
      const ids=existsSync(identitiesPath)?readFileSync(identitiesPath,"utf8").trim().split("\n").filter(Boolean).map(l=>JSON.parse(l)):[];
      const procPath=path.join(EVIDENCE,"runtime-processes.json"),procs=existsSync(procPath)?JSON.parse(readFileSync(procPath,"utf8")):[];
      const nsOK=!!boundary&&boundary.namespacesSame===true&&ids.length>0&&ids.every((v:any)=>stable(v.namespace,boundary.namespace)&&v.uid===65534&&v.gid===65534&&v.no_new_privs===true&&Object.values(v.capabilities||{}).length===5&&Object.values(v.capabilities||{}).every((c:any)=>/^0+$/.test(c)))&&Array.isArray(procs)&&procs.length>0&&procs.every((v:any)=>stable(v.ns,boundary.namespace)&&v.uid.every((n:any)=>n==="65534")&&v.gid.every((n:any)=>n==="65534")&&v.no_new_privs==="1"&&Object.values(v.caps||{}).length===5&&Object.values(v.caps||{}).every((c:any)=>/^0+$/.test(c)))&&procs.some((v:any)=>v.comm.startsWith("postgres"))&&procs.some((v:any)=>v.pid===statePid());
      function statePid(){const p=JSON.parse(readFileSync(statePath,"utf8"));return p.app_identity?.pid;}
      const nodeEgress=readFileSync(path.join(EVIDENCE,"runtime-node-egress.log"),"utf8");
      const nativeOK=!!boundary&&["ENETUNREACH","EHOSTUNREACH"].includes(boundary.ipv4)&&["ENETUNREACH","EHOSTUNREACH"].includes(boundary.ipv6)&&/^(?:ENETUNREACH|EHOSTUNREACH) (?:ENETUNREACH|EHOSTUNREACH)\s*$/.test(nodeEgress.trim());
      const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
      const buildId = existsSync(path.join(ROOT, ".next/BUILD_ID")) ? readFileSync(path.join(ROOT, ".next/BUILD_ID"), "utf8").trim() : null;
      const nativeNeg = await http("http://192.0.2.1/"); // 通过本任务应用进程之外的真实回环网络路径作负例
      const loopback = await http("/");
      c.writeEvidence("T21.json", {boundary,identities:ids,procs,nsOK,nodeEgress,nativeOK,state,buildId,nativeNeg,loopback});
      return [
        need("T21-1", !!boundary&&!!buildId&&boundary.sameBuildId===true&&boundary.build_id===buildId&&state?.build_id===buildId && frozenHas("T21", "sameBuildId"), "运行边界与真实 BUILD_ID 已采集", "T21.json"),
        need("T21-2", nsOK && frozenHas("T21", "namespacesSame"), "进程身份与命名空间逐项记录", "T21.json"),
        need("T21-3", boundary?.nonLoopbackDenied===true&&nativeOK&&nativeNeg.error!=null && frozenHas("T21", "nonLoopbackDenied"), "非回环负例被真实阻断", "T21.json"),
        need("T21-4", boundary?.loopbackOk === true && loopback.status === 200 && frozenHas("T21", "loopbackOk"), "回环正例实际 HTTP 200", "T21.json"),
        need("T21-5", !!state&&state.B1==="PASS"&&state.B2==="PASS"&&state.build_id===buildId&&stable(state.namespace,boundary.namespace) && frozenHas("T21", "sameBuildId"), "同 BUILD_ID 的实际运行状态", "T21.json"),
      ];
    },
  },
  {
    id:"T22",subsets:5,run:async(c)=>{
      const numbers=["N1-T22"],name="SYN-T22-PUBLIC-PROBE";
      const rows=c.rows("T22",[{g:"G1"}]);
      rows[0].raw_name=name;rows[0].name_cn=name;rows[0].relations=[{relation_type:"FITMENT",model:"M1"}];
      rows[0].verification={scope:"SCOPE-SYN-1",fact_types:["PN_IDENTITY","NAME","FITMENT"]};
      rows[0].evidence=[frozenRef("EV-PUBLIC"),frozenRef("EV-PUBLIC-NAME"),frozenRef("EV-PUBLIC-FITMENT")];
      const regs=[];
      for(const id of ["EV-PUBLIC-NAME","EV-PUBLIC-FITMENT"]){
        const r=await evidCli(["register","--file",fixture("evidence-"+id+"-v1.json"),"--scope",frozenScope(id)]);
        requireCondition(r.rc===0&&r.json?.status==="REGISTERED","T22_EVIDENCE_REGISTRATION_FAILED");regs.push(r.json);
      }
      const f=c.batch("T22",rows),a=await authorized(c,f,op("T22","BASE"));
      const ap=await c.cli(["apply","--file",f,"--op",op("T22","A"),"--preview-task",String(a.pre.json.taskId)]);
      requireCondition(ap.json?.status==="COMPLETED"&&fullRows(ap.json,["T22-R1"],["APPLIED"]),"T22_REAL_IMPORT_NOT_PROVEN");
      const id=Number(ap.json.rows[0].targetId),initial=await businessSnapshot(numbers);
      requireCondition(initial.pn.length===1&&initial.pn[0].id===id&&initial.pn[0].name===name&&initial.facts.length===3&&initial.pn[0].equipmentRelations.length===1,"T22_FACTS_NOT_PROVEN");
      const slug=initial.pn[0].slug,link="/part-number/"+slug,markers=["SYN-PRIVATE-T22-FILE-6c0f","SYN-PRIVATE-T22-EVIDENCE-6c0f","SYN-PRIVATE-T22-SEO-6c0f"];
      const quote=(s:string)=>"'"+s.replace(/'/g,"''")+"'";
      const injected=await c.dbUpdate("T22-private-carrier",'UPDATE "PartNumber" SET "sourceFiles"='+quote(JSON.stringify(["SYNTHETIC-S1-01",markers[0]]))+',"evidenceSummary"='+quote(markers[1])+',"seoTitle"='+quote(markers[2])+',"seoDescription"='+quote(markers[2])+' WHERE id='+id+';');
      assertMutation(injected,1);
      const carrier=await businessSnapshot(numbers);
      requireCondition(carrier.pn[0].sourceFiles.includes(markers[0])&&carrier.pn[0].evidenceSummary===markers[1]&&carrier.pn[0].seoTitle===markers[2],"T22_PRIVATE_CARRIER_NOT_PROVEN");
      const scenes=["pn_search","search_ssr","pn_detail","equipment","sitemap"];
      const pub=await c.cli(["publish","--op",op("T22","PUB"),"--pn",String(id),"--scenes",scenes.join(",")]);
      const published=await businessSnapshot(numbers);
      const paths={search:"/api/part-number/search?q=N1-T22",ssr:"/search?q=PUBLIC-PROBE",detail:link,metadata:link+"?seo_probe=1",equipment:"/equipment/m1",equipmentApi:"/api/equipment/m1/parts?page=1&pageSize=100",sitemap:"/sitemap.xml"};
      async function capture(){
        const result:Record<string,any>={};
        for(const [key,url] of Object.entries(paths))result[key]=await publicResponse(url);
        return result;
      }
      const positive=await capture(),meta=metadataOf(positive.metadata.body),search=positive.search.json,eq=positive.equipmentApi.json;
      const searchItems=Array.isArray(search?.items)?search.items:[],eqItems=Array.isArray(eq?.items)?eq.items:[];
      const hasLink=(r:any)=>r.body.includes('href="'+link+'"')||r.body.includes('href="'+link+'?');
      const safe=(r:Record<string,any>)=>Object.values(r).every(x=>markers.every(m=>!x.body.includes(m)&&!String(x.location||"").includes(m)));
      const searchPositive=positive.search.status===200&&search.total===1&&searchItems.length===1&&searchItems[0].id===id&&searchItems[0].number===numbers[0]&&searchItems[0].name===name&&searchItems.every(searchItemSafe)&&searchItems[0].equipmentRelations?.some((r:any)=>r.equipmentModel?.model==="M1");
      const scenePositive=positive.ssr.status===200&&hasLink(positive.ssr)&&positive.detail.status===200&&positive.detail.body.includes(name)&&positive.metadata.status===200&&meta.headFound&&meta.title.includes(numbers[0])&&meta.title.includes(name)&&meta.description.includes(name)&&positive.equipment.status===200&&hasLink(positive.equipment)&&positive.equipmentApi.status===200&&eqItems.length>0&&eqItems.every(equipmentItemSafe)&&eqItems.some((x:any)=>x.id===id&&x.name===name)&&positive.sitemap.status===200&&positive.sitemap.body.includes(link+"</loc>");
      const projOK=published.projections.length===5&&published.projections.every((p:any)=>p.active&&p.policyVersion==="S1-01-POLICY-1.0"&&Array.isArray(p.dependenciesJson)&&p.dependenciesJson.length===3&&published.facts.every((f:any)=>p.dependenciesJson.some((d:any)=>d.factId===f.factId&&d.version===f.version)))&&stable(published.projections.map((p:any)=>p.scene).sort(),scenes.slice().sort());
      const bad=await publicResponse("/api/part-number/search?q="+encodeURIComponent("fixture://"+markers[0]));
      const rev=await evidCli(["revoke","--file",fixture("evidence-EV-PUBLIC-v1.json"),"--reason","T22"]);
      const after=await capture(),afterMeta=metadataOf(after.metadata.body),afterDb=await businessSnapshot(numbers);
      const hidden=after.search.status===200&&after.search.json?.total===0&&Array.isArray(after.search.json.items)&&after.search.json.items.length===0&&after.ssr.status===200&&!hasLink(after.ssr)&&!after.ssr.body.includes(name)&&after.detail.status===404&&!after.detail.body.includes(name)&&after.metadata.status===404&&afterMeta.headFound&&!afterMeta.title.includes(name)&&!afterMeta.description.includes(name)&&after.equipment.status===200&&!hasLink(after.equipment)&&after.equipmentApi.status===200&&Array.isArray(after.equipmentApi.json?.items)&&!after.equipmentApi.json.items.some((x:any)=>x.id===id)&&after.equipmentApi.json.total===eq.total-1&&after.sitemap.status===200&&!after.sitemap.body.includes(link+"</loc>");
      const revoked=rev.json?.affectedFacts===1&&rev.json?.invalidatedProjections===5&&afterDb.projections.length===5&&afterDb.projections.every((p:any)=>!p.active&&p.invalidatedReason?.startsWith("EVIDENCE_REVOKED:"))&&afterDb.facts.length===3&&afterDb.facts.filter((f:any)=>!f.active&&f.factType==="PN_IDENTITY").length===1&&afterDb.facts.filter((f:any)=>f.active).length===2;
      const rules=JSON.parse(readFileSync(fixture("RULE-FINGERPRINTS.json"),"utf8"));
      const ruleReadback=Object.entries(rules.files).map(([rel,h])=>({rel,expected:h,actual:sha256Text(readFileSync(path.join(ROOT,rel),"utf8"))}));
      const rulesOK=ruleReadback.length===7&&ruleReadback.every(r=>r.actual===r.expected);
      const pubTask=await taskSnapshot(Number(pub.json?.taskId));
      const logOK=!markers.some(m=>JSON.stringify(pub.json).includes(m)||JSON.stringify(pubTask).includes(m))&&pubTask.status==="COMPLETED"&&pubTask.intent==="APPROVE_PUBLICATION"&&pubTask.rows.length===1&&pubTask.rows[0].targetId===id&&pubTask.rows[0].result==="APPROVED";
      const securityOK=safe(positive)&&safe(after)&&bad.status===200&&bad.json?.query?.q===null&&bad.json?.query?.qRedacted===true&&!bad.body.includes(markers[0])&&searchItems.every(searchItemSafe)&&eqItems.every(equipmentItemSafe);
      c.writeEvidence("T22.json",{regs,a,apply:ap.json,initial,injected,carrier,pub:pub.json,pubTask,published,positive,meta,bad,revoke:rev.json,after,afterMeta,afterDb,ruleReadback,checks:{searchPositive,scenePositive,projOK,hidden,revoked,rulesOK,logOK,securityOK}});
      return [
       ok("T22-1",pub.json?.status==="COMPLETED"&&searchPositive&&projOK&&securityOK&&frozenHas("T22","publicOk"),"real approved search result with exact facts and public fields","T22.json"),
       ok("T22-2",hidden&&revoked&&securityOK&&frozenHas("T22","revokedHidden"),"all affected scenes and metadata hidden after actual revoke; unaffected facts retained","T22.json"),
       ok("T22-3",rulesOK&&logOK&&frozenHas("T22","rulesFingerprintUnchanged"),"actual parent-bound source hashes and persisted publication receipt","T22.json"),
       ok("T22-4",scenePositive&&securityOK&&frozenHas("T22","publicOk"),"SSR, detail, separate SEO metadata request, equipment page/API and sitemap positive contents","T22.json"),
       {sub:"T22-5",status:searchPositive&&scenePositive&&projOK&&securityOK?"PENDING_CLEANUP":"FAIL",detail:"actual public positive; five cleanup fields required by finalizer",evidence:"T22.json",evidenceHash:evHash("T22.json"),frozen_refs:FROZEN_REF["T22-5"]} as SubResult,
      ];
    },
  },

];

async function main(): Promise<void> {
  // 启动前验证：每个必须子例都引用已冻结的预期键，且键确实存在于冻结文件。
  const refs: any = {};
  for (const t of TESTS) {
    for (let i = 1; i <= t.subsets; i += 1) {
      const id = `${t.id}-${i}`;
      const codes = FROZEN_REF[id];
      if (!codes || !codes.length) throw new Error(`FROZEN_REF_MISSING:${id}`);
      for (const code of codes) {
        if (!JSON.stringify(EXPECT.expectations[t.id] || {}).includes(code)) throw new Error(`FROZEN_REF_NOT_FOUND:${id}:${code}`);
      }
      refs[id] = codes;
    }
  }
  writeEvidence("FROZEN-REF-VERIFIED.json", { verified: true, subcases: Object.keys(refs).length, refs });

  const ctx: Ctx = {
    expectations: EXPECT, log: (s: string, p?: any) => { if (p) writeEvidence(`log-${s}.json`, p); },
    readback, cli: runCli, cliAsync: async (a: string[], o?: CliOpts) => spawnCli(a, o || {}),
    evidenceCli: evidCli, dbUpdate, dbUpdateAsync, observeLocks, waitMarker, release, http, pnCount, batch, rows,
    writeEvidence, spawnTask,
  };
  await ensureEvidenceValid();
  const report: any = {
    task: "KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV", executed_at: new Date().toISOString(),
    expectations_frozen_at: EXPECT.frozen_at, groups: {}, all_pass: true, worker_pass: true,
    pending_cleanup: [], blocked: [], failed: [],
  };
  for (const t of TESTS) {
    try {
      primaryId=t.id==="T22"?"EV-PUBLIC":Number(t.id.slice(1))>11?"EV-C":"EV-A";
      if(t.id!=="T11")await ensureEvidenceValid();
      const subs = await t.run(ctx);
      if (subs.length !== t.subsets) throw new Error(`SUBSET_COUNT_MISMATCH:${t.id}:${subs.length}/${t.subsets}`);
      RESULTS[t.id] = subs;
      report.groups[t.id] = { subsets: subs, pass: subs.every((s) => s.status === "PASS" || s.status === "PENDING_CLEANUP") };
      for (const s of subs) {
        if (s.status === "FAIL") report.failed.push(s.sub);
        if (s.status === "BLOCKED") report.blocked.push(s.sub);
        if (s.status === "PENDING_CLEANUP") report.pending_cleanup.push(s.sub);
        if (s.status !== "PASS") report.all_pass = false;
        if (s.status !== "PASS" && s.status !== "PENDING_CLEANUP") report.worker_pass = false;
      }
    } catch (e: any) {
      const msg = String(e?.message || e);
      RESULTS[t.id] = [{ sub: t.id, status: "BLOCKED", detail: msg, evidence: "", frozen_refs: [] }];
      report.groups[t.id] = { subsets: RESULTS[t.id], pass: false };
      report.blocked.push(t.id); report.all_pass = false; report.worker_pass = false;
    }
  }
  writeEvidence("DETERMINISTIC-RESULTS.json", report);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.worker_pass ? 0 : 2);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(3); });
export { TESTS, FROZEN_REF, runCli, parseCliJson, readback, writeEvidence };
