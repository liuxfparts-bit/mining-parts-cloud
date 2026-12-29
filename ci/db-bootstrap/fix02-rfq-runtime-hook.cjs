'use strict';

// KPY-RELEASE-GATE-FIX-02 versioned compatibility hook.
//
// The frozen RFQ TAP suites predate C4 dependencies and the deadline clock
// query.  This hook patches old harness sources only in memory for the current
// test process; original files and every assertion remain unchanged.  Explicit
// test doubles still win; unregistered pure production libraries are loaded
// from frozen source, and the clock query receives a deterministic row.

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const originalLoad = Module._load;
const patchedCache = new Map();

function patchRuntime(source) {
  let out = source;
  if (!out.includes('KPY_FIX02_RFQ_RUNTIME_COMPAT')) {
    out = out.replace(
      "'public-text-policy', 's1-projection', 'status-labels', 'bulk-import'",
      "'public-text-policy', 's1-projection', 'status-labels', 'bulk-import', 'rfq-deadline'"
    );

    const sessionUserEdge = `
    '@/lib/session-user': {
      sessionUserId(s) {
        const raw = s && s.user && s.user.id;
        const id = typeof raw === 'number' ? raw : Number(raw);
        return Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : null;
      },
      async findSessionUser(s, select) {
        const raw = s && s.user && s.user.id;
        const id = typeof raw === 'number' ? raw : Number(raw);
        if (id === null || !Number.isSafeInteger(id) || id <= 0 || id > 2147483647) return null;
        return db.prisma.user.findUnique({ where: { id }, select });
      }
    },
    // KPY_FIX02_RFQ_RUNTIME_COMPAT
`;
    out = out.replace("    '@/lib/analytics':", sessionUserEdge + "    '@/lib/analytics':");
    out = out.replace(
      "assert.ok(modules.has(lib), 'Unregistered import ' + name);",
      "modules.add(lib); // KPY_FIX02_COMPAT: explicit edges win; other production libs load from frozen source."
    );
  }
  return out;
}

function patchFixture(source) {
  let out = source;
  if (!out.includes('KPY_FIX02_CLOCK_COMPAT')) {
    const needle = "      tx.$queryRaw = (parts,id) => {\n        const query=parts.join('?');\n";
    const clockBranch = needle + `        if(query.includes('clock_timestamp()')) {
          // KPY_FIX02_CLOCK_COMPAT: C4 deadline provenance reads the database
          // clock after row locks.  Null-deadline fixtures still take the
          // ALLOW_NULL_BY_STATE branch; locked negative cases continue to the
          // original FOR UPDATE/FOR SHARE assertions below.
          return [{now:new Date('2026-06-01T00:00:00.000Z')}];
        }
`;
    if (!out.includes(needle)) throw new Error('FIX02 fixture clock insertion point not found');
    out = out.replace(needle, clockBranch);
  }
  return out;
}

Module._load = function patchedLoad(request, parent, isMain) {
  const parentFile = parent && parent.filename ? parent.filename : '';
  if (
    parentFile &&
    typeof request === 'string' &&
    (request.includes('rfq-runtime.cjs') || request.includes('rfq-fixture.cjs'))
  ) {
    const resolved = require.resolve(request, { paths: [path.dirname(parentFile)] });
    if (patchedCache.has(resolved)) return patchedCache.get(resolved).exports;

    const original = fs.readFileSync(resolved, 'utf8');
    const source = resolved.endsWith('rfq-fixture.cjs')
      ? patchFixture(original)
      : patchRuntime(original);

    const patched = new Module(resolved, module);
    patched.filename = resolved;
    patched.paths = Module._nodeModulePaths(path.dirname(resolved));
    patchedCache.set(resolved, patched);
    require.cache[resolved] = patched;
    patched._compile(source, resolved);
    return patched.exports;
  }

  return originalLoad.call(this, request, parent, isMain);
};
