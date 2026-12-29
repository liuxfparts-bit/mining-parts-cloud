"use strict";
// Real route parsing and business logic, with an in-memory transaction adapter.
// PostgreSQL scheduling and constraints are checked separately by pg.cjs.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { runtime, demand } = require("./runtime.cjs");
const { workbook, goodFile, proposed } = require("../../ci/db-bootstrap/rfq-fixture.cjs");

function setup() {
  const state = { quotes: [], lines: [], batches: [], status: "COLLECTING" };
  const supplier = { id: 42, verifiedStatus: "VERIFIED", approvedAt: new Date(), approvedBy: 7, businessLicense: "fixture" };
  const user = { id: 1, email: "fixture@example.test", status: "ACTIVE", role: "SUPPLIER", sessionVersion: 0, supplierId: 42, supplier };
  const rfq = demand({ expiresAt: null });
  const controls = { failLine: false, claims: 0 };
  function client(state) {
    return {
      $queryRaw(parts) {
        const sql = parts.join("?");
        if (sql.includes('FROM "User"')) return [user];
        if (sql.includes('FROM "Supplier"')) return [supplier];
        if (sql.includes("clock_timestamp")) return [{ now: new Date() }];
        assert.match(sql,/FROM "RFQ".*FOR UPDATE/);
        return [{ id: rfq.id }];
      },
      user: { findUnique: () => user, count: () => 0 },
      supplier: { findUnique: () => supplier },
      rFQ: { findUnique: () => ({...rfq,status:state.status}), update: ({data}) => { state.status = data.status; } },
      rFQItem: { findMany: () => rfq.items, count: () => rfq.items.length },
      rFQInvitation: { findMany: () => [] },
      quote: {
        findFirst: () => state.quotes.at(-1) ?? null,
        findUnique: ({where}) => state.quotes.find(q => q.resubmissionRequestId === where.Quote_supplierId_resubmissionRequestId_key.resubmissionRequestId) ?? null,
        findMany: () => state.quotes,
        count: ({where}) => state.quotes.filter(q => q.status === where.status).length,
        create: ({data}) => {
          const row = {id:state.quotes.length+1,versionNo:1,attachments:null,...data};
          state.quotes.push(row); return row;
        },
        update: ({where,data}) => Object.assign(state.quotes.find(q => q.id === where.id),data),
      },
      quoteItem: {
        deleteMany: ({where}) => { state.lines = state.lines.filter(line => line.quoteId !== where.quoteId); },
        create: ({data}) => {
          if (controls.failLine) throw new Error("synthetic post-claim fault");
          state.lines.push(data);
        },
      },
      bulkImportBatch: {
        create: ({data}) => state.batches.push({id:state.batches.length+1,status:"PREVIEWED",...JSON.parse(JSON.stringify(data))}),
        findUnique: ({where}) => state.batches.find(b => b.token === where.token) ?? null,
        updateMany: ({where,data}) => {
          const batch = state.batches.find(b => Object.entries(where).every(([k,v]) => b[k] === v));
          if (!batch) return {count:0};
          controls.claims++; Object.assign(batch,data); return {count:1};
        },
      },
    };
  }
  const db = client(state);
  db.$transaction = async work => {
    const draft = structuredClone(state);
    const result = await work(client(draft));
    Object.assign(state,draft);
    return result;
  };
  const events = [];
  const {load} = runtime(db, () => ({user}), events);
  const ordinary = load("app/api/quote/route.ts");
  const excel = load("app/api/bulk/quotes/route.ts");
  async function send(route, fields) {
    const response = await route.POST({ formData: async () => new Map(Object.entries(fields)) });
    return { status:response.status, body:await response.json() };
  }
  return { state, user, rfq, supplier, events, controls,
    direct: fields => send(ordinary,{rfqId:"9",items:JSON.stringify([proposed]),...fields}),
    bulk: (file,mode,fields) => send(excel,{file,mode,...fields}),
    template: () => excel.GET({nextUrl:new URL("http://localhost/api/bulk/quotes?rfqId=9")}),
  };
}
async function expect(call,status) {
  const r = await call;
  assert.equal(r.status,status,JSON.stringify(r.body));
  return r.body;
}
function target(q,requestId) {
  return {intent:"RESUBMIT",expectedQuoteId:String(q.id),expectedVersion:String(q.versionNo),requestId};
}
for (const mode of ["ordinary","excel"]) test(mode + " explicit V1 → V2 → V3 with bound replay",async () => {
  const f=setup();
  const file=await workbook(f);
  async function submit(fields) {
    if (mode === "ordinary") return { retry: () => f.direct(fields) };
    const p=await expect(f.bulk(file,"preview",fields),200);
    return { retry: () => f.bulk(file,"confirm",{...fields,token:p.token}) };
  }
  const v1=await submit({});
  await expect(v1.retry(),200);
  const snapshots=[];
  for (const version of [2,3]) {
    f.state.quotes.at(-1).status="WITHDRAWN";
    snapshots.push(structuredClone(f.state.quotes.at(-1)));
    const fields=target(f.state.quotes.at(-1),"request-"+version);
    const next=await submit(fields);
    assert.equal(f.state.quotes.length,version-1);
    if (mode==="excel") {
      const before=structuredClone(f.state);
      const priorClaims=f.controls.claims;
      f.controls.failLine=true;
      await assert.rejects(next.retry(),/synthetic post-claim fault/);
      assert.equal(f.controls.claims,priorClaims+1);
      assert.deepEqual(f.state,before);
      f.controls.failLine=false;
    }
    await expect(next.retry(),200);
    const result=await expect(next.retry(),200);
    assert.equal(result.quoteId ?? result.summary.quoteId,f.state.quotes.at(-1).id);
    assert.equal(f.state.quotes.length,version);
    assert.equal(f.state.quotes.at(-1).versionNo,version);
    assert.equal(f.state.quotes.at(-1).previousQuoteId,snapshots.at(-1).id);
    assert.deepEqual(f.state.quotes.slice(0,-1),snapshots);
    assert.equal(f.state.lines.length,version);
    await expect(f.direct(),409);
    await expect(f.direct({...fields,requestId:"stale"}),409);
  }
  assert.equal(f.events.length,mode==="ordinary"?3:0);
});
test("same key collision, provenance, authorization, history and stale preview",async () => {
  const f=setup(); const file=await workbook(f);
  await expect(f.direct({attachments:JSON.stringify([goodFile])}),200);
  const p=await expect(f.bulk(file,"preview",{}),200);
  f.state.quotes[0].status="WITHDRAWN";
  const t=target(f.state.quotes[0],"request");
  await expect(f.bulk(file,"confirm",{token:p.token}),409);
  f.rfq.expiresAt=new Date(Date.now()+3600000);
  await expect(f.direct(t),409);
  f.rfq.expiresAt=null;
  await expect(f.direct({...t,attachments:JSON.stringify([goodFile])}),409);
  await expect(f.direct(t),200);
  assert.equal(f.state.quotes[1].attachments,null);
  await expect(f.direct({...t,validUntil:"2030-01-01"}),409);
  await expect(f.direct({...t,expectedQuoteId:"99"}),409);
  f.user.id=2;
  await expect(f.direct(t),409);
  f.user.id=1; f.supplier.businessLicense=null;
  await expect(f.direct(t),403);
  assert.equal(f.state.quotes.length,2);
});

test("Excel binding rejects wrong scope, file, time-invalid batch and a hidden request target",async () => {
  const f=setup();
  const file=await workbook(f);
  const changedFile=await workbook(f,{F2:12});
  await expect(f.direct({}),200);
  f.state.quotes[0].status="WITHDRAWN";
  const fields=target(f.state.quotes[0],"bind");
  const preview=await expect(f.bulk(file,"preview",fields),200);
  const bound={...fields,token:preview.token};
  await expect(f.bulk(changedFile,"confirm",bound),409);
  await expect(f.bulk(file,"confirm",{token:preview.token}),409);
  await expect(f.bulk(file,"confirm",{...bound,requestId:"another"}),409);
  const batch=f.state.batches[0];
  batch.scopeId=7;
  await expect(f.bulk(file,"confirm",bound),409);
  batch.scopeId=42;
  batch.status="CANCELLED";
  await expect(f.bulk(file,"confirm",bound),409);
  assert.equal(f.controls.claims,0);
  assert.equal(f.state.quotes.length,1);
});
