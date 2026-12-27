"""Isolated C3b READ verification. Never accepts an external database URL."""
from pathlib import Path
import hashlib,json,os,re,secrets,shutil,subprocess as sp,sys
R=Path(__file__).resolve().parents[2]
LAB=R.parent/'lab'
OUT=R.parent/'deliverables/resume'
E=Path('G:/KPY-WB-C3BP-20261227T1137')
sys.dont_write_bytecode=True
sys.path.insert(0,str(E/'b/ci/db-bootstrap'))
from cluster import clean_env,require
import run as b_run
sys.path.insert(0,str(E/'supplement/runtime'))
from importlib.util import spec_from_file_location,module_from_spec
spec=spec_from_file_location('approved_supplement',E/'supplement/runtime/supplement-driver.py')
sup=module_from_spec(spec);spec.loader.exec_module(sup)
RESULTS=json.loads((OUT/'command-exits.json').read_text(encoding='utf8')) if (OUT/'command-exits.json').exists() else []
def env():
 return clean_env()|{'PRISMA_SCHEMA_ENGINE_BINARY':str(R/'node_modules/@prisma/engines/schema-engine-windows.exe'),
  'PRISMA_QUERY_ENGINE_LIBRARY':str(R/'node_modules/@prisma/engines/query_engine-windows.dll.node'),
  'PRISMA_GENERATE_SKIP_AUTOINSTALL':'1','PRISMA_SKIP_POSTINSTALL_GENERATE':'1','NO_COLOR':'1','PYTHONDONTWRITEBYTECODE':'1'}
def save(name,obj): (OUT/name).write_text(json.dumps(obj,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
def command(label,args,extra=None,cwd=R,expected=0):
 original=label;attempt=2
 while (OUT/(label+'.log')).exists():
  label=original+'-attempt'+str(attempt);attempt+=1
 p=sp.run([str(a) for a in args],cwd=cwd,env=env()|(extra or {}),capture_output=True,timeout=300)
 raw=(p.stdout+p.stderr).decode('utf8','replace')
 raw=re.sub(r'(postgresql://[^:\s]+:)[^@\s]+@',r'\1[redacted]@',raw)
 # URLs (including passwords) are never written in the displayed command.
 safe_args=[re.sub(r'postgresql://\S+', '[LOCAL_URL_REDACTED]',str(a)) for a in args]
 (OUT/(label+'.log')).write_text('COMMAND '+' '.join(safe_args)+'\nEXIT '+str(p.returncode)+'\n'+raw,encoding='utf8')
 RESULTS.append({'label':label,'exit':p.returncode,'expected':expected})
 save('command-exits.json',RESULTS)
 print(label,'exit',p.returncode,flush=True)
 require(p.returncode==expected,label+' unexpected exit; see '+label+'.log')
 return raw
def static():
 command('typescript',['node','node_modules/typescript/bin/tsc','--noEmit','--incremental','false','--pretty','false'])
 for suite in ['c1-identity','c2-currency','c3a-withdrawn']:
  command(suite,['node','--test','--test-reporter=tap','ci/db-bootstrap/'+suite+'.test.cjs'])
 command('focused',['node','--test','--test-reporter=tap','scripts/c3b-read/read.test.cjs'])

def url(pg,role,db=None):
 return f'postgresql://{role}:{pg.password[role]}@127.0.0.1:{pg.port}/{db or pg.db}?schema=public'
def prisma(label,args,dburl,schema=None):
 return command(label,['node',R/'node_modules/prisma/build/index.js',*args]+(['--schema',schema] if schema else []),{'DATABASE_URL':dburl})
def ledger(pg,db):
 with pg.connect('auditor',db) as c:
  return c.read("SELECT coalesce(json_agg(to_jsonb(m) ORDER BY migration_name),'[]') FROM _prisma_migrations m")
def catalog(pg,db,label):
 result=sup.catalog_snapshot(pg,db)
 with pg.connect('auditor',db) as c:
  result['functions']=c.read("SELECT coalesce(json_agg(json_build_object('name',p.proname,'def',pg_get_functiondef(p.oid)) ORDER BY p.proname),'[]') FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.prokind='f'")
 save(label+'.json',result);return result
def bootstrap(pg,db):
 manifest=(E/'b/docs/KPY-SOURCE-RESTORE-01.sha256').read_text(encoding='utf8')
 files={p:h for h,p in (l.split('  ',1) for l in manifest.splitlines())}
 migrations=sorted((p.split('/')[2],h) for p,h in files.items() if p.startswith('prisma/migrations/') and p.endswith('/migration.sql'))
 body=(E/'b/ci/db-bootstrap/supplement.sql').read_text(encoding='utf8')
 require(hashlib.sha256(body.encode()).hexdigest()==b_run.DDL_SHA,'B literal supplement')
 proxy=sup.DbProxy(pg,db)
 runner=b_run.Run(proxy,(migrations,files,body))
 # B's prefix, audit, transaction, identity and original ledger rules are reused.
 schema=runner.prefix(10,False)
 with proxy.connect('migrator') as c:b_run.empty(c)
 prisma(db+'-baseline10',['migrate','deploy'],proxy.url('migrator'),schema)
 runner.record(10,False);runner.supplement();runner.record(10,True)
 schema=runner.prefix(13,False)
 prisma(db+'-baseline13',['migrate','deploy'],proxy.url('migrator'),schema)
 runner.record(13,True)
 with proxy.connect('migrator') as c:
  c.sql('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO application; GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO application')
 return ledger(pg,db)

def database():
 archive=Path('G:/2026-12-04-14-05-27/KPY-SOURCE-RESTORE-01-C1-20261222/pg16.zip')
 root=LAB/('resume-pg-'+secrets.token_hex(5))
 pg=sup.SupCluster(root,archive)
 try:
  with pg.active():
   save('cluster-identity.json',{'host':'127.0.0.1','port':pg.port,'marker':pg.marker,'system_identifier':pg.system,'databases':[pg.db,pg.db2,pg.db3],'role_checks':'approved Cluster.identity on every connection','root':str(root)})
   for db,fixture in [(pg.db,False),(pg.db2,True)]:
    before_ledger=bootstrap(pg,db)
    cat_before=catalog(pg,db,db+'-catalog-before')
    if fixture:
     command('v1-seed',['node',E/'lab/p02-v1.cjs','seed'],{'C3B_URL':url(pg,'application',db),'C3B_BASE_CLIENT':str(E/'repo/node_modules/@prisma/client')})
     with pg.connect('migrator',db) as c:
      for t in ['Quote','QuoteItem','RFQ','RFQItem','RFQInvitation','BulkImportBatch']:
       c.sql(f'SELECT setval(\'"{t}_id_seq"\', GREATEST(COALESCE((SELECT MAX("id") FROM "{t}"),0),1), true)')
     # Snapshot raw SQL rows so no new Prisma Client is used before its columns exist.
    def snapshot():
     with pg.connect('auditor',db) as c:
      return {t:c.read(f'''SELECT coalesce(json_agg((to_jsonb(x)-'versionNo'-'previousQuoteId'-'resubmissionRequestId'-'resubmissionRequestHash'-'resubmittedByUserId') ORDER BY id),'[]') FROM "{t}" x''') for t in ['Supplier','BuyerCompany','User','RFQ','RFQItem','Quote','QuoteItem','RFQInvitation','BulkImportBatch']}
    before=snapshot();save(db+'-business-before.json',before)
    prisma(db+'-candidate-deploy',['migrate','deploy'],url(pg,'migrator',db),R/'prisma/schema.prisma')
    after=snapshot();save(db+'-business-after.json',after);require(before==after,'old business snapshot unchanged')
    after_ledger=ledger(pg,db);require(after_ledger[:13]==before_ledger and len(after_ledger)==14,'original ledger bytewise equality')
    save(db+'-ledger.json',{'before':before_ledger,'after':after_ledger})
    aftercat=catalog(pg,db,db+'-catalog-after')
    for kind in ['constraints','indexes','triggers','functions']:
     old={x['name']:x for x in cat_before[kind]};new={x['name']:x for x in aftercat[kind]}
     removed=set(old)-set(new)
     require(removed==({'Quote_rfqId_supplierId_key'} if kind in ['constraints','indexes'] else set()),'unexpected removed '+kind)
     require(all(old[k]==new[k] for k in old.keys()&new.keys()),'changed historical object '+kind)
    prisma(db+'-deploy-idempotent',['migrate','deploy'],url(pg,'migrator',db),R/'prisma/schema.prisma')
    require(ledger(pg,db)==after_ledger and snapshot()==after,'idempotent deployment')
    if fixture:
     local={'C3B_URL':url(pg,'application',db),'C3B_LAB_CLIENT':str(R/'node_modules/@prisma/client')}
     command('scalar-chain',['node',E/'supplement/runtime/s02-scalar.cjs'],local)
     command('sql-only-negatives',['node',E/'supplement/runtime/s03-counter.cjs'],local)
     command('database-read',['node',R/'scripts/c3b-read/database.cjs'],local|{'C3B_MARKER':pg.marker,'C3B_SYSTEM':pg.system,'C3B_PORT':str(pg.port),'C3B_OUT':str(OUT)})
    finalcat=catalog(pg,db,db+'-catalog-final');require(finalcat==aftercat,'catalog final drift')
   # Companion chain is shadow-only; copies of original migrations plus literal B supplement.
   shadow=LAB/'resume-shadow-migrations'
   shutil.copytree(E/'supplement/shadow-migrations',shadow,dirs_exist_ok=False)
   # Preserve the historical experimental copy and its folder name in this shadow-only chain.
   shutil.copyfile(R/'prisma/migrations/0014_quote_version_read/migration.sql',shadow/'0014_c3b_precheck_experimental/migration.sql')
   body=prisma('shadow-diff',['migrate','diff','--from-migrations',shadow,'--to-schema-datamodel',R/'prisma/schema.prisma','--shadow-database-url',url(pg,'migrator',pg.db3),'--script'],url(pg,'migrator',pg.db2))
   require('Quote_previous_same_owner_fkey' not in body and 'Quote_previous_owner_key' not in body,'new Quote naming drift')
   # Only the five explicitly accepted historical operations remain.
   allowed=['Product_contractVersion_idx','Product_partNumberId_supplierId_oemNumber_key','Product_contract_dedup_key','BulkImportBatch_kind_actor_created_idx','ProductImportRaw_supplier_status_idx']
   ops=[line for line in body.splitlines() if line.startswith(('DROP INDEX','CREATE UNIQUE INDEX','ALTER INDEX','ALTER TABLE'))]
   require(len(ops)==5 and all(any(name in line for name in allowed) for line in ops),'unexpected shadow difference')
   save('db-summary.json',{'status':'PASS','empty_upgrade':'PASS','V1_snapshot':'PASS','original_13_ledger':'PASS','catalog_existing_definitions':'PASS','catalog_after_final':'PASS','shadow_expected_5_operations':'PASS','root':str(root)})
 finally:
  save('cluster-stop.json',{'root':str(root),'postmaster_pid_exists':(root/'data/postmaster.pid').exists(),'directories_retained':True})
 require(not (root/'data/postmaster.pid').exists(),'own cluster not stopped')

if __name__=='__main__':
 mode=sys.argv[1]
 if mode=='static':static()
 elif mode=='db':database()
 else:raise SystemExit('static or db')
