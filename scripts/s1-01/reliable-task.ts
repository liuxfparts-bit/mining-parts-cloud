/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV
 * 可信合成任务控制器 CLI（唯一合法执行入口）。
 *
 * 用法：
 *   reliable-task.ts preview --file <jsonl> --op <id> [--root <id>] [--remaining-from-root <id>]
 *   reliable-task.ts authorize --preview-task <id>
 *   reliable-task.ts apply --file <jsonl> --op <id> --preview-task <id>
 *   reliable-task.ts status --op <id>
 *   reliable-task.ts recover --root <id> --evidence <path>
 *   reliable-task.ts reject-legacy --actor ...   （验证旧参数被拒绝）
 *
 * 修订：本入口打开可信写闸门；CLI 输出为单个 JSON.stringify(...,null,2) 文本，
 * 测试端必须用完整 stdout 做 JSON 解析（见 deterministic-tests.parseCliJson）。
 */
import { readFileSync, writeFileSync } from "fs";
import {
  parseBatchJsonl,
  preview, authorize, apply, status, recover, publishControlled,
  rejectLegacyParams, LEGACY_PARAMS, reasonOf, contractError,
  type ReliableResult,
} from "../../src/lib/s1-reliable-task";
import { openTrustedWriteGate } from "../../src/lib/s1-write-gate";

function arg(name: string, fallback: string | null = null): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function num(name: string): number | null {
  const v = arg(name);
  if (v == null) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}
function parseCliFlags(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a.startsWith("--")) out[a.slice(2)] = process.argv[i + 1] ?? true;
  }
  return out;
}


/** Only the three T01 actions use this strict request grammar. No authority comes from argv. */
function parseTaskRequest(argv: readonly string[]): { action: string; flags: Record<string,string> } {
  const scoped = ["preview","authorize","apply"];
  const flags: Record<string,string> = Object.create(null);
  const positional = argv[0] && !argv[0].startsWith("--") ? argv[0] : "";
  for(let i=positional?1:0;i<argv.length;i+=2){
    const flag=argv[i],value=argv[i+1];
    if(!flag?.startsWith("--") || flag.includes("=") || !value || value.startsWith("--"))throw contractError("INVALID_CLI_ARGUMENT");
    const k=flag.slice(2);
    if(Object.prototype.hasOwnProperty.call(flags,k))throw contractError("INVALID_CLI_ARGUMENT");
    flags[k]=value;
  }
  rejectLegacyParams(flags);
  if(positional && flags.action && positional!==flags.action)throw contractError("INVALID_CLI_ARGUMENT");
  const action=positional||flags.action||"";
  if(!scoped.includes(action))throw contractError("INVALID_CLI_ARGUMENT");
  const allowed:Record<string,string[]>={
    preview:["action","file","op","input-dir","root","source","remaining-from-root","out"],
    authorize:["action","preview-task","digest","out"],
    apply:["action","file","op","preview-task","out"]
  };
  if(Object.keys(flags).some(k=>!allowed[action].includes(k)))throw contractError("INVALID_CLI_ARGUMENT");
  if(action==="preview"||action==="apply"){
    if(!flags.file||!flags.op)throw contractError("INVALID_CLI_ARGUMENT");
  }
  if(action==="authorize"||action==="apply"){
    const id=flags["preview-task"];
    if(!id)throw contractError(action==="apply"?"APPROVAL_REQUIRED":"PREVIEW_NOT_FOUND");
    if(!/^[1-9][0-9]*$/.test(id)||!Number.isSafeInteger(Number(id)))throw contractError("PREVIEW_NOT_FOUND");
  }
  if(action==="authorize"&&!/^[0-9a-f]{64}$/.test(flags.digest||""))throw contractError("PREVIEW_STALE");
  for(const k of ["root","source","remaining-from-root"]){
    if(flags[k]!==undefined&&(!/^[1-9][0-9]*$/.test(flags[k])||!Number.isSafeInteger(Number(flags[k]))))throw contractError("INVALID_CLI_ARGUMENT");
  }
  return {action,flags};
}

function emit(result: ReliableResult, out: string | null): void {
  const payload = {
    action: result.action, status: result.status, taskId: result.taskId,
    rootTaskId: result.rootTaskId, attemptId: result.attemptId, replayed: result.replayed,
    conflict: result.conflict, fatal: result.fatal, previewDigest: result.previewDigest,
    planDigest: result.planDigest, approvalDigest: result.approvalDigest, epoch: result.epoch,
    counts: result.counts, reconciliation: result.reconciliation, rows: result.rows,
  };
  const text = JSON.stringify(payload, null, 2);
  if (out) writeFileSync(out, text, "utf8");
  console.log(text);
}

export async function main(): Promise<void> {
  const requested = (arg("action") || process.argv[2] || "").toString();
  rejectLegacyParams(parseCliFlags());
  const taskActions=["preview","authorize","apply"];
  const request = taskActions.includes(requested)||taskActions.includes(process.argv[2]) ? parseTaskRequest(process.argv.slice(2)) : null;
  const action=request?.action??requested;
  openTrustedWriteGate(); // 唯一可信写入入口：显式打开写闸门
  const value=(name:string,fallback:string|null=null)=>request ? request.flags[name]??fallback : arg(name,fallback);
  const idOf=(name:string)=>request ? (request.flags[name]===undefined?null:Number(request.flags[name])) : num(name);
  const out = value("out");
  const file = value("file");

  switch (action) {
    case "preview": {
      if (!file || !value("op")) throw new Error("preview requires --file and --op");
      const batch = parseBatchJsonl(readFileSync(file, "utf8"));
      emit(await preview({
        batch, inputDir: value("input-dir") || process.cwd(),
        opId: value("op")!, rootTaskId: idOf("root"),
        sourceTaskId: idOf("source"),
        remainingFromRoot: idOf("remaining-from-root"),
      }), out);
      return;
    }
    case "authorize": {
      const id = idOf("preview-task");
      const digest = value("digest");
      if (id == null || !digest) throw new Error("authorize requires --preview-task and explicit --digest (plan digest confirmation)");
      emit(await authorize(id, digest), out);
      return;
    }
    case "apply": {
      if (!file || !value("op") || idOf("preview-task") == null) throw new Error("apply requires --file, --op, --preview-task");
      const batch = parseBatchJsonl(readFileSync(file, "utf8"));
      emit(await apply({ opId: value("op")!, previewTaskId: idOf("preview-task")!, batch }), out);
      return;
    }
    case "status": {
      if (!arg("op")) throw new Error("status requires --op");
      emit(await status(arg("op")!), out);
      return;
    }
    case "recover": {
      const root = num("root");
      const ev = arg("evidence");
      if (root == null || !ev) throw new Error("recover requires --root and --evidence");
      emit(await recover(root, ev), out);
      return;
    }
    case "publish": {
      // 受控公开发布：唯一合法投影业务入口（可信身份 + 统一锁序 + 原投影规则同一事务）。
      const op = arg("op");
      const pn = (arg("pn") || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
      const scenes = (arg("scenes") || "").split(",").map((x) => x.trim()).filter(Boolean);
      if (!op || !pn.length) throw new Error("publish requires --op and --pn <id,...>");
      const res = await publishControlled({ operationId: op, partNumberIds: pn, scenes: scenes.length ? (scenes as any) : undefined });
      const text = JSON.stringify({ action: "PUBLISH", ...res }, null, 2);
      if (out) writeFileSync(out, text, "utf8");
      console.log(text);
      return;
    }
    case "reject-legacy": {
      const hit = LEGACY_PARAMS.filter((k) => k in parseCliFlags());
      emit({
        action: "reject-legacy", status: hit.length ? "REJECTED" : "NO_LEGACY_PARAM",
        taskId: null, rootTaskId: null, attemptId: null, replayed: false,
        conflict: hit.length ? `LEGACY_PARAM_REJECTED:${hit[0]}` : null,
        fatal: [], previewDigest: null, planDigest: null, approvalDigest: null, epoch: null,
        counts: null, rows: [], reconciliation: null,
      }, out);
      return;
    }
    default:
      throw new Error(`unknown action: ${action}`);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(JSON.stringify({
      action: "CLI", status: "FAILED", conflict: reasonOf(e),
      error: String(e && e.message ? e.message : e),
    }));
    process.exit(1);
  });
}
