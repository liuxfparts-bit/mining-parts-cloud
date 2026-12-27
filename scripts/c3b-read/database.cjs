'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PrismaClient}=require('@prisma/client');
const {runtime,plain,nodes}=require('./runtime.cjs');
const XLSX=require('xlsx'),ExcelJS=require('exceljs');
const uri=new URL(process.env.C3B_URL);
assert.equal(uri.hostname,'127.0.0.1');assert.equal(uri.port,process.env.C3B_PORT);assert.match(uri.pathname,/^\/empty_[a-f0-9]+$/);
const db=new PrismaClient({datasourceUrl:uri.href,log:[]}),other=new PrismaClient({datasourceUrl:uri.href,log:[]});
const out=process.env.C3B_OUT,results=[];
const mark=(id,detail)=>{results.push({id,status:'PASS',detail});console.log(id,'PASS',detail);};
const session=id=>({user:{id:String(id),sessionVersion:2,email:id===1?'synthetic@example.test':id===2?'supplier7@example.test':'synthetic-buyer@example.test'}});
const rt=id=>runtime(db,()=>session(id));
const json=async response=>({status:response.status,body:await response.json()});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function request(rfqId,items,extras={}){
 const fd=new FormData();fd.set('rfqId',String(rfqId));fd.set('items',JSON.stringify(items));for(const [k,v]of Object.entries(extras))fd.set(k,String(v));
 return json(await rt(1).load('app/api/quote/route.ts').POST({formData:async()=>fd}));
}
async function bulk(file,mode='preview',token,extras={}){
 const fd=new FormData();fd.set('file',file);fd.set('mode',mode);if(token)fd.set('token',token);for(const [k,v]of Object.entries(extras))fd.set(k,String(v));
 return json(await rt(1).load('app/api/bulk/quotes/route.ts').POST({formData:async()=>fd}));
}
async function newRfq(id){
 return db.rFQ.create({data:{id,userID:10,companyID:100,title:'Synthetic resume '+id,description:'fixture',contactName:'Synthetic',status:'COLLECTING',visibility:'PUBLIC',businessAuthenticity:'REAL',expiresAt:new Date('2000-01-01T00:00:00Z'),items:{create:{id:id*100,quantity:4,seq:1,partNumberStr:'000'+id,productName:'Part'}}}});
}
async function excel(id){
 const res=await rt(1).load('app/api/bulk/quotes/route.ts').GET({nextUrl:new URL('http://localhost/api/bulk/quotes?rfqId='+id)});assert.equal(res.status,200);
 const wb=XLSX.read(Buffer.from(await res.arrayBuffer()),{type:'buffer'}),ws=wb.Sheets[wb.SheetNames[0]];
 ws.F2={t:'n',v:12};ws.G2={t:'s',v:'USD'};ws.I2={t:'s',v:'oem'};
 return new File([XLSX.write(wb,{type:'buffer',bookType:'xlsx'})],'synthetic.xlsx');
}
async function main(){
 const [identity]=await db.$queryRaw`SELECT current_setting('cluster_name') AS marker,(SELECT system_identifier::text FROM pg_control_system()) AS system,session_user AS role,inet_server_port() AS port,host(inet_server_addr()) AS host`;
 assert.deepEqual(identity,{marker:process.env.C3B_MARKER,system:process.env.C3B_SYSTEM,role:'application',port:Number(process.env.C3B_PORT),host:'127.0.0.1'});
 mark('DB-IDENTITY','marker/system/role/port/loopback matched');
 await db.user.create({data:{id:2,email:'supplier7@example.test',role:'SUPPLIER',status:'ACTIVE',supplierId:7,sessionVersion:2}});
 const c=rt(1).lib('rfq-comparison'),l=rt(1).lib('quote-lifecycle');
 const series=await db.quote.findMany({where:{rfqId:9,supplierId:7},orderBy:{versionNo:'asc'},include:{items:true,supplier:true}});
 assert.deepEqual(series.map(q=>q.versionNo),[1,2,3]);assert.equal(series[0].id,2);
 const latest=series[2];await db.quoteItem.create({data:{quoteId:latest.id,rfqItemId:100,quantity:4,unitPrice:3,currency:'USD'}});
 const quotes=await db.quote.findMany({where:{rfqId:9},include:{items:true,supplier:true}});
 assert.equal(l.latestQuoteVersions(quotes).filter(q=>q.supplierId===7)[0].id,latest.id);
 assert.deepEqual(plain(c.summarizeQuoteParticipation({businessAuthenticity:'REAL',status:'QUOTED'},quotes)),{current:2,historical:2,selected:0});
 assert.equal(c.buildSupplierColumns(quotes).length,2);assert.equal(c.buildItemQuoteSummary({id:100,quantity:4},quotes).supplierCount,2);
 const historyBefore=JSON.stringify(await db.quote.findUnique({where:{id:2},include:{items:true}}));
 const tree=await rt(2).load('app/supplier/quotes/[id]/page.tsx').default({params:{id:'2'}});
 assert.match(JSON.stringify(tree),/V/);assert.ok(!JSON.stringify(tree).includes('/supplier/quotes/'+latest.id));
 await assert.rejects(rt(1).load('app/supplier/quotes/[id]/page.tsx').default({params:{id:'2'}}),/NOT_FOUND/);
 assert.equal((await rt(2).lib('quote-selection').withdrawQuoteForSupplier(2,7)).idempotent,true);
 await assert.rejects(rt(10).lib('quote-selection').acceptQuoteForBuyer(9,2,10),/版本已变化/);
 assert.equal(JSON.stringify(await db.quote.findUnique({where:{id:2},include:{items:true}})),historyBefore);
 mark('DB-HISTORY','original ID/history links, supplier cross-account denied, old withdrawal idempotent, stale acceptance denied; V1 unchanged');

 // Exact attachment authorization is tested against real SQL; no file-byte read is claimed.
 const url='/uploads/quote-attachment/supplier-7/1234-aaaaaaaaaaaa.pdf';
 for(let n=0;n<25;n++){
  const rfqId=1000+n;await newRfq(rfqId);
  await db.quote.create({data:{rfqId,supplierId:42,businessAuthenticity:'REAL',attachments:JSON.stringify([url+'.similar-'+n])}});
 }
 const canRead=rt(1).load('app/uploads/[...path]/route.ts').canReadQuoteUpload;
 const owner={id:10,role:'BUYER',status:'ACTIVE',buyerCompanyId:100,supplierId:null};
 const colleague={...owner,id:11};
 assert.equal(await canRead(url,owner),true);
 assert.equal(await canRead(url,colleague),false);
 assert.equal(await canRead(url,{...colleague,buyerCompanyId:999}),false);
 assert.equal(await canRead(url,{id:2,role:'SUPPLIER',supplierId:7,status:'ACTIVE'}),true);
 assert.equal(await canRead(url,{id:1,role:'SUPPLIER',supplierId:42,status:'ACTIVE'}),false);
 assert.equal(await canRead(url+'.not-exact',owner),false);
 mark('DB-ATTACHMENT','real PG exact membership after >20 fuzzy candidates; owner/supplier authorized; same company/foreign account denied; bytes NOT_VERIFIED');

 const exported=await rt(10).load('app/api/rfq/[id]/export/route.ts').GET({}, {params:{id:'9'}});assert.equal(exported.status,200);
 const book=new ExcelJS.Workbook();await book.xlsx.load(Buffer.from(await exported.arrayBuffer()));
 assert.equal(book.getWorksheet('供应商汇总').rowCount,3);
 const headings=book.getWorksheet('报价比较').getRow(3).values.join('|');assert.match(headings,/V3/);assert.ok(!headings.includes('V1'));
 assert.equal(book.getWorksheet('报价版本记录').rowCount,quotes.length+1);
 const deniedExport=await rt(2).load('app/api/rfq/[id]/export/route.ts').GET({}, {params:{id:'9'}});assert.equal(deniedExport.status,403);
 mark('DB-EXPORT','real XLSX: only two current supplier columns, V3 label, all version IDs in separate history; unauthorized export denied');

 // Normal first/edit and current Excel are still legal even with an old ordinary expiresAt.
 await newRfq(60);const items=[{rfqItemId:6000,unitPrice:10,currency:'CNY'}];
 let result=await request(60,items);assert.equal(result.status,200);const id=result.body.quoteId;
 result=await request(60,[{...items[0],unitPrice:11}]);assert.equal(result.status,200);assert.equal(result.body.quoteId,id);
 const before=JSON.stringify(await db.quote.findUnique({where:{id},include:{items:true}}));
 result=await request(60,items,{intent:'UPDATE',expectedQuoteId:999,expectedVersion:1});assert.equal(result.status,409);
 assert.equal(JSON.stringify(await db.quote.findUnique({where:{id},include:{items:true}})),before);
 result=await request(60,items,{intent:'RESUBMIT'});assert.equal(result.status,409);assert.equal(result.body.code,'QUOTE_RESUBMIT_DISABLED');
 await newRfq(61);const file=await excel(61);let p=await bulk(file);assert.equal(p.status,200);
 result=await bulk(file,'confirm',p.body.token);assert.equal(result.status,200);
 const excelId=result.body.summary.quoteId;
 p=await bulk(file);assert.equal(p.status,200);assert.equal((await bulk(file,'confirm',p.body.token)).status,200);
 assert.equal((await db.quote.findMany({where:{rfqId:61}})).length,1);
 p=await bulk(file);assert.equal(p.status,200);
 const batch=await db.bulkImportBatch.findUnique({where:{token:p.body.token}}),payload={...batch.payload};delete payload.quoteBinding;
 await db.bulkImportBatch.update({where:{id:batch.id},data:{payload}});
 result=await bulk(file,'confirm',p.body.token);assert.equal(result.status,409);
 assert.equal((await db.bulkImportBatch.findUnique({where:{id:batch.id}})).status,'PREVIEWED');
 assert.equal((await db.quote.findUnique({where:{id:excelId}})).versionNo,1);
 mark('DB-NORMAL-WRITES','first quote/edit + fresh Excel create/edit PASS, stale target/legacy batch/RESUBMIT denied, no ordinary D7 restriction');

 // Batch created before V1 withdrawal must not overwrite a synthetic V2.
 p=await bulk(file);assert.equal(p.status,200);
 await db.quote.update({where:{id:excelId},data:{status:'WITHDRAWN'}});
 const syntheticV2=await db.quote.create({data:{rfqId:61,supplierId:42,versionNo:2,previousQuoteId:excelId,resubmissionRequestId:'lab-only-61-2',resubmissionRequestHash:'synthetic',resubmittedByUserId:1,businessAuthenticity:'REAL'}});
 const staleBefore=JSON.stringify(await db.quote.findMany({where:{rfqId:61},include:{items:true},orderBy:{id:'asc'}}));
 assert.equal((await bulk(file,'confirm',p.body.token)).status,409);
 assert.equal((await request(61,[{rfqItemId:6100,unitPrice:15,currency:'USD'}])).status,409);
 assert.equal(JSON.stringify(await db.quote.findMany({where:{rfqId:61},include:{items:true},orderBy:{id:'asc'}})),staleBefore);
 assert.equal((await db.bulkImportBatch.findUnique({where:{token:p.body.token}})).status,'PREVIEWED');
 mark('DB-STALE-OFF','V2 only synthetic setup; stale V1 Excel/request leave V1/V2/items and unclaimed batch unchanged');

 // Additional chain negative cases; each transaction rolls back the entire statement.
 for(const [name,sql,state] of [
  ['version gap',`INSERT INTO "Quote" ("rfqId","supplierId","versionNo","previousQuoteId","resubmissionRequestId","resubmissionRequestHash","resubmittedByUserId","businessAuthenticity","updatedAt") VALUES (9,7,5,2,'gap','h',1,'REAL',now())`,'23514'],
  ['cross owner',`INSERT INTO "Quote" ("rfqId","supplierId","versionNo","previousQuoteId","resubmissionRequestId","resubmissionRequestHash","resubmittedByUserId","businessAuthenticity","updatedAt") VALUES (9,8,2,2,'cross','h',1,'REAL',now())`,'23503'],
  ['terminal overwrite',`UPDATE "Quote" SET "status"='PENDING' WHERE id=3`,'23514'],
  ['unknown overwrite',`UPDATE "Quote" SET "status"='PENDING' WHERE id=5`,'23514']]){
   let got;try{await db.$transaction(tx=>tx.$executeRawUnsafe(sql));}catch(error){got=error.meta?.code;}
   assert.equal(got,state,name);
 }
 mark('DB-NEGATIVE','gap/cross-owner/terminal/unknown defenses, plus six SQL-only negative cases in separate log');

 await newRfq(62);
 const q=rt(1).lib('quote-qualification');
 let release,locked,waiterPid;
 const ready=new Promise(resolve=>locked=resolve),hold=new Promise(resolve=>release=resolve);
 const blocker=db.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM "RFQ" WHERE id=62 FOR UPDATE`;locked();await hold;},{timeout:10000});await ready;
 const deadline=new Date(Date.now()+700);
 const waiter=other.$transaction(async tx=>{
  waiterPid=(await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid;
  await tx.$queryRaw`SELECT id FROM "RFQ" WHERE id=62 FOR UPDATE`;
  const now=(await tx.$queryRaw`SELECT clock_timestamp() AS now`)[0].now;
  return {now,gate:q.evaluateResubmissionCutoff(deadline,'EXPLICIT_UTC_CONVENTION',now)};
 },{timeout:10000});
 let blocked=false;
 for(let n=0;n<40;n++){
  if(waiterPid){const [row]=await db.$queryRaw`SELECT cardinality(pg_blocking_pids(${waiterPid}::int)) > 0 AS blocked`;if(row.blocked){blocked=true;break;}}
  await sleep(20);
 }
 assert.equal(blocked,true);await sleep(900);release();await blocker;const after=await waiter;
 assert.ok(after.now>=deadline);assert.equal(after.gate.code,'DENY_AT_OR_AFTER_DEADLINE');
 fs.writeFileSync(path.join(out,'d7-lock-clock.json'),JSON.stringify({blocked,deadline:deadline.toISOString(),lockAfter:after.now.toISOString(),code:after.gate.code},null,2));
 mark('DB-D7','two physical clients: real block crosses cutoff, actual clock after lock denies; no legacy timezone conversion');

 await rt(10).lib('quote-selection').acceptQuoteForBuyer(9,latest.id,10);
 const selected=await db.quote.findMany({where:{rfqId:9},include:{items:true}});
 assert.deepEqual(plain(c.summarizeQuoteParticipation({businessAuthenticity:'REAL',status:'SELECTED'},selected)),{current:0,historical:2,selected:1});
 assert.equal(JSON.stringify(await db.quote.findUnique({where:{id:2},include:{items:true}})),historyBefore);
 mark('DB-SELECTED','latest V3 selection is separate; current=0, ever=2, selected=1, V1 immutable');
 fs.writeFileSync(path.join(out,'database-assertions.json'),JSON.stringify(results,null,2));
}
main().then(async()=>{await db.$disconnect();await other.$disconnect();}).catch(async error=>{
 console.error('DATABASE ASSERTION FAILED',error.name,String(error.message).slice(0,500));await db.$disconnect();await other.$disconnect();process.exitCode=1;
});
