
/** Isolated controller glue. No database access or state transitions. */
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
export const TRUST_ROOT = "/work/trusted";
export const TRUSTED_TEST_NAMES = ["ADMIN-B","BUYER-C","DISABLED-D","MISMATCH-EMAIL"] as const;
function fail(code: string): never { const e: any = new Error(code); e.code=code; throw e; }
export function trustedDirectory(dir: string): string {
  if (dir !== TRUST_ROOT && !TRUSTED_TEST_NAMES.some(n=>dir===TRUST_ROOT+"/"+n)) fail("AUTH_REQUIRED");
  return dir;
}
export function rootOwnedPath(p: string, directory: boolean): void {
  try {
    const st=lstatSync(p);
    if (st.isSymbolicLink() || st.uid!==0 || (st.mode & 0o022)!==0 || (directory ? !st.isDirectory() : !st.isFile()) || realpathSync(p)!==p) fail("AUTH_REQUIRED");
  } catch { fail("AUTH_REQUIRED"); }
}
export function trustedConfigPath(dir: string): string {
  const d=trustedDirectory(dir);
  for (const p of ["/","/work",TRUST_ROOT,...(d===TRUST_ROOT?[]:[d])]) rootOwnedPath(p,true);
  const p=path.posix.join(d,"trusted-admin.json"); rootOwnedPath(p,false); return p;
}
export type ReadbackDecision="COMMITTED"|"ROLLED_BACK"|"UNKNOWN";
export function classifyReceipts(expected: readonly string[], rows: readonly {rowId:string;result:string;targetValid:boolean}[]): ReadbackDecision {
  if (!expected.length || new Set(expected).size!==expected.length || rows.length!==expected.length || new Set(rows.map(r=>r.rowId)).size!==rows.length || !rows.every(r=>expected.includes(r.rowId))) return "UNKNOWN";
  if (rows.every(r=>r.result==="PENDING_EXECUTION")) return "ROLLED_BACK";
  if (rows.every(r=>(r.result==="APPLIED"||r.result==="UNCHANGED")&&r.targetValid)) return "COMMITTED";
  return "UNKNOWN";
}
const hex=(x:unknown)=>typeof x==="string"&&/^[0-9a-f]{64}$/.test(x);
const pos=(x:unknown)=>Number.isSafeInteger(x)&&Number(x)>0;
export function assertSupervisorProof(a:any,c:any,b:any,ns:string,hash:(x:any)=>string):void {
  const bad=()=>fail("TERMINATION_EVIDENCE_UNTRUSTED");
  if (!a||!c||!b||a.pidHost!==null||c.pidHost!==null||a.pidNamespace!==ns||c.pidNamespace!==ns) bad();
  if (!/^(?:T19|AD)-[0-9]{8,20}-[0-9]{1,9}$/.test(String(a.spawnId))||!pos(a.pidInner)||!pos(a.rootId)||!pos(a.attemptId)||!Number.isSafeInteger(a.epoch)||a.epoch<0||!hex(a.processToken)||!hex(c.argvHash)||!/^[0-9]+$/.test(String(c.startTicks))) bad();
  for(const key of ["spawnId","pidHost","pidInner","pidNamespace","startTicks","processToken","startedAt","argvHash"]) if(a[key]!==c[key])bad();
  if(a.observer!=="KPY-S1-RUNNER:WAITPID"||a.selfTaskOnly!==true||a.abnormalExit!==true||a.pidAbsent!==true||a.barrierVerified!==true||a.exitCode!==-9||a.signal!=="SIGKILL"||a.waitStatus!=="DIRECT_CHILD_WAIT_-9"||a.barrierMarker!=="B4.1.json"||a.barrierSeq!==1||a.barrierAttemptId!==a.attemptId||a.barrierEpoch!==a.epoch)bad();
  if(!hex(a.creationHash)||hash(c)!==a.creationHash||!hex(a.evidenceHash))bad();
  const {evidenceHash,...body}=a;if(hash(body)!==evidenceHash)bad();
  if(!b.before||!b.after||hash(b.before)!==hash(b.after)||b.before.rootId!==a.rootId||b.before.attemptId!==a.attemptId||b.before.epoch!==a.epoch||b.before.group!==a.committedGroup||!hex(a.dbBindingSha256)||b.before.db_sha256!==a.dbBindingSha256)bad();
  if(!Array.isArray(b.before.rows)||!b.before.rows.length||new Set(b.before.rows.map((r:any)=>r.rowId)).size!==b.before.rows.length||!b.before.rows.every((r:any)=>(r.result==="APPLIED"||r.result==="UNCHANGED")&&r.targetExists===true&&pos(r.targetId)))bad();
}
