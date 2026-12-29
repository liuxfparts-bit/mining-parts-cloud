"""KPY-SOURCE-RESTORE-01-A-IMPL. Run only from a clean, frozen checkout."""
import json
import os
import re
import shutil
import subprocess as sp
import sys
import tempfile
from pathlib import Path

from catalog import dedup, fingerprint, snapshot
from cluster import Cluster, Hold, clean_env, digest, require

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
PRISMA = REPO / 'prisma'
BASE = 'e4b2f8d512b946bc2eec5eaf9b80b6979f280c59'
MANIFEST = 'docs/KPY-SOURCE-RESTORE-01.sha256'
MANIFEST_SHA = 'df43801dc1f3ed827e5659604d2101af678d8697641b210602cb38314a8082ca'
TSV_SHA = 'db4dc5cc4a7d6d4d4257f9564bc59bb872ce66fcaf2ff7edca62bed6c51c57b2'
SOURCE_SHA = '2a94b0f18da9919fa2262202be46b7ce4da72228230ad77c91c1cd96d8390216'
DDL_SHA = '5af42cb19814e2e9d994dad430a8d618b02cc0280f75139542d6040a14416b06'


def git(*args):
    return sp.check_output(['git', *args], cwd=REPO)


def freeze():
    head = git('rev-parse', 'HEAD').decode().strip()
    require(git('merge-base', BASE, head).strip().decode() == BASE, 'ancestry')
    diff = git('diff', '--no-renames', '--name-only', BASE, head).decode().splitlines()
    require(all(x == '.github/workflows/ci.yml' or x.startswith('ci/db-bootstrap/')
                for x in diff) and not git('status', '--porcelain'), 'scope/dirty checkout')
    raw = (REPO / MANIFEST).read_bytes()
    require(digest(raw) == MANIFEST_SHA, 'manifest')
    items = [line.split('  ', 1) for line in raw.decode().splitlines()]
    require(len(items) == len({path.casefold() for _, path in items}) == 471, 'paths')
    require(digest(''.join(f'{path}\t{h}\n' for h, path in items).encode()) == TSV_SHA, 'TSV')
    tree = {}
    for row in git('ls-tree', '-rz', BASE).decode().split('\0')[:-1]:
        meta, key = row.split('\t', 1)
        tree[key] = meta.split()
    query = b''
    for h, key in items:
        path = REPO / key
        require(tree[key][0] in ('100644', '100755') and path.is_file() and
                path.resolve() == path and not any(x.is_symlink() or x.is_junction()
                for x in (path, *path.parents)) and digest(path.read_bytes()) == h, key)
        query += tree[key][2].encode() + b'\n'
    blobs = sp.check_output(['git', 'cat-file', '--batch'], cwd=REPO, input=query)
    offset = 0
    for h, key in items:
        pos = blobs.index(b'\n', offset) + 1
        end = pos + int(blobs[offset:pos].split()[-1])
        require(digest(blobs[pos:end]) == h, 'Git blob ' + key)
        offset = end + 1
    for directory in (REPO, PRISMA, REPO/'node_modules/.prisma/client'):
        require(all(x.name in ('.env.example', '.env.staging.example') for x in directory.glob('.env*')), '.env')
    source = (PRISMA/'stage-b-init/00-inherited-baseline-stage-b.sql.txt').read_bytes()
    body = (HERE/'supplement.sql').read_bytes()
    require(digest(source) == SOURCE_SHA and digest(body) == DDL_SHA and
            len(body) == 11465 and source.endswith(body + b'\nCOMMIT;\n'), 'DDL provenance')
    require(sp.check_output(['node', '-v']).strip() == b'v24.19.0' and
            sp.check_output(['npm.cmd', '-v']).strip() == b'11.17.0', 'node/npm pins')
    for pkg in ('prisma', '@prisma/client'):
        require(json.loads((REPO/'node_modules'/pkg/'package.json').read_bytes())['version']
                == '5.22.0', pkg)
    files = {name: sha for sha, name in items}
    migrations = sorted((x.split('/')[2], h) for x, h in files.items()
                        if x.startswith('prisma/migrations/') and x.endswith('/migration.sql'))
    require([x[:4] for x, _ in migrations] == [f'{n:04}' for n in range(1,14)], 'order')
    print('A0', head, '471/471 Git + checkout + TSV PASS; Node 24.19 npm 11.17 Prisma 5.22')
    return migrations, files, body.decode()


def history(c, migrations, n, previous):
    rows = c.read("""SELECT coalesce(json_agg(m ORDER BY migration_name),'[]')
                     FROM _prisma_migrations m""")
    require(len(rows) == n and rows[:len(previous)] == previous, 'ledger drift')
    for row, pair in zip(rows, migrations):
        require((row['migration_name'], row['checksum']) == pair and row['finished_at']
                and row['started_at'] and not row['rolled_back_at'] and not row['logs']
                and row['applied_steps_count'] == 1, 'migration name/status/checksum')
    return rows


def empty(c):
    require(c.sql("""SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)
           AND NOT EXISTS (SELECT FROM pg_type WHERE typnamespace='public'::regnamespace)
           AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace)
           AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_'
                    AND nspname NOT IN ('public','information_schema'))""") == 't', 'not empty')


class Run:
    def __init__(self, cluster, inputs):
        self.pg = cluster
        self.migrations, self.files, self.body = inputs
        self.rows = []
        self.applied = False

    def check(self, c, n, post):
        rows = history(c, self.migrations, n, self.rows)
        # The reviewed structural catalog covers the guarded 0001-0013 chain.
        # Release Gate v1 applies 0014/0015 through formal Prisma deploy and
        # verifies their ledger/checksums; later business migrations are not
        # projected into the legacy PG14 snapshot fingerprints.
        if n <= 13:
            counts, sig = snapshot(c, n, post)
        else:
            counts, sig = None, fingerprint(rows)
        return rows, counts, sig

    def audit(self, n, post):
        with self.pg.connect('auditor') as c:
            require(c.sql('SHOW transaction_read_only') == 'on', 'audit access')
            c.sql('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
            result = self.check(c, n, post)
            c.sql('COMMIT')
            return result

    def record(self, n, post):
        self.rows, counts, sig = self.audit(n, post)
        print('READBACK', n, 'post' if post else 'pre', counts, sig, 'empty PASS')
        return sig

    def supplement(self):
        require(not self.applied and len(self.rows) == 10, 're-entry')
        with self.pg.connect('migrator') as c:
            c.sql("""BEGIN; SET LOCAL search_path=public; SET LOCAL lock_timeout='5s';
                  SET LOCAL statement_timeout='30s'""")
            try:
                require(c.sql('SELECT pg_try_advisory_xact_lock(381614)') == 't', 'busy')
                self.pg.identity(c, 'migrator', self.pg.db)
                c.sql('LOCK TABLE _prisma_migrations IN SHARE MODE')
                before = self.check(c, 10, False)
                require(digest(self.body.encode()) == DDL_SHA, 'static body')
                c.sql(self.body)
                self.pg.identity(c, 'migrator', self.pg.db)
                after = self.check(c, 10, True)
            except BaseException:
                c.sql('ROLLBACK')
                raise
            try:
                c.sql('COMMIT')
                self.applied = True
                require(self.audit(10, True) == after, 'receipt disagreement')
            except BaseException:
                print('UNKNOWN supplement outcome, halt, never resume')
                raise
        print('A3 RECEIPT v1', self.pg.marker, SOURCE_SHA, DDL_SHA,
              before[2], after[2], 'ledger unchanged', fingerprint(self.rows), 'COMMIT verified')

    def prefix(self, n, original):
        root = PRISMA if original else self.pg.root / ('prefix' + str(n))
        paths = ['schema.prisma', 'migrations/migration_lock.toml'] + [
            f'migrations/{name}/migration.sql' for name, _ in self.migrations[:n]]
        for key in paths:
            dst = root/key
            if not original:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(PRISMA/key, dst)
            require(digest(dst.read_bytes()) == self.files['prisma/'+key], 'prefix ' + key)
        require(sorted(x.relative_to(root).as_posix() for x in (root/'migrations').rglob('*')
                       if x.is_file()) == sorted(paths[1:]), 'migration set')
        require(not (root/'.env').exists() and not (REPO/'.env').exists(), 'env override')
        return root/'schema.prisma'

    def url(self, role):
        return (f'postgresql://{role}:{self.pg.password[role]}@127.0.0.1:'
                f'{self.pg.port}/{self.pg.db}?schema=public')

    def prisma(self, n, action='deploy', original=False):
        if original:
            require(self.applied and len(self.rows) == n == 13, 'A7 only')
        schema = self.prefix(n, original)
        with self.pg.connect('migrator') as c:
            if self.rows:
                self.check(c, len(self.rows), self.applied)
            else:
                empty(c)
        p = sp.run(['node', REPO/'node_modules/prisma/build/index.js', 'migrate', action,
                   '--schema', schema], cwd=REPO, capture_output=True, timeout=120,
                   env=clean_env() | {'DATABASE_URL': self.url('migrator'), 'NO_COLOR': '1'})
        out = (p.stdout + p.stderr).decode('utf8', 'replace')
        print('Prisma', n, action, 'exit', p.returncode, re.findall(r'\bP\d{4}\b', out))
        require(p.returncode == 0 and re.search(rf'\b{n} migrations? found', out),
                'Prisma execution/discovery')
        if action == 'status':
            require('Database schema is up to date' in out, 'status')
        if original and action == 'deploy':
            require('No pending migrations' in out, 'unexpected deploy')

    def replay(self):
        self.prisma(10)
        self.record(10, False)
        self.supplement()
        self.record(10, True)
        for n in (11, 12, 13):
            self.prisma(n)
            self.record(n, True)
        baseline = self.audit(13, True)
        for action in ('status', 'deploy', 'status'):
            self.prisma(13, action, True)
            require(self.audit(13, True) == baseline, 'A7 state change')
        with self.pg.connect('migrator') as c:
            dedup(c)
        require(self.audit(13, True) == baseline, 'fixture leakage')
        print('A7 database PASS, unchanged, dedup v1/v2 PASS')


def complete_tap(raw, expected):
    # Exit zero with a missing, skipped, duplicated or substituted group is not a pass.
    ids = re.findall(r'^ok \d+ - ((?:P[02]|GAP)-\d{2})\b', raw, re.M)
    stats = re.findall(r'^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$', raw, re.M)
    return (ids == expected and len(stats) == 6 and
            dict(stats) == {'tests': str(len(ids)), 'pass': str(len(ids)), 'fail': '0',
                            'cancelled': '0', 'skipped': '0', 'todo': '0'} and
            not re.search(r'^not ok\b|^ok .*# (?:SKIP|TODO)\b', raw, re.M | re.I))


def rfq_checks(legacy_env):
    parent = 'f82f88f337c7187ed9863ffa7ec38ee0032912a2'
    require(git('merge-base', parent, 'HEAD').decode().strip() == parent, 'A ancestry')
    for filename, expected in (
        ('test-p0-rfq-public-access.ts',
         '90e34e6c67ff1afe503cc766698f228cba9b899e8ea4cf6dc8ac4912a46803b0'),
        ('test-p2-1d-rfq-supplier-access.ts',
         'c31b147cd6165db29a06ccc79f82ada13d49d3cb0eb21b3e45510c007fb9e6dd'),
    ):
        require(digest((REPO/'scripts'/filename).read_bytes()) == expected, filename)
    print('B0 A ancestry + both legacy test hashes PASS')
    suites = [
        ('P0', ['node', 'node_modules/tsx/dist/cli.mjs', 'scripts/test-p0-rfq-public-access.ts'], None),
        ('P2-1D', ['npm.cmd', 'run', 'test:p2-1d'], None),
    ]
    for name, file, ids in (
        ('B-P0', 'public', [f'P0-{n:02}' for n in range(1, 9)]),
        ('B-P2', 'supplier', [f'P2-{n:02}' for n in range(1, 13)]),
        ('B-GAP', 'boundaries', ['GAP-01']*2 + ['GAP-02']*8 + ['GAP-03']),
    ):
        suites.append((name, ['node', '--test', '--test-reporter=tap',
                              f'ci/db-bootstrap/rfq-{file}.test.cjs'], ids))
    failures = []
    for label, args, expected in suites:
        try:
            p = sp.run(args, cwd=REPO, env=legacy_env if expected is None else clean_env(),
                       capture_output=True, timeout=120)
        except (sp.TimeoutExpired, OSError) as error:
            print(label, type(error).__name__)
            failures.append(label)
            continue
        print(label, 'exit', p.returncode, 'output hash', digest(p.stdout+p.stderr))
        out = p.stdout.decode('utf8', 'replace').replace('\r\n', '\n')
        if expected is not None:
            for line in out.splitlines():
                if line.startswith(('ok ', 'not ok ', '# GAP-', '# tests ', '# pass ', '# fail ',
                                    '# cancelled ', '# skipped ', '# todo ')):
                    print(line[:220])
            if p.returncode or not complete_tap(out, expected):
                failures.append(label)
        elif p.returncode:
            failures.append(label)
            for line in (out + p.stderr.decode('utf8', 'replace')).splitlines():
                if re.search(r'AssertionError|Legacy GET|actual:|expected:|^Error:', line):
                    for key in ('DATABASE_URL', 'AUTH_SECRET'):
                        if legacy_env.get(key):
                            line = line.replace(legacy_env[key], '[hidden]')
                    print(line[:150])
    require(not failures, 'RFQ regression ' + ','.join(failures))


def application_checks(run):
    import http.client
    import secrets
    import socket
    import time
    with run.pg.connect('migrator') as c:
        c.sql('GRANT SELECT ON ALL TABLES IN SCHEMA public TO application; '
              'REVOKE SELECT ON _prisma_migrations FROM application')
    with run.pg.connect('application') as c:
        require(c.sql("""SELECT count(*) FROM pg_class WHERE relkind='r' AND
                relnamespace='public'::regnamespace AND has_table_privilege(oid,'SELECT')""")
                == '33', 'application read access')
    env = clean_env() | {'DATABASE_URL': run.url('application'), 'STORAGE_DRIVER': 'local',
                         'NEXT_PUBLIC_SITE_MODE': 'normal', 'AUTH_SECRET': secrets.token_hex(32)}
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    for key in ('APP_URL', 'AUTH_URL', 'NEXT_PUBLIC_SITE_URL'):
        env[key] = f'http://127.0.0.1:{port}'
    rfq_checks(env)
    require(not (REPO/'.next').exists(), 'clean build directory required')
    build = sp.run(['npm.cmd','run','build'], env=env, cwd=REPO, capture_output=True, timeout=600)
    require(build.returncode == 0, 'production build')
    print('BUILD_ID', (REPO/'.next/BUILD_ID').read_text().strip())
    app = sp.Popen(['node', 'node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1',
                    '-p', str(port)], cwd=REPO, env=env, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    try:
        for path in ['/', '/rfqs']:
            for _ in range(40):
                require(app.poll() is None, 'startup exit')
                client = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
                try:
                    client.request('GET', path)
                    response = client.getresponse()
                    require(response.status == 200 and b'<html' in response.read(), 'smoke ' + path)
                    print('anonymous GET', path, response.status)
                    break
                except ConnectionRefusedError:
                    time.sleep(0.5)
                finally:
                    client.close()
            else:
                raise Hold('startup timeout')
    finally:
        if app.poll() is None:
            app.terminate()
        app.wait(timeout=20)


def main(test=None):
    require(len(sys.argv) == 2 and os.name == 'nt', 'usage: python -BSu run.py PG16-ZIP')
    require(not any(x in os.environ for x in ('DATABASE_URL','DIRECT_URL','PGSERVICE','PGHOST',
                                              'PGPASSWORD','PGDATA','PGPORT')), 'ambient database')
    inputs = freeze()
    archive = Path(sys.argv[1]).resolve(strict=True)
    root = Path(tempfile.mkdtemp(prefix='kpy16_', dir=REPO.parent))
    try:
        # Restricted Windows child tokens need an explicit ACE for this user on this new directory.
        sid = sp.check_output(['whoami.exe','/user','/fo','csv','/nh']).decode(
            'ascii', 'ignore').split(',')[-1].strip().strip('"')
        require(re.fullmatch(r'S-1-[0-9-]+', sid), 'owner SID')
        sp.run(['icacls.exe', str(root), '/inheritance:r', '/grant:r', '*'+sid+':(OI)(CI)F'],
               check=True, capture_output=True)
        pg = Cluster(root, archive)
        with pg.active():
            run = Run(pg, inputs)
            if test is not None:
                test(run)
            else:
                run.replay()
                application_checks(run)
    finally:
        if not (root/'data/postmaster.pid').exists():
            shutil.rmtree(root)
        else:
            print('HOLD inspect private cluster', root.name)


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['--rfq-only']:
            require(os.name == 'nt', 'Windows checkout required')
            freeze()
            rfq_checks(clean_env())
        else:
            main()
    except Hold as e:
        print('HOLD', e)
        sys.exit(1)
