'use strict';
// Execute the frozen server code. Explicit boundaries only, no fallback require.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const modules = new Set([
  'quote-session', 'quote-write', 'quote-currency', 'rfq-comparison', 'rfq-supplier-access', 'rfq-operating', 'rfq-dto', 'rfq-invitation',
  'rfq-lifecycle', 'quote-lifecycle', 'quote-selection', 'quote-qualification', 'supplier-write-access',
  'upload-policy', 'public-product', 'public-qualification', 'supply-contract',
  'public-text-policy', 's1-projection', 'status-labels', 'bulk-import'
]);
const scripts = new Map();
const plain = obj => JSON.parse(JSON.stringify(obj));
function script(file) {
  if (!scripts.has(file)) {
    const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');
    const out = ts.transpileModule(source, {
      fileName: file, reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
        esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX
      }
    });
    assert.equal(out.diagnostics.length, 0, file);
    scripts.set(file, new vm.Script(out.outputText, { filename: file }));
  }
  return scripts.get(file);
}

function jsx(type, props) {
  return { type: typeof type === 'function' ? type.name : type, props };
}

function nodes(tree, type) {
  const found = [];
  function visit(v) {
    if (Array.isArray(v)) v.forEach(visit);
    else if (v && v.props) {
      if (v.type === type) found.push(v.props);
      visit(v.props.children);
    }
  }
  visit(tree);
  return found;
}

function runtime(prisma, session = () => null, events = []) {
  const cache = new Map();
  const db = { prisma };
  const edges = {
    'next/server': { NextResponse: Response },
    'next/navigation': {
      notFound() { throw new Error('NOT_FOUND'); },
      redirect(url) { throw new Error('REDIRECT ' + url); }
    },
    '@/lib/db': db, '@/lib/prisma': db, './db': db,
    'node:async_hooks': require('node:async_hooks'),
    '@/lib/auth': { auth: async () => {
      const s = session();
      if (s?.user) dependencies('@/lib/quote-session').recordQuoteSession(Number(s.user.id),s.user.sessionVersion);
      return s;
    } },
    '@/lib/analytics': { writeBusinessEvent: async event => events.push(plain(event)) },
    '@/lib/buyer-company': { requireVerifiedBuyer: () => assert.fail('unexpected buyer access') },
    '@/lib/part-number': { PUBLIC_FITMENT_WHERE: Object.freeze({}) },
    'next/link': 'Link', 'react': { Suspense: 'Suspense' },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    'lucide-react': { FileText: 'FileText', Plus: 'Plus', Search: 'Search' },
    '@/components/ui/badge': { Badge: 'Badge' },
    '@/components/ui/button': { Button: 'Button' },
    crypto: require('node:crypto')
  };
  for (const name of ['QuoteForm','RfqImages','StatusBadge','RFQCard','Pagination','BulkUploader']) {
    edges['@/components/' + name] = name;
  }
  function dependencies(name) {
    if (Object.hasOwn(edges, name)) return edges[name];
    if (name === 'xlsx') return require('xlsx');
    const lib = name.startsWith('@/lib/') && name.slice(6);
    assert.ok(modules.has(lib), 'Unregistered import ' + name);
    return load('lib/' + lib + '.ts');
  }
  function load(file) {
    if (!cache.has(file)) {
      assert.match(file, /^(app|lib)\/[a-zA-Z0-9_/\[\]-]+\.tsx?$/);
      const exports = {};
      cache.set(file, exports);
      script(file).runInNewContext({
        exports, require: dependencies, URL, URLSearchParams, Response, Request,
        Date, File, Buffer, FormData, console: { error() {}, warn() {} }
      }, { timeout: 5000 });
    }
    return cache.get(file);
  }
  return { load, lib: name => dependencies('@/lib/' + name) };
}

function demand(fields = {}) {
  return {
    id: 9, rfqNo: 'SYNTH-009', userID: 10, companyID: 100, visibility: 'PUBLIC',
    businessAuthenticity: 'REAL', status: 'COLLECTING', title: 'Hydraulic spare',
    matchedSuppliers: null, createdAt: new Date('2026-01-01T00:00:00Z'),
    partNumberStr: '00600457-0039', contactName: 'CONTACT_MARK', contactPhone: 'PHONE_MARK',
    attachments: null, images: null, quotes: [], quantity: 4, unit: 'pcs',
    items: [{ id: 100, seq: 1, quantity: 4, unit: 'pcs', partNumberStr: '00600457-0039',
              productName: 'Part', description: 'DESCRIPTION_MARK', images: null }],
    ...fields
  };
}

module.exports = { runtime, demand, nodes, plain, assert, test: require('node:test') };
