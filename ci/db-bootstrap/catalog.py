"""Canonical projection of reviewed PG14 snapshots plus frozen migration deltas."""
import json
from cluster import digest, require

REFERENCE = {
    'tables': ('837629722a6f979322f136e9bab8f1ef7845464c571a6f58557d95930d726d3a',
               '484a819c5805c4a1b21c2cedef943260d3fdc58eb76f61665ef54bdc7f7861d1'),
    'columns': ('943fcaaadeb72480fbd989a08c2eadb0193db203f4d36a73b357e2ec29582e16',
                '1820e0b5bf55f760da0ec4e3cdb07bb16de48ad418648b2a47cf7382c85d2f48'),
    'constraints': ('7307e5a9df2947e8912b47a5869239ae68b9f28fee13f2a79b1a03d851933aba',
                    'dd0db7b7c68382c67cfe3584383d3823cfd839a7b8ce9c07b815fbb8ed00aace'),
    'indexes': ('6eb609724dcb5579928192c861b8382ce4824eba6355c2b795a3924a41d8f7e3',
                '90a7842d8702b44ccc5048722b9a20724b07682e8789f73b584897b98b00942a'),
    'enums': ('648ab2fc9134fe32f7719a58766f098a7d0896e9149cabf1bfbc5813d351a17a',
              '4e01a9e560671218811e7c7f81de2ca72536b8c31a303603c4bb01bad9755bcb')
}

SELECTS = {
    'tables': """SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace
                AND relkind='r'""",
    'columns': """SELECT table_name AS "table", column_name AS "column", udt_name AS type,
                is_nullable AS nullable, column_default AS "default", datetime_precision,
                numeric_precision,numeric_scale,character_maximum_length
                FROM information_schema.columns WHERE table_schema='public'""",
    'constraints': """SELECT relname AS "table", conname AS name, pg_get_constraintdef(c.oid)
                AS definition, convalidated AS valid, contype AS type
                FROM pg_constraint c JOIN pg_class ON conrelid=pg_class.oid
                WHERE connamespace='public'::regnamespace""",
    'indexes': """SELECT t.relname AS "table", i.relname AS name,
                pg_get_indexdef(i.oid) AS definition, indisvalid AS valid, indisready AS ready
                FROM pg_index JOIN pg_class i ON indexrelid=i.oid JOIN pg_class t ON indrelid=t.oid
                WHERE t.relnamespace='public'::regnamespace""",
    'enums': """SELECT typname AS name,array_agg(enumlabel ORDER BY enumsortorder) AS values
                FROM pg_type JOIN pg_enum ON pg_type.oid=enumtypid
                WHERE typnamespace='public'::regnamespace GROUP BY typname"""
}


def fingerprint(obj):
    return digest(json.dumps(obj, sort_keys=True, separators=(',', ':')).encode())


def canonical(kind, rows):
    if kind == 'tables':
        return sorted(rows)
    return sorted(rows, key=lambda x: (x.get('table'), x.get('name', x.get('column'))))


def delta(n):
    out = {k: [] for k in REFERENCE}

    def column(table, name, typ='jsonb', nullable=True, default=None):
        out['columns'].append(dict(table=table, column=name, type=typ,
            nullable='YES' if nullable else 'NO', default=default,
            datetime_precision=3 if typ == 'timestamp' else None,
            numeric_precision=32 if typ == 'int4' else None,
            numeric_scale=0 if typ == 'int4' else None, character_maximum_length=None))

    def index(table, suffix, keys, unique=False):
        name = table + '_' + suffix
        definition = ('CREATE ' + ('UNIQUE ' if unique else '') +
                      f'INDEX "{name}" ON public."{table}" USING btree ({keys})')
        out['indexes'].append(dict(table=table, name=name, valid=True,
                                   ready=True, definition=definition))

    if n >= 11:
        column('s1_task', 'contractJson')
        column('s1_task', 'controlJson')
        column('s1_task_row', 'planJson')
    if n >= 12:
        column('Quote', 'validUntil', 'timestamp')
    if n == 13:
        b, r = 'BulkImportBatch', 'ProductImportRaw'
        for t in (b, r):
            out['tables'].append(t)
            column(t, 'id', 'int4', False, f"""nextval('"{t}_id_seq"'::regclass)""")
            column(t, 'createdAt', 'timestamp', False, 'CURRENT_TIMESTAMP')
            status = 'PREVIEWED' if t == b else 'PENDING_MATCH'
            column(t, 'status', 'text', False, f"'{status}'::text")
            out['constraints'].append(dict(table=t, name=t+'_pkey', valid=True,
                                           definition='PRIMARY KEY (id)', type='p'))
            index(t, 'pkey', 'id', True)
        for key, typ in [('token', 'text'), ('kind', 'text'), ('actorId', 'int4'),
                         ('summary', 'jsonb'), ('payload', 'jsonb')]:
            column(b, key, typ, False)
        column(b, 'scopeId', 'int4')
        column(b, 'confirmedAt', 'timestamp')
        column(r, 'supplierId', 'int4', False)
        column(r, 'rawPartNumber', 'text', False)
        column(r, 'rowData', 'jsonb', False)
        index(b, 'token_key', 'token', True)
        index(b, 'kind_actor_created_idx', 'kind, "actorId", "createdAt"')
        index(r, 'supplier_status_idx', '"supplierId", status')
    return out


def snapshot(c, n, supplemented):
    actual = {}
    adds = delta(n)
    for key, query in SELECTS.items():
        value = 'relname' if key == 'tables' else 'x'
        rows = c.read(f"SELECT coalesce(json_agg({value}),'[]') FROM ({query}) x")
        actual[key] = canonical(key, rows)
        for item in adds[key]:
            require(item in rows, 'delta ' + str(item))
            rows.remove(item)
        sig = fingerprint(canonical(key, rows))
        require(sig == REFERENCE[key][int(supplemented)], f'{key} drift {len(rows)} {sig}')
    if n >= 12:
        require(c.sql("""SELECT col_description(attrelid,attnum) FROM pg_attribute
            WHERE attrelid='"Quote"'::regclass AND attname='validUntil'""") ==
            'R04: quotation validity; NULL means unknown for historical quotes', 'comment')
    require(c.sql("""SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace
                AND (relkind NOT IN ('i','r','S') OR relowner<>'migrator'::regrole
                    OR relpersistence<>'p' OR relrowsecurity)""") == '0', 'foreign objects')
    require(c.sql("""SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace
        AND relkind='r' AND (NOT has_table_privilege('auditor',oid,'SELECT')
        OR has_table_privilege('auditor',oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_table_privilege('application',oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))""")
        == '0', 'table grants')
    serials = [x for x in actual['columns'] if (x['default'] or '').startswith('nextval(')]
    owned = c.read("""SELECT coalesce(json_agg(json_build_array(t.relname,a.attname,
        s.oid::regclass::text)),'[]') FROM pg_class s LEFT JOIN pg_depend d ON
        d.classid='pg_class'::regclass AND d.objid=s.oid AND d.deptype='a'
        LEFT JOIN pg_class t ON d.refobjid=t.oid LEFT JOIN pg_attribute a ON
        a.attrelid=t.oid AND a.attnum=d.refobjsubid WHERE s.relkind='S'
        AND s.relnamespace='public'::regnamespace""")
    require(len(owned) == len(serials) and all(
        [x['table'], x['column'], x['default'].split("'")[1]] in owned for x in serials),
        'sequence ownership')
    empty = ' OR '.join(f'EXISTS (SELECT FROM "{t}")' for t in actual['tables']
                        if t != '_prisma_migrations')
    require(c.sql('SELECT ' + empty) == 'f', 'nonempty business tables')
    return [len(v) for v in actual.values()], fingerprint(actual)


def dedup(c):
    # Exercise copies of the real index and check on a disposable table, never Product.
    c.sql("""BEGIN;
       CREATE TABLE kpy_product (LIKE "Product" INCLUDING INDEXES INCLUDING CONSTRAINTS INCLUDING DEFAULTS);
       """)
    try:
        def insert(i, version):
            c.sql(f"""INSERT INTO kpy_product
              (id,"supplierId","partNumberId",name,"updatedAt","contractVersion",
              "supplyNature","productCondition","createdAt","oemNumber")
              VALUES ({i},1,1,'synthetic',now(),{version},'ORIGINAL','NEW',now(),'fixture')""")
        insert(1, 1)
        insert(2, 1)
        insert(3, 2)
        c.sql('SAVEPOINT probe')
        try:
            insert(4, 2)
        except Exception as e:
            require(str(e) == 'SQLSTATE 23505', 'unexpected dedup failure ' + str(e))
            c.sql('ROLLBACK TO probe')
        else:
            require(False, 'duplicate v2 allowed')
    finally:
        c.sql('ROLLBACK')
