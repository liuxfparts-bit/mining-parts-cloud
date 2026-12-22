'use strict';
const {runtime,plain,nodes,assert,test}=require('./rfq-runtime.cjs');
const {fixture,workbook,goodFile,proposed,denied,ordered}=require('./rfq-fixture.cjs');
const pages=['app/supplier/rfqs/[id]/page.tsx','app/rfq/[id]/quote/page.tsx'];
const matched='MATCHED_SUPPLIERS';
const cases=[
  ['PUBLIC',null,true], [matched,'[7,42]',true], [matched,'[7]',false],
  [matched,null,false], [matched,'[]',false], [matched,'[42',false],
  [matched,'{"42":true}',false], ['PRIVATE',null,false], ['PRIVATE','[42]',false],
  ...['null','42','"42"','true','','["42"]','[42,"7"]','[42,null]','[42,{}]',
    '[42,[]]','[42,true]','[42,0]','[42,-1]','[42,1.5]','[42,2147483648]','[42,1e999]']
    .map(x => [matched,x,false]),
  [matched,[42],false],[matched,undefined,false],['OTHER','[42]',false],[undefined,'[42]',false]
];
const invalid=[null,undefined,'42','42abc','',' 42 ',0,-1,1.5,NaN,Infinity,-Infinity,
               2147483648,Number.MAX_SAFE_INTEGER+1,true,{},[42]];
const wrongItem={items:JSON.stringify([{...proposed,rfqItemId:101}])};
const g1=[
  [f=>{f.supplier.verifiedStatus='PENDING';},/VERIFIED/],
  [f=>{f.supplier.approvedAt=null;},/approvedAt/],
  [f=>{f.supplier.approvedBy=null;},/approvedBy/],
  [f=>{f.supplier.businessLicense='  ';},/营业执照/],
  [f=>{f.disabled=1;},/禁用/]
];

async function reject(f,status,code) {
  const before=plain(f.state), response=await f.direct();
  assert.deepEqual([response.status,response.body.code],[status,code]);
  denied(f,before);
  assert.ok(!f.trace.some(tag=>['previous','items','invitation'].includes(tag)));
  return response.body;
}

test('P2-01 original visibility and invalid-ID matrix plus POST and both pages',async()=>{
  const {canSupplierAccessRfq}=runtime({}).lib('rfq-supplier-access');
  assert.equal(cases.length,29);
  assert.equal(invalid.length,17);
  for(const [visibility,matchedSuppliers,allowed] of cases) {
    const rfq={visibility,matchedSuppliers};
    assert.equal(canSupplierAccessRfq(rfq,42),allowed);
    const f=fixture();
    Object.assign(f.rfq,rfq);
    const before=plain(f.state);
    const r=await f.direct(wrongItem);
    assert.equal(r.status,allowed?400:403);
    if(allowed) assert.match(r.body.error,/明细与询价单不匹配/);
    else assert.equal(r.body.code,'FORBIDDEN');
    assert.equal(f.trace.filter(x=>x==='items').length,allowed?1:0);
    assert.equal(f.trace.includes('invitation'),false);
    denied(f,before);
    for(const page of pages) {
      f.clear();
      if(allowed) {
        const forms=nodes(await f.page(page),'QuoteForm');
        assert.equal(forms.length,1);
        assert.equal(forms[0].invitationToken,'valid-invitation');
        assert.equal(forms[0].supplierId,42);
      } else await assert.rejects(f.page(page),/NOT_FOUND/);
      assert.equal(f.trace.filter(x=>x==='invitation').length,allowed?1:0);
      denied(f,before);
    }
  }
  for(const id of invalid) {
    for(const visibility of ['PUBLIC',matched,'PRIVATE'])
      assert.equal(canSupplierAccessRfq({visibility,matchedSuppliers:'[42]'},id),false);
    const f=fixture();
    f.user.supplierId=f.supplier.id=id;
    const before=plain(f.state);
    assert.equal((await f.direct()).status,403);
    assert.ok(!f.trace.includes('items'));
    denied(f,before);
  }
});

test('P2-02 authentication, current database identity, binding and spoofed form',async()=>{
  for(const [change,status,code] of [
    [f=>{f.session=null;},401,'UNAUTHORIZED'],
    [f=>{f.user.role='BUYER';},403,'SUPPLIER_ROLE_REQUIRED'],
    [f=>{f.session.user.role=f.user.role='BUYER';},403,'SUPPLIER_ROLE_REQUIRED'],
    [f=>{f.user.status='DISABLED';},403,'SUPPLIER_ACCOUNT_INACTIVE'],
    [f=>{f.user.supplierId=null;},403,'SUPPLIER_NOT_BOUND'],
    [f=>{f.user.supplierId=7;},403,'SUPPLIER_NOT_FOUND']
  ]) {
    const f=fixture(); change(f);
    await reject(f,status,code);
    assert.ok(!f.trace.includes('rfq'));
  }
  const f=fixture();
  Object.assign(f.rfq,{visibility:matched,matchedSuppliers:'[7]'});
  await reject(f,403,'FORBIDDEN');
});

test('P2-03 BUSINESS eligibility and preflight errors for both write paths',async()=>{
  for(const [status,code] of [['REJECTED','SUPPLIER_REJECTED'],['DISABLED','SUPPLIER_DISABLED']]) {
    const f=fixture(); f.supplier.verifiedStatus=status;
    await reject(f,403,code);
    const r=await f.bulk(null);
    assert.deepEqual([r.status,r.body.code],[403,code]);
    assert.ok(!f.trace.includes('rfq'));
  }
  const f=fixture(); f.missingCompany=true;
  await reject(f,403,'SUPPLIER_NOT_FOUND');
});

test('P2-04 non-operating, invisible and closed requests never reach item reads',async()=>{
  const missing=fixture(); missing.rfq=null;
  await reject(missing,404,'RFQ_NOT_FOUND');
  for(const flag of ['TEST','UNKNOWN',null,undefined]) {
    const f=fixture(); f.rfq.businessAuthenticity=flag;
    await reject(f,403,'FORBIDDEN');
    for (const page of pages) await assert.rejects(f.page(page),/NOT_FOUND/);
    assert.equal((await f.template()).status,403);
  }
  for(const status of ['SELECTED','CLOSED','CANCELLED','OTHER']) {
    const f=fixture(); f.rfq.status=status;
    await reject(f,400,'RFQ_CLOSED');
  }
});

test('P2-05 five independent public qualification refusals and Excel parity',async()=>{
  const file=await workbook(fixture());
  for (const [change,reason] of g1) {
    const f=fixture(); change(f);
    const direct=await reject(f,403,'SUPPLIER_NOT_PUBLICLY_QUALIFIED');
    assert.equal(direct.reasons.length,1);
    assert.match(direct.reasons[0],reason);
    const bulk=await f.bulk(file);
    assert.equal(bulk.status,403);
    assert.deepEqual(bulk.body,direct);
    assert.equal(f.state.batch,null);
    assert.ok(!f.trace.includes('begin'));
  }
});

test('P2-06 matched PENDING without product, wrong token cannot grant or reassign',async()=>{
  const f=fixture();
  f.supplier.verifiedStatus='PENDING';
  Object.assign(f.rfq,{visibility:matched,matchedSuppliers:'[42]'});
  f.state.invitation.supplierId=7;
  const view=await f.page(pages[1]);
  assert.match(JSON.stringify(view),/PENDING/);
  assert.equal(nodes(view,'QuoteForm')[0].invitationToken,undefined);
  assert.deepEqual(f.trace.filter(x=>x==='disabled'),['disabled']);
  f.clear(); // Separate display of public eligibility from the matched write policy.
  assert.equal((await f.direct()).status,200);
  assert.equal(f.state.quote.supplierId,42);
  assert.equal(f.state.invitation.status,'VIEWED');
  assert.equal(f.state.invitation.supplierId,7);
  ordered(f,'company','lock','tx.company','commit');
  assert.ok(!f.trace.some(x=>x==='disabled'||x==='tx.disabled'));
});

test('P2-07 permitted subject with unrelated line fails at ownership check',async()=>{
  const f=fixture(), before=plain(f.state);
  const r=await f.direct(wrongItem);
  assert.equal(r.status,400);
  assert.match(r.body.error,/明细与询价单不匹配/);
  ordered(f,'account','rfq','company','disabled','previous','items');
  assert.deepEqual(f.scopes,[{rfqId:9,supplierId:42}]);
  denied(f,before);
});

test('P2-08 attachment ownership, inherited attachment and date checks',async()=>{
  for(const [fields,expected] of [
    [{attachments:JSON.stringify([goodFile.replace('supplier-42','supplier-7')])},/附件/],
    [{attachments:JSON.stringify([goodFile.replace('quote-attachment','product-image')])},/附件/],
    [{validUntil:'invalid'},/有效期/]
  ]) {
    const f=fixture(), before=plain(f.state);
    const r=await f.direct(fields);
    assert.equal(r.status,400); assert.match(r.body.error,expected);
    assert.ok(f.trace.includes('previous')&&!f.trace.includes('items'));
    denied(f,before);
  }
  const f=fixture(); f.pending();
  const inherited=JSON.stringify(['/uploads/legacy/old.pdf']);
  f.state.quote.attachments=inherited;
  assert.equal((await f.direct({attachments:inherited})).status,200);
  assert.equal(f.state.quote.attachments,inherited);
});

test('P2-09 page-specific redirects, contact masking, G1 warning and closed views',async()=>{
  for(const page of pages) {
    const f=fixture(); f.session=null;
    await assert.rejects(f.page(page),/REDIRECT \/login/);
    const g=fixture(); g.rfq.status='SELECTED';
    const closed=await g.page(page);
    assert.equal(nodes(closed,'QuoteForm').length,0);
    assert.match(JSON.stringify(closed),/已关闭/);
    const normal=fixture();
    normal.state.invitation.rfqId=10;
    const view=await normal.page(page);
    assert.equal(nodes(view,'QuoteForm')[0].invitationToken,undefined);
    assert.doesNotMatch(JSON.stringify(view),/CONTACT_MARK|PHONE_MARK/);
  }
  const f=fixture(); f.supplier.approvedBy=null;
  const view=await f.page(pages[1]);
  assert.match(JSON.stringify(view),/未满足公开报价条件/);
  assert.equal(nodes(view,'QuoteForm').length,0);
  assert.ok(!f.trace.includes('invitation'));
  await reject(f,403,'SUPPLIER_NOT_PUBLICLY_QUALIFIED');
});

test('P2-10 create and update PENDING, invitation attributed with and without token',async()=>{
  for(const invitationToken of ['valid-invitation','']) {
    const f=fixture();
    const r=await f.direct({attachments:JSON.stringify([goodFile]),invitationToken});
    assert.equal(r.status,200); assert.deepEqual(r.body,{ok:true,quoteId:17});
    ordered(f,'begin','lock','tx.rfq','tx.company','tx.disabled','tx.existing',
      'tx.create','tx.line','tx.update','tx.status','tx.invitationWrite','commit');
    const q=f.state.quote;
    assert.deepEqual([q.status,q.supplierId,q.rfqId,q.businessAuthenticity,q.totalAmount,
      f.state.rows[0].quantity,f.state.rows[0].quality,f.state.status,f.state.invitation.status],
      ['PENDING',42,9,'REAL',40,4,'ORIGINAL','QUOTED','QUOTED']);
    assert.equal(q.attachments,JSON.stringify([goodFile]));
    assert.deepEqual(f.events.map(x=>x.eventType),['QUOTE_CREATE']);
    f.rfq.status='QUOTED'; f.clear();
    const modified=await f.direct({items:JSON.stringify([{...proposed,unitPrice:8}]),
                                  attachments:q.attachments,invitationToken});
    assert.equal(modified.status,200);
    ordered(f,'lock','tx.existing','tx.delete','tx.line','tx.update','commit');
    assert.ok(!f.trace.includes('tx.create')); assert.equal(f.events.length,0);
    assert.deepEqual([f.state.quote.id,f.state.quote.totalAmount,f.state.rows.length],[17,32,1]);
  }
});

test('P2-11 locked recheck denies changed company, RFQ or G1 before either write',async()=>{
  const file=await workbook(fixture());
  for (const [change,status,code] of [
    [f=>{f.rfq.status='SELECTED';},400,'RFQ_CLOSED'],
    [f=>{f.rfq.businessAuthenticity='TEST';},403,'FORBIDDEN'],
    [f=>{f.supplier.verifiedStatus='DISABLED';},403,'SUPPLIER_DISABLED'],
    ...g1.map(([edit])=>[edit,403,'SUPPLIER_NOT_PUBLICLY_QUALIFIED'])
  ]) for (const excel of [false,true]) {
    const f=fixture(); f.pending();
    if(excel) assert.equal((await f.bulk(file)).status,200);
    f.clear(); f.onLock=()=>change(f);
    const before=plain(f.state);
    const r=excel ? await f.bulk(file,'confirm') : await f.direct();
    assert.deepEqual([r.status,r.body.code],[status,code]);
    ordered(f,'begin','lock','tx.rfq','rollback');
    if(code.startsWith('SUPPLIER_')) ordered(f,'lock','tx.company','rollback');
    if(code==='SUPPLIER_NOT_PUBLICLY_QUALIFIED') ordered(f,'tx.company','tx.disabled','rollback');
    assert.ok(!f.trace.some(x=>['tx.existing','tx.claim','tx.delete','tx.line'].includes(x)));
    denied(f,before,true);
  }
});

test('P2-12 real XLSX template, preview binding, confirmation and rollback',async()=>{
  const f=fixture(); f.pending();
  const file=await workbook(f);
  assert.equal(f.state.batch,null);
  const preview=await f.bulk(file);
  assert.deepEqual([preview.status,preview.body.summary.quoted,preview.body.quoteValidUntil],
                   [200,1,'2026-12-27']);
  assert.equal(f.state.batch.status,'PREVIEWED');
  assert.equal(f.state.quote.totalAmount,28);
  const before=plain(f.state);
  f.clear();
  const wrong=await workbook(f,{F2:20});
  assert.equal((await f.bulk(wrong,'confirm')).status,409);
  denied(f,before);
  for(const key of ['rfqId','supplierId','actorId']) {
    const payload=f.state.batch.payload, prior=payload[key];
    payload[key]=77;
    assert.equal((await f.bulk(file,'confirm')).status,409);
    payload[key]=prior; denied(f,before);
  }
  f.supplier.approvedBy=null;
  assert.equal((await f.bulk(file,'confirm')).body.code,'SUPPLIER_NOT_PUBLICLY_QUALIFIED');
  denied(f,before);
  f.supplier.approvedBy=3; f.clear(); f.lostClaim=true;
  assert.equal((await f.bulk(file,'confirm')).status,409);
  ordered(f,'tx.claim','rollback'); denied(f,before,true);
  f.clear(); f.lostClaim=false; f.failLine=true;
  await assert.rejects(f.bulk(file,'confirm'),/synthetic write interruption/);
  ordered(f,'tx.claim','tx.delete','tx.line','rollback'); denied(f,before,true);
  f.clear(); f.failLine=false;
  const r=await f.bulk(file,'confirm');
  assert.equal(r.status,200);
  ordered(f,'lock','tx.rfq','tx.company','tx.disabled','tx.claim','tx.delete','tx.line','commit');
  assert.equal(f.state.batch.status,'CONFIRMED');
  assert.equal(f.state.quote.totalAmount,40);
  assert.equal(f.state.quote.validUntil,'2026-12-27T23:59:59.999Z');
  assert.equal(f.state.quote.attachments,JSON.stringify([goodFile]));
  assert.equal(f.state.invitation.status,'QUOTED');
  f.clear();
  const done=plain(f.state);
  assert.equal((await f.bulk(file,'confirm')).status,400);
  denied(f,done);

  const other=fixture(); other.supplier.verifiedStatus='PENDING';
  Object.assign(other.rfq,{visibility:matched,matchedSuppliers:'[42]'});
  assert.equal((await other.bulk(file)).status,200);
  assert.equal((await other.bulk(file,'confirm')).status,200);
  assert.equal(other.state.quote.businessAuthenticity,'REAL');
  assert.equal(other.state.quote.supplierId,42);
});
