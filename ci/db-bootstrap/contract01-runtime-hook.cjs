'use strict';

// KPY-RELEASE-CI-CONTRACT-01 versioned test hook.
//
// This hook is test-only.  It preserves the FIX-02 runtime compatibility layer
// and adds two explicit contract-01 fixtures:
//   1. deterministic QUOTE_RESUBMISSION_ENABLED for OFF/ON child processes;
//   2. in-memory V2 quote version + idempotent resubmission lookup.
//
// Production source and original test files are never written.  The transforms
// are applied only while reading source into the old VM harness.

const fs = require('node:fs');
const path = require('node:path');

require('./fix02-rfq-runtime-hook.cjs');

const resubmitEnabled = process.env.CONTRACT01_RESUBMIT === '1';
const originalReadFileSync = fs.readFileSync;

function patchQuoteLifecycle(file, source) {
  if (!file.replace(/\\/g, '/').endsWith('src/lib/quote-lifecycle.ts')) return source;
  return source.replace(
    /export const QUOTE_RESUBMISSION_ENABLED = [\s\S]*?;\n/,
    `export const QUOTE_RESUBMISSION_ENABLED = ${resubmitEnabled} as const;\n`
  );
}

function patchRouteDiagnostics(file, source) {
  if (!file.replace(/\\/g, '/').endsWith('src/app/api/quote/route.ts')) return source;
  return source.replace(
    'console.error("quote submit failed", { code: "QUOTE_SUBMIT_FAILED" });',
    'console.error("CONTRACT01_DEBUG_QUOTE_ERROR", e);'
  );
}

function patchRuntime(file, source) {
  if (!file.replace(/\\/g, '/').endsWith('ci/db-bootstrap/rfq-runtime.cjs')) return source;
  if (source.includes('KPY_CONTRACT01_CONSOLE')) return source;
  return source.replace(
    "Date, File, Buffer, FormData, console: { error() {}, warn() {} }",
    "Date, File, Buffer, FormData, console // KPY_CONTRACT01_CONSOLE"
  );
}

function patchFixture(file, source) {
  if (!file.replace(/\\/g, '/').endsWith('ci/db-bootstrap/rfq-fixture.cjs')) return source;
  if (source.includes('KPY_CONTRACT01_VERSION_FIXTURE')) return source;

  const findFirst = `
        findFirst:({where}) => {
          trace('tx.existing'); assert.deepEqual(plain(where),claim);
          return draft.quote;
        },`;
  const findFirstReplacement = `
        findFirst:({where}) => {
          trace('tx.existing'); assert.deepEqual(plain(where),claim);
          return draft.quote;
        },
        findUnique:({where}) => {
          trace('tx.replayLookup');
          const key = where && where.Quote_supplierId_resubmissionRequestId_key;
          if (!key) return null;
          const versions = draft.quoteVersions || (draft.quote ? [draft.quote] : []);
          return versions.find(q => q.resubmissionRequestId === key.resubmissionRequestId) || null;
        },
        count: async ({ where }) => {
          trace('tx.quoteCount');
          const versions = draft.quoteVersions || (draft.quote ? [draft.quote] : []);
          return versions.filter(q => match(q, where)).length;
        },`;
  if (!source.includes(findFirst)) throw new Error('CONTRACT01 fixture findFirst insertion point missing');

  const create = `
        create:({data}) => {
          trace('tx.create'); assert.equal(draft.quote,null);
          assert.equal(data.supplierId,42); assert.equal(data.rfqId,9);
          return draft.quote={id:17,...plain(data)};
        },`;
  const createReplacement = `
        create:({data}) => {
          trace('tx.create');
          assert.equal(data.supplierId,42); assert.equal(data.rfqId,9);
          const row = {id: data.previousQuoteId ? 18 : 17, ...plain(data)};
          if (data.previousQuoteId) {
            // KPY_CONTRACT01_VERSION_FIXTURE: V2 creation leaves V1 untouched and
            // makes the new row the latest version returned by findFirst.
            draft.quoteVersions = draft.quoteVersions || (draft.quote ? [draft.quote] : []);
            draft.quoteVersions.push(row);
          } else {
            assert.equal(draft.quote,null);
            draft.quoteVersions = [row];
          }
          draft.quote = row;
          return row;
        },`;
  if (!source.includes(create)) throw new Error('CONTRACT01 fixture create insertion point missing');

  return source.replace(findFirst, findFirstReplacement).replace(create, createReplacement);
}

fs.readFileSync = function contract01ReadFileSync(file, ...args) {
  const resolved = typeof file === 'string' || file instanceof URL ? file : file;
  const contents = originalReadFileSync.call(fs, file, ...args);
  if (typeof contents !== 'string' || args[0] && typeof args[0] === 'object' && args[0].encoding === null) {
    return contents;
  }
  const name = typeof resolved === 'string' ? path.resolve(resolved) : String(resolved);
  try {
    return patchRouteDiagnostics(name,
      patchFixture(name, patchRuntime(name, patchQuoteLifecycle(name, contents))));
  } catch (error) {
    if (error.message.includes('CONTRACT01')) throw error;
    return contents;
  }
};
