"""One newly initialized Windows PG16 cluster. No attach/resume or DSN input."""
import ctypes as ct
import hashlib
import json
import os
import secrets
import socket
import subprocess as sp
import zipfile
from contextlib import contextmanager
from pathlib import Path

ZIP_SHA = '43bb45f173a6f08cf1d29a97a6d8deb119e8e8093a24c00d2d1001a0ccaa8281'
HOST = '127.0.0.1'
ROLES = ('migrator', 'auditor', 'application')


class Hold(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Hold(reason)


def digest(b):
    return hashlib.sha256(b).hexdigest()


def clean_env():
    allowed = {'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'COMSPEC',
               'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'PROGRAMFILES', 'SYSTEMDRIVE'}
    return {k: v for k, v in os.environ.items() if k.upper() in allowed} | {
        'LC_ALL': 'C', 'PGCLIENTENCODING': 'UTF8', 'CI': '1',
        'CHECKPOINT_DISABLE': '1', 'NEXT_TELEMETRY_DISABLED': '1'}


def bind(dll, name, result, *args):
    fn = getattr(dll, name)
    fn.argtypes, fn.restype = args, result
    return fn


class Connection:
    def __init__(self, dll, dsn):
        ptr, string, num = ct.c_void_p, ct.c_char_p, ct.c_int
        self.finish = bind(dll, 'PQfinish', None, ptr)
        self.exec = bind(dll, 'PQexec', ptr, ptr, string)
        self.status = bind(dll, 'PQresultStatus', num, ptr)
        self.fields = bind(dll, 'PQnfields', num, ptr)
        self.rows = bind(dll, 'PQntuples', num, ptr)
        self.value = bind(dll, 'PQgetvalue', string, ptr, num, num)
        self.error = bind(dll, 'PQresultErrorField', string, ptr, num)
        self.clear = bind(dll, 'PQclear', None, ptr)
        self.conn = bind(dll, 'PQconnectdb', ptr, string)(dsn.encode())
        if not self.conn or bind(dll, 'PQstatus', num, ptr)(self.conn):
            if self.conn:
                self.finish(self.conn)
            raise Hold('local PG authentication')

    def sql(self, query):
        result = self.exec(self.conn, query.encode())
        require(result, 'PG disconnected')
        try:
            if self.status(result) not in (1, 2):
                code = self.error(result, ord('C')) or b'unknown'
                raise Hold('SQLSTATE ' + code.decode())
            if self.fields(result):
                require(self.rows(result) == self.fields(result) == 1, 'expected one value')
                return self.value(result, 0, 0).decode()
        finally:
            self.clear(result)

    def read(self, query):
        return json.loads(self.sql(query))


class Cluster:
    def __init__(self, root, archive):
        self.root = root
        self.data = root / 'data'
        self.bin = root / 'pgsql/bin'
        self.marker = 'kpy_' + secrets.token_hex(12)
        self.db = 'empty_' + secrets.token_hex(6)
        self.password = {r: secrets.token_hex(32) for r in ('bootstrap', *ROLES)}
        self.env = clean_env()
        with open(archive, 'rb') as f:
            require(hashlib.file_digest(f, 'sha256').hexdigest() == ZIP_SHA, 'PG archive')
            with zipfile.ZipFile(f) as bundle:
                for n in bundle.namelist():
                    if n.startswith(('pgsql/bin/', 'pgsql/share/', 'pgsql/lib/')):
                        bundle.extract(n, root)
        with socket.socket() as sock:
            sock.bind((HOST, 0))
            self.port = sock.getsockname()[1]
        print('native PG16.15', ZIP_SHA, 'run', self.marker, 'loopback', self.port)

    def tool(self, name, *args):
        p = sp.run([self.bin / (name + '.exe'), *args], env=self.env, cwd=self.root,
                   stdin=sp.DEVNULL, stdout=sp.DEVNULL if name == 'pg_ctl' else sp.PIPE,
                   stderr=sp.DEVNULL if name == 'pg_ctl' else sp.PIPE, timeout=120)
        if p.returncode:
            print(name, 'exit', p.returncode, 'diagnostic hash', digest(p.stderr or b""))
            raise Hold(name)
        return p.stdout

    def check_pid(self):
        raw = (self.data / 'postmaster.pid').read_text().splitlines()
        require(raw[0] == self.pid and Path(raw[1]).samefile(self.data)
                and raw[3] == str(self.port) and raw[5] == HOST
                and raw[7].strip() == 'ready', 'postmaster binding')

    @contextmanager
    def connect(self, role, db=None):
        self.check_pid()
        db = db or self.db
        c = Connection(self.dll, f'hostaddr={HOST} host={HOST} port={self.port} dbname={db} '
                       f'user={role} password={self.password[role]} connect_timeout=4 '
                       'sslmode=disable gssencmode=disable client_encoding=UTF8')
        try:
            c.sql("SET search_path=public; SET lock_timeout='5s'; SET statement_timeout='30s'")
            self.identity(c, role, db)
            yield c
        finally:
            c.finish(c.conn)

    def identity(self, c, role, db):
        self.check_pid()
        got = c.read("""SELECT json_build_array(current_database(),session_user,current_user,
            current_setting('server_version_num'),current_setting('cluster_name'),
            host(inet_server_addr()),host(inet_client_addr()),inet_server_port(),
            inet_client_port()>0,current_schema(),pg_is_in_recovery(),current_setting('listen_addresses'))""")
        expected = [db, role, role, '160015', self.marker, HOST, HOST, self.port,
                        True, 'public', False, HOST]
        require(got == expected, 'endpoint/identity mismatches ' + str(
            [i for i, pair in enumerate(zip(got, expected)) if pair[0] != pair[1]]))
        if role == 'bootstrap':
            require(Path(c.sql('show data_directory')).samefile(self.data), 'foreign cluster')
            return
        require(c.sql('select system_identifier from pg_control_system()') == self.system,
                'system identifier')
        require(c.sql("""SELECT count(*) FROM pg_roles r WHERE rolname IN
          ('migrator','application','auditor') AND rolcanlogin AND NOT
          (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
          AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
          AND NOT has_database_privilege(oid,current_database(),'TEMP')
          AND has_database_privilege(oid,current_database(),'CREATE')=(rolname='migrator')
          AND has_schema_privilege(oid,'public','CREATE')=(rolname='migrator')""") == '3',
                'role capabilities')
        require(c.sql("""SELECT pg_get_userbyid(datdba) FROM pg_database
            WHERE datname=current_database()""") == 'migrator', 'database owner')

    def provision(self):
        with self.connect('bootstrap', 'postgres') as c:
            self.system = c.sql('select system_identifier from pg_control_system()')
            require(self.system.isdecimal(), 'cluster id')
            for name in ROLES:
                c.sql(f"CREATE ROLE {name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE "
                      f"NOREPLICATION NOBYPASSRLS PASSWORD '{self.password[name]}'")
            c.sql(f'CREATE DATABASE {self.db} OWNER migrator TEMPLATE template0')
        with self.connect('bootstrap') as c:
            c.sql(f'REVOKE ALL ON DATABASE {self.db} FROM PUBLIC; '
                  f'REVOKE TEMP ON DATABASE {self.db} FROM migrator; '
                  f'GRANT CONNECT ON DATABASE {self.db} TO application,auditor; '
                  'REVOKE CREATE ON SCHEMA public FROM PUBLIC; '
                  'GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO migrator,auditor,application; '
                  'ALTER ROLE auditor SET default_transaction_read_only=on; '
                  'ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public '
                  'GRANT SELECT ON TABLES TO auditor')
        self.password.pop('bootstrap')
        for role in ROLES:
            with self.connect(role):
                pass
        print('A1 identity PASS', self.system, 'roles=owner/readonly/application')

    @contextmanager
    def active(self):
        require(b'16.15' in self.tool('postgres', '--version'), 'PG version')
        pw = self.root / 'once'
        pw.write_bytes(self.password['bootstrap'].encode() + b'\n')
        try:
            self.tool('initdb', '-D', self.data, '--no-sync', '--locale=C', '-E', 'UTF8',
                      '-U', 'bootstrap', '--auth=scram-sha-256', '--pwfile=' + str(pw))
        finally:
            pw.unlink()
        opts = (f'-h {HOST} -p {self.port} -c cluster_name={self.marker} '
                '-c log_min_error_statement=panic -c log_statement=none')
        with os.add_dll_directory(str(self.bin)):
            self.dll = ct.CDLL(str(self.bin / 'libpq.dll'))
            try:
                self.tool('pg_ctl', '-D', self.data, '-l', self.root/'pg.log',
                          '-w', '-o', opts, 'start')
                self.pid = (self.data/'postmaster.pid').read_text().splitlines()[0]
                self.provision()
                yield
            finally:
                if (self.data / 'postmaster.pid').exists():
                    self.tool('pg_ctl', '-D', self.data, '-m', 'fast', '-w', 'stop')
                import _ctypes
                _ctypes.FreeLibrary(self.dll._handle)
                print('temporary cluster stopped')
