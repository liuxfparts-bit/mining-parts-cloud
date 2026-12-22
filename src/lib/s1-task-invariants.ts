/** KPY Stage B: pure, deterministic contract kernel. No DB, IO, privileges or clock.
 * Use only inside the approved controller and transaction adapter, not as a public API.
 * All DB inputs must be read/validated under the prescribed locks. No function grants identity.
 */
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Hash = (domain: string, schema: string, value: Json) => string;
const V = 'KPY-S1-CTRL-1';
export class InvariantError extends Error {
  constructor(public readonly code: string) { super(code); this.name = 'InvariantError'; }
}
function requireThat(ok: unknown, code: string): asserts ok { if (!ok) throw new InvariantError(code); }
const isHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0;
const str = (s: unknown): s is string => typeof s === 'string' && s.length > 0;
const unique = <T>(a: readonly T[]) => new Set(a).size === a.length;
const json = (v: unknown): Json => v as Json; // validated DTOs only; codec must reject non-JSON values
const hash = (h: Hash, domain: string, v: unknown) => {
  const result = h(`KPY-S1-v1/${domain}`, V, json(v));
  requireThat(isHash(result), 'INVALID_HASH_CODEC'); return result;
};
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x,i)=>x===b[i]);
export type GroupKey = { kind: 'explicit' | 'single'; id: string };
export function groupKey(g: GroupKey): string {
  requireThat(g && (g.kind === 'explicit' || g.kind === 'single') && str(g.id), 'INVALID_GROUP_KEY');
  return JSON.stringify([g.kind,g.id]); // not raw groupId and not a delimiter-concatenated ID
}
export interface RowIdentity { rowId: string; ordinal: number; groupKey: GroupKey; sourceRowHash: string }
export interface PlanRow extends RowIdentity { snapshotHash: string; payload: Json }
/** Root rows are reconstructed from the COMPLETE original source, not from the remaining preview. */
export function orderedRootRows<T extends RowIdentity>(rows: readonly T[]): T[] {
  requireThat(rows.length > 0 && unique(rows.map(r=>r.rowId)), 'INVALID_ROOT_ROW_SET');
  const a = [...rows].sort((x,y)=>x.ordinal-y.ordinal);
  a.forEach((r,i)=>{
    requireThat(str(r.rowId) && r.ordinal===i && isHash(r.sourceRowHash), 'INVALID_ROOT_ROW_ORDER');
    requireThat(r.groupKey.kind!=='single'||r.groupKey.id===r.rowId, 'INVALID_SINGLE_GROUP'); groupKey(r.groupKey);
  }); return a;
}
function rootGroups(rows: readonly RowIdentity[]) {
  const out = new Map<string, RowIdentity[]>();
  for (const r of orderedRootRows(rows)) { const g=groupKey(r.groupKey); if(!out.has(g))out.set(g,[]);out.get(g)!.push(r); }
  return out;
}
export function selectedRows<T extends RowIdentity>(root: readonly T[], selected: readonly string[]): T[] {
  const all=orderedRootRows(root), groups=[...rootGroups(all).keys()];
  requireThat(selected.length>0 && unique(selected) && same(selected,groups.filter(g=>selected.includes(g))), 'INVALID_GROUP_SELECTION');
  return all.filter(r=>selected.includes(groupKey(r.groupKey)));
}
export function verifyPlanRows<T extends PlanRow>(root: readonly RowIdentity[], selected: readonly string[], persisted: readonly T[]): T[] {
  const expected=selectedRows(root,selected), actual=[...persisted].sort((a,b)=>a.ordinal-b.ordinal);
  requireThat(expected.length===actual.length && unique(actual.map(r=>r.rowId)), 'PLAN_ROW_SET_MISMATCH');
  expected.forEach((e,i)=>{ const a=actual[i];
    requireThat(e.rowId===a.rowId && e.ordinal===a.ordinal && groupKey(e.groupKey)===groupKey(a.groupKey) && e.sourceRowHash===a.sourceRowHash && isHash(a.snapshotHash), 'PLAN_ROW_SET_MISMATCH');
  }); return actual;
}
export interface RootIdentity { actorUserId: number; scope: string; intent: string; inputHash: string }
function validateIdentity(i: RootIdentity) {
  requireThat(positive(i.actorUserId) && (i.scope==='S1_SYNTHETIC'||i.scope==='S1_REAL') && str(i.intent) && isHash(i.inputHash), 'INVALID_SCOPE_OR_IDENTITY');
}
function sameIdentity(a: RootIdentity,b: RootIdentity) { return a.actorUserId===b.actorUserId && a.scope===b.scope && a.intent===b.intent && a.inputHash===b.inputHash; }
export interface PlanBinding extends RootIdentity {
  commandKind: 'IMPORT'|'PREVIEW_REMAINING'; policyVersion: string;
  rootTaskId: number|null; sourceTaskId: number|null; rootEpoch: number|null;
  completedGroups: string[]; remainingGroups: string[]; selectedGroups: string[];
}
export function planDigest(h: Hash, binding: PlanBinding, root: readonly RowIdentity[], persisted: readonly PlanRow[]): string {
  validateIdentity(binding); requireThat(str(binding.policyVersion),'POLICY_CHANGED');
  const groups=[...rootGroups(root).keys()];
  if(binding.rootTaskId===null) {
    requireThat(binding.commandKind==='IMPORT' && binding.sourceTaskId===null && binding.rootEpoch===null && binding.completedGroups.length===0, 'INVALID_ROOT_BINDING');
  } else requireThat(binding.commandKind==='PREVIEW_REMAINING' && positive(binding.rootTaskId) && binding.sourceTaskId!==null && positive(binding.sourceTaskId) && binding.rootEpoch!==null && nonnegative(binding.rootEpoch),'INVALID_ROOT_BINDING');
  requireThat(same(binding.completedGroups,groups.filter(g=>binding.completedGroups.includes(g))) && same(binding.remainingGroups,groups.filter(g=>!binding.completedGroups.includes(g))), 'STALE_REMAINDER');
  requireThat(binding.selectedGroups.every(g=>binding.remainingGroups.includes(g)), 'STALE_REMAINDER');
  const plans=verifyPlanRows(root,binding.selectedGroups,persisted);
  // Explicit projection: excludes planDigest, approvalDigest, generated preview ID and mutable control metadata.
  const b={commandKind:binding.commandKind,actorUserId:binding.actorUserId,scope:binding.scope,intent:binding.intent,inputHash:binding.inputHash,policyVersion:binding.policyVersion,rootTaskId:binding.rootTaskId,sourceTaskId:binding.sourceTaskId,rootEpoch:binding.rootEpoch,completedGroups:binding.completedGroups,remainingGroups:binding.remainingGroups,selectedGroups:binding.selectedGroups};
  return hash(h,'PLAN',{binding:b,rootRows:orderedRootRows(root).map(r=>({rowId:r.rowId,ordinal:r.ordinal,groupKey:r.groupKey,sourceRowHash:r.sourceRowHash})),orderedPlanRows:plans});
}
export interface UserState { id:number; email:string; role:string; status:string; sessionVersion:number }
export interface TrustedIdentity { id:number; email:string }
export function requireAdmin(trusted:TrustedIdentity, user:UserState|null): asserts user is UserState {
  requireThat(user && positive(trusted.id) && str(trusted.email) && user.id===trusted.id && user.email===trusted.email,'AUTH_REQUIRED');
  requireThat(user.role==='ADMIN','ROLE_NOT_ALLOWED'); requireThat(user.status==='ACTIVE','AUTHORIZATION_REVOKED');
  requireThat(nonnegative(user.sessionVersion),'AUTH_REQUIRED');
}
export interface Approval extends RootIdentity {
  previewTaskId:number; planDigest:string; policyVersion:string; selectedGroups:string[];
  approvedByUserId:number; role:'ADMIN'; status:'ACTIVE'; sessionVersion:number; approvedAt:string; expiresAt:string;
}
function millis(s:string):number { const n=Date.parse(s); requireThat(Number.isFinite(n) && new Date(n).toISOString()===s,'INVALID_DB_TIME');return n; }
export function makeApproval(h:Hash,b:PlanBinding,previewTaskId:number,digest:string,confirmedDigest:string,confirmedGroups:readonly string[],trusted:TrustedIdentity,user:UserState|null,dbTime:string) {
  validateIdentity(b); requireAdmin(trusted,user); requireThat(user.id===b.actorUserId && positive(previewTaskId),'APPROVAL_SUBJECT_MISMATCH');
  requireThat(isHash(digest) && digest===confirmedDigest && same(b.selectedGroups,confirmedGroups),'PREVIEW_STALE');
  const at=millis(dbTime);
  const a:Approval={actorUserId:b.actorUserId,scope:b.scope,intent:b.intent,inputHash:b.inputHash,previewTaskId,planDigest:digest,policyVersion:b.policyVersion,selectedGroups:[...b.selectedGroups],approvedByUserId:user.id,role:'ADMIN',status:'ACTIVE',sessionVersion:user.sessionVersion,approvedAt:dbTime,expiresAt:new Date(at+1800000).toISOString()};
  return {approval:a,approvalDigest:approvalDigest(h,a)};
}
export function approvalDigest(h:Hash,a:Approval) { return hash(h,'APPROVAL',{...a,confirmedMode:'APPLY'}); }
export function checkApproval(h:Hash,a:Approval,digest:string,b:PlanBinding,previewId:number,plan:string,trusted:TrustedIdentity,user:UserState|null,dbTime:string,currentPolicy:string) {
  validateIdentity(b); requireAdmin(trusted,user);
  requireThat(sameIdentity(a,b) && a.actorUserId===user.id && a.approvedByUserId===user.id && a.previewTaskId===previewId,'APPROVAL_SUBJECT_MISMATCH');
  requireThat(a.role==='ADMIN' && a.status==='ACTIVE' && a.sessionVersion===user.sessionVersion,'AUTHORIZATION_REVOKED');
  requireThat(a.policyVersion===b.policyVersion && a.policyVersion===currentPolicy,'POLICY_CHANGED');
  requireThat(a.planDigest===plan && same(a.selectedGroups,b.selectedGroups) && approvalDigest(h,a)===digest,'PREVIEW_STALE');
  const now=millis(dbTime), at=millis(a.approvedAt), end=millis(a.expiresAt);
  requireThat(end-at===1800000 && now>=at && now<end,'APPROVAL_EXPIRED');
}
export interface Command extends RootIdentity {
  kind:string; mode:string; rootTaskId:number|null; sourceTaskId:number|null; previewTaskId:number|null;
  approvalDigest:string|null; groupKeys:string[];
}
export function commandHash(h:Hash,c:Command):string {
  validateIdentity(c);
  requireThat(str(c.kind)&&str(c.mode)&&unique(c.groupKeys)&&c.groupKeys.every(str),'INVALID_COMMAND');
  for(const id of [c.rootTaskId,c.sourceTaskId,c.previewTaskId]) requireThat(id===null||positive(id),'INVALID_COMMAND');
  requireThat(c.approvalDigest===null||isHash(c.approvalDigest),'INVALID_COMMAND');
  return hash(h,'COMMAND',{kind:c.kind,mode:c.mode,actorUserId:c.actorUserId,scope:c.scope,intent:c.intent,inputHash:c.inputHash,rootTaskId:c.rootTaskId,sourceTaskId:c.sourceTaskId,previewTaskId:c.previewTaskId,approvalDigest:c.approvalDigest,groupKeys:c.groupKeys});
}
/** Caller authenticates first and reads the actual NEW requested preview, even if consumed. Never substitute prior command fields. */
export function replayDecision(h:Hash, prior:{actorUserId:number; commandHash:string|null}|null, requested:Command): 'NEW'|'REPLAY' {
  const requestedHash=commandHash(h,requested);
  if(!prior)return 'NEW'; requireThat(prior.actorUserId===requested.actorUserId,'AUTH_REQUIRED');
  requireThat(prior.commandHash!==null && isHash(prior.commandHash),'LEGACY_TASK_READ_ONLY');
  requireThat(prior.commandHash===requestedHash,'COMMAND_MISMATCH');return 'REPLAY';
}
export type Result='APPLIED'|'UNCHANGED'|'FAILED'|'CONFLICT'|'ROW_INVALID'|'REVIEW_REQUIRED'|'NOT_EXECUTED'|'PENDING_EXECUTION'|'INTERRUPTED';
export interface Receipt { rowId:string; result:Result; reasonCode:string|null; targetId:number|null }
const successes=new Set<Result>(['APPLIED','UNCHANGED']);
const results=new Set<Result>(['APPLIED','UNCHANGED','FAILED','CONFLICT','ROW_INVALID','REVIEW_REQUIRED','NOT_EXECUTED','PENDING_EXECUTION','INTERRUPTED']);
export type Terminal='COMPLETED'|'PARTIAL'|'FAILED';
function validateReceipt(r:Receipt) {
  requireThat(str(r.rowId)&&results.has(r.result),'INVALID_RECEIPT');
  if(successes.has(r.result)) requireThat(r.targetId!==null && positive(r.targetId),'SUCCESS_TARGET_REQUIRED');
  else requireThat(str(r.reasonCode),'RECEIPT_REASON_REQUIRED');
}
export function summarize(receipts:readonly Receipt[], expectedRowIds:readonly string[]) {
  requireThat(expectedRowIds.length>0&&unique(expectedRowIds)&&receipts.length===expectedRowIds.length&&unique(receipts.map(r=>r.rowId))&&receipts.every(r=>expectedRowIds.includes(r.rowId)),'RECEIPT_SET_MISMATCH');
  receipts.forEach(validateReceipt);
  const applied=receipts.filter(r=>r.result==='APPLIED').length, unchanged=receipts.filter(r=>r.result==='UNCHANGED').length;
  const reviewRequired=receipts.filter(r=>r.result==='REVIEW_REQUIRED').length;
  const pending=receipts.filter(r=>r.result==='PENDING_EXECUTION').length;
  const notExecuted=receipts.filter(r=>r.result==='NOT_EXECUTED').length+pending;
  const rejected=receipts.length-applied-unchanged-reviewRequired-notExecuted;
  const total=receipts.length;
  const status:Terminal=applied+unchanged===total?'COMPLETED':applied+unchanged>0?'PARTIAL':'FAILED';
  return {total,applied,unchanged,rejected,reviewRequired,notExecuted,pending,status};
}
export interface Attempt extends RootIdentity {
  id:number; rootId:number; parentId:number|null; kind:'APPLY'; epoch:number;
  status:'RUNNING'|Terminal; selectedGroups:string[]; receipts:Receipt[];
}
export interface RootControl { rootId:number; headAttemptId:number; activeAttemptId:number|null; epoch:number; fenceState:'IDLE'|'ACTIVE'|'TERMINATED'; processId:number|null; processToken:string|null }
export interface FenceClaim { rootId:number; attemptId:number; epoch:number; processId:number; processToken:string }
export function assertFence(c:RootControl, claim:FenceClaim, status:string) {
  requireThat(c.rootId===claim.rootId && c.activeAttemptId===claim.attemptId && c.headAttemptId===claim.attemptId && c.epoch===claim.epoch && c.fenceState==='ACTIVE' && c.processId===claim.processId && c.processToken===claim.processToken && str(claim.processToken) && status==='RUNNING','FENCE_LOST');
}
/** No current-admin check here. This records truthful system results, not authority to write business data.
 * Called only by the trusted controller after confirmed rollback, inside root+attempt lock transaction.
 */
export function recordFailure(c:RootControl,claim:FenceClaim,a:Attempt,root:readonly RowIdentity[],g:string,reason:string,kind:'FAILED'|'NOT_EXECUTED'):Receipt[] {
  assertFence(c,claim,a.status);
  requireThat(a.id===claim.attemptId&&a.rootId===claim.rootId&&a.epoch===claim.epoch&&str(reason), 'RECEIPT_SET_MISMATCH');
  const group=rootGroups(root).get(g); requireThat(group && a.selectedGroups.includes(g),'INVALID_GROUP_SELECTION');
  summarize(a.receipts,selectedRows(root,a.selectedGroups).map(r=>r.rowId));
  const ids=new Set(group.map(r=>r.rowId));
  requireThat(a.receipts.filter(r=>ids.has(r.rowId)).length===ids.size && a.receipts.filter(r=>ids.has(r.rowId)).every(r=>r.result==='PENDING_EXECUTION'),'RECEIPT_ALREADY_FINAL');
  return a.receipts.map(r=>ids.has(r.rowId)?{rowId:r.rowId,result:kind,reasonCode:reason,targetId:null}:r);
}
/** Validate successful complete-group receipts before atomic DB commit. No independent commit here. */
export function recordSuccess(c:RootControl,claim:FenceClaim,a:Attempt,root:readonly RowIdentity[],g:string,outcomes:readonly Receipt[]):Receipt[] {
  assertFence(c,claim,a.status);requireThat(a.id===claim.attemptId&&a.rootId===claim.rootId&&a.epoch===claim.epoch,'FENCE_LOST');
  const group=rootGroups(root).get(g);requireThat(group&&a.selectedGroups.includes(g),'INVALID_GROUP_SELECTION');
  summarize(a.receipts,selectedRows(root,a.selectedGroups).map(r=>r.rowId));
  const ids=group.map(r=>r.rowId);const status=summarize(outcomes,ids);
  requireThat(status.status==='COMPLETED','GROUP_ATOMICITY_VIOLATION');
  requireThat(a.receipts.filter(r=>ids.includes(r.rowId)).every(r=>r.result==='PENDING_EXECUTION'),'RECEIPT_ALREADY_FINAL');
  const map=new Map(outcomes.map(r=>[r.rowId,r]));return a.receipts.map(r=>map.get(r.rowId)??r);
}
export function initialReceipts(root:readonly RowIdentity[],selected:readonly string[]):Receipt[] {
  return selectedRows(root,selected).map(r=>({rowId:r.rowId,result:'PENDING_EXECUTION',reasonCode:'PENDING_EXECUTION',targetId:null}));
}
/** Under root lock: verify linear lineage, exact complete selected groups, no PREVIEW/legacy, no mixed group commits.
 * Every committed group is frozen. Failed attempts do NOT inflate the root denominator.
 * DB adapter must additionally verify actual committed business objects / unknown commit outcome before trusting receipts.
 */
export function reconcileLineage(identity:RootIdentity,root:readonly RowIdentity[],control:RootControl,attempts:readonly Attempt[]) {
  validateIdentity(identity); const groups=rootGroups(root), keys=[...groups.keys()];
  requireThat(positive(control.rootId)&&positive(control.headAttemptId)&&nonnegative(control.epoch)&&unique(attempts.map(a=>a.id)),'LINEAGE_INVALID');
  requireThat(control.fenceState==='ACTIVE'?control.activeAttemptId===control.headAttemptId&&control.processId!==null&&positive(control.processId)&&str(control.processToken):control.activeAttemptId===null&&control.processId===null&&control.processToken===null,'LINEAGE_INVALID');
  const map=new Map(attempts.map(a=>[a.id,a])); const chain:Attempt[]=[]; const seen=new Set<number>(); let id:number|null=control.headAttemptId;
  while(id!==null) { requireThat(!seen.has(id),'LINEAGE_CYCLE');seen.add(id);const a=map.get(id);requireThat(a && a.kind==='APPLY' && positive(a.id) && a.rootId===control.rootId && sameIdentity(a,identity),'LINEAGE_INVALID');chain.push(a);id=a.parentId; }
  chain.reverse(); requireThat(chain.length===attempts.length&&chain[0]?.id===control.rootId&&chain[0].parentId===null,'LINEAGE_INVALID');
  const completed=new Set<string>();const latest=new Map<string,Receipt>();
  chain.forEach((a,i)=>{
    requireThat(nonnegative(a.epoch)&&a.epoch<=control.epoch&&(i===0?a.epoch===0:a.epoch>chain[i-1].epoch),'LINEAGE_INVALID');
    requireThat((a.status==='RUNNING')===(control.activeAttemptId===a.id),'LINEAGE_INVALID');
    const expected=selectedRows(root,a.selectedGroups), counts=summarize(a.receipts,expected.map(r=>r.rowId));
    if(a.status!=='RUNNING') requireThat(counts.pending===0&&a.status===counts.status,'LINEAGE_INVALID');
    const byId=new Map(a.receipts.map(r=>[r.rowId,r]));
    for(const g of a.selectedGroups){
      requireThat(!completed.has(g),'COMPLETED_GROUP_REPLAY');
      const rows=groups.get(g)!;const rr=rows.map(r=>byId.get(r.rowId)!);const n=rr.filter(r=>successes.has(r.result)).length;
      requireThat(n===0||n===rr.length,'GROUP_ATOMICITY_VIOLATION');
      const pendingCount=rr.filter(r=>r.result==='PENDING_EXECUTION').length;
      requireThat(pendingCount===0||pendingCount===rr.length,'GROUP_ATOMICITY_VIOLATION');
      if(n===rr.length)completed.add(g);
      for(const r of rr)latest.set(r.rowId,r);
    }
  });
  const completedGroups=keys.filter(g=>completed.has(g)), remainingGroups=keys.filter(g=>!completed.has(g));
  if(control.fenceState==='TERMINATED') requireThat(remainingGroups.length===0,'FALSE_ROOT_COMPLETED');
  const rows=orderedRootRows(root).map(r=>latest.get(r.rowId)??{rowId:r.rowId,result:'NOT_EXECUTED' as const,reasonCode:'NOT_SELECTED_YET',targetId:null});
  return {rootId:control.rootId,identity:{...identity},completedGroups,remainingGroups,rows,rootSummary:summarize(rows,root.map(r=>r.rowId)),headAttemptId:control.headAttemptId,epoch:control.epoch};
}
export function assertRemaining(b:PlanBinding,c:RootControl,reconciliation:ReturnType<typeof reconcileLineage>) {
  requireThat(c.fenceState!=='ACTIVE' && c.activeAttemptId===null,'ROOT_BUSY');
  requireThat(c.fenceState!=='TERMINATED' && reconciliation.remainingGroups.length>0,'ROOT_TERMINATED');
  requireThat(sameIdentity(b,reconciliation.identity)&&reconciliation.rootId===c.rootId&&b.rootTaskId===c.rootId&&b.sourceTaskId===c.headAttemptId&&b.rootEpoch===c.epoch&&reconciliation.headAttemptId===c.headAttemptId&&reconciliation.epoch===c.epoch&&same(b.completedGroups,reconciliation.completedGroups)&&same(b.remainingGroups,reconciliation.remainingGroups)&&b.selectedGroups.every(g=>b.remainingGroups.includes(g)),'STALE_REMAINDER');
}
/** Lock and re-read root + preview first. The actual DB adapter consumes the approval and creates the attempt in ONE transaction. */
export function claimExecution(b:PlanBinding,root:readonly RowIdentity[],newAttemptId:number,processId:number,processToken:string,prior:RootControl|null,reconciliation:ReturnType<typeof reconcileLineage>|null,approvalStatus:string) {
  validateIdentity(b); requireThat(approvalStatus==='AUTHORIZED','APPROVAL_ALREADY_CONSUMED');
  requireThat(positive(newAttemptId)&&positive(processId)&&str(processToken),'INVALID_EXECUTION_IDENTITY');
  if(prior){requireThat(reconciliation!==null,'LINEAGE_INVALID');assertRemaining(b,prior,reconciliation);requireThat(newAttemptId!==prior.headAttemptId,'INVALID_EXECUTION_IDENTITY');}
  else requireThat(b.commandKind==='IMPORT'&&b.rootTaskId===null&&b.sourceTaskId===null&&b.rootEpoch===null&&reconciliation===null&&b.completedGroups.length===0&&same(b.remainingGroups,[...rootGroups(root).keys()]),'INVALID_ROOT_BINDING');
  const epoch=prior?prior.epoch+1:0;requireThat(nonnegative(epoch),'EPOCH_EXHAUSTED');
  const rootId=prior?.rootId??newAttemptId;
  const control:RootControl={rootId,headAttemptId:newAttemptId,activeAttemptId:newAttemptId,epoch,fenceState:'ACTIVE',processId,processToken};
  const attempt:Attempt={actorUserId:b.actorUserId,scope:b.scope,intent:b.intent,inputHash:b.inputHash,id:newAttemptId,rootId,parentId:prior?.headAttemptId??null,kind:'APPLY',epoch,status:'RUNNING',selectedGroups:[...b.selectedGroups],receipts:initialReceipts(root,b.selectedGroups)};
  return {control,attempt,claim:{rootId,attemptId:newAttemptId,epoch,processId,processToken} satisfies FenceClaim};
}
export function finalizeAttempt(c:RootControl,claim:FenceClaim,a:Attempt,root:readonly RowIdentity[],identity:RootIdentity,lineage:readonly Attempt[]) {
  assertFence(c,claim,a.status);
  requireThat(a.id===claim.attemptId&&a.rootId===claim.rootId&&a.epoch===claim.epoch,'FENCE_LOST');
  const before=reconcileLineage(identity,root,c,lineage);
  const actual=lineage.find(t=>t.id===a.id);requireThat(actual===a,'ATTEMPT_SNAPSHOT_MISMATCH');
  const summary=summarize(a.receipts,selectedRows(root,a.selectedGroups).map(r=>r.rowId));
  requireThat(summary.pending===0,'PENDING_RECEIPTS_REMAIN');
  const nextAttempt:Attempt={...a,status:summary.status};
  const nextControl:RootControl={...c,activeAttemptId:null,processId:null,processToken:null,fenceState:before.remainingGroups.length===0?'TERMINATED':'IDLE'};
  const after=reconcileLineage(identity,root,nextControl,lineage.map(t=>t.id===a.id?nextAttempt:t));
  return {attempt:nextAttempt,control:nextControl,attemptSummary:summary,rootSummary:after.rootSummary};
}
/** A verified termination is supplied ONLY by the trusted supervisor adapter, never parsed directly from caller JSON.
 * Pure function checks binding; it cannot establish OS provenance or prove that a process exited.
 */
export interface VerifiedTermination { rootId:number; attemptId:number; epoch:number; processId:number; processToken:string; abnormalExit:true; evidenceHash:string }
export function recoverAttempt(c:RootControl,a:Attempt,proof:VerifiedTermination,root:readonly RowIdentity[],identity:RootIdentity,lineage:readonly Attempt[]) {
  requireThat(proof.abnormalExit===true&&isHash(proof.evidenceHash),'TERMINATION_EVIDENCE_UNTRUSTED');
  assertFence(c,proof,a.status); requireThat(a.id===proof.attemptId&&a.epoch===proof.epoch&&a.rootId===proof.rootId,'TERMINATION_EVIDENCE_MISMATCH');
  reconcileLineage(identity,root,c,lineage);requireThat(lineage.find(t=>t.id===a.id)===a,'ATTEMPT_SNAPSHOT_MISMATCH');
  const receipts=a.receipts.map(r=>r.result==='PENDING_EXECUTION'?{rowId:r.rowId,result:'NOT_EXECUTED' as const,reasonCode:'INTERRUPTED',targetId:null}:r);
  const summary=summarize(receipts,selectedRows(root,a.selectedGroups).map(r=>r.rowId));
  const nextAttempt:Attempt={...a,status:summary.status,receipts};
  requireThat(Number.isSafeInteger(c.epoch+1),'EPOCH_EXHAUSTED');
  const nextControl:RootControl={...c,epoch:c.epoch+1,activeAttemptId:null,processId:null,processToken:null,fenceState:'IDLE'};
  const after=reconcileLineage(identity,root,nextControl,lineage.map(t=>t.id===a.id?nextAttempt:t));
  if(after.remainingGroups.length===0)nextControl.fenceState='TERMINATED';
  return {attempt:nextAttempt,control:nextControl,rootSummary:after.rootSummary,evidenceHash:proof.evidenceHash};
}
/** Compare actual locked snapshot, not caller-provided expected target/version. Adapter must collect all actual dependencies. */
export function dependencyHash(h:Hash,snapshot:Json):string { return hash(h,'DEPENDENCIES',snapshot); }
export function assertDependencies(h:Hash,approvedHash:string,actual:Json) {requireThat(isHash(approvedHash)&&dependencyHash(h,actual)===approvedHash,'TARGET_VERSION_CHANGED');}
export interface EvidenceState {
  issuer:string; sourceId:string; evidenceId:string; sourceVersion:number; stateVersion:number; contentSha256:string; locator:string;
  status:'VALID'|'REVOKED'; active:boolean; approvedByUserId:number; changedAt:string;
  scope:{subjectTypes:string[];brands:string[];models:string[];factTypes:string[];scopes:string[]};
}
export interface EvidenceClaim { subjectType:string; brand:string|null; model:string|null; factType:string; scope:string; locator:string }
export function assertEvidence(h:Hash,approved:EvidenceState,actual:EvidenceState|null,claim:EvidenceClaim) {
  requireThat(actual&&actual.active&&actual.status==='VALID'&&approved.active&&approved.status==='VALID'&&isHash(actual.contentSha256)&&positive(actual.sourceVersion)&&positive(actual.stateVersion)&&positive(actual.approvedByUserId),'EVIDENCE_CHANGED');
  requireThat(hash(h,'EVIDENCE',approved)===hash(h,'EVIDENCE',actual),'EVIDENCE_CHANGED');
  const s=actual.scope;
  requireThat(str(claim.locator)&&claim.locator===actual.locator&&s.subjectTypes.includes(claim.subjectType)&&s.factTypes.includes(claim.factType)&&s.scopes.includes(claim.scope),'EVIDENCE_SCOPE_DENIED');
  requireThat(s.brands.length===0||(claim.brand!==null&&s.brands.includes(claim.brand)),'EVIDENCE_SCOPE_DENIED');
  requireThat(s.models.length===0||(claim.model!==null&&s.models.includes(claim.model)),'EVIDENCE_SCOPE_DENIED');
}
export type CheckStatus='PASS'|'FAIL'|'BLOCKED'|'NOT_EXECUTED'|'PENDING_CLEANUP';
export interface Check {id:string;status:CheckStatus;evidenceHash:string|null}
export const CLEANUP_KEYS=['app_stopped','pg_stopped','task_ports_released','source_unchanged','task_processes_stopped'] as const;
/** Final aggregation after real cleanup. Pre-cleanup PASS for T22-5 is rejected, not silently accepted. */
export function finalizeChecks(expected:readonly string[],worker:readonly Check[],cleanup:Record<string,unknown>,cleanupEvidenceHash:string|null) {
  requireThat(expected.length>0&&expected.includes('T22-5')&&unique(expected)&&worker.length===expected.length&&unique(worker.map(x=>x.id))&&worker.every(x=>expected.includes(x.id)),'TEST_MATRIX_MISMATCH');
  const c=worker.find(x=>x.id==='T22-5')!;
  requireThat(c.status!=='PASS','PREMATURE_CLEANUP_PASS');
  const clean=CLEANUP_KEYS.every(k=>cleanup[k]===true)&&isHash(cleanupEvidenceHash);
  const checks=worker.map(x=>x.id==='T22-5'&&x.status==='PENDING_CLEANUP'?{...x,status:clean&&isHash(x.evidenceHash)?'PASS' as const:'BLOCKED' as const}:x);
  return {checks,cleanupEvidenceHash,pass:clean&&checks.every(x=>x.status==='PASS'&&isHash(x.evidenceHash))};
}
