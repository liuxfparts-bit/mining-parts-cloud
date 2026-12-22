/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-CORE-INTEGRATION
 * 适配层直接反例断言（ADAPTER-NEGATIVES）。
 *
 * 目的：针对本轮独审指出的 8 项「适配层接入错误」，逐项给出**直接反例**——
 * 即在同一错误若再次出现时会立刻判定的断言，而不是把核心纯逻辑测试再跑一遍。
 *
 * 与 T01–T22 的关系：
 *  - 不修改、不新增、不替换任何冻结契约子例（EXPECTATIONS.json 与 T01–T22 完全不动）；
 *  - 本文件使用独立冻结矩阵 fixtures/EXPECTATIONS-ADAPTER.json，结果单独落盘，
 *    由运行器作为独立闸门与 `finalizeChecks` 结论并列；
 *  - 因此不存在「用重复核心测试代替适配层检查」的情况。
 *
 * 覆盖对照（错误编号见本轮任务书）：
 *  A1-1/A1-2  1. loadLineage 按 contractJson 内部 rootTaskId 过滤（无物理列、异根排除）
 *  A2-1       2. finalize/recover 使用同一次锁内谱系读取的 Attempt 对象
 *  A3-1/A3-2  3. PREVIEW_REMAINING 绑定 root/head/epoch/完整原始输入/累计剩余组
 *  A4-1       4. claimExecution 使用锁内回读的真实批准状态
 *  A5-1/A5-2  5. APPLY 以本次实际完整输入构造命令身份（含幂等路径）
 *  A6-1       6. User 身份来自数据库回读（配置 email 不构成授权）
 *  A7-1       7. 公共发布受控事务包装（非管理员被拒且零投影）
 *  A8-1…A8-4  8. finalizeChecks 最终收口接线（提前 PASS / 缺 cleanup / 矩阵不一致 / 合法）
 */
import { spawn } from "child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "fs";
import path from "path";
import { sha256Text } from "../../src/lib/s1-canonical";
import { prisma as _prisma } from "../../src/lib/prisma";
import { PrismaClient } from "@prisma/client";
const prisma: any = _prisma;

const ROOT = process.cwd();
const FIX = path.resolve(ROOT, "fixtures");
const EVIDENCE = path.resolve(ROOT, "evidence");
const BARRIER_DIR = process.env.KPY_S1_BARRIER_DIR || path.resolve(ROOT, "barriers");
const ATTEST_DIR = process.env.KPY_S1_SUPERVISOR_ATTEST_DIR || "";
const SPAWN_REQ_DIR = process.env.KPY_S1_SPAWN_REQUEST_DIR || "";
const CLI = path.resolve(ROOT, "scripts/s1-01/reliable-task.ts");
const EVID = path.resolve(ROOT, "scripts/s1-01/reliable-evidence.ts");
const FINALIZE = path.resolve(ROOT, "scripts/s1-01/finalize-checks.ts");
/** 与测试程序一致：同进程 node --import tsx，避免 npm shim 派生孙进程导致 PID 不一致。 */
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


const EV_A_HASH = "1547c8f84f0f6042e38168f4c7971c97da623dd3081edf7704e74d056b00ba72";
const EV_B_HASH = "735d6c70371ad82a3c7365974029a54d22c30bb2945d940bf1c4e729c1b8cd7d";
const BUYER = { userId: 5003, email: "buyer-c@kpy.synthetic" };

function frozenRef(id:string):any{return JSON.parse(readFileSync(path.join(FIX,"evidence-"+id+"-v1.json"),"utf8"));}
function frozenScope(id:string):string{return path.join(FIX,"scope-"+id+"-v1.json");}


mkdirSync(EVIDENCE, { recursive: true });
const TEMPLATE_ROW: any = JSON.parse(readFileSync(path.join(FIX, "T01-basic.jsonl"), "utf8").split("\n")[1]);
const ADAPTER_EXPECT = JSON.parse(readFileSync(path.join(FIX, "EXPECTATIONS-ADAPTER.json"), "utf8"));

interface CliOut { rc: number; json: any; raw: string; }
interface CaseResult { id: string; pass: boolean; detail: string; evidence: string; }

function writeEvidence(name: string, payload: any): void {
  writeFileSync(path.join(EVIDENCE, name), JSON.stringify(payload, null, 2) + "\n", "utf8");
}
function evHash(name: string): string | null {
  const p = path.join(EVIDENCE, name);
  if (!existsSync(p)) return null;
  try { return sha256Text(readFileSync(p, "utf8")); } catch { return null; }
}
function extractJson(text: string): any | null {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(text.slice(s, e + 1)); } catch { return null; }
}
function parseCliJson(stdout: string, stderr: string): any {
  return extractJson(stdout) ?? extractJson(stderr) ?? { _unparsed: true, stdout_tail: stdout.slice(-800), stderr_tail: stderr.slice(-800) };
}
function ev(id: string, ver: number, hash: string): any {
  return { evidence_id: id, version: ver, content_sha256: hash, locator: `fixture://${id}@${ver}`, classification: "SYNTHETIC" };
}
function rows(label: string, defs: { g: string; number?: string }[]): any[] {
  return defs.map((d, i) => ({
    ...TEMPLATE_ROW, row_id: `${label}-R${i + 1}`, group_id: d.g,
    raw_number: d.number || `N${i + 1}-${label}`, raw_name: `SYN N${i + 1}-${label}`,
    raw_brand: "B1", raw_model: "M1", brand_ref: "B1", model_ref: "M1", relations: [],
    verification: { scope: "SCOPE-SYN-1", fact_types: ["PN_IDENTITY"] },
    source_locator: { page: 1, table: "T1", row: `${label}-R${i + 1}` },
    evidence: [frozenRef("EV-AD")],
  }));
}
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
function runNode(entry: string, args: string[], envOverride?: Record<string, string>): Promise<CliOut> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...NODE_TS, entry, ...args], {
      cwd: ROOT, env: businessEnv(envOverride || {}), stdio: ["ignore", "pipe", "pipe"],
    });
    let o = "", e = "";
    child.stdout.on("data", (d) => { o += d.toString(); });
    child.stderr.on("data", (d) => { e += d.toString(); });
    child.on("close", (rc) => resolve({ rc: rc ?? -1, json: parseCliJson(o, e), raw: o + e }));
  });
}
function cli(args: string[], envOverride?: Record<string, string>): Promise<CliOut> {
  return runNode(CLI, args, envOverride);
}
function evidCli(args: string[]): Promise<CliOut> {
  return runNode(EVID, args);
}
async function sql(query: string): Promise<any[]> {
  if(/^\s*SELECT\b/i.test(query))return (await prisma.$queryRawUnsafe(query)) as any[];
  if(!/^\s*(UPDATE|INSERT)\b/i.test(query))throw Error("UNAPPROVED_TEST_SQL");
  const d=process.env.KPY_S1_FAULT_DATABASE_URL;if(!d)throw Error("FAULT_ROLE_REQUIRED");
  const fault=new PrismaClient({datasourceUrl:d});try{return (await (/\bRETURNING\b/i.test(query)?fault.$queryRawUnsafe(query):fault.$executeRawUnsafe(query))) as any[];}finally{await fault.$disconnect();}
}
async function readback(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ["PartNumber", "PartNumberEquipment", "s1_fact_version", "s1_public_projection", "s1_task", "s1_task_row"]) {
    const r=await sql(`SELECT count(*)::int AS n FROM "${t}"`); if(!Number.isSafeInteger(r[0]?.n)||r[0].n<0)throw Error("ADAPTER_READBACK_FAILED:"+t);out[t]=r[0].n;
  }
  return out;
}
async function controlOf(rootId: number): Promise<any> {
  const r = await sql(`SELECT "controlJson" FROM s1_task WHERE id=${rootId}`);
  return r[0]?.controlJson ?? null;
}
async function contractOf(taskId: number): Promise<any> {
  const r = await sql(`SELECT "contractJson", status FROM s1_task WHERE id=${taskId}`);
  return r[0] ? { contract: r[0].contractJson, status: r[0].status } : null;
}
function authArgs(pre: any): string[] {
  return ["authorize", "--preview-task", String(pre?.json?.taskId ?? ""), "--digest", String(pre?.json?.planDigest ?? "")];
}
function op(tag: string, name: string): string { return `ADOP-${tag}-${name}`; }
async function restoreEvidence():Promise<void>{
 const r=await evidCli(["register","--file",path.join(FIX,"evidence-EV-AD-v1.json"),"--scope",frozenScope("EV-AD")]);
 if(r.rc!==0||r.json?.status!=="REGISTERED")throw Error("ADAPTER_SEED_NOT_REGISTERED");
}
function buyerDir():string {return "/work/trusted/BUYER-C";}
/** 观测型 CLI：B 事件文件屏障（与 T17 相同的真实提交点）。 */
function spawnObserved(args: string[], event: string): { done: Promise<CliOut>; child: import("child_process").ChildProcess } {
  const child = spawn(process.execPath, [...NODE_TS, path.resolve(ROOT, "scripts/s1-01/reliable-task-observed.ts"), ...args], {
    cwd: ROOT, env: businessEnv({KPY_S1_OBSERVED_ENTRY:"1",KPY_S1_OBSERVE_EVENTS:event,KPY_S1_BARRIER_DIR:BARRIER_DIR}), stdio: ["ignore", "pipe", "pipe"],
  });
  let o = "", e = "";
  child.stdout.on("data", (d) => { o += d.toString(); });
  child.stderr.on("data", (d) => { e += d.toString(); });
  const done = new Promise<CliOut>((resolve) => child.on("close", (rc) => resolve({ rc: rc ?? -1, json: parseCliJson(o, e), raw: o + e })));
  return { done, child };
}
async function waitMarker(event: string, since: number, timeoutMs = 90000): Promise<{ file: string; payload: any }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(BARRIER_DIR)) {
      const files = readdirSync(BARRIER_DIR).filter((f) => new RegExp(`^${event}\\.\\d+\\.json$`).test(f)).sort();
      for (const f of files) {
        const full = path.join(BARRIER_DIR, f);
        if (existsSync(full.replace(/\.json$/, ".release"))) continue;
        try {
          if (statSync(full).mtimeMs < since - 1000) continue;
          const payload = JSON.parse(readFileSync(full, "utf8"));
          if (payload.event !== event) continue;
          return { file: full, payload };
        } catch { /* 原子写未完成 */ }
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`BARRIER_TIMEOUT:${event}`);
}
function release(marker: { file: string }): void {
  writeFileSync(marker.file.replace(/\.json$/, ".release"),
    JSON.stringify({ released_at: new Date().toISOString(), by: "ADAPTER-NEGATIVES" }, null, 2) + "\n", "utf8");
}
/** 由外层 root 监督器创建并终止任务进程（测试只提交命令）。 */
async function spawnTask(args: string[], killAt: string): Promise<{ spawnId: string; attestPath: string } | null> {
  if (!SPAWN_REQ_DIR || !ATTEST_DIR) return null;
  const spawnId = `AD-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const req = {
    requestId: spawnId, kind: "T19-APPLY", args, killBarrier: killAt, cwd: ROOT,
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

/* ------------------------- 共享场景构造（真实流程） ------------------------- */
/**
 * 构造真实 PARTIAL 根：G1 提交后（B1 屏障）撤销 EV-A -> G2 阻断。
 * 返回 rootTaskId / head / epoch / 已提交组 / 剩余组（供 A1/A3/A4 复用的真实状态）。
 */
async function makePartialRoot(tag: string): Promise<any> {
  await restoreEvidence();
  const f = batch(`AD-${tag}`, rows(`AD-${tag}`, [{ g: "G1" }, { g: "G2" }]));
  const pre = await cli(["preview", "--file", f, "--op", op(tag, "P")]);
  if (pre.json?.status !== "PREVIEWED") return { error: `PREVIEW_NOT_CREATED:${pre.json?.conflict || pre.json?.status}`, preview: pre.json };
  await cli(authArgs(pre));
  if(readdirSync(BARRIER_DIR).length!==0)throw Error("ADAPTER_STALE_BARRIER");
  const since = Date.now();
  const { done,child } = spawnObserved(["apply", "--file", f, "--op", op(tag, "A"), "--preview-task", String(pre.json?.taskId)], "B1");
  const marker = await waitMarker("B1", since);
  const pid=child.pid;
  if(!Number.isSafeInteger(pid)||marker.payload.pid!==pid||marker.payload.seq!==1||marker.payload.committed!==true||marker.payload.observer!=="KPY-S1-CONTROLLER:OBSERVED-ENTRY")throw Error("ADAPTER_B1_BINDING_FAILED");
  const changed=await sql('UPDATE "User" SET "sessionVersion"="sessionVersion"+1 WHERE id=5001 RETURNING "sessionVersion"');
  if(changed.length!==1)throw Error("ADAPTER_AUTH_MUTATION_FAILED");
  release(marker);
  const ap = await done;
  let absent=false;try{process.kill(pid!,0);}catch(e:any){if(e?.code!=="ESRCH")throw e;absent=true;}
  if(!absent||child.exitCode===null&&child.signalCode===null)throw Error("ADAPTER_CHILD_NOT_REAPED");
  const sessions=await sql("SELECT pid,state,xact_start,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()");
  const locks=await sql("SELECT l.pid,l.locktype,l.granted FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.datname=current_database() AND a.pid<>pg_backend_pid() AND (l.locktype IN ('transactionid','tuple','advisory') OR NOT l.granted)");
  if(!sessions.every(r=>r.state==="idle"&&r.xact_start===null&&Array.isArray(r.blockers)&&r.blockers.length===0)||locks.length)throw Error("ADAPTER_ACTIVE_TRANSACTION_OR_LOCK");
  const fs=require("node:fs") as typeof import("node:fs"),rf=marker.file.replace(/\.json$/,".release");
  if(path.basename(marker.file)!=="B1.1.json"||!fs.lstatSync(marker.file).isFile()||!fs.lstatSync(rf).isFile()||fs.lstatSync(marker.file).isSymbolicLink()||fs.lstatSync(rf).isSymbolicLink())throw Error("ADAPTER_MARKER_PAIR_INVALID");
  writeEvidence("ADAPTER-"+tag+"-B1-handshake.json",{marker:marker.payload,release:JSON.parse(readFileSync(rf,"utf8")),pidAbsent:absent,exitCode:child.exitCode,signalCode:child.signalCode,sessions,locks,changed});
  fs.unlinkSync(rf);fs.unlinkSync(marker.file);
  if(readdirSync(BARRIER_DIR).length!==0)throw Error("ADAPTER_BARRIER_REMAINDER");
  await restoreEvidence();
  const rootId = Number(ap.json?.rootTaskId ?? 0);
  const control = rootId ? await controlOf(rootId) : null;
  return { file: f, preview: pre.json, apply: ap.json, rootTaskId: rootId, control, marker: marker.payload };
}

/* ------------------------------ 用例 ------------------------------ */
const CASES: { id: string; run: () => Promise<CaseResult> }[] = [
  {
    // 错误 1：loadLineage 若按不存在的物理列 rootTaskId 查询，真实 DB 会直接 42703。
    id: "A1-1", run: async () => {
      const cols = await sql(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='s1_task' AND column_name='rootTaskId'`);
      const pr = await makePartialRoot("A1");
      const rem = pr.error ? null : await cli(["preview", "--file", pr.file, "--op", op("A1", "REM"), "--remaining-from-root", String(pr.rootTaskId)]);
      const detail = { physical_rootTaskId_columns: cols[0].n, partial: pr.apply?.status ?? pr.error, remaining_preview: rem?.json };
      writeEvidence("ADAPTER-A1-1.json", detail);
      const pass = cols[0].n === 0 && !pr.error && rem?.json?.status === "PREVIEWED"
        && String(rem?.json?.conflict || "") !== "INTERNAL_ERROR";
      return { id: "A1-1", pass, detail: "s1_task 无 rootTaskId 物理列，且真实谱系读取路径（剩余预览）可执行、无 42703/INTERNAL_ERROR", evidence: "ADAPTER-A1-1.json" };
    },
  },
  {
    // 错误 1 反例：契约内部 rootTaskId 指向其它根的 APPLY 行不得进入本根谱系。
    id: "A1-2", run: async () => {
      const pr=await makePartialRoot("A1B");
      if(pr.error||pr.apply?.status!=="PARTIAL")throw Error("A1_2_PARTIAL_ROOT_NOT_PROVEN");
      const root=pr.rootTaskId,before=await cli(["preview","--file",pr.file,"--op",op("A1B","REM0"),"--remaining-from-root",String(root)]);
      const ff=batch("AD-A1B-FOREIGN",rows("AD-A1B-FOREIGN",[{g:"G9"}])),fp=await cli(["preview","--file",ff,"--op",op("A1B","FOREIGN-P")]),fa=await cli(authArgs(fp)),fap=await cli(["apply","--file",ff,"--op",op("A1B","FOREIGN"),"--preview-task",String(fp.json?.taskId)]);
      if(fa.json?.status!=="AUTHORIZED"||fap.json?.status!=="COMPLETED"||fap.json?.rootTaskId===root)throw Error("A1_2_FOREIGN_ROOT_NOT_PROVEN");
      const foreign=await contractOf(Number(fap.json.attemptId)),foreignRows=await prisma.s1TaskRow.findMany({where:{taskId:Number(fap.json.attemptId)},orderBy:{id:"asc"}});
      const after=await cli(["preview","--file",pr.file,"--op",op("A1B","REM1"),"--remaining-from-root",String(root)]);
      const b0=before.json?.taskId?(await contractOf(Number(before.json.taskId)))?.contract?.planBinding:null,b1=after.json?.taskId?(await contractOf(Number(after.json.taskId)))?.contract?.planBinding:null;
      const foreignOK=foreign?.contract?.rootTaskId===fap.json.rootTaskId&&foreign?.status==="COMPLETED"&&foreignRows.length===1&&foreignRows[0].result==="APPLIED"&&(foreignRows[0].planJson as any)?.groupKey?.id==="G9";
      const pass=foreignOK&&before.json?.status==="PREVIEWED"&&after.json?.status==="PREVIEWED"&&!!b0&&!!b1&&JSON.stringify(b0.remainingGroups)===JSON.stringify(b1.remainingGroups)&&JSON.stringify(b0.completedGroups)===JSON.stringify(b1.completedGroups)&&!JSON.stringify(b1.remainingGroups).includes("G9");
      writeEvidence("ADAPTER-A1-2.json",{before:b0,after:b1,foreign:foreign?.contract,foreignRows,foreignApply:fap.json,foreignOK,pass});
      return {id:"A1-2",pass,detail:"real independent completed G9 root excluded from partial root lineage",evidence:"ADAPTER-A1-2.json"};
    },
  },
  {
    // 错误 2：若适配层传入重新读取/复制的 Attempt 对象，核心身份断言会失败 => 不可能 RECOVERED。
    id: "A2-1", run: async () => {
      await restoreEvidence();
      const f = batch("AD-A2", rows("AD-A2", [{ g: "G1" }, { g: "G2" }]));
      const pre = await cli(["preview", "--file", f, "--op", op("A2", "P")]);
      await cli(authArgs(pre));
      const sp = await spawnTask(["apply", "--file", f, "--op", op("A2", "A"), "--preview-task", String(pre.json?.taskId)], "B4");
      if (!sp) return { id: "A2-1", pass: false, detail: "无监督器（spawn/attest 目录缺失），无法取得真实终止证明", evidence: "ADAPTER-A2-1.json" };
      const att = JSON.parse(readFileSync(sp.attestPath, "utf8"));
      const attemptRow = (await sql(`SELECT id, "contractJson", status FROM s1_task WHERE "operationId"='${op("A2", "A")}' ORDER BY id DESC LIMIT 1`))[0];
      const rootId = Number(attemptRow?.contractJson?.rootTaskId ?? 0);
      const before = rootId ? await controlOf(rootId) : null;
       const rowsBefore=attemptRow?await prisma.s1TaskRow.findMany({where:{taskId:Number(attemptRow.id)},orderBy:{rowId:"asc"}}):[];
       const binding=JSON.parse(readFileSync(sp.attestPath.replace(/\.json$/,".db-binding.json"),"utf8"));
      const rec = rootId ? await cli(["recover", "--root", String(rootId), "--evidence", sp.attestPath]) : null;
      const after = rootId ? await controlOf(rootId) : null;
      const attemptAfter = attemptRow ? (await sql(`SELECT id, "contractJson", status FROM s1_task WHERE id=${Number(attemptRow.id)}`))[0] : null;
      const committed = rootId && before?.activeAttemptId
        ? await sql(`SELECT "rowId", result FROM s1_task_row WHERE "taskId"=${Number(before.activeAttemptId)} ORDER BY "rowId"`) : [];
      const rowsAfter=attemptRow?await prisma.s1TaskRow.findMany({where:{taskId:Number(attemptRow.id)},orderBy:{rowId:"asc"}}):[];
       const detail = {
        attestation:att,binding,rowsBefore,rowsAfter,before_control: before, after_control: after, recover: rec?.json,
        attempt_before_status: attemptRow?.status, attempt_before_epoch: attemptRow?.contractJson?.attemptEpoch ?? null,
        attempt_after_status: attemptAfter?.status, attempt_after_epoch: attemptAfter?.contractJson?.attemptEpoch ?? null,
        committed_rows: committed,
      };
      writeEvidence("ADAPTER-A2-1.json", detail);
      const pass = statSync(sp.attestPath).uid === 0&&att.observer==="KPY-S1-RUNNER:WAITPID"&&att.exitCode===-9&&att.waitStatus==="DIRECT_CHILD_WAIT_-9"&&att.pidAbsent===true&&att.rootId===rootId&&att.attemptId===attemptRow?.id&&att.epoch===before?.epoch&&att.pidInner===before?.processId&&att.processToken===before?.processToken&&JSON.stringify(binding.before)===JSON.stringify(binding.after)&&rowsBefore.length===2&&rowsAfter.length===2&&rowsBefore[0].result==="APPLIED"&&rowsBefore[1].result==="PENDING_EXECUTION"&&JSON.stringify(rowsBefore[0])===JSON.stringify(rowsAfter[0])&&rowsAfter[1].result==="NOT_EXECUTED"&&rowsAfter[1].reasonCode==="INTERRUPTED"
        && rec?.json?.status === "RECOVERED"
        && after?.epoch === (before?.epoch ?? -1) + 1
        && attemptAfter?.status === "PARTIAL"
        && (attemptAfter?.contractJson?.attemptEpoch ?? null) === (attemptRow?.contractJson?.attemptEpoch ?? null)
        && (committed as any[]).some((r: any) => r.result === "APPLIED")
        && after?.fenceState === "IDLE";
      return { id: "A2-1", pass, detail: "仅在同一锁内谱系对象上才可能 RECOVERED：恢复后 epoch+1、attempt 置 INTERRUPTED 且 epoch 未被陈旧快照覆盖、已提交组保留、栅栏 IDLE", evidence: "ADAPTER-A2-1.json" };
    },
  },
  {
    // 错误 3：剩余预览必须绑定 root/head/epoch/累计剩余组（直接读持久 contractJson 比对真实 control）。
    id: "A3-1", run: async () => {
      const pr = await makePartialRoot("A3");
      if (pr.error) return { id: "A3-1", pass: false, detail: `场景未建立：${pr.error}`, evidence: "ADAPTER-A3-1.json" };
      const rem = await cli(["preview", "--file", pr.file, "--op", op("A3", "REM"), "--remaining-from-root", String(pr.rootTaskId)]);
      const bind = rem?.json?.taskId ? (await contractOf(Number(rem.json.taskId)))?.contract?.planBinding : null;
      const ctl = await controlOf(pr.rootTaskId);
      const plans = rem?.json?.taskId ? await sql(`SELECT "planJson" FROM s1_task_row WHERE "taskId"=${Number(rem.json.taskId)}`) : [];
      const planned=(plans as any[]).map(p=>JSON.stringify([p.planJson?.groupKey?.kind,p.planJson?.groupKey?.id]));
      const detail = { binding: bind, control: ctl, planned_group_keys: planned, result: rem?.json };
      writeEvidence("ADAPTER-A3-1.json", detail);
      const pass = !!bind && bind.commandKind === "PREVIEW_REMAINING"
        && bind.rootTaskId === pr.rootTaskId && bind.sourceTaskId === ctl?.headAttemptId
        && bind.rootEpoch === ctl?.epoch
        && JSON.stringify(bind.completedGroups)===JSON.stringify([JSON.stringify(["explicit","G1"])])
        && JSON.stringify(bind.remainingGroups)===JSON.stringify([JSON.stringify(["explicit","G2"])]) && planned.length===1 && planned[0]===JSON.stringify(["explicit","G2"]);
      return { id: "A3-1", pass, detail: "PREVIEW_REMAINING 绑定 root/head/epoch/累计完成组=G1/剩余组=G2，且只为剩余组建计划", evidence: "ADAPTER-A3-1.json" };
    },
  },
  {
    // 错误 3 反例：同一根但原始输入不同 -> 必须拒绝（不得按 ID 就续跑）。
    id: "A3-2", run: async () => {
      const pr = await makePartialRoot("A3B");
      if (pr.error) return { id: "A3-2", pass: false, detail: `场景未建立：${pr.error}`, evidence: "ADAPTER-A3-2.json" };
      const other = batch("AD-A3B-other", rows("AD-A3B-other", [{ g: "G1" }, { g: "G2", number: "N9-AD-A3B-other" }]));
      // Bind the exact CLI rejection to the original durable root and its consumed preview.
      const { parseBatchJsonl, inputHashOf } = await import("../../src/lib/s1-knowledge");
      const originalText=readFileSync(pr.file,"utf8"),otherText=readFileSync(other,"utf8");
      const original=parseBatchJsonl(originalText),replacement=parseBatchJsonl(otherText);
      const originalHash=inputHashOf(original.manifest,original.rows),replacementHash=inputHashOf(replacement.manifest,replacement.rows);
      const snapshot=async()=>{
        const result:Record<string,any[]>={};
        for(const table of ["PartNumber","PartNumberEquipment","s1_fact_version","s1_public_projection","s1_task","s1_task_row"]){
          const data=await sql("SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY id),'[]'::jsonb) AS rows FROM \""+table+"\" t");
          if(data.length!==1||!Array.isArray(data[0].rows))throw Error("A3_2_SNAPSHOT_FAILED:"+table);
          result[table]=data[0].rows;
        }
        return result;
      };
      const before=await snapshot();
      const root=before.s1_task.find(t=>t.id===pr.rootTaskId),preview=before.s1_task.find(t=>t.id===pr.preview.taskId);
      const receipts=before.s1_task_row.filter(t=>t.taskId===pr.rootTaskId);
      const pc=root?.contractJson,ap=preview?.contractJson;
      const rootBound=Number.isSafeInteger(pr.rootTaskId)&&pr.rootTaskId>0&&pr.apply?.status==="PARTIAL"&&pr.apply?.rootTaskId===pr.rootTaskId&&pr.apply?.attemptId===pr.rootTaskId&&pr.preview?.status==="PREVIEWED"&&root?.status==="PARTIAL"&&root?.inputHash===originalHash&&pc?.rootTaskId===root.id&&pc?.planBinding?.inputHash===originalHash&&pc?.previewTaskId===preview?.id&&preview?.status==="CONSUMED"&&preview?.inputHash===originalHash&&ap?.planBinding?.inputHash===originalHash&&ap?.planDigest===pr.preview.planDigest&&pc?.planDigest===ap?.planDigest&&pc?.approvalDigest===ap?.approvalDigest&&typeof ap?.approvalDigest==="string"&&ap?.approval?.previewTaskId===preview.id&&ap?.approval?.inputHash===originalHash&&root?.controlJson?.epoch===0&&root?.controlJson?.fenceState==="IDLE"&&root?.controlJson?.headAttemptId===root.id&&JSON.stringify(root?.controlJson)===JSON.stringify(pr.control)&&receipts.length===2&&receipts.some(r=>r.rowId==="AD-A3B-R1"&&r.result==="APPLIED"&&Number.isSafeInteger(r.targetId)&&r.targetId>0)&&receipts.some(r=>r.rowId==="AD-A3B-R2"&&r.result==="FAILED"&&r.reasonCode==="AUTHORIZATION_REVOKED"&&r.targetId===null);
      const inputsBound=original.fatal.length===0&&replacement.fatal.length===0&&original.rows.length===2&&replacement.rows.length===2&&originalHash!==replacementHash&&sha256Text(originalText)!==sha256Text(otherText)&&original.manifest?.source_id==="SRC-AD-A3B"&&replacement.manifest?.source_id==="SRC-AD-A3B-other";
      const bad = await cli(["preview", "--file", other, "--op", op("A3B", "REM"), "--remaining-from-root", String(pr.rootTaskId)]);
      const after=await snapshot();
      const exactRejection=bad.rc===1&&bad.json?.action==="CLI"&&bad.json?.status==="FAILED"&&bad.json?.conflict==="INPUT_MISMATCH"&&bad.json?.error==="CONTRACT_CHECK:INPUT_MISMATCH";
      const unchanged=Object.keys(before).every(k=>JSON.stringify(before[k])===JSON.stringify(after[k]));
      const detail={result:bad.json,rc:bad.rc,rootTaskId:pr.rootTaskId,originalInputSha256:sha256Text(originalText),replacementInputSha256:sha256Text(otherText),originalHash,replacementHash,original, replacement,rootBound,inputsBound,exactRejection,unchanged,before,after};
      writeEvidence("ADAPTER-A3-2.json", detail);
      return { id:"A3-2",pass:rootBound&&inputsBound&&exactRejection&&unchanged,detail:"Same root, changed original input rejected by exact CLI FAILED/INPUT_MISMATCH; six full tables unchanged",evidence:"ADAPTER-A3-2.json" };
    },
  },
  {
    // 错误 4：把预览状态改成已消费后 APPLY 必须拒绝；若传常量 AUTHORIZED 就会通过。
    id: "A4-1", run: async () => {
      await restoreEvidence();
      const f = batch("AD-A4", rows("AD-A4", [{ g: "G1" }]));
      const pre = await cli(["preview", "--file", f, "--op", op("A4", "P")]);
      await cli(authArgs(pre));
      const before = await readback();
      const preId=Number(pre.json?.taskId);
      if(!Number.isSafeInteger(preId)||preId<=0)throw Error("A4_PREVIEW_INVALID");
      const authState=await contractOf(preId);if(authState?.status!=="AUTHORIZED")throw Error("A4_AUTHORIZED_NOT_PROVEN");
      const mutation=await prisma.s1Task.findUnique({where:{id:preId},include:{rows:true}});
      const changed=await sql("UPDATE s1_task SET status='CONSUMED' WHERE id="+preId+" AND status='AUTHORIZED' RETURNING id,status");
      const consumed=await prisma.s1Task.findUnique({where:{id:preId},include:{rows:true}});
      if(changed.length!==1||changed[0].id!==preId||consumed?.status!=="CONSUMED"||JSON.stringify(consumed.rows)!==JSON.stringify(mutation?.rows)||JSON.stringify(consumed.contractJson)!==JSON.stringify(mutation?.contractJson))throw Error("A4_CONSUMED_NOT_PROVEN");
      const ap = await cli(["apply", "--file", f, "--op", op("A4", "A"), "--preview-task", String(pre.json?.taskId)]);
      const after = await readback();
      const zero = ["PartNumber", "PartNumberEquipment", "s1_fact_version", "s1_public_projection"].every((t) => before[t] === after[t]);
      const final=await prisma.s1Task.findUnique({where:{id:preId},include:{rows:true}});
      const detail={apply:ap?.json,zero_write:zero,before,after,mutation,changed,consumed,final};
      writeEvidence("ADAPTER-A4-1.json", detail);
      return { id: "A4-1", pass: ap?.json?.conflict==="APPROVAL_ALREADY_CONSUMED"&&zero&&JSON.stringify(consumed)===JSON.stringify(final)&&Object.keys(before).every(k=>before[k]===after[k]), detail: "预览行真实状态为 CONSUMED 时 APPLY 拒绝 APPROVAL_ALREADY_CONSUMED 且零业务写入", evidence: "ADAPTER-A4-1.json" };
    },
  },
  {
    // 错误 5 反例：同一 operationId 换输入不得回放旧命令（否则等于沿用了历史请求字段）。
    id: "A5-1", run: async () => {
      await restoreEvidence();
      const f1 = batch("AD-A5", rows("AD-A5", [{ g: "G1" }]));
      const f2 = batch("AD-A5-alt", rows("AD-A5-alt", [{ g: "G1", number: "N7-AD-A5-alt" }]));
      const pre = await cli(["preview", "--file", f1, "--op", op("A5", "P")]);
      await cli(authArgs(pre));
      const first = await cli(["apply", "--file", f1, "--op", op("A5", "A"), "--preview-task", String(pre.json?.taskId)]);
      const before = await readback();
      const second = await cli(["apply", "--file", f2, "--op", op("A5", "A"), "--preview-task", String(pre.json?.taskId)]);
      const after = await readback();
      const zero = ["PartNumber", "PartNumberEquipment", "s1_fact_version", "s1_public_projection"].every((t) => before[t] === after[t]);
      const detail = { first: first?.json, second: second?.json, zero_write: zero };
      writeEvidence("ADAPTER-A5-1.json", detail);
      return { id: "A5-1", pass: first?.json?.status === "COMPLETED" && !second?.json?.replayed && second?.json?.conflict==="COMMAND_MISMATCH" && zero,
        detail: "同 op 换输入：不得回放旧命令（非 replayed 且明确拒绝），业务表零新增", evidence: "ADAPTER-A5-1.json" };
    },
  },
  {
    // 错误 5 正例：同 op 同输入才回放，且不重复写。
    id: "A5-2", run: async () => {
      await restoreEvidence();
      const f = batch("AD-A5B", rows("AD-A5B", [{ g: "G1" }]));
      const pre = await cli(["preview", "--file", f, "--op", op("A5B", "P")]);
      await cli(authArgs(pre));
      const first = await cli(["apply", "--file", f, "--op", op("A5B", "A"), "--preview-task", String(pre.json?.taskId)]);
      const before = await readback();
      const second = await cli(["apply", "--file", f, "--op", op("A5B", "A"), "--preview-task", String(pre.json?.taskId)]);
      const after = await readback();
      const zero = ["PartNumber", "PartNumberEquipment", "s1_fact_version", "s1_public_projection"].every((t) => before[t] === after[t]);
      const detail = { first: first?.json, second: second?.json, zero_write: zero };
      writeEvidence("ADAPTER-A5-2.json", detail);
      return { id: "A5-2", pass: first?.json?.status === "COMPLETED" && second?.json?.replayed === true && second.json.taskId===first.json.taskId && JSON.stringify(second.json.rows)===JSON.stringify(first.json.rows) && zero,
        detail: "同 op 同输入幂等回放（replayed=true）且零重复写入", evidence: "ADAPTER-A5-2.json" };
    },
  },
  {
    // 错误 6：配置里的 email 不是授权依据；数据库真实 role 才是。
    id: "A6-1", run: async () => {
      const f = batch("AD-A6", rows("AD-A6", [{ g: "G1" }]));
      const before = await readback();
      const out = await cli(["preview", "--file", f, "--op", op("A6", "P")], { KPY_S1_TRUSTED_CONFIG_DIR: buyerDir() });
      const after = await readback();
      const zero = ["PartNumber", "PartNumberEquipment", "s1_fact_version", "s1_public_projection"].every((t) => before[t] === after[t]);
      const detail = { result: out?.json, zero_write: zero, config: BUYER };
      writeEvidence("ADAPTER-A6-1.json", detail);
      return { id: "A6-1", pass: out?.json?.conflict === "ROLE_NOT_ALLOWED" && zero,
        detail: "可信配置 userId 指向 BUYER（配置 email 与 DB 一致）仍被拒 ROLE_NOT_ALLOWED：授权取自 DB 真实 role/status", evidence: "ADAPTER-A6-1.json" };
    },
  },
  {
    // 错误 7：公共发布必须走受控事务包装；非管理员被拒且零投影。
    id: "A7-1", run: async () => {
      await restoreEvidence();
      for(const id of ["EV-PUBLIC-NAME","EV-PUBLIC-FITMENT"]){const r=await evidCli(["register","--file",path.join(FIX,"evidence-"+id+"-v1.json"),"--scope",frozenScope(id)]);if(r.rc!==0||r.json?.status!=="REGISTERED")throw Error("A7_EVIDENCE_NOT_REGISTERED");}
      const r=rows("AD-A7",[{g:"G1",number:"N8-AD-A7"}]);r[0].raw_name="SYN A7";r[0].name_cn="SYN A7";r[0].relations=[{relation_type:"FITMENT",model:"M1"}];r[0].verification={scope:"SCOPE-SYN-1",fact_types:["PN_IDENTITY","NAME","FITMENT"]};r[0].evidence=[frozenRef("EV-AD"),frozenRef("EV-PUBLIC-NAME"),frozenRef("EV-PUBLIC-FITMENT")];
      const f=batch("AD-A7",r);
      const pre = await cli(["preview", "--file", f, "--op", op("A7", "P")]);
      await cli(authArgs(pre));
      const ap = await cli(["apply", "--file", f, "--op", op("A7", "A"), "--preview-task", String(pre.json?.taskId)]);
      const pn = await sql(`SELECT id FROM "PartNumber" WHERE number='N8-AD-A7' LIMIT 1`);
      const projBefore = await sql(`SELECT count(*)::int AS n FROM s1_public_projection`);
      const out = pn[0]?.id
        ? await cli(["publish", "--op", op("A7", "PUB"), "--pn", String(pn[0].id), "--scenes", "pn_search"], { KPY_S1_TRUSTED_CONFIG_DIR: buyerDir() })
        : null;
      const projAfter = await sql(`SELECT count(*)::int AS n FROM s1_public_projection`);
      const positive=await cli(["publish","--op",op("A7","PUB-ADMIN"),"--pn",String(pn[0]?.id),"--scenes","pn_search"]);
      const proj=await prisma.s1PublicProjection.findMany({where:{entityType:"PART_NUMBER",entityId:Number(pn[0]?.id)}});
      const detail={apply:ap?.json,publish:out?.json,positive:positive.json,proj,projections_before:projBefore[0].n,projections_after:projAfter[0].n};
      writeEvidence("ADAPTER-A7-1.json", detail);
      return { id: "A7-1", pass: !!out&&out.json?.conflict==="ROLE_NOT_ALLOWED"&&ap.json?.status==="COMPLETED"&&projBefore[0].n===projAfter[0].n&&positive.json?.status==="COMPLETED"&&proj.length===1&&proj[0].active,
        detail: "非管理员 publish 被拒 ROLE_NOT_ALLOWED 且公共投影零新增（受控事务包装生效）", evidence: "ADAPTER-A7-1.json" };
    },
  },
  {
    // 错误 8 反例：worker 侧 T22-5 提前 PASS 必须被核心拒绝。
    id: "A8-1", run: async () => {
      const r = await finalizeCase("premature");
      writeEvidence("ADAPTER-A8-1.json", r.detail);
      return { id: "A8-1", pass: r.rc === 3 && r.detail.result?.error === "PREMATURE_CLEANUP_PASS",
        detail: "finalize-checks：worker 侧 T22-5=PASS（cleanup 前）必须 FAIL（PREMATURE_CLEANUP_PASS）", evidence: "ADAPTER-A8-1.json" };
    },
  },
  {
    // 错误 8 反例：cleanup 缺项不得判 PASS。
    id: "A8-2", run: async () => {
      const r = await finalizeCase("missing-cleanup");
      writeEvidence("ADAPTER-A8-2.json", r.detail);
      return { id: "A8-2", pass: r.rc === 2 && r.detail.result?.all_pass === false,
        detail: "finalize-checks：cleanup 缺 task_ports_released 时 T22-5 不得转 PASS（all_pass=false）", evidence: "ADAPTER-A8-2.json" };
    },
  },
  {
    // 错误 8 反例：冻结矩阵与 worker 子例集合不一致必须拒绝。
    id: "A8-3", run: async () => {
      const r = await finalizeCase("matrix-mismatch");
      writeEvidence("ADAPTER-A8-3.json", r.detail);
      return { id: "A8-3", pass: r.rc === 3 && String(r.detail.result?.error || "").includes("TEST_MATRIX_MISMATCH"),
        detail: "finalize-checks：expected 与 worker 子例不一致必须拒绝（TEST_MATRIX_MISMATCH）", evidence: "ADAPTER-A8-3.json" };
    },
  },
  {
    // 错误 8 正例：合法输入（PENDING_CLEANUP + 五项 cleanup 完成）转 PASS。
    id: "A8-4", run: async () => {
      const r = await finalizeCase("good");
      writeEvidence("ADAPTER-A8-4.json", r.detail);
      return { id: "A8-4", pass: r.rc === 0 && r.detail.result?.all_pass === true && r.detail.result?.t22_5 === "PASS",
        detail: "finalize-checks：五项 cleanup 真实完成时 T22-5 由 PENDING_CLEANUP 转 PASS 且 all_pass=true", evidence: "ADAPTER-A8-4.json" };
    },
  },
];

/** 用真实 finalize-checks CLI 跑四种输入形态（测的是接线，不是核心单测）。 */
async function finalizeCase(kind: string): Promise<{ rc: number; detail: any }> {
  const dir = path.join(EVIDENCE, `adapter-finalize-${kind}`);
  mkdirSync(dir, { recursive: true });
  const okHash = "a".repeat(64);
  const cleanupFull: any = { app_stopped: true, pg_stopped: true, task_ports_released: true, source_unchanged: true, task_processes_stopped: true };
  const cleanupMissing: any = { ...cleanupFull }; delete cleanupMissing.task_ports_released;
  let expected = ["T22-5", "ADX-1"];
  let worker: any = {
    groups: { GX: { subsets: [
      { sub: "T22-5", status: kind === "premature" ? "PASS" : "PENDING_CLEANUP", evidenceHash: okHash },
      { sub: "ADX-1", status: "PASS", evidenceHash: okHash },
    ] } },
  };
  if (kind === "matrix-mismatch") {
    expected = ["T22-5", "ADX-1", "ADX-2"];
    worker = { groups: { GX: { subsets: [{ sub: "T22-5", status: "PENDING_CLEANUP", evidenceHash: okHash }] } } };
  }
  writeFileSync(path.join(dir, "expected.json"), JSON.stringify({frozen_at:"SYNTHETIC-ADAPTER-CHECK",count:expected.length,ids:expected}, null, 2) + "\n", "utf8");
  writeFileSync(path.join(dir, "results.json"), JSON.stringify(worker, null, 2) + "\n", "utf8");
  writeFileSync(path.join(dir, "cleanup.json"), JSON.stringify({ cleanup: kind === "missing-cleanup" ? cleanupMissing : cleanupFull }, null, 2) + "\n", "utf8");
  const out = path.join(dir, "finalize.json");
  const r = await runNode(FINALIZE, ["--expected", path.join(dir, "expected.json"), "--results", path.join(dir, "results.json"), "--cleanup", path.join(dir, "cleanup.json"), "--out", out], undefined);
  const result = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : r.json;
  return { rc: r.rc, detail: { kind, rc: r.rc, result: result ? { all_pass: result.all_pass, error: result.error, t22_5: (result.t22_5 || {}).status } : r.json } };
}

async function main(): Promise<void> {
  const declared = CASES.map((c) => c.id).sort();
  const frozen = Object.keys(ADAPTER_EXPECT.cases || {}).sort();
  writeEvidence("ADAPTER-MATRIX-VERIFIED.json", { declared, frozen, match: JSON.stringify(declared) === JSON.stringify(frozen) });
  if (JSON.stringify(declared) !== JSON.stringify(frozen)) {
    writeEvidence("ADAPTER-NEGATIVES.json", { task: "KPY-V2-S1-TASK-CONTRACT-01-IMPL-CORE-INTEGRATION", error: "ADAPTER_MATRIX_MISMATCH", declared, frozen, all_pass: false });
    console.log(JSON.stringify({ all_pass: false, error: "ADAPTER_MATRIX_MISMATCH" }, null, 2));
    process.exit(2);
  }
  const cases: any[] = [];
  for (const c of CASES) {
    try {
      const r = await c.run();
      cases.push({ ...r, evidenceHash: evHash(r.evidence), expectation: ADAPTER_EXPECT.cases[c.id] });
    } catch (e: any) {
      cases.push({ id: c.id, pass: false, detail: `EXCEPTION:${String(e?.message || e)}`, evidence: "", evidenceHash: null, expectation: ADAPTER_EXPECT.cases[c.id] });
    }
    const last=cases[cases.length-1];if(!last.pass||!last.evidenceHash)break;
  }
  const allPass = cases.length===frozen.length&&cases.every((c) => c.pass && typeof c.evidenceHash === "string" && /^[0-9a-f]{64}$/.test(c.evidenceHash));
  const report = {
    task: "KPY-V2-S1-TASK-CONTRACT-01-IMPL-CORE-INTEGRATION",
    adapter_matrix_frozen_at: ADAPTER_EXPECT.frozen_at,
    scope: "对 8 项接入错误的直接反例断言；不修改 T01–T22 冻结预期",
    not_executed:declared.filter(id=>!cases.some(c=>c.id===id)),count: cases.length, passed: cases.filter((c) => c.pass).length, all_pass: allPass,
    cases, generated_at: new Date().toISOString(),
  };
  writeEvidence("ADAPTER-NEGATIVES.json", report);
  console.log(JSON.stringify({ all_pass: allPass, count: cases.length, failed: cases.filter((c) => !c.pass).map((c) => c.id) }, null, 2));
  process.exit(allPass ? 0 : 2);
}

if (require.main === module) {
  main().catch((e: any) => {
    console.log(JSON.stringify({ all_pass: false, error: String(e?.message || e) }, null, 2));
    process.exit(3);
  });
}
