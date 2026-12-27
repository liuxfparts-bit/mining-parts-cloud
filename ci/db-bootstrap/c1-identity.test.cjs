'use strict';
const {test,assert,runtime,plain}=require('./rfq-runtime.cjs');
const {fixture,denied,workbook}=require('./rfq-fixture.cjs');

test('C1-01 session attestations stay request-local and are mandatory',async()=>{
  const {captureQuoteSession,recordQuoteSession}=runtime({}).lib('quote-session');
  const cases=await Promise.all(Array.from({length:24},(_,i)=>captureQuoteSession(async()=>{
    await new Promise(resolve=>setImmediate(resolve));
    recordQuoteSession(i+1,i);
    await new Promise(resolve=>setImmediate(resolve));
    return i;
  })));
  for (const [i,v] of cases.entries())assert.deepEqual(plain(v),{value:i,identity:{userId:i+1,version:i}});
  recordQuoteSession(9,3);
  assert.equal((await captureQuoteSession(async()=>1)).identity,undefined);
  for(const v of [null,undefined,-1,NaN,'2']) {
    const f=fixture(); f.session.user.sessionVersion=v;
    const prior=plain(f.state);
    const r=await f.direct({sessionVersion:0});
    assert.equal(r.status,401);denied(f,prior);
  }
});

test('C1-02 ordinary, preview, confirmation reject changed identity at lock',async()=>{
  for (const mode of ['ordinary','preview','confirm']) {
    for(const [change,expected,code] of [
      [{role:'BUYER'},403,'SUPPLIER_ROLE_REQUIRED'],
      [{status:'DISABLED'},403,'SUPPLIER_ACCOUNT_INACTIVE'],
      [{supplierId:null},403,'SUPPLIER_NOT_BOUND'],
      [{supplierId:7},403,'SUPPLIER_BINDING_CHANGED'],
      [{sessionVersion:1},401,'UNAUTHORIZED']
    ]){
      const f=fixture();f.pending();
      const file=await workbook(f);
      if(mode==='confirm')assert.equal((await f.bulk(file)).status,200);
      f.clear(); const prior=plain(f.state);
      f.onLock=()=>Object.assign(f.user,change);
      const r=mode==='ordinary'?await f.direct():await f.bulk(file,mode);
      assert.deepEqual([r.status,r.body.code],[expected,code]);
      assert.ok(f.trace.indexOf('tx.actor')>f.trace.indexOf('lock'));
      assert.ok(!f.trace.some(x=>['tx.claim','tx.delete','tx.create','tx.line','tx.invitationWrite'].includes(x)));
      denied(f,prior,true);
    }
  }
});

test('C1-03 stale attachment reference or item set is never submitted',async()=>{
  for(const edit of [f=>{f.rfq.items[0].quantity=6;},f=>{f.state.quote.attachments='[]';}]) {
    const f=fixture();f.pending();f.onLock=()=>edit(f);
    const r=await f.direct();
    assert.equal(r.status,409);
    assert.ok(!f.trace.includes('commit'));
  }
});

// Invoke the actual Auth.js JWT and session callbacks with isolated I/O.
test('C1-04 only the JWT verified for this request can attest its version',async()=>{
  const fs=require('node:fs'), ts=require('typescript');
  const source=fs.readFileSync('src/lib/auth.ts','utf8');
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,
    esModuleInterop:true,target:ts.ScriptTarget.ES2022}}).outputText;
  const store=runtime({}).lib('quote-session');
  let hooks;
  const db={user:{findUnique:async()=>({role:'SUPPLIER',status:'ACTIVE',sessionVersion:3})}};
  const imports={
    'next-auth': Object.assign(options=>{hooks=options.callbacks;return {};},{CredentialsSignin:Error}),
    'next-auth/providers/credentials':()=>({}),'bcryptjs':{},'./prisma':{prisma:db},
    '@/lib/quote-session':store,
  };
  require('node:vm').runInNewContext(code,{process:{env:{}},exports:{},require:key=>{
    assert.ok(Object.hasOwn(imports,key),key);return imports[key];
  }});
  for(const n of [2,3,4,undefined]){
    const {value,identity}=await store.captureQuoteSession(async()=>{
      const token=await hooks.jwt({token:{uid:'1',sessionVersion:n}});
      return hooks.session({session:{user:{}},token});
    });
    if(n===3){
      assert.deepEqual(plain(identity),{userId:1,version:3});
      assert.deepEqual(plain(value.user),{id:'1',role:'SUPPLIER'});
    } else {
      assert.equal(identity,undefined);
      assert.equal(value.user,undefined);
    }
  }
});
