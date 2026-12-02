const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

test('all JavaScript and inline scripts parse and have no conflict markers', () => {
  const conflictMarker = /^(?:<{7} |={7}\s*$|>{7} )/m;
  const modules = ['lib', 'routes'].flatMap(dir => fs.readdirSync(path.join(root, dir)).filter(name => name.endsWith('.js')).map(name => `${dir}/${name}`));
  for (const file of ['server.js', 'database.js', 'full-backup.js', 'full-restore.js', 'whatsapp-outbox.js', 'public/common.js', 'public/print-engine.js', 'public/print-ui.js', ...modules]) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), conflictMarker, file);
    const result = spawnSync(process.execPath, ['--check', file], { cwd: root });
    assert.equal(result.status, 0, String(result.stderr));
  }
  for (const file of ['public/index.html', 'public/admin.html', 'public/doctor.html', 'public/login.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(html, conflictMarker, file);
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (!/\bsrc\s*=/.test(match[1])) new vm.Script(match[2], { filename: file });
    }
  }
});
