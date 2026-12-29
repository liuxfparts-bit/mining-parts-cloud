'use strict';

// KPY-RELEASE-CI-CONTRACT-01 versioned RFQ contract suite.
//
// This file intentionally does not modify or replace the historical P0/TAP
// source files.  It verifies current security invariants through executable
// route/page/DTO behavior.  Known target-contract gaps are allowed to fail
// loudly; they must not be renamed into passing assertions.

const test = require('node:test');
const assert = require('node:assert/strict');

const { runtime, nodes, plain } = require('./rfq-runtime.cjs');
const { fixture, workbook, goodFile } = require('./rfq-fixture.cjs');

const PUBLIC_ITEM_KEYS = [
  'id', 'rfqNo', 'title', 'status', 'purchaseType', 'createdAt', 'expiresAt',
  'region', 'quantity', 'unit', 'partNumberStr', 'brandName', 'equipmentModel',
  'productName', 'deliveryLocation', 'incoterm', 'itemCount',
];
const FORBIDDEN_PUBLIC_KEYS = [
  'contactName', 'contactPhone', 'contactEmail', 'whatsapp', 'matchedSuppliers',
  'userID', 'companyID', 'visibility', 'businessAuthenticity', 'items', 'quotes',
];

function publicRow(overrides = {}) {
  return {
    id: 9, rfqNo: 'RFQ-9', title: 'Hydraulic pump +79991234567', status: 'COLLECTING',
    purchaseType: 'SPARE_PART', createdAt: new Date('2026-01-01T00:00:00Z'),
    expiresAt: null, region: 'Kemerovo', quantity: 2, unit: 'pcs',
    partNumberStr: 'PN-1', brandName: 'CAT', equipmentModel: 'CL210',
    productName: 'Pump', deliveryLocation: 'Kemerovo', incoterm: 'DAP',
    visibility: 'PUBLIC', businessAuthenticity: 'REAL',
    contactName: 'SECRET_NAME', contactPhone: 'SECRET_PHONE',
    contactEmail: 'secret@example.test', whatsapp: 'SECRET_WA',
    matchedSuppliers: '[42]', userID: 10, companyID: 100,
    quotes: [{ supplierId: 42 }], items: [{ id: 100 }],
    ...overrides,
  };
}

async function jsonResponse(loadFile, method, url, formData) {
  const handler = require('./rfq-runtime.cjs'); // retained to make loader boundary explicit
  void handler;
  const rt = currentRuntime;
  const mod = rt.load(loadFile);
  const req = formData
    ? { url, formData: async () => formData }
    : new Request(url);
  const res = await mod[method](req);
  return { status: res.status, headers: res.headers, body: await res.json() };
}

let currentRuntime;

test('CONTRACT-01 P0: REAL+PUBLIC bounded API DTO, cache policy and 410 POST zero DB', async () => {
  const calls = { count: [], findMany: [] };
  const row = publicRow();
  const prisma = {
    rFQ: {
      count: async args => { calls.count.push(args); return 1; },
      findMany: async args => { calls.findMany.push(args); return [row]; },
    },
  };
  currentRuntime = runtime(prisma);
  const res = await jsonResponse('app/api/rfq/route.ts', 'GET', 'http://localhost/api/rfq?page=1&pageSize=20');

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(plain(calls.count[0].where), { visibility: 'PUBLIC', businessAuthenticity: 'REAL' });
  assert.equal(calls.findMany[0].take, 20);
  assert.equal(calls.findMany[0].skip, 0);
  assert.equal(calls.findMany[0].select.contactName, undefined);
  assert.equal(calls.findMany[0].select.contactPhone, undefined);
  assert.equal(calls.findMany[0].select.quotes, undefined);

  assert.equal(res.body.items.length, 1);
  assert.deepEqual(Object.keys(res.body.items[0]).sort(), [...PUBLIC_ITEM_KEYS].sort());
  for (const key of FORBIDDEN_PUBLIC_KEYS) assert.equal(Object.hasOwn(res.body.items[0], key), false, key);
  assert.match(res.body.items[0].title, /电话已隐藏|REDACTED/);
  assert.equal(res.body.items[0].contactName, undefined);

  let dbAccess = 0;
  const countingPrisma = new Proxy({}, { get: () => { dbAccess += 1; throw new Error('POST must not access Prisma'); } });
  currentRuntime = runtime(countingPrisma);
  const post = await jsonResponse('app/api/rfq/route.ts', 'POST', 'http://localhost/api/rfq');
  assert.equal(post.status, 410);
  assert.equal(dbAccess, 0);
});

test('CONTRACT-01 P0-05: hall counts distinct REAL supplier quotes and preserves query controls', async () => {
  const calls = [];
  // Prisma performs DISTINCT supplierId at the database boundary.  This mock
  // therefore receives the post-distinct rows; the raw duplicate versions are
  // represented by the query assertion below rather than JS-side dedupe.
  const rows = [
    publicRow({ id: 9, quotes: [{ supplierId: 42 }, { supplierId: 7 }] }),
  ];
  const prisma = {
    rFQ: {
      count: async args => { calls.push(['count', args]); return 1; },
      findMany: async args => { calls.push(['findMany', args]); return rows; },
    },
  };
  const rt = runtime(prisma);
  const tree = await rt.load('app/rfqs/page.tsx').default({
    searchParams: { q: 'PN', status: 'QUOTED', page: '2', pageSize: '10' },
  });
  const cards = nodes(tree, 'RFQCard');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].quoteCount, 2);

  const [, countArgs] = calls.find(([name]) => name === 'count');
  const [, listArgs] = calls.find(([name]) => name === 'findMany');
  assert.equal(countArgs.where.visibility, 'PUBLIC');
  assert.equal(countArgs.where.businessAuthenticity, 'REAL');
  assert.equal(countArgs.where.status, 'QUOTED');
  assert.match(JSON.stringify(plain(countArgs.where.AND)), /PN/);
  assert.equal(listArgs.skip, 10);
  assert.equal(listArgs.take, 10);
  assert.deepEqual(plain(listArgs.orderBy), [{ createdAt: 'desc' }, { id: 'desc' }]);
  assert.deepEqual(plain(listArgs.select.quotes), {
    where: { businessAuthenticity: 'REAL' },
    distinct: ['supplierId'],
    select: { supplierId: true },
  });
});

test('CONTRACT-01 P0 visibility/detail/contact invariants', () => {
  const rt = runtime({});
  const access = rt.lib('rfq-supplier-access');
  const dto = rt.lib('rfq-dto');
  const cases = [
    ['anonymous public', 'PUBLIC', null, null, true],
    ['anonymous private', 'PRIVATE', null, null, false],
    ['uninvited matched', 'MATCHED_SUPPLIERS', '[7]', 8, false],
    ['matched supplier', 'MATCHED_SUPPLIERS', '[7]', 7, true],
    ['matched malformed', 'MATCHED_SUPPLIERS', '[7,null]', 7, false],
    ['private supplier', 'PRIVATE', '[7]', 7, false],
    ['unknown visibility', 'OTHER', null, 7, false],
  ];
  for (const [name, visibility, matchedSuppliers, supplierId, expected] of cases) {
    const actual = visibility === 'PUBLIC' ||
      (supplierId !== null && access.canSupplierAccessRfq({ visibility, matchedSuppliers }, supplierId));
    assert.equal(actual, expected, name);
  }
  for (const view of ['PUBLIC', 'SUPPLIER', 'MEMBER']) {
    assert.equal(dto.canDiscloseContact(view), false, view);
    assert.deepEqual(plain(dto.supplierVisibleBuyerContact({ contactName: 'x', contactPhone: 'y' })),
      { name: null, phone: null });
  }
  assert.equal(dto.canDiscloseContact('OWNER'), true);
  assert.equal(dto.canDiscloseContact('ADMIN'), true);
  assert.equal(dto.canReadQuoteAttachment({
    isAdmin: false, isOwner: false, isCompanyMember: true, isMatchedSupplier: false, isQuoteSupplier: false,
  }), false);
  assert.equal(dto.canReadQuoteAttachment({
    isAdmin: false, isOwner: true, isCompanyMember: false, isMatchedSupplier: false, isQuoteSupplier: false,
  }), true);
});

if (process.env.CONTRACT01_RESUBMIT !== '1') {
  test('CONTRACT-01 P2-12: wrong binding, lost claim and line failure rollback without writes', async () => {
    const f = fixture();
    f.pending();
    const file = await workbook(f);
    assert.equal((await f.bulk(file)).status, 200);
    const before = plain(f.state);

    const wrong = await workbook(f, { F2: 20 });
    const wrongRes = await f.bulk(wrong, 'confirm');
    assert.equal(wrongRes.status, 409);
    assert.deepEqual(plain(f.state), before);

    f.lostClaim = true;
    const claimRes = await f.bulk(file, 'confirm');
    assert.equal(claimRes.status, 409);
    assert.ok(f.trace.includes('tx.claim'));
    assert.ok(f.trace.includes('rollback'));
    assert.deepEqual(plain(f.state), before);

    f.lostClaim = false;
    f.failLine = true;
    await assert.rejects(f.bulk(file, 'confirm'), /synthetic write interruption/);
    assert.ok(f.trace.includes('tx.delete'));
    assert.ok(f.trace.includes('tx.line'));
    assert.ok(f.trace.includes('rollback'));
    assert.deepEqual(plain(f.state), before);
  });

  test('CONTRACT-01 P2-12: confirmed ordinary batch repeat is stale and has zero new writes', async () => {
    const f = fixture();
    f.pending();
    const file = await workbook(f);
    assert.equal((await f.bulk(file)).status, 200);
    const first = await f.bulk(file, 'confirm');
    assert.equal(first.status, 200);
    assert.equal(f.state.batch.status, 'CONFIRMED');
    const done = plain(f.state);
    f.clear();

    const second = await f.bulk(file, 'confirm');
    assert.equal(second.status, 409);
    assert.deepEqual(plain(f.state), done, 'repeat confirmation must not mutate quote/items/batch');
    assert.equal(f.trace.includes('tx.create'), false);
    assert.equal(f.trace.includes('tx.line'), false);
    assert.equal(f.trace.includes('tx.claim'), false);

    // Explicit target contract.  Current frozen implementation reaches optimistic
    // binding comparison before the CONFIRMED stale branch and returns
    // QUOTE_VERSION_CONFLICT.  That preserves zero writes but does not satisfy the
    // approved exact code; fail as CONTRACT_GAP instead of masking it as success.
    assert.equal(second.body.code, 'QUOTE_BATCH_STALE',
      `CONTRACT_GAP P2-12 actual=${second.body.code || 'UNKNOWN'}`);
  });

  test('CONTRACT-01 GAP-03 OFF: withdrawn V1 cannot be overwritten by ordinary or Excel path', async () => {
    for (const excel of [false, true]) {
      const f = fixture();
      f.pending();
      f.state.quote.status = 'WITHDRAWN'; f.state.quote.versionNo ??= 1;
      f.rfq.status = 'QUOTED';
      const before = plain(f.state);
      f.clear();

      let file = null;
      if (excel) {
        file = await workbook(f);
        const preview = await f.bulk(file);
        assert.equal(preview.status, 409);
        assert.equal(preview.body.code, 'QUOTE_WITHDRAWN');
        assert.equal(f.state.batch, null);
      } else {
        const direct = await f.direct();
        assert.equal(direct.status, 409);
        assert.equal(direct.body.code, 'QUOTE_WITHDRAWN');
      }

      assert.deepEqual(plain(f.state), before);
      assert.equal(f.state.quote.id, 17);
      assert.equal(f.state.quote.versionNo ?? 1, 1);
      assert.equal(f.state.quote.status, 'WITHDRAWN');
      assert.equal(f.state.quote.attachments, JSON.stringify([goodFile]));
      assert.equal(f.state.rows.length, 1);
      assert.equal(f.trace.includes('tx.delete'), false);
      assert.equal(f.trace.includes('tx.create'), false);
      assert.equal(f.trace.includes('tx.line'), false);
    }
  });

  test('CONTRACT-01 GAP-03 OFF: explicit RESUBMIT is rejected while flag disabled', async () => {
    const f = fixture();
    f.pending();
    f.state.quote.status = 'WITHDRAWN'; f.state.quote.versionNo ??= 1;
    const before = plain(f.state);
    const res = await f.direct({
      intent: 'RESUBMIT', expectedQuoteId: '17', expectedVersion: '1', requestId: 'off-request',
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'QUOTE_RESUBMIT_DISABLED');
    assert.deepEqual(plain(f.state), before);
  });
}

if (process.env.CONTRACT01_RESUBMIT === '1') {
  test('CONTRACT-01 GAP-03/P2-12 ON: legal V2 creation and same-key replay return same ID without duplicate lines', async () => {
    const f = fixture();
    f.pending();
    f.state.quote.status = 'WITHDRAWN'; f.state.quote.versionNo ??= 1;
    f.rfq.status = 'QUOTED';
    const v1 = plain(f.state.quote);

    const payload = {
      intent: 'RESUBMIT', expectedQuoteId: '17', expectedVersion: '1', requestId: 'same-request-key-001',
    };
    const first = await f.direct(payload);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const v2Id = first.body.quoteId;
    assert.notEqual(v2Id, v1.id);
    assert.equal(f.state.quoteVersions.length, 2);
    assert.deepEqual(plain(f.state.quoteVersions[0]), v1);
    assert.equal(f.state.quote.previousQuoteId, 17);
    assert.equal(f.state.quote.versionNo, 2);
    assert.equal(f.state.rows.filter(row => row.quoteId === v2Id).length, 1);
    assert.equal(f.trace.filter(x => x === 'tx.line').length, 1);

    f.clear();
    const replay = await f.direct(payload);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.quoteId, v2Id);
    assert.equal(f.state.quoteVersions.length, 2);
    assert.equal(f.trace.includes('tx.create'), false);
    assert.equal(f.trace.includes('tx.line'), false);
    assert.equal(f.trace.includes('tx.delete'), false);
    assert.equal(f.state.rows.filter(row => row.quoteId === v2Id).length, 1);
  });

  test('CONTRACT-01 GAP-03 ON: mismatched same request key is a replay conflict and zero writes', async () => {
    const f = fixture();
    f.pending();
    f.state.quote.status = 'WITHDRAWN'; f.state.quote.versionNo ??= 1;
    const payload = {
      intent: 'RESUBMIT', expectedQuoteId: '17', expectedVersion: '1', requestId: 'conflict-key',
    };
    const first = await f.direct(payload);
    assert.equal(first.status, 200);
    const before = plain(f.state);
    f.clear();

    const conflict = await f.direct({ ...payload, expectedVersion: '9' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'QUOTE_REQUEST_REPLAY_CONFLICT');
    assert.deepEqual(plain(f.state), before);
  });
}
