'use strict';
// Only launched by the C1 ephemeral PG16 driver. Real Prisma, in-process handlers.
const req = require('node:module').createRequire(process.cwd()+'/package.json');
const {PrismaClient} = req('@prisma/client');
const {runtime,assert,plain} = req('./ci/db-bootstrap/rfq-runtime.cjs');
const {workbook,goodFile,proposed}=req('./ci/db-bootstrap/rfq-fixture.cjs');
const env=process.env, before=env.C1_MODE==='before';
assert.ok(['before','after'].includes(env.C1_MODE));
assert.ok(/^kpy_[a-f0-9]{24}$/.test(env.C1_MARKER));
function connect(role) {
  const uri=new URL(role==='application'?env.C1_URL:env.C1_AUDIT);
  assert.ok(uri.protocol==='postgresql:' && uri.hostname==='127.0.0.1' && uri.port &&
    /^\/empty_[0-9a-f]{12}$/.test(uri.pathname) && uri.username===role && uri.search==='?schema=public');
  uri.searchParams.set('connection_limit','2');
  return new PrismaClient({datasourceUrl:uri.href,log:[]});
}
const app=connect('application'), other=connect('application'), audit=connect('auditor');
const clients=[app,other,audit];
const sql=(db,query,...values)=>db.$queryRawUnsafe(query,...values); // fixed SQL texts only
async function identify() {
  for (const [i,db] of clients.entries()) {
    const [r]=await sql(db,"SELECT current_setting('cluster_name') AS marker,current_database() AS db,current_user AS role,system_identifier::text AS sys,current_setting('transaction_isolation') AS iso,pg_backend_pid() AS pid FROM pg_control_system()");
    assert.ok(r.marker===env.C1_MARKER && r.sys===env.C1_SYSTEM && r.iso==='read committed' &&
      r.role===(i===2?'auditor':'application') && '/'+r.db===new URL(env.C1_URL).pathname);
    console.log('verified PG',i,r.role,r.iso,'pid',r.pid);
  }
  for(const k of ['user','supplier','rFQ','quote','quoteItem','rFQInvitation','bulkImportBatch'])
    assert.equal(await audit[k].count(),0);
}
const user={id:1,email:'synthetic@example.test',name:'Synthetic',supplierId:42,role:'SUPPLIER',sessionVersion:2};
const fresh={role:'SUPPLIER',status:'ACTIVE',supplierId:42,sessionVersion:2};
const changes={inactive:{status:'DISABLED'},rebound:{supplierId:7},role:{role:'BUYER'},unbound:{supplierId:null},logout:{sessionVersion:3}};
const codes={inactive:'SUPPLIER_ACCOUNT_INACTIVE',rebound:'SUPPLIER_BINDING_CHANGED',role:'SUPPLIER_ROLE_REQUIRED',unbound:'SUPPLIER_NOT_BOUND',logout:'UNAUTHORIZED',missing:'UNAUTHORIZED'};
const attachment=JSON.stringify([goodFile]);
const token='synthetic-test';
async function seed() {
  for(const id of [42,7]) await other.supplier.create({data:{id,name:'Fixture '+id,slug:'fixture-'+id,
    mainBusiness:'parts',verifiedStatus:'VERIFIED',approvedBy:3,approvedAt:new Date(),businessLicense:'fixture'}});
  await other.user.create({data:user});
  await other.rFQ.create({data:{id:9,title:'Synthetic only',description:'test',contactName:'Synthetic',
    contactPhone:'fixture',businessAuthenticity:'REAL',items:{create:{id:100,quantity:4,partNumberStr:'00600457-0039',productName:'Spare'}}}});
  await other.rFQInvitation.create({data:{rfqId:9,supplierId:42,token,status:'VIEWED',businessAuthenticity:'REAL'}});
}
async function reset(scope,exists=true) {
  await other.user.upsert({where:{id:1},create:user,update:fresh});
  await other.rFQ.update({where:{id:9},data:{status:exists?'QUOTED':'COLLECTING',visibility:scope,
    matchedSuppliers:scope==='PUBLIC'?null:'[42,7]'}});
  await other.rFQInvitation.update({where:{token},data:{status:'VIEWED',respondedAt:null}});
  await other.quote.deleteMany({});
  if(exists)await other.quote.create({data:{rfqId:9,supplierId:42,status:'PENDING',attachments:attachment,
    quotedCount:1,totalAmount:28,businessAuthenticity:'REAL',items:{create:{...proposed,quantity:4,unitPrice:7}}}});
}
async function snapshot() {
  const out={};
  for(const k of ['quote','quoteItem','rFQ','rFQItem','rFQInvitation','bulkImportBatch'])
    out[k]=await audit[k].findMany({orderBy:{id:'asc'}});
  return plain(out);
}
function api(db=app) {
  const events=[];
  const {load}=runtime(db,()=>({user:{id:'1',email:user.email,role:'SUPPLIER',sessionVersion:2}}),events);
  const bulk=load('app/api/bulk/quotes/route.ts');
  const route=load('app/api/quote/route.ts');
  const send=async(handler,fields)=>{
    const response=await handler.POST({formData:async()=>new Map(Object.entries(fields))});
    return {status:response.status,body:await response.json()};
  };
  return {events,template:()=>bulk.GET({nextUrl:new URL('http://localhost/api/bulk/quotes?rfqId=9')}),
    direct:(attachments=attachment)=>send(route,{rfqId:'9',supplierId:'7',items:JSON.stringify([proposed]),attachments}),
    preview:file=>send(bulk,{file,mode:'preview'}),confirm:(file,token)=>send(bulk,{file,mode:'confirm',token})};
}
let file;
async function prepare(excel,ctrl=api()){
  if(!excel)return ctrl.direct;
  const p=await ctrl.preview(file);
  assert.equal(p.status,200);
  assert.equal(p.body.summary.quoted,1);
  return ()=>ctrl.confirm(file,p.body.token);
}
async function blocked(observer,pid) {
  const limit=Date.now()+3400;
  do {
    const rows=await sql(observer,"SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND $1::int=ANY(pg_blocking_pids(pid))",pid);
    if(rows.length) return rows[0].pid;
    await new Promise(resolve=>setTimeout(resolve,15));
  }while(Date.now()<limit);
  throw Error('no observed wait');
}
async function waiting(excel,scope,change,preview=false) {
  await reset(scope);
  const ctrl=api(),call=preview?()=>ctrl.preview(file):await prepare(excel,ctrl);
  const prior=await snapshot();
  let task,waitingPid,blocker;
  await other.$transaction(async tx=>{
    const [row]=await sql(tx,'SELECT pg_backend_pid() AS pid FROM "RFQ" WHERE id=9 FOR UPDATE');
    blocker=row.pid;
    task=call();
    waitingPid=await blocked(audit,blocker);
    if(change==='missing')await tx.user.delete({where:{id:1}});
    else await tx.user.update({where:{id:1},data:changes[change]});
  },{timeout:9000});
  const res=await task;
  const same=JSON.stringify(prior)===JSON.stringify(await snapshot())&&!ctrl.events.length;
  const expected=['logout','missing'].includes(change)?401:403;
  console.log('RACE',scope,preview?'preview':excel?'excel':'ordinary',change,blocker,'blocked',waitingPid,
    res.status,res.body.code||'-','noChange',same);
  if(!before)assert.ok(res.status===expected && res.body.code===codes[change] && same);
  return Number(!same || res.status!==expected);
}
async function reverse(excel){
  await reset('PUBLIC');
  const run=api();
  const call=await prepare(excel,run);
  let revocation,pid;
  await other.$transaction(async tx=>{
    const [r]=await sql(tx,'SELECT pg_backend_pid() AS pid FROM "Quote" WHERE "rfqId"=9 FOR UPDATE');
    const pending=call();
    pid=await blocked(audit,r.pid);
    revocation=app.user.update({where:{id:1},data:changes.inactive}).then(()=>true);
    const next=await blocked(audit,pid);
    console.log('quote first wait chain',r.pid,pid,next);
    run.pending=pending;
  },{timeout:9500});
  assert.equal((await run.pending).status,200);
  assert.equal(await revocation,true);
  const saved=await snapshot();
  assert.equal(saved.quote[0].totalAmount,40);
  assert.equal((await call()).status,403);
  assert.deepEqual(await snapshot(),saved);
  console.log('REVERSE',excel,'PASS');
}
// Reproduce rollback, lock timeout, and a fault after claim without production hooks.
async function rollbackCheck(excel){
  await reset('PUBLIC');
  const call=await prepare(excel);
  let pending;
  const rollback=new Error('intentional rollback');
  await assert.rejects(other.$transaction(async tx=>{
    const [row]=await sql(tx,'SELECT pg_backend_pid() AS pid FROM "RFQ" WHERE id=9 FOR UPDATE');
    await tx.user.update({where:{id:1},data:changes.inactive});
    pending=call();
    await blocked(audit,row.pid);
    throw rollback;
  }),e=>e===rollback);
  assert.equal((await pending).status,200);
  assert.equal((await snapshot()).quote[0].totalAmount,40);
  console.log('REVOCATION ROLLBACK',excel,'PASS');
}
function wrapTx(setup){
  return new Proxy(app,{get:(db,k)=>k==='$transaction'?
    (fn,opts)=>db.$transaction(async tx=>fn(await setup(tx)),opts):db[k]});
}
async function timeoutCheck(excel){
  await reset('PUBLIC');
  const control=api(wrapTx(async tx=>{
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout='500ms'");
    return tx;
  }));
  const call=await prepare(excel,control);
  const prior=await snapshot();
  await other.$transaction(async tx=>{
    const [row]=await sql(tx,'SELECT pg_backend_pid() AS pid FROM "RFQ" WHERE id=9 FOR UPDATE');
    const pending=call().then(r=>[r.status,r.body.code],e=>[e.code,e.meta?.code]);
    await blocked(audit,row.pid);
    const response=await pending;
    assert.deepEqual(response,[409,'QUOTE_LOCK_TIMEOUT']);
    console.log('LOCK TIMEOUT',excel,response);
  });
  assert.deepEqual(await snapshot(),prior);
  assert.equal(control.events.length,0);
}
async function faultCheck(){
  await reset('PUBLIC');
  let hit=false;
  const ctrl=api(wrapTx(async tx=>new Proxy(tx,{get:(db,k)=>k==='quoteItem'?
    new Proxy(db.quoteItem,{get:(lines,field)=>field==='create'?async()=>{
      hit=true;throw Error('interrupted after claim');
    }:lines[field]}):db[k]})));
  const call=await prepare(true,ctrl);
  const prior=await snapshot();
  await assert.rejects(call(),/interrupted after claim/);
  assert.equal(hit,true);
  assert.deepEqual(await snapshot(),prior);
  assert.equal(ctrl.events.length,0);
  console.log('POST-CLAIM ROLLBACK PASS');
}
async function qualificationCases(){
  for(const excel of [false,true])for(const kind of ['closed','test','disabled','pending','time','by','license','member','rejected']){
    await reset('PUBLIC');
    const ctrl=api(),call=await prepare(excel,ctrl),prior=await snapshot();
    let task;
    await other.$transaction(async tx=>{
      const [row]=await sql(tx,'SELECT pg_backend_pid() AS pid FROM "RFQ" WHERE id=9 FOR UPDATE');
      task=call();await blocked(audit,row.pid);
      if(kind==='closed'||kind==='test') await tx.rFQ.update({where:{id:9},data:kind==='closed'?{status:'CLOSED'}:{businessAuthenticity:'TEST'}});
      else if(kind==='member')await tx.user.create({data:{...user,id:99,email:'other@example.test',status:'DISABLED'}});
      else await tx.supplier.update({where:{id:42},data:({
        pending:{verifiedStatus:'PENDING'},time:{approvedAt:null},by:{approvedBy:null},license:{businessLicense:null},
        disabled:{verifiedStatus:'DISABLED'},rejected:{verifiedStatus:'REJECTED'}
      })[kind]});
    });
    const r=await task;
    assert.equal(r.status,kind==='closed'?400:403);
    const after=await snapshot();
    if(['closed','test'].includes(kind)) {
      assert.equal(after.rFQ[0].status,kind==='closed'?'CLOSED':'QUOTED');
      assert.equal(after.rFQ[0].businessAuthenticity,kind==='test'?'TEST':'REAL');
      delete after.rFQ;delete prior.rFQ;
    }
    assert.deepEqual(after,prior);
    assert.equal(ctrl.events.length,0);
    await other.rFQ.update({where:{id:9},data:{businessAuthenticity:'REAL'}});
    await other.supplier.update({where:{id:42},data:{verifiedStatus:'VERIFIED',approvedAt:new Date(),approvedBy:3,businessLicense:'fixture'}});
    if(kind==='member')await other.user.delete({where:{id:99}});
    console.log('QUAL',excel,kind,r.status,r.body.code,'PASS');
  }
}

async function staleAttachment(){
  await reset('PUBLIC');
  const ctrl=api(),prior=await snapshot();
  let pending;
  await other.$transaction(async tx=>{
    const [r]=await sql(tx,'SELECT pg_backend_pid() AS pid FROM "RFQ" WHERE id=9 FOR UPDATE');
    pending=ctrl.direct();
    await blocked(audit,r.pid);
    await tx.quote.updateMany({where:{rfqId:9,supplierId:42},data:{attachments:'[]'}});
  });
  const response=await pending;
  assert.equal(response.status,409);
  assert.equal(response.body.code,'QUOTE_ATTACHMENT_CHANGED');
  const final=await snapshot();
  assert.equal(final.quote[0].attachments,'[]');
  prior.quote[0].attachments='[]';
  prior.quote[0].updatedAt=final.quote[0].updatedAt;
  assert.deepEqual(final,prior);
  assert.equal(ctrl.events.length,0);
  console.log('STALE ATTACHMENT 409 PASS');
  for(const bad of [goodFile.replace('supplier-42','supplier-7'),goodFile.replace('quote-attachment','product-image')]){
    const res=await ctrl.direct(JSON.stringify([bad]));
    assert.equal(res.status,400);
    assert.deepEqual(await snapshot(),final);
  }
  console.log('FOREIGN AND WRONG PURPOSE 400 PASS');
}

async function main(){
  await identify();await seed();
  file=await workbook(api());
  for(const scope of ['PUBLIC','MATCHED_SUPPLIERS'])for(const excel of [false,true]){
    for(const exists of [false,true]){
      await reset(scope,exists);
      const call=await prepare(excel);
      const res=await call();assert.equal(res.status,200);
      const now=await snapshot();
      assert.equal(now.quote.length,1);assert.equal(now.quote[0].totalAmount,40);
      assert.equal(now.quote[0].supplierId,42);assert.equal(now.quoteItem[0].quantity,4);
      assert.equal(now.rFQInvitation[0].status,'QUOTED');
      if(exists)assert.equal(now.quote[0].attachments,attachment);
      console.log('POSITIVE',scope,excel,exists,'PASS');
    }
  }
  let bad=0;
  for(const scope of ['PUBLIC','MATCHED_SUPPLIERS'])for(const excel of [false,true])
    for(const change of ['inactive','rebound'])bad+=await waiting(excel,scope,change);
  console.log('GAP-02 failures',bad,'of 8');
  if(before){assert.equal(bad,6);process.exitCode=1;return;}
  for(const excel of [false,true]){
    for(const change of ['role','unbound','logout','missing'])await waiting(excel,'PUBLIC',change);
    await reverse(excel);
  }
  for(const change of ['inactive','rebound'])await waiting(true,'PUBLIC',change,true);
  await reset('PUBLIC');
  const call=await prepare(true);
  const results=(await Promise.all([call(),call()])).map(x=>x.status).sort();
  assert.ok(results[0]===200 && [400,409].includes(results[1]));
  const end=await snapshot();
  assert.equal(end.quote.length,1);assert.equal(end.quoteItem.length,1);assert.equal(end.quote[0].totalAmount,40);
  console.log('DUPLICATE',results.join('/'),'PASS');
  await qualificationCases();
  for(const excel of [false,true]){ await rollbackCheck(excel); await timeoutCheck(excel); }
  await faultCheck();
  await staleAttachment();
  console.log('C1-PG PASS');
}
main().catch(e=>{
  console.error('FAIL',e.name,e.code||'',String(e.message).split('\n').filter(l=>!l.includes('://')).slice(-4).join(' ').slice(-240),
    String(e.stack).split('\n').filter(l=>l.includes('c1-pg.cjs:')).slice(0,2));
  process.exitCode=2;
}).finally(async()=>{await Promise.all(clients.map(c=>c.$disconnect()))});
