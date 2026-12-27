'use strict';
// New version-aware assertions. Historical suites remain byte-for-byte unchanged.
const {test,assert,plain,nodes}=require('../../ci/db-bootstrap/rfq-runtime.cjs');
const {fixture,workbook}=require('../../ci/db-bootstrap/rfq-fixture.cjs');
const lib=name=>fixture().lib(name);
const quote=(versionNo,status='PENDING',supplierId=7,price=versionNo)=>({
 id:versionNo,supplierId,rfqId:9,versionNo,status,businessAuthenticity:'REAL',unitPrice:null,
 supplier:{name:'Supplier '+supplierId},items:[{rfqItemId:100,unitPrice:price,currency:'CNY',quantity:4}],
});

test('READ-01 latest before filtering; no resurrection; V1/V2/V3 ranking and distinct counts',()=>{
 const c=lib('rfq-comparison'),v=lib('quote-lifecycle');
 const rows=[quote(1,'WITHDRAWN'),quote(3),quote(2,'WITHDRAWN')];
 assert.deepEqual(plain(v.latestQuoteVersions(rows)).map(q=>q.id),[3]);
 assert.deepEqual(plain(c.summarizeQuoteParticipation({businessAuthenticity:'REAL',status:'QUOTED'},rows)),{current:1,historical:1,selected:0});
 assert.deepEqual(plain(c.buildItemRanks([{id:100}],rows)),{100:{3:{price:3,currency:'CNY',rank:1}}});
 assert.equal(c.buildSupplierColumns(rows).length,1);
 assert.equal(c.buildItemQuoteSummary({id:100,quantity:4},rows).totalRows,1);
 assert.equal(c.quotedSupplierCount(rows),1);
 for(const status of ['WITHDRAWN','REJECTED','UNKNOWN','ACCEPTED']) {
  const tail=[quote(1,'PENDING'),quote(2,status)];
  assert.equal(c.buildSupplierColumns(tail).length,0,status);
 }
 const noPrice=quote(2);noPrice.items=[];
 assert.equal(c.buildSupplierColumns([quote(1),noPrice]).length,0);
 const nonReal=quote(2);nonReal.businessAuthenticity='TEST';
 assert.equal(c.buildSupplierColumns([quote(1),nonReal]).length,0);
 assert.equal(v.latestQuoteVersions([quote(2),quote(2)]).length,0,'ambiguous duplicate version fails closed');
});

test('READ-02 accepted separate and closed RFQ has no current; currencies remain separate',()=>{
 const c=lib('rfq-comparison');
 const rows=[quote(1,'WITHDRAWN'),quote(2,'ACCEPTED'),quote(1,'PENDING',42)];
 assert.deepEqual(plain(c.summarizeQuoteParticipation({businessAuthenticity:'REAL',status:'SELECTED'},rows)),{current:0,historical:2,selected:1});
 const eur=quote(1,'PENDING',42);eur.items[0].currency='EUR';
 assert.equal(c.buildItemQuoteSummary({id:100,quantity:4},[quote(1),eur]).groups.length,2);
});

test('READ-03 ordinary missing context preserves first quote and original V1 edit',async()=>{
 const f=fixture();assert.equal((await f.direct()).status,200);
 assert.equal(f.state.quote.id,17);assert.equal(f.events.length,1);
 f.pending();f.state.quote.versionNo=1;
 assert.equal((await f.direct()).status,200);assert.equal(f.state.quote.id,17);
 const bad=await f.direct({intent:'UPDATE',expectedQuoteId:'888',expectedVersion:'1'});
 assert.equal(bad.status,409);assert.equal(bad.body.code,'QUOTE_VERSION_CONFLICT');
});

test('READ-04 stale unbound V1 request against V2 cannot overwrite; explicit current edit works',async()=>{
 const f=fixture();f.pending();f.state.quote.versionNo=2;const before=plain(f.state);
 assert.equal((await f.direct()).status,409);assert.deepEqual(plain(f.state),before);
 assert.equal((await f.direct({intent:'UPDATE',expectedQuoteId:'17',expectedVersion:'1'})).status,409);
 assert.equal((await f.direct({intent:'UPDATE',expectedQuoteId:'17',expectedVersion:'2'})).status,200);
});

test('READ-05 OFF blocks RESUBMIT and never implicitly creates V2 through first or withdrawn paths',async()=>{
 assert.equal(lib('quote-lifecycle').QUOTE_RESUBMISSION_ENABLED,false);
 const f=fixture();assert.equal((await f.direct({intent:'RESUBMIT'})).body.code,'QUOTE_RESUBMIT_DISABLED');
 assert.equal(f.state.quote,null);
 f.pending();f.state.quote.versionNo=1;f.state.quote.status='WITHDRAWN';
 const before=plain(f.state);assert.equal((await f.direct()).status,409);assert.deepEqual(plain(f.state),before);
 const file=await workbook(f);assert.equal((await f.bulk(file)).status,409);
});

test('READ-06 fresh Excel preview/confirm create and V1 edit bind server target',async()=>{
 for(const exists of [false,true]){
  const f=fixture();if(exists){f.pending();f.state.quote.versionNo=1;}
  const file=await workbook(f),p=await f.bulk(file);assert.equal(p.status,200);
  assert.equal(f.state.batch.payload.quoteBindingVersion,1);
  assert.equal(f.state.batch.payload.quoteBinding.intent,exists?'UPDATE':'CREATE');
  assert.equal((await f.bulk(file,'confirm')).status,200);
  assert.equal(f.state.quote.id,17);assert.equal(f.state.batch.status,'CONFIRMED');
 }
});

test('READ-07 legacy, stale and conflicting Excel target fail before claim and preserve bytes/references',async()=>{
 for(const mode of ['legacy','new-version','target','state']){
  const f=fixture();f.pending();f.state.quote.versionNo=1;
  const file=await workbook(f);assert.equal((await f.bulk(file)).status,200);
  if(mode==='legacy')delete f.state.batch.payload.quoteBinding;
  if(mode==='new-version'){f.state.quote.versionNo=2;f.state.quote.id=18;}
  if(mode==='target')f.state.batch.payload.quoteBinding.expectedQuoteId=999;
  if(mode==='state')f.state.quote.status='UNKNOWN';
  const before=plain(f.state);f.clear();
  assert.equal((await f.bulk(file,'confirm')).status,409,mode);
  assert.deepEqual(plain(f.state),before);assert.ok(!f.trace.includes('tx.claim'));
 }
});

test('READ-08 lock-time change to series rejects old first-create snapshot',async()=>{
 const f=fixture();f.onLock=()=>{f.pending();f.state.quote.versionNo=1;};
 const result=await f.direct();assert.equal(result.status,409);
 assert.equal(result.body.code,'QUOTE_VERSION_CONFLICT');assert.ok(!f.trace.includes('tx.update'));
});

test('READ-09 original attachment scope excludes company colleague/public/other supplier',()=>{
 const {canReadQuoteAttachment}=lib('rfq-dto');
 const facts={isAdmin:false,isOwner:false,isSameCompany:true,isQuoteSupplier:false};
 assert.equal(canReadQuoteAttachment(facts),false);
 assert.equal(canReadQuoteAttachment({...facts,isQuoteSupplier:true}),true);
 assert.equal(canReadQuoteAttachment({...facts,isOwner:true}),true);
});

test('READ-10 D7 boundaries and ambiguous provenance; no change to ordinary qualification',async()=>{
 const q=lib('quote-qualification'),deadline=new Date('2026-12-27T06:00:00Z');
 assert.equal(q.evaluateResubmissionCutoff(null,null,deadline).ok,true);
 assert.equal(q.evaluateResubmissionCutoff(deadline,'UNKNOWN_LEGACY',new Date(0)).code,'DENY_AMBIGUOUS_TIMEZONE');
 assert.equal(q.evaluateResubmissionCutoff(deadline,null,new Date(0)).ok,false);
 assert.equal(q.evaluateResubmissionCutoff(deadline,'EXPLICIT_UTC_CONVENTION',new Date(deadline.getTime()-1)).ok,true);
 for(const delta of [0,1])assert.equal(q.evaluateResubmissionCutoff(deadline,'EXPLICIT_UTC_CONVENTION',new Date(deadline.getTime()+delta)).ok,false);
 const f=fixture();f.rfq.expiresAt=new Date('2000-01-01T00:00:00Z');
 assert.equal((await f.direct()).status,200,'D7 adds no restriction to ordinary first quote');
});
