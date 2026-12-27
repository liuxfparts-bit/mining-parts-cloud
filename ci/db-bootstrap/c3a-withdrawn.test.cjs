"use strict";
const {test,assert,plain,nodes}=require("./rfq-runtime.cjs");
const {fixture,workbook,denied}=require("./rfq-fixture.cjs");

test("C3a W01 terminal status across ordinary, preview and unused confirmation",async()=>{
  for(const status of ["WITHDRAWN","ACCEPTED","REJECTED","UNKNOWN"]){
    const f=fixture();f.pending();
    const file=await workbook(f);
    const preview=await f.bulk(file);assert.equal(preview.status,200);
    f.state.quote.status=status;
    const prior=plain(f.state);
    const code=status==="WITHDRAWN"?"QUOTE_WITHDRAWN":"QUOTE_NOT_EDITABLE";
    for(const [label,invoke] of [["ordinary",()=>f.direct()],["preview",()=>f.bulk(file)],["confirm",()=>f.bulk(file,"confirm",preview.body.token)]]){
      f.clear();const res=await invoke();
      assert.equal(res.status,409,label);assert.equal(res.body.code,code,label);
      assert.deepEqual(plain(f.state),prior);
      assert.equal(f.events.length,0);
      assert.ok(!f.trace.includes("commit"));
    }
    assert.equal((await f.template()).status,200);
  }
});

test("C3a W02 template survives withdrawal and forms do not render",async()=>{
  const f=fixture();f.pending();f.state.quote.status="WITHDRAWN";
  for(const page of ["app/rfq/[id]/quote/page.tsx","app/supplier/rfqs/[id]/page.tsx"]){
    const tree=await f.page(page);
    assert.equal(nodes(tree,"QuoteForm").length,0);
    assert.ok(nodes(tree,"a").some(a=>a.href==="/api/bulk/quotes?rfqId=9"));
  }
  const file=await workbook(f);assert.ok(file.size>0);
  f.user.status="DISABLED";assert.equal((await f.template()).status,401);
  f.user.status="ACTIVE";f.rfq.businessAuthenticity="TEST";assert.equal((await f.template()).status,403);
  f.rfq.businessAuthenticity="REAL";f.rfq.visibility="MATCHED_SUPPLIERS";f.rfq.matchedSuppliers="[7]";
  assert.equal((await f.template()).status,403);
});

test("C3a W03 distinct current/historical/selected counts and nonREAL exclusion",()=>{
  const {summarizeQuoteParticipation,isActiveQuote}=fixture().lib("rfq-comparison");
  const q=(supplierId,status,businessAuthenticity="REAL")=>({supplierId,status,businessAuthenticity,unitPrice:null,items:[{unitPrice:9}]});
  const rfq={businessAuthenticity:"REAL",status:"QUOTED"};
  assert.deepEqual(plain(summarizeQuoteParticipation(rfq,[q(1,"WITHDRAWN")])),{current:0,historical:1,selected:0});
  const rows=[q(1,"PENDING"),q(1,"PENDING"),q(2,"REJECTED"),q(3,"WITHDRAWN"),q(4,"ACCEPTED"),q(5,"PENDING","TEST"),q(6,"UNKNOWN")];
  assert.deepEqual(plain(summarizeQuoteParticipation(rfq,rows)),{current:1,historical:5,selected:1});
  assert.deepEqual(plain(summarizeQuoteParticipation({...rfq,status:"SELECTED"},rows)),{current:0,historical:5,selected:1});
  assert.deepEqual(plain(summarizeQuoteParticipation({...rfq,businessAuthenticity:"TEST"},rows)),{current:0,historical:0,selected:0});
  for(const i of [2,3,5,6])assert.equal(isActiveQuote(rows[i]),false);
});

test("C3a W04 qualification precedes terminal status and no mutation",async()=>{
  const f=fixture();f.pending();const file=await workbook(f);
  f.state.quote.status="WITHDRAWN";const previous=plain(f.state);
  f.rfq.status="SELECTED";
  assert.equal((await f.direct()).body.code,"RFQ_CLOSED");
  assert.equal((await f.bulk(file)).body.code,"RFQ_CLOSED");
  f.rfq.status="QUOTED";f.rfq.businessAuthenticity="TEST";
  assert.equal((await f.direct()).body.code,"FORBIDDEN");
  assert.equal((await f.bulk(file)).body.code,"FORBIDDEN");
  f.rfq.businessAuthenticity="REAL";f.supplier.businessLicense=null;
  assert.equal((await f.direct()).body.code,"SUPPLIER_NOT_PUBLICLY_QUALIFIED");
  assert.equal((await f.bulk(file)).body.code,"SUPPLIER_NOT_PUBLICLY_QUALIFIED");
  assert.deepEqual(plain(f.state),previous);assert.equal(f.events.length,0);
});
