'use strict';
// Synthetic repository with a distinct transactional client. A thrown callback discards its draft.
// This verifies orchestration, not PostgreSQL isolation, locking or actual parallel requests.
const { runtime, demand, plain, assert } = require('./rfq-runtime.cjs');
const XLSX = require('xlsx');
const goodFile = '/uploads/quote-attachment/supplier-42/1234-abcdef123456.pdf';
const claim = { rfqId:9, supplierId:42 };
const proposed = {rfqItemId:100,unitPrice:10,currency:'CNY',quality:'ORIGINAL'};
const match = (obj,where) => obj && Object.entries(where).every(([k,v]) =>
  v && typeof v === 'object' ? v.in.includes(obj[k]) : obj[k] === v);

function fixture() {
  const f = {
    session:{user:{id:'1',sessionVersion:0,role:'SUPPLIER',email:'supplier@example.test'}},
    user:{id:1,sessionVersion:0,role:'SUPPLIER',status:'ACTIVE',supplierId:42,email:'supplier@example.test'},
    supplier:{id:42,name:'Fixture',verifiedStatus:'VERIFIED',approvedAt:new Date(),
              approvedBy:3,businessLicense:'synthetic-only'},
    disabled:0, rfq:demand(), events:[], trace:[], scopes:[],
    state:{quote:null,rows:[],batch:null,status:'COLLECTING',
      invitation:{id:8,token:'valid-invitation',...claim,status:'VIEWED'}}
  };
  const trace = tag => f.trace.push(tag);
  const readUser = ({where}) => {
    trace('account');
    assert.ok(where.id === 1 || where.email === f.user.email);
    const company=f.reboundCompany || f.supplier;
    return match(f.user,where) ? {...f.user,supplier:company} : null;
  };
  function qualification(transaction) {
    const prefix = transaction ? 'tx.' : '';
    return {
      user:{findUnique:readUser,count:({where}) => {
        trace(prefix+'disabled');
        assert.deepEqual(plain(where),{supplierId:42,status:'DISABLED'});
        return f.disabled + Number(f.user.supplierId === where.supplierId && f.user.status === 'DISABLED');
      }},
      supplier:{findUnique:({where}) => {
        trace(prefix+'company');
        assert.equal(where.id,42);
        return f.missingCompany ? null : {...f.supplier};
      }},
      rFQ:{findUnique:({where,select}) => {
        trace(prefix+'rfq');
        assert.equal(where.id,9);
        if (select?.quotes) assert.deepEqual(plain(select.quotes.where),{supplierId:42});
        return f.rfq ? {...f.rfq,quotes:f.state.quote ? [f.state.quote] : []} : null;
      }}
    };
  }
  function invitation(state, txn) {
    return {
      findUnique:({where}) => {
        trace(txn ? 'tx.invitation' : 'invitation');
        const row = state.invitation;
        return match(row,where) ? {...row,rfq:{businessAuthenticity:f.rfq.businessAuthenticity}} : null;
      },
      findMany:({where}) => {
        assert.equal(txn,true);
        trace('tx.attribution');
        assert.equal(where.supplierId,42);
        assert.equal(where.rfqId,9);
        return match(state.invitation,where) ? [{id:state.invitation.id}] : [];
      },
      updateMany:({where,data}) => {
        assert.equal(txn,true);
        trace('tx.invitationWrite');
        if (!match(state.invitation,where)) return {count:0};
        Object.assign(state.invitation,data);
        return {count:1};
      }
    };
  }
  const db = {
    ...qualification(false),
    quote:{findFirst:({where}) => {
      trace('previous');
      assert.deepEqual(plain(where),claim);
      f.scopes.push(plain(where));
      return f.state.quote;
    }},
    rFQInvitation:invitation(f.state,false),
    rFQItem:{findMany:({where}) => {
      trace('items');
      assert.equal(where.rfqId,9);
      return plain(f.rfq.items.filter(x => where.id.in.includes(x.id)));
    }},
    bulkImportBatch:{
      create:({data}) => {
        trace('preview');
        f.state.batch={...plain(data),id:15,status:'PREVIEWED'};
        return f.state.batch;
      },
      findUnique:({where}) => match(f.state.batch,where) ? plain(f.state.batch) : null
    },
    $transaction:async fn => {
      trace('begin');
      let draft = plain(f.state);
      const tx = qualification(true);
      tx.$queryRaw = (parts,id) => {
        const query=parts.join('?');
        if(query.includes('FROM "User"')) {
          assert.match(query,/WHERE "id" = [?] FOR SHARE/);
          trace('tx.actor'); assert.equal(id,1);
          return f.user ? [{...f.user}] : [];
        }
        if(query.includes('FROM "Supplier"')) {
          assert.match(query,/WHERE "id" = [?] FOR SHARE/);
          trace('tx.companyLock'); assert.equal(id,42);
          return f.missingCompany ? [] : [{id}];
        }
        trace('lock');
        assert.match(parts.join('?'),/FROM "RFQ".*FOR UPDATE/);
        assert.equal(id,9);
        if (f.onLock) { f.onLock(); draft=plain(f.state); }
        return [{id}];
      };
      tx.rFQ.update = ({where,data}) => {
        trace('tx.status'); assert.equal(where.id,9); draft.status=data.status;
      };
      tx.quote = {
        findFirst:({where}) => {
          trace('tx.existing'); assert.deepEqual(plain(where),claim);
          return draft.quote;
        },
        create:({data}) => {
          trace('tx.create'); assert.equal(draft.quote,null);
          assert.equal(data.supplierId,42); assert.equal(data.rfqId,9);
          return draft.quote={id:17,...plain(data)};
        },
        update:({where,data}) => {
          trace('tx.update'); assert.equal(where.id,draft.quote.id);
          return Object.assign(draft.quote,plain(data));
        }
      };
      tx.quoteItem = {
        deleteMany:({where}) => {
          trace('tx.delete'); assert.equal(where.quoteId,draft.quote.id); draft.rows=[];
        },
        create:({data}) => {
          trace('tx.line');
          if (f.failLine) throw new Error('synthetic write interruption');
          assert.equal(data.quoteId,draft.quote.id);
          draft.rows.push(plain(data));
        }
      };
      tx.rFQItem={findMany:db.rFQItem.findMany,count:({where}) => {
        assert.equal(where.rfqId,9); return f.rfq.items.length;
      }};
      tx.rFQInvitation=invitation(draft,true);
      tx.bulkImportBatch={
        create:({data})=>{
          trace('preview');
          draft.batch={...plain(data),id:15,status:'PREVIEWED'};
          return draft.batch;
        },
        findUnique:db.bulkImportBatch.findUnique,
        updateMany:({where,data}) => {
        trace('tx.claim');
        assert.deepEqual(plain(where),{id:15,status:'PREVIEWED',actorId:1,scopeId:42,kind:'QUOTE'});
        if (f.lostClaim || !match(draft.batch,where)) return {count:0};
        Object.assign(draft.batch,plain(data)); return {count:1};
      }};
      try {
        const result = await fn(tx);
        trace('commit'); Object.assign(f.state,draft); return result;
      } catch (e) {
        trace('rollback'); throw e;
      }
    }
  };
  const {load,lib} = runtime(db,() => f.session,f.events);
  f.lib=lib;
  f.direct = async (values={}) => {
    const fd = new Map(Object.entries({
      rfqId:'9', supplierId:'7', invitationToken:'valid-invitation',
      items:JSON.stringify([proposed]), ...values
    }));
    const response = await load('app/api/quote/route.ts').POST({formData:async () => fd});
    return {status:response.status,body:await response.json()};
  };
  f.page = (file,inv='valid-invitation') =>
    load(file).default({params:{id:'9'},searchParams:{inv}});
  f.template = () => load('app/api/bulk/quotes/route.ts').GET({
    nextUrl:new URL('http://localhost/api/bulk/quotes?rfqId=9')
  });
  f.bulk = async (file,mode='preview',token=f.state.batch?.token) => {
    const fd = new Map(Object.entries({file,mode,token,supplierId:'7'}));
    const result = await load('app/api/bulk/quotes/route.ts').POST({formData:async () => fd});
    return {status:result.status,body:await result.json()};
  };
  f.clear = () => { f.trace.length=0; f.scopes.length=0; f.events.length=0; };
  f.pending = () => {
    f.state.quote={id:17,...claim,status:'PENDING',attachments:JSON.stringify([goodFile]),
      quotedCount:1,totalAmount:28,businessAuthenticity:'REAL'};
    f.state.rows=[{...proposed,quantity:4,unitPrice:7,quoteId:17}];
    f.state.status=f.rfq.status='QUOTED';
  };
  return f;
}

async function workbook(f, overrides={}) {
  const res=await f.template();
  assert.equal(res.status,200);
  const wb=XLSX.read(Buffer.from(await res.arrayBuffer()),{type:'buffer'});
  const ws=wb.Sheets[wb.SheetNames[0]];
  assert.equal(ws.B2.v,'00600457-0039');
  assert.equal(ws.L2.v,9);
  assert.equal(ws.M2.v,100);
  for (const [pos,v] of Object.entries({F2:10,G2:'CNY',H2:'7d',I2:'oem',J2:20261227,...overrides})) {
    ws[pos]={v,t:typeof v==='number'?'n':'s'};
  }
  const bytes=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});
  return new File([bytes],'synth.xlsx');
}

function denied(f, before, inside=false) {
  assert.deepEqual(plain(f.state),before);
  assert.deepEqual(f.events,[]);
  assert.equal(f.trace.includes('begin'),inside);
  assert.equal(f.trace.includes('rollback'),inside);
  assert.ok(!f.trace.some(x => ['commit','preview','tx.invitationWrite'].includes(x)));
}

function ordered(f,...steps) {
  let i=-1;
  for (const step of steps) {
    i=f.trace.indexOf(step,i+1);
    assert.ok(i>=0, 'expected '+step+' in '+f.trace.join(','));
  }
}
module.exports={fixture,workbook,goodFile,proposed,denied,ordered};
