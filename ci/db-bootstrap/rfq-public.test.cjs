'use strict';
const { runtime, demand, nodes, plain, assert, test } = require('./rfq-runtime.cjs');

const keys = ('id rfqNo title status purchaseType createdAt expiresAt region quantity unit ' +
  'partNumberStr brandName equipmentModel productName deliveryLocation incoterm itemCount').split(' ').sort();
const base = { visibility: 'PUBLIC', businessAuthenticity: 'REAL' };
const mixed = [
  demand({ title: 'motor fixture@example.test', productName: 'part 13800000000',
           partNumberStr: '00012345678', internal: 'INTERNAL_MARK', quotes: [{ secret: 'PRICE_MARK' }] }),
  ...['TEST','UNKNOWN',null].map(businessAuthenticity => demand({ businessAuthenticity })),
  ...['PRIVATE','MATCHED_SUPPLIERS','OTHER'].map(visibility => demand({ visibility }))
];
const query = q => new Request('http://localhost/api/rfq?' + q);
function list(rows = mixed) {
  const calls = [];
  const matching = w => rows.filter(x => x.visibility === w.visibility &&
    x.businessAuthenticity === w.businessAuthenticity);
  const db = { rFQ: {
    count(args) { calls.push(['count',plain(args)]); return matching(args.where).length; },
    findMany(args) {
      calls.push(['list',plain(args)]);
      return matching(args.where).slice(args.skip,args.skip + args.take)
        .map(x => ({ ...x, _count: { quotes: 2 } }));
    }
  }};
  const { load } = runtime(db);
  return { api: load('app/api/rfq/route.ts'), calls, hall: load('app/rfqs/page.tsx').default };
}
function checkScope(calls, page = false) {
  assert.deepEqual(calls.map(x => x[0]), ['count','list']);
  const count = calls[0][1], args = calls[1][1];
  assert.deepEqual(count.where, args.where);
  if (!page) assert.deepEqual(args.where, base);
  assert.deepEqual(args.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
  const expected = Object.fromEntries(keys.filter(k => k !== 'itemCount').map(k => [k,true]));
  Object.assign(expected, { visibility: true, businessAuthenticity: true, items: { select: {id:true} } });
  if (page) expected._count = { select: { quotes: { where: {businessAuthenticity:'REAL'} } } };
  assert.deepEqual(args.select, expected);
  return args;
}

test('P0-01 anonymous listing excludes private, matched and historical rows', async () => {
  const { api, calls } = list();
  const r = await api.GET(query('visibility=PRIVATE&businessAuthenticity=TEST'));
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.deepEqual(Object.keys(data).sort(), ['hasMore','items','page','pageSize','total','totalPages']);
  assert.equal(data.total, 1);
  assert.deepEqual(data.items.map(x => x.id), [9]);
  checkScope(calls);
});

test('P0-02 duplicate creation stays retired without database calls', async () => {
  let reads = 0;
  const db = new Proxy({}, { get() { reads++; assert.fail('legacy POST touched Prisma'); } });
  const api = runtime(db).load('app/api/rfq/route.ts');
  assert.equal((await api.POST(new Request('http://localhost/api/rfq',{method:'POST'}))).status,410);
  assert.equal(reads,0);
});

test('P0-03 pagination boundaries, stable ordering and cache directives', async () => {
  for (const [q,page,size,total] of [
    ['',1,20,0], ['page=2&pageSize=2',2,2,5], ['page=-1&pageSize=0',1,20,1],
    ['page=2.5&pageSize=NaN',1,20,1], ['page=9999999&pageSize=900',1000000,50,100]
  ]) {
    const { api, calls } = list(Array.from({length:total}, (_,id) => demand({id:id+1})));
    const r = await api.GET(query(q));
    const directives = r.headers.get('cache-control').toLowerCase().split(',').map(x => x.trim());
    assert.ok(directives.includes('private') && directives.includes('no-store'));
    assert.ok(!directives.includes('public'));
    const data = await r.json(), args = checkScope(calls);
    const last = Math.ceil(total/size);
    assert.deepEqual([data.page,data.pageSize,data.total,data.totalPages,data.hasMore,args.skip,args.take],
      [page,size,total,last,page<last,(page-1)*size,size]);
  }
});

test('P0-04 public JSON exact keys, redaction and part-number fidelity', async () => {
  const r = await list().api.GET(query(''));
  const data = await r.json(), row = data.items[0];
  assert.deepEqual(Object.keys(row).sort(),keys);
  assert.equal(row.itemCount,1);
  assert.equal(row.partNumberStr,'00012345678');
  assert.doesNotMatch(JSON.stringify(data), /_MARK|fixture@example|13800000000/);
  assert.match(row.title,/motor/);
  const other = await list([demand()]).api.GET(query(''));
  assert.equal((await other.json()).items[0].partNumberStr,'00600457-0039');
});

test('P0-05 hall searches declared demand only, count and page match', async () => {
  const { hall,calls } = list();
  const tree = await hall({searchParams:{q:'motor',status:'COLLECTING'}});
  const { where } = checkScope(calls,true);
  const contains = {contains:'motor'};
  const itemKeys = ['partNumberStr','productName','brandName','equipmentModel'];
  const clauses = [...['title','partNumberStr','brandName','productName','equipmentModel']
    .map(k => ({[k]:contains})), ...itemKeys.map(k => ({items:{some:{[k]:contains}}}))];
  const normalized = a => a.map(x => JSON.stringify(x)).sort();
  assert.deepEqual(normalized(where.AND[0].OR),normalized(clauses));
  assert.deepEqual(where, {...base,status:'COLLECTING',AND:[{OR:where.AND[0].OR}]});
  const cards = nodes(tree,'RFQCard');
  assert.equal(cards.length,1);
  assert.equal(cards[0].quoteCount,2);
  assert.doesNotMatch(JSON.stringify(tree), /_MARK|fixture@example|13800000000/);
});

const buyer = {id:10, role:'BUYER',buyerCompanyId:100,status:'ACTIVE'};
const supplier = {id:22,role:'SUPPLIER',supplierId:42,status:'ACTIVE'};
async function detail(user, fields = {}) {
  const scopes = [];
  const db = {
    user:{findUnique:async () => user},
    rFQ:{findUnique:async () => demand(fields)},
    quote:{findMany:async ({where}) => {
      scopes.push(plain(where));
      return [42,43].filter(id => !where.supplierId || id===where.supplierId).map(id => ({
        id,status:'PENDING',quotedCount:0,supplier:{id,slug:'s'+id,name:'SUPPLIER_MARK'+id},
        items:[],attachments:null
      }));
    }}
  };
  const page = runtime(db, () => user ? {user} : null).load('app/rfq/[id]/page.tsx').default;
  const tree = await page({params:{id:'9'},searchParams:{}});
  return { scopes, body:JSON.stringify(tree) };
}

test('P0-06 seven legacy visibility cases and historical segregation', async () => {
  const s7 = {...supplier,supplierId:7};
  for (const [user,visibility,matchedSuppliers,allowed] of [
    [null,'PUBLIC',null,true], [null,'PRIVATE',null,false],
    [supplier,'MATCHED_SUPPLIERS','[7]',false], [s7,'MATCHED_SUPPLIERS','[7]',true],
    [s7,'MATCHED_SUPPLIERS','[7,null]',false], [s7,'PRIVATE','[7]',false], [s7,'OTHER',null,false]
  ]) {
    const read = detail(user,{visibility,matchedSuppliers});
    if (allowed) assert.match((await read).body,/Hydraulic spare/);
    else await assert.rejects(read,/NOT_FOUND/);
  }
  for (const businessAuthenticity of ['TEST','UNKNOWN',undefined]) {
    for (const user of [null,supplier,{...buyer,id:30,buyerCompanyId:200}])
      await assert.rejects(detail(user,{businessAuthenticity}),/NOT_FOUND/);
    for (const user of [buyer,{...buyer,role:'ADMIN'}])
      assert.match((await detail(user,{businessAuthenticity})).body,/Hydraulic spare/);
  }
});

test('P0-07 contact, line detail, own vs competing quotes per actor', async () => {
  for (const [user,mode] of [[null,'PUBLIC'],[{...buyer,id:11},'MEMBER'],
    [{...buyer,id:12,buyerCompanyId:200},'PUBLIC'],[buyer,'OWNER'],
    [{...buyer,id:15,role:'ADMIN'},'ADMIN'],[supplier,'SUPPLIER'],[{...buyer,status:'DISABLED'},'PUBLIC']]) {
    const {body,scopes} = await detail(user);
    const all = ['ADMIN','OWNER'].includes(mode), mine = mode === 'SUPPLIER';
    assert.equal(body.includes('CONTACT_MARK'),all,mode);
    assert.equal(body.includes('DESCRIPTION_MARK'),mode !== 'PUBLIC',mode);
    assert.equal(body.includes('SUPPLIER_MARK42'),all || mine,mode);
    assert.equal(body.includes('SUPPLIER_MARK43'),all,mode);
    assert.deepEqual(scopes,all ? [{rfqId:9}] : mine ? [{rfqId:9,supplierId:42}] : []);
  }
});

test('P0-08 RFQ and quote attachment authorization are distinct', () => {
  const dto = runtime({}).lib('rfq-dto');
  for (const [key,rfq,quote] of [['none',false,false],['isAdmin',true,true],['isOwner',true,true],
    ['isCompanyMember',true,false],['isMatchedSupplier',true,false],['isQuoteSupplier',false,true]]) {
    const facts = {isAdmin:false,isOwner:false,isMatchedSupplier:false,isCompanyMember:false,
      isQuoteSupplier:false,[key]:true};
    assert.equal(dto.canReadRfqAttachment(facts),rfq);
    assert.equal(dto.canReadQuoteAttachment(facts),quote);
  }
});
