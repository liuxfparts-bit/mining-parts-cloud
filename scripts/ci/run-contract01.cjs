#!/usr/bin/env node
'use strict';

// KPY-RELEASE-CI-CONTRACT-01 unified RFQ test entry point.
//
// CI YAML and release_gate_v1.py must invoke this same file.  It runs:
//   1. inherited P2-1D versioned compatibility suite (187 checks);
//   2. CONTRACT-01 OFF lifecycle/security suite;
//   3. CONTRACT-01 explicit RESUBMIT/V2 suite.
//
// Historical raw TAP/P0 files remain on disk as evidence but are not invoked as
// an expected-failing duplicate contract.

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const node = process.execPath;
const tsxCli = path.join(root, 'node_modules/tsx/dist/cli.mjs');
const hook = './ci/db-bootstrap/contract01-runtime-hook.cjs';
const testFile = './ci/db-bootstrap/contract01-rfq.test.cjs';

const jobs = [
  {
    label: 'P2-1D-COMPAT',
    args: [tsxCli, 'scripts/ci/p2-1d-compat.ts'],
    env: {},
  },
  {
    label: 'CONTRACT01-RESUBMIT-OFF',
    args: ['--require', hook, '--test', '--test-reporter=tap', testFile],
    env: { CONTRACT01_RESUBMIT: '0' },
  },
  {
    label: 'CONTRACT01-RESUBMIT-ON',
    args: ['--require', hook, '--test', '--test-reporter=tap', testFile],
    env: { CONTRACT01_RESUBMIT: '1' },
  },
];

let failed = 0;
for (const job of jobs) {
  console.log(`\n===== ${job.label} =====`);
  const result = spawnSync(node, job.args, {
    cwd: root,
    env: { ...process.env, ...job.env },
    stdio: 'inherit',
    timeout: 240000,
  });
  if (result.error) {
    console.error(`${job.label} spawn error:`, result.error.message);
    failed += 1;
  } else if (result.status !== 0) {
    console.error(`${job.label} FAIL exit=${result.status}`);
    failed += 1;
  } else {
    console.log(`${job.label} PASS`);
  }
}

if (failed) {
  console.error(`CONTRACT01_RUNNER FAIL failedJobs=${failed}`);
  process.exit(1);
}
console.log('CONTRACT01_RUNNER PASS');
