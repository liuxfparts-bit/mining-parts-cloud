'use strict';
// Independent synthetic fixture. Production route/helpers execute in the same JS
// realm as ExcelJS, avoiding vm cross-realm Array bugs without patching any library.
// auth and Prisma reads are explicit in-process stubs; no database/login is exercised.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const ts=require('typescript'),ExcelJS=require('exceljs');
const ROOT=path.resolve(__dirname,'../..');
const ROUTE='src/app/api/rfq/[id]/export/route.ts';
const SHEETS={selected:'已选定报价（不参与当前比价）',history:'历史报价明细（不参与当前比价）',audit:'审计报价明细（非经营）'};
const item=(id=100)=>({id,seq:id-99,partNumberStr:'000'+id,partNumber:null,productName:'Part '+id,brandName:'B',equipmentModel:'E',quantity:10,unit:'pcs',description:'fixture'});
const line=(rfqItemId=100,unitPrice=12.5,currency='USD',quantity=2)=>({id:rfqItemId,rfqItemId,unitPrice,currency,quantity,moq:1,leadTime:'7 days',stockStatus:'IN_STOCK',quality:'ORIGINAL',remarks:'line conditions'});
function quote(id=1,versionNo=1,status='PENDING',supplierId=7,extra={}){
 return {id,rfqId:9,supplierId,versionNo,previousQuoteId:versionNo===1?null:id-1,status,businessAuthenticity:'REAL',
  supplier:{id:supplierId,name:'Supplier '+supplierId,shortName:null},items:[line()],
  totalAmount:25,currency:'USD',quantity:2,unitPrice:null,moq:2,leadTime:'14 days',stockStatus:'MADE_TO_ORDER',warranty:'12 months',paymentTerms:'NET30',incoterm:'FOB',remarks:'quote conditions',validUntil:new Date('2027-01-15T00:00:00Z'),createdAt:new Date('2026-12-01T01:02:03Z'),attachments:'["/uploads/quote-attachment/supplier-7/DO-NOT-EXPORT.pdf"]',...extra};
}
function fixture({quotes=[quote()],status='QUOTED',businessAuthenticity='REAL',role='BUYER',userId=10,buyerCompanyId=100,active=true,loggedIn=true,missingUser=false,missingRfq=false,baselineSource}={}){
 const rfq={id:9,rfqNo:'SYNTH-0009',title:'Synthetic export',userID:10,companyID:100,status,businessAuthenticity,items:[item(),item(101)],quotes,deliveryDate:new Date('2027-02-01T00:00:00Z'),deliveryLocation:'Synthetic dock'};
 const reads=[];
 const user={id:userId,role,status:active?'ACTIVE':'DISABLED',buyerCompanyId};
 const edges={
  'next/server':{NextResponse:Response},exceljs:ExcelJS,
  '@/lib/auth':{auth:async()=>loggedIn?{user:{email:'synthetic@example.test'}}:null},
  '@/lib/prisma':{prisma:{user:{findUnique:async args=>{reads.push(['user',args]);return missingUser?null:user;}},rFQ:{findUnique:async args=>{reads.push(['rfq',args]);return missingRfq?null:rfq;}}}},
 };
 const cache=new Map();
 function load(file){
  if(cache.has(file))return cache.get(file);
  assert.ok([ROUTE,'src/lib/quote-lifecycle.ts','src/lib/rfq-comparison.ts'].includes(file),'unexpected import '+file);
  const source=file===ROUTE&&baselineSource?baselineSource:fs.readFileSync(path.join(ROOT,file),'utf8');
  const built=ts.transpileModule(source,{fileName:file,reportDiagnostics:true,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
  assert.equal(built.diagnostics.length,0);
  const exports={};cache.set(file,exports);
  const requireBoundary=name=>{
   if(Object.hasOwn(edges,name))return edges[name];
   assert.ok(['@/lib/quote-lifecycle','@/lib/rfq-comparison'].includes(name),'unexpected dependency '+name);
   return load('src/lib/'+name.slice(6)+'.ts');
  };
  new Function('exports','require',built.outputText)(exports,requireBoundary);
  return exports;
 }
 return {rfq,reads,get:()=>load(ROUTE).GET({}, {params:{id:'9'}})};
}
const values=sheet=>sheet.getSheetValues().map(row=>row?row.slice(1):row);
const allValues=book=>JSON.stringify(book.worksheets.map(sheet=>values(sheet)));
async function workbook(f,label){
 const before=JSON.stringify(f.rfq),response=await f.get();assert.equal(response.status,200);
 assert.equal(response.headers.get('Content-Type'),'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
 assert.equal(response.headers.get('Cache-Control'),'no-store');assert.match(response.headers.get('Content-Disposition'),/RFQ-export\.xlsx/);
 const bytes=Buffer.from(await response.arrayBuffer());assert.equal(bytes.subarray(0,2).toString(),'PK');assert.ok(bytes.length>5000);
 const book=new ExcelJS.Workbook();await book.xlsx.load(bytes);
 assert.equal(JSON.stringify(f.rfq),before,'export never mutates source facts');
 assert.ok(!allValues(book).includes('/uploads/'),'no attachment URLs newly exported');
 if(process.env.CLOSE_OUT){
  fs.writeFileSync(path.join(process.env.CLOSE_OUT,label+'.xlsx'),bytes);
  fs.writeFileSync(path.join(process.env.CLOSE_OUT,label+'-workbook.json'),JSON.stringify({bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),sheets:book.worksheets.map(s=>({name:s.name,rows:s.rowCount,columns:s.columnCount,values:values(s)}))},null,2));
 }
 return book;
}
function emptyCurrent(book){
 assert.equal(book.getWorksheet('报价比较').columnCount,7,'no current supplier column');
 assert.equal(book.getWorksheet('供应商汇总').rowCount,1,'no accepted/history count in current summary');
 assert.match(book.getWorksheet('报价比较').getCell('A2').value,/无当前参与比价/);
}

test('CLOSE-01 active comparison preserves layout, latest-only pricing and separate currencies',async()=>{
 const rows=[quote(1,1,'WITHDRAWN',7,{items:[line(100,0.01)]}),quote(2,2),quote(3,1,'PENDING',42,{items:[line(100,7,'EUR',3)],currency:'EUR',totalAmount:21})];
 const book=await workbook(fixture({quotes:rows}),'active');
 const s=book.getWorksheet('报价比较');assert.equal(s.columnCount,31);assert.equal(s.rowCount,6);
 assert.equal(s.getCell('B5').value,'000100');assert.equal(s.getCell('B5').numFmt,'@');
 assert.equal(s.getCell('H5').value,12.5);assert.equal(s.getCell('I5').value,'USD');assert.equal(s.getCell('J5').value,'USD 25.00');
 assert.equal(s.getCell('T5').value,7);assert.equal(s.getCell('U5').value,'EUR');assert.equal(s.getCell('V5').value,'EUR 21.00');
 assert.equal(book.getWorksheet('供应商汇总').rowCount,3);assert.equal(book.getWorksheet('报价版本记录').rowCount,4);
 assert.equal(book.getWorksheet(SHEETS.history).getCell('M2').value,0.01,'old price stays in history only');
 assert.ok(!book.getWorksheet(SHEETS.selected));
});

test('CLOSE-02 SELECTED accepted export is 200 with exact original facts, zero current competition',async()=>{
 const accepted=quote(2,2,'ACCEPTED');
 const book=await workbook(fixture({status:'SELECTED',quotes:[quote(1,1,'WITHDRAWN'),accepted]}),'selected');emptyCurrent(book);
 const s=book.getWorksheet(SHEETS.selected);assert.ok(s);assert.equal(s.rowCount,2);
 assert.deepEqual(s.getRow(2).values.slice(1,9),[2,2,1,'Supplier 7','ACCEPTED',25,'USD',2]);
 assert.equal(s.getCell('M2').value,12.5);assert.equal(s.getCell('L2').value,2);assert.equal(s.getCell('N2').value,'USD');
 assert.equal(s.getCell('P2').value,'7 days');assert.equal(s.getCell('U2').value,'14 days');
 assert.equal(s.getCell('W2').value,'12 months');assert.equal(s.getCell('X2').value,'NET30');assert.equal(s.getCell('Y2').value,'FOB');
 assert.equal(s.getCell('AA2').value,'2027-01-15T00:00:00.000Z');assert.equal(s.getCell('AB2').value,'2027-02-01T00:00:00.000Z');
 assert.equal(book.getWorksheet('报价版本记录').rowCount,3);
});

test('CLOSE-03 all withdrawn/rejected remains a useful history-only export without promotion',async()=>{
 const rows=[quote(1,1,'WITHDRAWN',7,{totalAmount:0,items:[line(100,0,'USD',0)]}),quote(2,1,'REJECTED',42,{items:[line(101,6,'CNY',5)],totalAmount:30,currency:'CNY'})];
 const book=await workbook(fixture({quotes:rows}),'history-only');emptyCurrent(book);
 const s=book.getWorksheet(SHEETS.history);assert.equal(s.rowCount,3);
 assert.equal(s.getCell('A2').value,1);assert.equal(s.getCell('E2').value,'WITHDRAWN');assert.equal(s.getCell('F2').value,0);assert.equal(s.getCell('L2').value,0);assert.equal(s.getCell('M2').value,0);
 assert.equal(s.getCell('E3').value,'REJECTED');assert.equal(s.getCell('M3').value,6);assert.equal(s.getCell('N3').value,'CNY');
 assert.ok(!book.getWorksheet(SHEETS.selected));
});

test('CLOSE-04 genuine absence and only TEST/UNKNOWN quotes return accurate NO_QUOTES after authorization',async()=>{
 for(const quotes of [[],[quote(1,1,'PENDING',7,{businessAuthenticity:'TEST'}),quote(2,1,'ACCEPTED',42,{businessAuthenticity:'UNKNOWN'})]]){
  const res=await fixture({quotes}).get();assert.equal(res.status,400);const body=await res.json();assert.equal(body.code,'NO_QUOTES');assert.match(body.message,/正式报价记录/);
 }
});

test('CLOSE-05 unchanged authorization takes precedence over empty/current/historical data',async()=>{
 for(const status of ['QUOTED','SELECTED']) for(const options of [
  {loggedIn:false,expected:401},{missingUser:true,expected:401},{active:false,expected:403},
  {userId:11,expected:403},{userId:12,buyerCompanyId:999,expected:403},{userId:22,role:'SUPPLIER',expected:403},
  {businessAuthenticity:'TEST',expected:403},{businessAuthenticity:'UNKNOWN',expected:403},
 ]){
  const f=fixture({quotes:[],status,...options}),res=await f.get();assert.equal(res.status,options.expected,JSON.stringify(options));
  assert.match(res.headers.get('Content-Type'),/application\/json/);
  if(options.loggedIn===false)assert.equal(f.reads.length,0);
  if(options.active===false)assert.equal(f.reads.filter(([k])=>k==='rfq').length,0);
 }
});

test('CLOSE-06 legacy whole quote retains raw totals/price/quantity and never invents item splits',async()=>{
 const legacy=quote(9,1,'ACCEPTED',7,{items:[],unitPrice:9.75,totalAmount:126.75,quantity:13,currency:'ZAR'});
 const book=await workbook(fixture({status:'SELECTED',quotes:[legacy]}),'selected-legacy');emptyCurrent(book);
 const s=book.getWorksheet(SHEETS.selected);
 assert.equal(s.rowCount,2);assert.equal(s.getCell('F2').value,126.75);assert.equal(s.getCell('G2').value,'ZAR');assert.equal(s.getCell('H2').value,13);assert.equal(s.getCell('I2').value,9.75);
 for(const col of ['J','K','L','M','N'])assert.equal(s.getCell(col+'2').value,null,'no fabricated line '+col);
});

test('CLOSE-07 mixed-currency accepted/historical lines stay raw with no summed total',async()=>{
 const mixed=quote(3,1,'ACCEPTED',7,{totalAmount:null,currency:'CNY',items:[line(100,3.5,'USD',2),line(101,8.25,'EUR',3)]});
 const book=await workbook(fixture({status:'SELECTED',quotes:[mixed]}),'selected-multi-currency');emptyCurrent(book);
 const s=book.getWorksheet(SHEETS.selected);assert.equal(s.rowCount,3);
 assert.equal(s.getCell('F2').value,null);assert.equal(s.getCell('F3').value,null);
 assert.equal(s.getCell('M2').value,3.5);assert.equal(s.getCell('N2').value,'USD');assert.equal(s.getCell('M3').value,8.25);assert.equal(s.getCell('N3').value,'EUR');
 assert.ok(!allValues(book).includes('31.75'),'no cross-currency total');
});

test('CLOSE-08 latest no-price/TEST/withdrawn never resurrects earlier current prices; unpriced history is not absent',async()=>{
 for(const extra of [{items:[],totalAmount:null,unitPrice:null},{businessAuthenticity:'TEST'},{status:'WITHDRAWN'}]){
  const latest=quote(2,2,'PENDING',7,extra);
  const book=await workbook(fixture({quotes:[quote(1),latest]}),'no-resurrection-'+Object.keys(extra)[0]);emptyCurrent(book);
  assert.ok(book.getWorksheet(SHEETS.history));
 }
 const book=await workbook(fixture({quotes:[quote(1,1,'PENDING',7,{items:[],totalAmount:null,quantity:null})]}),'unpriced-history');
 emptyCurrent(book);assert.equal(book.getWorksheet(SHEETS.history).getCell('F2').value,null);
});

test('CLOSE-09 admin audit remains explicitly non-business; owner never mixes TEST/UNKNOWN into business records',async()=>{
 const rows=[quote(1,1,'ACCEPTED',7,{businessAuthenticity:'TEST'}),quote(2,1,'WITHDRAWN',42,{businessAuthenticity:'UNKNOWN'})];
 const book=await workbook(fixture({role:'ADMIN',userId:999,businessAuthenticity:'TEST',status:'SELECTED',quotes:rows}),'admin-audit');emptyCurrent(book);
 assert.ok(!book.getWorksheet(SHEETS.selected));assert.ok(!book.getWorksheet(SHEETS.history));assert.equal(book.getWorksheet(SHEETS.audit).rowCount,3);
 assert.match(book.getWorksheet('报价版本记录').getCell('F2').value,/非经营/);
 const realBook=await workbook(fixture({quotes:[quote(7),...rows]}),'formal-excludes-test');
 assert.equal(realBook.getWorksheet('报价版本记录').rowCount,2);assert.ok(!realBook.getWorksheet(SHEETS.audit));
});

test('CLOSE-10 owner/admin selected/history both work; CLOSED history exports without creating current records',async()=>{
 for(const status of ['SELECTED','CLOSED']){
  const book=await workbook(fixture({role:'ADMIN',userId:999,status,quotes:[quote(1,1,status==='SELECTED'?'ACCEPTED':'WITHDRAWN')]}),'admin-'+status.toLowerCase());
  emptyCurrent(book);assert.equal(book.getWorksheet('报价版本记录').rowCount,2);
 }
});
