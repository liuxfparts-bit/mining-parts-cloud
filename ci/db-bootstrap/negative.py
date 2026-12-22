"""Fail-closed tests on two throwaway clusters. No attached database supported."""
from copy import deepcopy
from unittest.mock import patch

from cluster import Hold, require
from run import empty, history, main, snapshot


def refused(label, fn, reason):
    try:
        fn()
    except Hold as e:
        require(reason in str(e), 'unexpected refusal ' + str(e))
        print('REJECTED', label, reason)
    else:
        raise Hold('negative case accepted: ' + label)


def initial(run):
    pg = run.pg
    with pg.connect('migrator') as c:
        real = c.read
        for idx in range(12):
            def wrong(q):
                values = real(q)
                values[idx] = None if idx in (5, 6, 7) else 'invalid'
                return values
            with patch.object(c, 'read', wrong):
                refused('identity-' + str(idx),
                        lambda: pg.identity(c, 'migrator', pg.db), 'endpoint/identity')
        with patch.object(pg, 'system', '0'):
            refused('foreign-system', lambda: pg.identity(c, 'migrator', pg.db), 'system identifier')
        original = c.sql
        with patch.object(c, 'sql', lambda q: '2' if 'FROM pg_roles r' in q else original(q)):
            refused('role-capability', lambda: pg.identity(c, 'migrator', pg.db), 'role capabilities')
        for ddl in ('CREATE TABLE unexpected (id integer)', 'CREATE SEQUENCE unexpected',
                    "CREATE TYPE unexpected AS ENUM ('example')"):
            c.sql('BEGIN')
            c.sql(ddl)
            refused(ddl, lambda: empty(c), 'not empty')
            c.sql('ROLLBACK')
        empty(c)
    run.prisma(10)
    run.record(10, False)


def interrupted(run):
    initial(run)
    with run.pg.connect('migrator') as c:
        for key, bad in [('migration_name','wrong'), ('checksum','wrong'), ('finished_at',None),
                         ('rolled_back_at','wrong'), ('applied_steps_count',0)]:
            fake = deepcopy(run.rows)
            fake[0][key] = bad
            with patch.object(c, 'read', return_value=fake):
                refused(key, lambda: history(c, run.migrations, 10, []), 'name/status/checksum')
        c.sql('BEGIN; GRANT UPDATE ON "Product" TO auditor')
        refused('audit-write', lambda: snapshot(c, 10, False), 'table grants')
        c.sql('ROLLBACK; BEGIN; GRANT CREATE ON SCHEMA public TO application')
        refused('application-ddl', lambda: run.pg.identity(c, 'migrator', run.pg.db), 'role capabilities')
        c.sql('ROLLBACK; BEGIN; SELECT pg_advisory_xact_lock(381614)')
        refused('parallel', run.supplement, 'busy')
        c.sql('ROLLBACK')
        for ddl, reason in [
            ('CREATE TABLE s1_task (id integer)', 'tables drift'),
            ('CREATE SEQUENCE s1_task_id_seq', 'sequence ownership'),
            ('ALTER TABLE "Quote" ADD COLUMN "validUntil" text', 'columns drift'),
            ('CREATE INDEX "BulkImportBatch_token_key" ON "Quote"(id)', 'indexes drift')]:
            c.sql('BEGIN')
            c.sql(ddl)
            refused(ddl, lambda: snapshot(c, 10, False), reason)
            c.sql('ROLLBACK')
    baseline = run.audit(10, False)
    check = run.check

    def after_ddl(c, n, post):
        result = check(c, n, post)
        if post:
            c.sql('SELECT 1/0')
        return result

    with patch.object(run, 'check', after_ddl):
        refused('pre-commit', run.supplement, 'SQLSTATE 22012')
    require(not run.applied and run.audit(10, False) == baseline, 'rollback incomplete')
    print('ROLLBACK VERIFIED / halt before 0011')


def missing_receipt(run):
    run.prisma(10)
    run.record(10, False)
    with patch.object(run, 'audit', side_effect=Hold('simulated readback disconnect')):
        refused('lost receipt', run.supplement, 'simulated readback disconnect')
    refused('duplicate', run.supplement, 're-entry')
    require(run.applied and len(run.rows) == 10, 'unexpected progression')
    print('UNKNOWN retained / halt before 0011')


if __name__ == '__main__':
    main(interrupted)
    main(missing_receipt)
    print('NEGATIVE TESTS PASS')
