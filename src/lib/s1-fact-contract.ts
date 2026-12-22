/** S1 explicit fact claims; pure, with no I/O or database state. */
import { canonicalHash, canonicalize, HASH_DOMAINS, type Json } from "./s1-canonical";
import { assertEvidence, type EvidenceState, type Hash } from "./s1-task-invariants";
import type { BatchRow, EvidenceRef } from "./s1-knowledge";
type FactType="PN_IDENTITY"|"NAME"|"FITMENT";
export interface FactIntent {type:FactType; value:Json; models:(string|null)[]}
export interface FactBinding extends FactIntent {refs:EvidenceRef[]}
export function deny(code:string):never {const e:any=new Error(code);e.code=code;throw e}
const eq=(a:any,b:any)=>canonicalize(a as Json)===canonicalize(b as Json);
export function factIntents(row:BatchRow,normalized:string|null,brand:string|null):FactIntent[] {
 const types=row.verification?.fact_types;
 if(!Array.isArray(types)||!types.length||!row.verification?.scope||new Set(types).size!==types.length||!types.includes("PN_IDENTITY")||types.some(t=>!["PN_IDENTITY","NAME","FITMENT"].includes(t)))deny("FACT_SCOPE_NOT_CONFIRMED");
 const model=(row.model_ref||row.raw_model||"").trim()||null;
 const rels=row.relations||[];
 const relModels=[...new Set(rels.map(r=>r.model||""))].sort();
 if(rels.length&&(!types.includes("FITMENT")||relModels.some(m=>!m)))deny("FACT_SCOPE_NOT_CONFIRMED");
 if(types.includes("FITMENT")&&!rels.length)deny("FACT_SCOPE_NOT_CONFIRMED");
 const out:FactIntent[]=[{type:"PN_IDENTITY",value:{number:String(row.raw_number||"").trim(),brand,normalized},models:[model]}];
 if(types.includes("NAME")){
   if(!String(row.name_cn||row.raw_name||row.name_en||"").trim())deny("FACT_SCOPE_NOT_CONFIRMED");
   out.push({type:"NAME",value:{nameCn:row.name_cn??row.raw_name??null,nameEn:row.name_en??null},models:[model]});
 }
 if(types.includes("FITMENT"))out.push({type:"FITMENT",value:{relations:rels as unknown as Json},models:relModels});
 return out;
}
/** Every reference must match its approved/current state. Select the references supporting each actual claim; no implicit cross-fact authority. */
export function bindFactEvidence(intents:FactIntent[],refs:EvidenceRef[],approved:(EvidenceState|null)[],actual:(EvidenceState|null)[],brand:string|null,scope:string):FactBinding[]{
 if(!intents.length||!refs.length||approved.length!==refs.length||actual.length!==refs.length)deny("EVIDENCE_CHANGED");
 const seen=new Set<string>();
 for(let i=0;i<refs.length;i++){
   const r=refs[i],a=approved[i],b=actual[i];
   const k=canonicalize([r.evidence_id,r.version,r.content_sha256,r.locator]);
   if(seen.has(k)||!a||!b||!a.active||!b.active||a.status!=="VALID"||b.status!=="VALID"||!eq(a,b)||r.evidence_id!==a.evidenceId||r.version!==a.sourceVersion||r.content_sha256!==a.contentSha256)deny("EVIDENCE_CHANGED");
   if(!r.locator||r.locator!==a.locator)deny("EVIDENCE_SCOPE_DENIED");
   seen.add(k);
 }
 const used=new Set<number>();
 const bindings=intents.map(f=>{
   const inds=new Set<number>();
   for(const model of f.models){
     const matches:number[]=[];
     for(let i=0;i<refs.length;i++){
       try{assertEvidence(canonicalHash as unknown as Hash,approved[i]!,actual[i],{subjectType:"PART_NUMBER",brand,model,factType:f.type,scope,locator:refs[i].locator});matches.push(i)}
       catch(e:any){if(e?.code!=="EVIDENCE_SCOPE_DENIED")throw e}
     }
     if(!matches.length)deny("EVIDENCE_SCOPE_DENIED");
     matches.forEach(i=>{inds.add(i);used.add(i)});
   }
   return {...f,refs:[...inds].sort((a,b)=>a-b).map(i=>refs[i])};
 });
 if(used.size!==refs.length)deny("EVIDENCE_SCOPE_DENIED");
 return bindings;
}
/**
 * CLEAN-START-01-FINAL / F1: REAL evidence uses the SAME trusted registry, scope
 * authorization, version check and revocation path as SYNTHETIC evidence.
 *
 * No positional/round-robin fallback: an evidence ref is attached to a fact only
 * when its registered scope (subjectType/brand/model/factType/scope/locator)
 * explicitly authorizes that claim. One evidence may authorize several facts,
 * but never every fact unconditionally. Missing / wrong-hash / revoked /
 * out-of-scope evidence is rejected with the exact contract reason codes.
 */
export function bindRealFactEvidence(
 intents:FactIntent[], refs:EvidenceRef[],
 approved:(EvidenceState|null)[], actual:(EvidenceState|null)[],
 brand:string|null, scope:string
):FactBinding[]{
 if(scope!=="S1_REAL")deny("EVIDENCE_SCOPE_DENIED");
 return bindFactEvidence(intents,refs,approved,actual,brand,scope);
}
export function declarationKey(sourceId:string,sourceVersion:string,rowId:string):string {
 if(!sourceId||!sourceVersion||!rowId)deny("INPUT_INVALID");
 return canonicalHash("KPY-S1-v1/SOURCE-DECLARATION","KPY-S1-CTRL-1",{sourceId,sourceVersion,rowId});
}
export function newFactId(subjectRef:string,type:string,scope:string,sourceId:string,sourceVersion:string,rowId:string):string{
 return "S1FN:"+canonicalHash(HASH_DOMAINS.FACT,"KPY-S1-CTRL-1",{subjectRef,factType:type,scope,sourceId,sourceVersion,rowId});
}
export function assertSourceDeclaration(rows:readonly {subjectRef:string;dependenciesJson:any}[],rowHash:string,contentHash:string,targetId:number|null):void{
 for(const f of rows){
   const d=f.dependenciesJson;
   if(!d||d.sourceRowHash!==rowHash||d.sourceContentSha256!==contentHash||targetId===null||f.subjectRef!==String(targetId))deny("SOURCE_IDENTITY_CONFLICT");
 }
}
export function exactDependency(deps:any,factId:string,version:number):boolean{
 return Array.isArray(deps)&&deps.some(d=>d&&d.factId===factId&&d.version===version);
}
