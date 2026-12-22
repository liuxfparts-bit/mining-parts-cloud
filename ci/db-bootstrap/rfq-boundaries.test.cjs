'use strict';
// Separately reported discrepancies. A violation fails the run, never xfail/skip.
const {test,assert,plain}=require('./rfq-runtime.cjs');
const {fixture,workbook,proposed,denied}=require('./rfq-fixture.cjs');

test('GAP-01 unsupported currency must not become a quote line',async()=>{
  const direct=fixture(), bulk=fixture();
  const bad={items:JSON.stringify([{...proposed,currency:'ZZZ'}])};
  const before=plain(direct.state);
  const r=await direct.direct(bad);
  const s=await bulk.bulk(await workbook(bulk,{G2:'ZZZ'}));
  console.log('GAP-01 currency directHTTP=%d committed=%s excelErrors=%d excelLines=%d',
    r.status,direct.trace.includes('commit'),s.body.summary?.error,bulk.state.rows.length);
  assert.equal(s.body.summary.error,1);
  assert.match(s.body.rows[0].errors.join(' '),/币种无效/);
  assert.equal(bulk.state.quote,null);
  assert.ok(r.status>=400 && r.status<500,'ordinary quote must reject unsupported currency');
  denied(direct,before);
});

test('GAP-01 mismatched client quantity must not change the RFQ-controlled quantity',async()=>{
  for(const excel of [false,true]) {
    const f=fixture();
    let result;
    if(excel) {
      const file=await workbook(f,{D2:999});
      const p=await f.bulk(file);
      result=p.body.summary?.quoted ? await f.bulk(file,'confirm') : p;
    } else {
      result=await f.direct({items:JSON.stringify([{...proposed,quantity:999}])});
    }
    console.log('GAP-01 quantity excel=%s HTTP=%d submitted=999 used=%s',
      excel,result.status,f.state.rows[0]?.quantity);
    if(f.state.quote) {
      assert.equal(f.state.rows[0].quantity,4);
      assert.equal(f.state.quote.totalAmount,40);
    } else {
      assert.ok(result.status===400 || result.body.summary?.error===1);
    }
  }
});

for(const scope of ['PUBLIC','MATCHED_SUPPLIERS'])
for(const excel of [false,true]) for(const change of ['inactive','rebound']) {
  test('GAP-02 '+scope+' account '+change+' while awaiting lock, '+(excel?'Excel':'ordinary'),async()=>{
    const f=fixture();
    f.pending();
    Object.assign(f.rfq,{visibility:scope,matchedSuppliers:scope==='PUBLIC'?null:'[42]'});
    let file;
    if(excel) {
      file=await workbook(f);
      assert.equal((await f.bulk(file)).status,200);
    }
    const before=plain(f.state);
    f.clear();
    let applied=false;
    f.onLock=()=>{
      applied=true;
      if(change==='inactive') f.user.status='DISABLED';
      else { f.user.supplierId=7; f.reboundCompany={...f.supplier,id:7}; }
    };
    const r=excel ? await f.bulk(file,'confirm') : await f.direct();
    assert.equal(applied,true);
    const reads=f.trace.slice(f.trace.indexOf('lock')+1).filter(x=>x==='account').length;
    console.log('GAP-02 scope=%s excel=%s change=%s accountReadsAfterLock=%d HTTP=%d committed=%s',
      scope,excel,change,reads,r.status,f.trace.includes('commit'));
    assert.ok(!f.trace.includes('commit'),'must not commit against a revoked or reassigned account');
    assert.ok([401,403,409].includes(r.status));
    denied(f,before,true);
  });
}

test('GAP-03 withdrawn quote never overwritten while RFQ remains QUOTED',async()=>{
  for(const excel of [false,true]) {
    const f=fixture(); f.pending(); f.state.quote.status='WITHDRAWN';
    assert.equal(f.lib('quote-lifecycle').canTransitionQuote('WITHDRAWN','PENDING'),false);
    let file;
    if (excel) {
      file=await workbook(f);
      assert.equal((await f.bulk(file)).status,200);
    }
    const before=plain(f.state);
    f.clear();
    let result;
    try {
      const r=excel ? await f.bulk(file,'confirm') : await f.direct();
      assert.ok(r.status>=400);
      result='returned-'+r.status;
    } catch (e) {
      assert.match(e.message,/终态报价/);
      result='exception';
    }
    console.log('GAP-03 excel=%s result=%s',excel,result);
    assert.ok(f.trace.includes('tx.existing'));
    assert.ok(!f.trace.includes('tx.delete'));
    denied(f,before,true);
  }
});
