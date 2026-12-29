// Isolated PG16.15 OFF-switch self-test: no V2 creation while multi-version reads remain compatible.
"use strict";
const assert = require("node:assert/strict");
const { PrismaClient } = require("@prisma/client");
const { workbook, proposed } = require("../../ci/db-bootstrap/rfq-fixture.cjs");
const uri = new URL(process.env.DATABASE_URL);
assert.equal(uri.hostname, "127.0.0.1");
assert.match(uri.pathname, /^\/empty_[a-f0-9]{12}$/);
assert.equal(uri.port, process.env.PORT);
assert.equal(uri.username, "application");
assert.match(process.env.MARKER, /^kpy_[a-f0-9]{24}$/);
assert.notEqual(process.env.QUOTE_RESUBMISSION_ENABLED, "1");
const db = new PrismaClient();
const { runtime } = require("./runtime.cjs");
const actor = { id: "1", role: "SUPPLIER", email: "off@example.test", sessionVersion: 0 };
const events = [];
const { load, lib } = runtime(db, () => ({ user: actor }), events);
assert.equal(lib("quote-lifecycle").QUOTE_RESUBMISSION_ENABLED, false);
const ordinary = load("app/api/quote/route.ts");
const excel = load("app/api/bulk/quotes/route.ts");
const { withdrawQuoteForSupplier } = lib("quote-selection");
const call = async (route, fields) => {
  const res = await route.POST({ formData: async () => new Map(Object.entries(fields)) });
  return { status: res.status, body: await res.json() };
};
const direct = fields => call(ordinary, { rfqId: "9", items: JSON.stringify([proposed]), ...fields });
async function expect(promise, status, code) {
  const r = await promise;
  assert.equal(r.status, status, JSON.stringify(r.body));
  if (code) assert.equal(r.body.code, code, JSON.stringify(r.body));
  return r.body;
}

async function main() {
  const [id] = await db.$queryRaw`SELECT current_setting('cluster_name') AS marker, system_identifier::text AS sys,
    host(inet_server_addr()) AS host, inet_server_port() AS port, current_user AS role FROM pg_control_system()`;
  assert.deepEqual(id, { marker: process.env.MARKER, sys: process.env.SYSTEM_ID, host: "127.0.0.1", port: Number(uri.port), role: "application" });
  await db.supplier.create({ data: { id: 42, name: "Fixture", slug: "fixture", mainBusiness: "parts", verifiedStatus: "VERIFIED",
    approvedAt: new Date(), approvedBy: 3, businessLicense: "fixture" } });
  await db.user.create({ data: { id: 1, email: actor.email, name: "Fixture", role: "SUPPLIER", supplierId: 42 } });
  await db.user.create({ data: { id: 10, email: "buyer@example.test", name: "Fixture", role: "BUYER" } });
  await db.rFQ.create({ data: { id: 9, userID: 10, title: "Fixture", description: "Fixture", contactName: "Fixture", contactPhone: "Fixture",
    visibility: "PUBLIC", businessAuthenticity: "REAL", items: { create: { id: 100, quantity: 4, partNumberStr: "00600457-0039", productName: "Part" } } } });
  const file = await workbook({ template: () => excel.GET({ nextUrl: new URL("http://localhost/api/bulk/quotes?rfqId=9") }) });
  const v1 = await expect(direct({}), 200);
  await withdrawQuoteForSupplier(v1.quoteId, 42);
  const before = await db.quote.findUnique({ where: { id: v1.quoteId }, include: { items: true } });
  const resubmit = { intent: "RESUBMIT", expectedQuoteId: String(v1.quoteId), expectedVersion: "1", requestId: "off-attempt" };
  await expect(direct(resubmit), 409, "QUOTE_RESUBMIT_DISABLED");
  await expect(call(excel, { mode: "preview", file, ...resubmit }), 409, "QUOTE_RESUBMIT_DISABLED");
  assert.equal(await db.quote.count(), 1);
  assert.equal(await db.bulkImportBatch.count(), 0);
  assert.deepEqual(await db.quote.findUnique({ where: { id: v1.quoteId }, include: { items: true } }), before);
  // Synthetic multi-version series (test-only data) verifies compatible reads and explicit target binding when OFF.
  const v2 = await db.quote.create({ data: { rfqId: 9, supplierId: 42, status: "PENDING", businessAuthenticity: "REAL",
    versionNo: 2, previousQuoteId: v1.quoteId, resubmissionRequestId: "synthetic-v2", resubmissionRequestHash: "synthetic", resubmittedByUserId: 1 } });
  const rows = await db.quote.findMany({ where: { rfqId: 9 } });
  assert.equal(lib("quote-lifecycle").latestQuoteVersions(rows).length, 1);
  assert.equal(lib("quote-lifecycle").latestQuoteVersions(rows)[0].id, v2.id);
  await expect(direct({}), 409, "QUOTE_VERSION_CONFLICT");
  await expect(direct({ intent: "UPDATE", expectedQuoteId: String(v1.quoteId), expectedVersion: "1" }), 409, "QUOTE_VERSION_CONFLICT");
  assert.equal(await db.quote.count(), 2);
  await expect(direct({ intent: "UPDATE", expectedQuoteId: String(v2.id), expectedVersion: "2" }), 200);
  assert.equal((await db.quote.findFirst({ where: { rfqId: 9, supplierId: 42 }, orderBy: { versionNo: "desc" } })).id, v2.id);
  console.log("PASS OFF switch blocks V2, no batch claim, multi-version compatible reads and explicit UPDATE");
}
main().catch(e => { console.error(e.name, String(e.message).replace(/postgresql:\/\/\S+/g, "[redacted]")); process.exitCode = 1; })
  .finally(() => db.$disconnect());
