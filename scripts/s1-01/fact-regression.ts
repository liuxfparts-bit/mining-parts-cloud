/** Directional regression for original A03-1/A04-1/A06-3, no database mocks or direct test projections. */
import { readFileSync,writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { prisma } from "../../src/lib/prisma";
const ROOT=process.cwd(),FIX=path.join(ROOT,"fixtures"),E=path.join(ROOT,"evidence");
const expected=JSON.parse(readFileSync(path.join(FIX,"EXPECTATIONS-FACT-REGRESSION.json"),"utf8"));
const env:NodeJS.ProcessEnv={...process.env,NODE_ENV:"production"};delete env.KPY_S1_FAULT_DATABASE_URL;
const checks:{id:string;pass:boolean;detail:unknown;evidence:string;evidenceHash:string}[]=[];
const check=(id:string,pass:unknown,detail:unknown)=>{if(!/^[A-Z0-9-]+$/.test(id)||checks.some(c=>c.id===id))throw Error("FACT_CHECK_ID_INVALID");const evidence="FACT-"+id+".json",raw=JSON.stringify({id,pass:pass===true,detail},null,2)+"\n";writeFileSync(path.join(E,evidence),raw,{flag:"wx"});const evidenceHash=createHash("sha256").update(raw).digest("hex");checks.push({id,pass:pass===true,detail,evidence,evidenceHash});if(pass!==true)throw Error(id)};
const fixture=(f:string)=>path.join(FIX,f);
const cli=(entry:string,args:string[])=>{
 const r=spawnSync(process.execPath,["--import","tsx",path.join(ROOT,"scripts/s1-01",entry+".ts"),...args],{cwd:ROOT,env,encoding:"utf8",timeout:90000,maxBuffer:2*1024*1024});
 let json:any=null;try{json=JSON.parse((r.stdout||"").trim()||(r.stderr||"").trim())}catch{}
 return {rc:r.status,json};
};
const task=(args:string[])=>cli("reliable-task",args);
const evidence=(args:string[])=>cli("reliable-evidence",args);
const reg=(id:string)=>evidence(["register","--file",fixture("evidence-"+id+"-v1.json"),"--scope",fixture("scope-"+id+"-v1.json")]);
async function http(q:string){
 const r=await fetch("http://127.0.0.1:3314/api/part-number/search?q="+encodeURIComponent(q),{redirect:"manual"});
 const body=await r.text();let parsed:any=null;try{parsed=JSON.parse(body)}catch{}
 return {status:r.status,body,ids:Array.isArray(parsed?.items)?parsed.items.map((x:any)=>x.id):null};
}
async function main(){
 let error:string|null=null;
 try{
  const input=fixture("FACT-REGRESSION.jsonl");
  for(const id of ["EV-C","EV-NAME","EV-FITMENT","EV-NAME-ALT"]){
    const r=reg(id);check("REG-"+id,r.rc===0&&r.json?.status==="REGISTERED",r);
  }
  const pre=task(["preview","--file",input,"--op","FACT-R3-P"]);
  const a=task(["authorize","--preview-task",String(pre.json?.taskId),"--digest",String(pre.json?.planDigest)]);
  const apply=task(["apply","--file",input,"--op","FACT-R3-A","--preview-task",String(pre.json?.taskId)]);
  check("FACT-COMMIT",pre.json?.status==="PREVIEWED"&&a.json?.status==="AUTHORIZED"&&apply.json?.status==="COMPLETED"&&apply.json?.rows?.length===1&&apply.json.rows[0].result==="APPLIED",{pre,a,apply});
  const id=Number(apply.json.rows[0].targetId);
  const facts=()=>prisma.s1FactVersion.findMany({where:{subjectType:"PART_NUMBER",subjectRef:String(id)},orderBy:[{factType:"asc"},{version:"asc"}]});
  const projections=()=>prisma.s1PublicProjection.findMany({where:{entityType:"PART_NUMBER",entityId:id},orderBy:{id:"asc"}});
   const initial=await facts(),relations=await prisma.partNumberEquipment.findMany({where:{partNumberId:id},include:{equipmentModel:true}});
  const scopeIds:Record<string,string>={PN_IDENTITY:"EV-C",NAME:"EV-NAME",FITMENT:"EV-FITMENT"};
   const refsMatch=(f:any,id:string)=>{const ref=f.evidenceRefs?.[0],expectedRef=JSON.parse(readFileSync(fixture("evidence-"+id+"-v1.json"),"utf8"));return Array.isArray(f.evidenceRefs)&&f.evidenceRefs.length===1&&["evidence_id","version","content_sha256","locator","classification"].every(k=>ref?.[k]===expectedRef[k]);};
   const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
  check("FACT-TYPES",initial.length===expected.facts.length&&expected.facts.every((type:string)=>initial.filter(f=>f.factType===type&&f.version===1&&f.active&&f.factVerificationStatus==="VERIFIED_TO_SCOPE").length===1),initial);
  check("FACT-REFS",initial.every(f=>refsMatch(f,scopeIds[f.factType]))&&relations.length===expected.initialRelations&&relations[0].equipmentModel.model==="M1",{initial,relations});
  const pub=task(["publish","--op","FACT-R3-PUB1","--pn",String(id),"--scenes","pn_search"]);
  const before=await http("SYN-FACT-R3-1"),published=await projections();
  check("PUBLIC-BEFORE",pub.json?.status==="COMPLETED"&&before.status===200&&before.ids?.includes(id)&&published.length===1&&published[0].active,{pub,before,published});
  // Compare complete records at the actual post-approval, pre-revoke boundary.
  const beforeRevoke=await facts(),beforeRevokeProjections=await projections();
  const expectedNameRef=JSON.parse(readFileSync(fixture("evidence-EV-NAME-v1.json"),"utf8"));
  const expectedReason="EVIDENCE_REVOKED:"+expectedNameRef.evidence_id+"@"+expectedNameRef.version+":"+expectedNameRef.content_sha256;
  const nameBefore=beforeRevoke.find(f=>f.factType==="NAME");
  const publicationDelta=initial.length===3&&beforeRevoke.length===3&&initial.every(f=>f.active&&f.publicEligibilityStatus==="NOT_ELIGIBLE"&&refsMatch(f,scopeIds[f.factType]))&&beforeRevoke.every(f=>f.active&&f.publicEligibilityStatus==="ELIGIBLE_BY_RULE"&&refsMatch(f,scopeIds[f.factType]))&&same(initial.map(f=>({...f,publicEligibilityStatus:"ELIGIBLE_BY_RULE"})),beforeRevoke);
  const projectionBound=pub.rc===0&&published.length===1&&same(published,beforeRevokeProjections)&&beforeRevokeProjections[0].active&&beforeRevokeProjections[0].scene==="pn_search"&&beforeRevokeProjections[0].entityType==="PART_NUMBER"&&beforeRevokeProjections[0].entityId===id&&beforeRevokeProjections[0].revision===1&&same(pub.json?.approved,[{partNumberId:id,scenes:["pn_search"],projectionIds:[beforeRevokeProjections[0].id]}])&&Array.isArray(beforeRevokeProjections[0].dependenciesJson)&&beforeRevokeProjections[0].dependenciesJson.length===3&&beforeRevoke.every(f=>(beforeRevokeProjections[0].dependenciesJson as any[]).some(dep=>dep.factId===f.factId&&dep.version===f.version));
  const revoke=evidence(["revoke","--file",fixture("evidence-EV-NAME-v1.json"),"--reason","FACT-REGRESSION"]);
  const revoked=await facts(),invalidated=await projections(),after=await http("SYN-FACT-R3-1");
  const nameAfter=revoked.find(f=>f.factType==="NAME");
  const exactRevoke=revoke.rc===0&&revoke.json?.action==="revoke"&&revoke.json?.status==="REVOKED"&&revoke.json?.affectedFacts===1&&revoke.json?.invalidatedProjections===1&&!!nameBefore&&same(revoke.json?.detail,[nameBefore.factId+"@"+nameBefore.version]);
  const unaffected=revoked.length===3&&revoked.filter(f=>f.active).map(f=>f.factType).sort().join(",")===expected.unchanged.slice().sort().join(",")&&same(beforeRevoke.filter(f=>f.factType!=="NAME"),revoked.filter(f=>f.factType!=="NAME"));
  const nameOnly=!!nameBefore&&!!nameAfter&&refsMatch(nameBefore,"EV-NAME")&&nameBefore.active&&nameBefore.revokedAt===null&&nameBefore.revokedReason===null&&nameAfter.revokedAt instanceof Date&&Number.isFinite(nameAfter.revokedAt.getTime())&&same({...nameBefore,active:false,revokedAt:nameAfter.revokedAt,revokedReason:expectedReason,publicEligibilityStatus:"NOT_ELIGIBLE"},nameAfter);
  const projectionOnly=beforeRevokeProjections.length===1&&invalidated.length===1&&beforeRevokeProjections[0].invalidatedAt===null&&beforeRevokeProjections[0].invalidatedReason===null&&!!nameAfter&&invalidated[0].invalidatedAt instanceof Date&&same(invalidated[0].invalidatedAt,nameAfter.revokedAt)&&same({...beforeRevokeProjections[0],active:false,invalidatedReason:expectedReason,invalidatedAt:invalidated[0].invalidatedAt},invalidated[0]);
  check("REVOKE-ONLY-NAME",publicationDelta&&projectionBound&&exactRevoke&&unaffected&&nameOnly&&projectionOnly,{initial,beforeRevoke,beforeRevokeProjections,pub,revoke,revoked,invalidated,expectedReason,assertions:{publicationDelta,projectionBound,exactRevoke,unaffected,nameOnly,projectionOnly}});
  check("PUBLIC-AFTER-REVOKE",after.status===200&&Array.isArray(after.ids)&&!after.ids.includes(id),after);
  const repub=task(["publish","--op","FACT-R3-PUB-BLOCK","--pn",String(id),"--scenes","pn_search"]);
  check("NO-RAW-REPUBLICATION",repub.rc!==0&&repub.json?.conflict==="FACT_REVOKED_PENDING_RESTORE",repub);
  const wrong=evidence(["restore","--revoked",fixture("evidence-EV-NAME-v1.json"),"--alternate",fixture("evidence-EV-C-v1.json"),"--scope",fixture("scope-EV-C-v1.json")]);
  check("CROSS-FACT-SUBSTITUTE-DENIED",wrong.rc!==0&&wrong.json?.conflict==="EVIDENCE_SCOPE_DENIED"&&same(revoked,await facts())&&same(invalidated,await projections()),wrong);
  const restored=evidence(["restore","--revoked",fixture("evidence-EV-NAME-v1.json"),"--alternate",fixture("evidence-EV-NAME-ALT-v1.json"),"--scope",fixture("scope-EV-NAME-ALT-v1.json")]);
  const history=await facts(),stillHidden=await http("SYN-FACT-R3-1"),restoredProjections=await projections();
  const oldName=history.find(f=>f.factType==="NAME"&&f.version===1),newName=history.find(f=>f.factType==="NAME"&&f.version===2);
  check("RESTORE-HISTORY",restored.json?.status==="RESTORED"&&restored.json?.affectedFacts===1&&history.length===4&&oldName?.active===false&&oldName.supersededByVersion===2&&newName?.active===true&&newName.factId===oldName.factId&&refsMatch(newName,"EV-NAME-ALT")&&newName.publicEligibilityStatus==="NOT_ELIGIBLE",{restored,history});
  check("RESTORE-NOT-PUBLISH",stillHidden.status===200&&Array.isArray(stillHidden.ids)&&!stillHidden.ids.includes(id)&&same(invalidated,restoredProjections),{stillHidden,restoredProjections});
  const oldReg=reg("EV-NAME");check("REVOKED-NOT-REACTIVATED",oldReg.rc!==0&&oldReg.json?.conflict==="EVIDENCE_REVOKED",oldReg);
  const approved=task(["publish","--op","FACT-R3-PUB2","--pn",String(id),"--scenes","pn_search"]),visible=await http("SYN-FACT-R3-1");
  check("REAPPROVED-VISIBLE",approved.json?.status==="COMPLETED"&&visible.status===200&&visible.ids?.includes(id),{approved,visible});
 }catch(e:any){error=String(e?.message||e)}
 finally{
   await prisma.$disconnect();
   const expectedIds=["REG-EV-C","REG-EV-NAME","REG-EV-FITMENT","REG-EV-NAME-ALT","FACT-COMMIT","FACT-TYPES","FACT-REFS","PUBLIC-BEFORE","REVOKE-ONLY-NAME","PUBLIC-AFTER-REVOKE","NO-RAW-REPUBLICATION","CROSS-FACT-SUBSTITUTE-DENIED","RESTORE-HISTORY","RESTORE-NOT-PUBLISH","REVOKED-NOT-REACTIVATED","REAPPROVED-VISIBLE"];
    const result={expectedIds,all_pass:error===null&&JSON.stringify(checks.map(c=>c.id))===JSON.stringify(expectedIds)&&checks.every(c=>c.pass),error,checks,expected};
   writeFileSync(path.join(E,"FACT-REGRESSION-RESULTS.json"),JSON.stringify(result,null,2)+"\n");
   console.log(JSON.stringify({all_pass:result.all_pass,checks:checks.length,error}));process.exitCode=result.all_pass?0:2;
 }
}
main().catch(e=>{console.error(String(e?.message||e));process.exitCode=3});
