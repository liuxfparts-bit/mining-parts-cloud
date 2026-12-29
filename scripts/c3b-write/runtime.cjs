"use strict";
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const harness = require.resolve("../../ci/db-bootstrap/rfq-runtime.cjs");
// Supply only the isolated feature flag to the existing VM module loader.
const source = fs.readFileSync(harness, "utf8").replace("exports, require: dependencies, URL,",
  "exports, process: {env: {QUOTE_RESUBMISSION_ENABLED: process.env.QUOTE_RESUBMISSION_ENABLED}}, require: dependencies, URL,");
const mod = { exports: {} };
new Function("require","__dirname","module",source)(Module.createRequire(harness),path.dirname(harness),mod);
module.exports = mod.exports;
