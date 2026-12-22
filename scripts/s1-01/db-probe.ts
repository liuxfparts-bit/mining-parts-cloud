/**
 * KPY-V2-S1-TASK-CONTRACT-01-IMPL-REV
 * 独立数据库连接探针（契约 02 §2「独立授权测试连接」）。
 *
 * 每次调用是独立进程、独立 PrismaClient/连接池、独立数据库会话；用于：
 *  - 在 B2 屏障持有依赖锁时发起撤销，产生真实锁等待（T05）；
 *  - 在屏障释放后确认撤销 COMMIT 顺序；
 *  - 其它子例的授权/版本/证据变更与提交确认。
 * 不 mock 数据库、不模拟回执、不在业务 CLI 中注入测试参数。
 */
import { writeFileSync, renameSync } from "fs";
import { sha256Text } from "../../src/lib/s1-canonical";
import { prisma as _prisma } from "../../src/lib/prisma";
const prisma: any = _prisma;

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

async function main(): Promise<void> {
  const sql = arg("sql");
  const out = arg("out");
  const label = arg("label") || "db-probe";
  if (!sql || !out) throw new Error("DB_PROBE_REQUIRES_SQL_AND_OUT");
  const url=new URL(String(process.env.DATABASE_URL||""));
  if(url.protocol!=="postgresql:"||url.hostname!=="127.0.0.1"||url.port!=="55514"||url.pathname!=="/kpy_s1_contract01"||url.username!=="kpy_b_fault")throw Error("FAULT_DATABASE_IDENTITY_REQUIRED");
  const startedAt = new Date().toISOString();
  const record: any = {
    label, sqlHash: sha256Text(sql), startedAt, committedAt: null,
    rc: 0, error: null, rows: null, backendPid: null,
  };
  try {
    await prisma.$transaction(async(tx:any)=>{
      const pidRows=await tx.$queryRawUnsafe("SELECT pg_backend_pid() AS pid");
      record.backendPid=pidRows[0]?.pid??null;
      if(label==="T05-revoke-competitor"){
        if(sql!=="UPDATE \"User\" SET status='DISABLED' WHERE id=5001;"||!Number.isSafeInteger(record.backendPid)||record.backendPid<=0)throw Error("T05_FAULT_SCOPE_INVALID");
        const identity=(await tx.$queryRawUnsafe("SELECT current_user::text AS role,current_database()::text AS db,pg_backend_pid() AS pid"))[0];
        if(identity.role!=="kpy_b_fault"||identity.db!=="kpy_s1_contract01"||identity.pid!==record.backendPid)throw Error("T05_FAULT_SESSION_IDENTITY_INVALID");
        record.processId=process.pid;
        const session={label,sqlHash:record.sqlHash,startedAt,readyAt:new Date().toISOString(),backendPid:record.backendPid,processId:process.pid,role:identity.role,db:identity.db};
        const tmp=out+".session.json.tmp";writeFileSync(tmp,JSON.stringify(session,null,2)+"\n",{flag:"wx"});renameSync(tmp,out+".session.json");
      }
      record.rows=await tx.$executeRawUnsafe(sql);
    },{timeout:30000});
    record.committedAt = new Date().toISOString();
  } catch (e: any) {
    record.rc = 1;
    record.error = String(e?.message || e);
  } finally {
    writeFileSync(out, JSON.stringify(record, null, 2) + "\n", "utf8");
    await prisma.$disconnect();
  }
  if (record.rc !== 0) process.exit(1);
}

main().catch((e) => {
  console.error(JSON.stringify({ action: "DB_PROBE", status: "FAILED", error: String(e?.message || e) }));
  process.exit(2);
});
