/** Root-owned frozen synthetic evidence bytes, not a user-supplied registry. */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { rootOwnedPath } from "./s1-controller-guards";
import { canonicalize,parseJsonStrict,type Json } from "./s1-canonical";
import type { EvidenceIdentity,EvidenceScope } from "./s1-evidence-registry";
import { deny } from "./s1-fact-contract";
const ROOT="/work/fixtures";
export interface AuthorityEntry {identity:EvidenceIdentity;scope:EvidenceScope;body:string;registrationAllowed:boolean}
export function verifyEntry(entry:AuthorityEntry,identity:EvidenceIdentity,scope:EvidenceScope|null,body:Buffer,requireRegistration:boolean):EvidenceScope{
 if(!entry||canonicalize(entry.identity as unknown as Json)!==canonicalize(identity as unknown as Json))deny("EVIDENCE_IDENTITY_CONFLICT");
 if(requireRegistration&&!entry.registrationAllowed)deny("EVIDENCE_IDENTITY_NOT_FOUND");
 if(createHash("sha256").update(body).digest("hex")!==identity.contentSha256)deny("EVIDENCE_BYTES_CHANGED");
 if(scope&&canonicalize(scope as unknown as Json)!==canonicalize(entry.scope as unknown as Json))deny("EVIDENCE_SCOPE_DENIED");
 return entry.scope;
}
export function frozenEvidence(identity:EvidenceIdentity,scope:EvidenceScope|null,requireRegistration=true):EvidenceScope{
 for(const d of ["/","/work",ROOT,ROOT+"/evidence-bodies"])rootOwnedPath(d,true);
 const p=ROOT+"/EVIDENCE-AUTHORITY.json";rootOwnedPath(p,false);
 const list=parseJsonStrict(readFileSync(p,"utf8")) as unknown as AuthorityEntry[];
 if(!Array.isArray(list))deny("EVIDENCE_AUTHORITY_INVALID");
 const matches=list.filter(e=>e.identity.evidenceId===identity.evidenceId&&e.identity.version===identity.version);
 if(matches.length!==1)deny("EVIDENCE_IDENTITY_NOT_FOUND");
 const e=matches[0];if(!/^[A-Z0-9-]+@\d+\.txt$/.test(e.body))deny("EVIDENCE_AUTHORITY_INVALID");
 const b=ROOT+"/evidence-bodies/"+e.body;rootOwnedPath(b,false);
 return verifyEntry(e,identity,scope,readFileSync(b),requireRegistration);
}
