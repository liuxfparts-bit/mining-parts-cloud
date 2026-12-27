'use strict';
const {test,assert,plain}=require('./rfq-runtime.cjs');
const {fixture,workbook,proposed,denied}=require('./rfq-fixture.cjs');
const XLSX=require('xlsx');
const codes=['CNY','USD','EUR','INR','RUB','ZAR'];
const line=currency=>({items:JSON.stringify([{...proposed,currency}])});
async function edited(f,edit) {
  const data=await workbook(f);
  const wb=XLSX.read(Buffer.from(await data.arrayBuffer()),{type:'buffer'});
  edit(wb.Sheets[wb.SheetNames[0]]);
  return new File([XLSX.write(wb,{type:'buffer',bookType:'xlsx'})],'currency.xlsx');
}

test('C2-01 all six currencies, blanks and omissions agree across direct, preview and confirm',async()=>{
  for(const value of [...codes,...codes.map(c=>' '+c.toLowerCase()+' '),'','   ',undefined]){
    const expected=value?.trim().toUpperCase()||'CNY';
    const a=fixture(), b=fixture();
    assert.equal((await a.direct(line(value))).status,200);
    assert.equal(a.state.rows[0].currency,expected);
    const file=value===undefined ? await edited(b,ws=>{delete ws.G2;}) : await workbook(b,{G2:value});
    const p=await b.bulk(file);
    assert.equal(p.body.rows[0].currency,expected);
    assert.equal((await b.bulk(file,'confirm')).status,200);
    assert.equal(b.state.rows[0].currency,expected);
  }
});

test('C2-02 invalid direct currency cannot replace an existing quote or emit events',async()=>{
  for(const value of ['ZZZ','US D','ıNR',0,1,false,true,null,{},[],['USD']]){
    const a=fixture();a.pending();
    const before=plain(a.state);
    const r=await a.direct(line(value));
    assert.equal(r.status,400);assert.equal(r.body.code,'INVALID_QUOTE_CURRENCY');
    denied(a,before);
  }
});

test('C2-03 Excel errors and non-text values cannot default or be confirmed',async()=>{
  for(const bad of [{t:'s',v:'ZZZ'},{t:'b',v:false},{t:'n',v:0},{t:'e',v:42}]){
    const b=fixture();b.pending();
    const file=await edited(b,ws=>{ws.G2=bad;});
    const p=await b.bulk(file);
    assert.equal(p.body.summary.error,1);
    assert.match(p.body.rows[0].errors.join(' '),/Excel第2行.*币种无效/);
    b.clear();const prior=plain(b.state);
    const r=await b.bulk(file,'confirm');
    assert.equal(r.status,400);assert.equal(r.body.row,2);
    denied(b,prior);
  }
});

test('C2-04 a bad second currency blocks the entire replacement, including valid rows',async()=>{
  const a=fixture();a.pending();
  a.rfq.items.push({...a.rfq.items[0],id:101,seq:2});
  const original=plain(a.state);
  const direct=await a.direct({items:JSON.stringify([proposed,{...proposed,rfqItemId:101,currency:'ZZZ'}])});
  assert.equal(direct.status,400);assert.equal(direct.body.row,2);denied(a,original);
  const file=await workbook(a,{F3:5,G3:'ZZZ'});
  const p=await a.bulk(file);
  assert.equal(p.body.summary.quoted,1);assert.equal(p.body.summary.error,1);
  a.clear();const prior=plain(a.state);
  const r=await a.bulk(file,'confirm');
  assert.equal(r.status,400);assert.equal(r.body.row,3);denied(a,prior);
});

test('C2-05 stored missing, invalid or different currency demands a new preview',async()=>{
  for(const value of [undefined,'','USD','ZZZ',null,false,1]){
    const b=fixture();b.pending();const file=await workbook(b);
    await b.bulk(file);
    b.state.batch.payload.rows[0].currency=value;
    b.clear();const prior=plain(b.state);
    const r=await b.bulk(file,'confirm');
    assert.equal(r.status,409);assert.equal(r.body.code,'QUOTE_CURRENCY_PREVIEW_CHANGED');
    denied(b,prior);
  }
});

test('C2-06 legacy English template accepts a missing currency column or a trimmed code',async()=>{
  for (const withCurrency of [false,true]){
    const b=fixture(), wb=XLSX.utils.book_new();
    const headers=['rfq_id','rfq_item_id','unit_price'];
    const data=[9,100,10];
    if (withCurrency){ headers.push('currency'); data.push(' rub '); }
    XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([headers,data]),'Quote');
    const file=new File([XLSX.write(wb,{type:'buffer',bookType:'xlsx'})],'old.xlsx');
    const expected=withCurrency?'RUB':'CNY';
    const p=await b.bulk(file);
    assert.equal(p.body.rows[0].currency,expected);
    assert.equal((await b.bulk(file,'confirm')).status,200);
    assert.equal(b.state.rows[0].currency,expected);
  }
});

test('C2-07 two supported currencies stay distinct and do not produce a converted total',async()=>{
  for (const excel of [false,true]){
    const f=fixture();
    f.rfq.items.push({...f.rfq.items[0],id:101,seq:2});
    if(excel){
      const file=await workbook(f,{F3:10,G3:' usd '});
      assert.equal((await f.bulk(file)).body.summary.quoted,2);
      assert.equal((await f.bulk(file,'confirm')).status,200);
    }else{
      const items=[proposed,{...proposed,rfqItemId:101,currency:' usd '}];
      assert.equal((await f.direct({items:JSON.stringify(items)})).status,200);
    }
    assert.deepEqual(f.state.rows.map(r=>r.currency),['CNY','USD']);
    assert.equal(f.state.quote.totalAmount,null);
  }
});
