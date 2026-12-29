// Isolated PG16.15 route tests. Only the session and analytics sink are synthetic.
"use strict";
const assert = require("node:assert/strict");
const { PrismaClient } = require("@prisma/client");
const { workbook, goodFile, proposed } = require("../../ci/db-bootstrap/rfq-fixture.cjs");
const uri = new URL(process.env.DATABASE_URL);
assert.equal(uri.hostname, "127.0.0.1");
assert.match(uri.pathname, /^\/empty_[a-f0-9]{12}$/);
assert.equal(uri.port, process.env.PORT);
assert.equal(uri.username, "application");
assert.match(process.env.MARKER, /^kpy_[a-f0-9]{24}$/);
const db = new PrismaClient();
const { runtime } = require("./runtime.cjs");
const actor = {id:"1",role:"SUPPLIER",email:"write@example.test",sessionVersion:0};
const events = [];
const {load,lib} = runtime(db, () => ({ user: actor }), events);
const ordinary = load("app/api/quote/route.ts");
const excel = load("app/api/bulk/quotes/route.ts");
const {withdrawQuoteForSupplier,acceptQuoteForBuyer} = lib("quote-selection");
const call = async (route, fields) => {
  const res = await route.POST({formData: async () => new Map(Object.entries(fields))});
  return {status:res.status, body:await res.json()};
};
const direct = (fields={}) => call(ordinary,{rfqId:"9",items:JSON.stringify([proposed]),...fields});
const target = (q, requestId) => ({intent:"RESUBMIT",expectedQuoteId:String(q.id),expectedVersion:String(q.versionNo),requestId});
const latest = () => db.quote.findFirst({where:{rfqId:9,supplierId:42},orderBy:{versionNo:"desc"}});
const history = id => db.quote.findUnique({where:{id},include:{items:true}});
async function expect(promise, status) {
  const r = await promise;
  assert.equal(r.status,status,JSON.stringify(r.body));
  return r.body;
}
// Hold the RFQ row until the server clock crosses an explicitly synthetic deadline.
async function lockedDeadline() {
  const cutoff = lib("quote-qualification").evaluateResubmissionCutoff;
  let waiter;
  await db.$transaction(async tx => {
    const [row] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid, clock_timestamp() + interval '1 second' AS deadline
      FROM "RFQ" WHERE id = 9 FOR UPDATE`;
    waiter = db.$transaction(async second => {
      await second.$queryRaw`SELECT id FROM "RFQ" WHERE id = 9 FOR UPDATE`;
      const [clock] = await second.$queryRaw`SELECT clock_timestamp() AS now`;
      return cutoff(row.deadline,"EXPLICIT_UTC_CONVENTION",clock.now);
    },{timeout:10000});
    const limit = Date.now()+4000;
    let waiting = false;
    while (!waiting && Date.now()<limit) {
      const [probe] = await tx.$queryRaw`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE
        datname=current_database() AND ${row.pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
      waiting = probe.waiting;
      if (!waiting) await new Promise(resolve=>setTimeout(resolve,15));
    }
    assert.ok(waiting,"physical waiter");
    await tx.$executeRaw`DO $$ BEGIN PERFORM pg_sleep(1.05); END $$`;
  },{timeout:10000});
  assert.equal((await waiter).code,"DENY_AT_OR_AFTER_DEADLINE");
}

async function main() {
  const [id] = await db.$queryRaw`SELECT current_setting('cluster_name') AS marker, system_identifier::text AS sys,
    host(inet_server_addr()) AS host, inet_server_port() AS port, current_user AS role FROM pg_control_system()`;
  assert.deepEqual(id,{marker:process.env.MARKER,sys:process.env.SYSTEM_ID,host:"127.0.0.1",port:Number(uri.port),role:"application"});
  assert.equal(await db.quote.count(),0);
  await db.supplier.create({data:{id:42,name:"Fixture",slug:"fixture",mainBusiness:"parts",verifiedStatus:"VERIFIED",
    approvedAt:new Date(),approvedBy:3,businessLicense:"fixture"}});
  await db.user.create({data:{id:1,email:actor.email,name:"Fixture",role:"SUPPLIER",supplierId:42}});
  await db.user.create({data:{id:10,email:"buyer@example.test",name:"Fixture",role:"BUYER"}});
  await db.rFQ.create({data:{id:9,userID:10,title:"Fixture",description:"Fixture",contactName:"Fixture",contactPhone:"Fixture",
    visibility:"PUBLIC",businessAuthenticity:"REAL",items:{create:{id:100,quantity:4,partNumberStr:"00600457-0039",productName:"Part"}}}});
  const file = await workbook({template:()=>excel.GET({nextUrl:new URL("http://localhost/api/bulk/quotes?rfqId=9")})});
  const bulk = (mode,fields) => call(excel,{mode,file,...fields});
  await expect(direct({attachments:JSON.stringify([goodFile])}),200);
  const v1 = await latest();
  await expect(direct({intent:"UPDATE",expectedQuoteId:v1.id,expectedVersion:1,attachments:JSON.stringify([goodFile])}),200);
  const stale = await expect(bulk("preview",{}),200);
  await withdrawQuoteForSupplier(v1.id,42);
  const original = await history(v1.id);
  await expect(bulk("confirm",{token:stale.token}),409);
  const second = target(v1,"second");
  await expect(direct({...second,attachments:JSON.stringify([goodFile])}),409);
  await db.rFQ.update({where:{id:9},data:{expiresAt:new Date(Date.now()+3600000)}});
  await expect(direct(second),409);
  await db.rFQ.update({where:{id:9},data:{expiresAt:null}});
  const firstResult = await expect(direct(second),200);
  assert.equal((await expect(direct(second),200)).quoteId,firstResult.quoteId);
  await expect(direct({...second,items:JSON.stringify([{...proposed,unitPrice:15}])}),409);
  const v2 = await latest();
  assert.equal(v2.versionNo,2);assert.equal(v2.previousQuoteId,v1.id);assert.equal(v2.attachments,null);
  assert.equal(events.length,2);
  await expect(direct(),409);
  await withdrawQuoteForSupplier(v1.id,42);
  await assert.rejects(acceptQuoteForBuyer(9,v1.id,10));
  await withdrawQuoteForSupplier(v2.id,42);
  const third = target(v2,"third");
  const preview = await expect(bulk("preview",third),200);
  const confirm = () => bulk("confirm",{...third,token:preview.token});
  await expect(bulk("confirm",{...third,requestId:"changed",token:preview.token}),409);
  // A test-only Prisma hook fails the first line insert inside the actual transaction.
  const broken = db.$extends({ query: { quoteItem: { async create() { throw new Error("synthetic post-claim failure"); } } } });
  const faulty = runtime(broken, () => ({ user: actor })).load("app/api/bulk/quotes/route.ts");
  await assert.rejects(call(faulty,{mode:"confirm",file,...third,token:preview.token}), /synthetic post-claim/);
  assert.equal((await db.bulkImportBatch.findUnique({where:{token:preview.token}})).status,"PREVIEWED");
  assert.equal((await latest()).id,v2.id);
  const confirmed = await expect(confirm(),200);
  const v3 = await latest();
  assert.equal(v3.versionNo,3);assert.equal(v3.previousQuoteId,v2.id);
  assert.equal(confirmed.summary.quoteId,v3.id);
  assert.equal((await expect(confirm(),200)).summary.quoteId,v3.id);
  assert.equal((await expect(direct(second),200)).quoteId,v2.id);
  await withdrawQuoteForSupplier(v3.id,42);
  const race = target(v3,"fourth-excel");
  const raceBatch = await expect(bulk("preview",race),200);
  const outcomes = await Promise.all([bulk("confirm",{...race,token:raceBatch.token}),direct(target(v3,"fourth-form"))]);
  assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409]);
  const v4 = await latest();
  assert.equal(v4.versionNo,4);
  assert.deepEqual(await history(v1.id),original);
  await db.supplier.update({where:{id:42},data:{businessLicense:null}});
  await expect(direct(second),403);
  await db.supplier.update({where:{id:42},data:{businessLicense:"fixture"}});
  await lockedDeadline();
  // Race selection of another supplier with a fresh successor. Both legal serial orders retain history.
  await db.supplier.create({data:{id:7,name:"Other",slug:"other",mainBusiness:"parts"}});
  const rival = await db.quote.create({data:{rfqId:9,supplierId:7,status:"PENDING",businessAuthenticity:"REAL"}});
  await withdrawQuoteForSupplier(v4.id,42);
  const [attempt] = await Promise.all([direct(target(v4,"selection-race")),acceptQuoteForBuyer(9,rival.id,10)]);
  assert.ok([200,400].includes(attempt.status));
  assert.equal(await db.quote.count({where:{rfqId:9,status:"ACCEPTED"}}),1);
  assert.equal(await db.quote.count({where:{rfqId:9,status:"PENDING"}}),0);
  await expect(direct(second),400);
  // A separate RFQ with one withdrawn submission tests the buyer close predicate.
  await db.rFQ.create({data:{id:11,userID:10,title:"Close",description:"Fixture",contactName:"Fixture",contactPhone:"Fixture",
    businessAuthenticity:"REAL",status:"QUOTED",visibility:"PUBLIC",items:{create:{id:101,quantity:1}}}});
  const closedPrior = await db.quote.create({data:{rfqId:11,supplierId:42,status:"WITHDRAWN",businessAuthenticity:"REAL"}});
  const closeFields = {...target(closedPrior,"close-race"),rfqId:"11",items:JSON.stringify([{...proposed,rfqItemId:101}])};
  const [closeAttempt,closed] = await Promise.all([direct(closeFields),
    db.rFQ.updateMany({where:{id:11,status:"QUOTED"},data:{status:"CLOSED"}})]);
  assert.equal(closed.count,1); assert.ok([200,400].includes(closeAttempt.status));
  await expect(direct(closeFields),400);
  assert.equal(await db.quote.count({where:{rfqId:11}}),closeAttempt.status===200?2:1);
  console.log("PASS ordinary V1/V2, Excel V3 and replay, V4 cross-channel race, prior versions and permissions");
}
main().catch(e=>{console.error(e.name, String(e.message).replace(/postgresql:\/\/\S+/g,"[redacted]"));process.exitCode=1})
  .finally(()=>db.$disconnect());
