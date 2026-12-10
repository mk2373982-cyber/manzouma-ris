#!/usr/bin/env node
'use strict';
// Fails on any npm advisory of moderate severity or higher, except packages in
// ALLOWED with a documented reason. An exception that is no longer needed is
// reported so it can be removed. Usage: node scripts/check-audit.js [npm-prefix]
const { spawnSync } = require('node:child_process');

const LEVELS = ['info', 'low', 'moderate', 'high', 'critical'];
const FAIL_AT = 'moderate';

// Each entry needs a reason and a date to revisit. Keep this list short.
const ALLOWED = {};

function evaluate(report, allowed = ALLOWED) {
  const failures = [], accepted = [];
  const vulnerable = new Set();
  for (const [name, info] of Object.entries(report.vulnerabilities || {})) {
    vulnerable.add(name);
    if (LEVELS.indexOf(info.severity) < LEVELS.indexOf(FAIL_AT)) continue;
    // A package flagged only because a dependency is vulnerable inherits that
    // dependency's verdict instead of failing on its own.
    const direct = (info.via || []).some(via => typeof via === 'object');
    if (!direct) continue;
    (allowed[name] ? accepted : failures).push({ name, severity: info.severity, range: info.range });
  }
  const stale = Object.keys(allowed).filter(name => !vulnerable.has(name));
  return { failures, accepted, stale };
}

function main(prefix = process.argv[2] || '') {
  const auditArgs = ['audit'];
  if (prefix) auditArgs.push('--prefix', prefix);
  auditArgs.push('--json');
  const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', auditArgs,
    { encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 });
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    console.error('npm audit did not return JSON:\n' + (result.stderr || result.stdout));
    process.exit(2);
  }
  if (report.error) {
    console.error('npm audit failed: ' + (report.error.summary || JSON.stringify(report.error)));
    process.exit(2);
  }
  const { failures, accepted, stale } = evaluate(report);
  for (const item of accepted) {
    console.log(`accepted ${item.severity} advisory in ${item.name} (${item.range}): ${ALLOWED[item.name].reason} Review by ${ALLOWED[item.name].review}.`);
  }
  for (const name of stale) console.log(`note: ${name} is no longer vulnerable; remove it from ALLOWED in scripts/check-audit.js.`);
  if (failures.length) {
    for (const item of failures) console.error(`${item.severity} advisory in ${item.name} (${item.range})`);
    console.error(`\n${failures.length} package(s) with ${FAIL_AT}+ advisories. Run "npm audit" for details.`);
    process.exit(1);
  }
  console.log(`No unaccepted ${FAIL_AT}+ advisories.`);
}

if (require.main === module) main();
module.exports = { evaluate, ALLOWED };
