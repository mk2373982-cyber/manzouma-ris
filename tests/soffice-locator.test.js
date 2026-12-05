// LibreOffice auto-discovery: RIS_SOFFICE_PATH wins, then PATH and the default
// install locations are searched so no configuration is needed on a normal setup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveSofficePath, createSofficeResolver } = require('../lib/soffice-locator');

const existsIn = set => file => set.has(file);

test('an explicit RIS_SOFFICE_PATH always wins unchanged, even if it does not exist', () => {
  const result = resolveSofficePath({ env: { RIS_SOFFICE_PATH: '/nonexistent/soffice' }, exists: () => false });
  assert.equal(result, '/nonexistent/soffice');
});

test('soffice on PATH is found first', () => {
  const env = { PATH: '/bin:/usr/local/bin' };
  const onPath = new Set(['/usr/local/bin/soffice', '/usr/bin/soffice']);
  assert.equal(resolveSofficePath({ env, platform: 'linux', exists: existsIn(onPath) }), '/usr/local/bin/soffice');
});

test('default Linux install locations are searched', () => {
  const installed = new Set(['/opt/libreoffice/program/soffice', '/snap/bin/libreoffice']);
  assert.equal(resolveSofficePath({ env: { PATH: '/bin' }, platform: 'linux', exists: existsIn(installed) }), '/opt/libreoffice/program/soffice');
});

test('Windows install locations are searched even though the installer never sets PATH', () => {
  const installed = new Set(['C:\\Program Files\\LibreOffice\\program\\soffice.exe']);
  assert.equal(
    resolveSofficePath({ env: { PATH: 'C:\\Windows\\system32', ProgramFiles: 'C:\\Program Files' }, platform: 'win32', exists: existsIn(installed) }),
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe'
  );
});

test('Windows PATH scan tries soffice.exe with the ; separator', () => {
  const installed = new Set(['C:\\LibreOffice\\bin\\soffice.exe']);
  const env = { PATH: 'C:\\LibreOffice\\bin;C:\\Windows' };
  assert.equal(resolveSofficePath({ env, platform: 'win32', exists: existsIn(installed) }), 'C:\\LibreOffice\\bin\\soffice.exe');
});

test('the macOS application bundle is found', () => {
  const installed = new Set(['/Applications/LibreOffice.app/Contents/MacOS/soffice']);
  assert.equal(resolveSofficePath({ env: { PATH: '/bin' }, platform: 'darwin', exists: existsIn(installed) }), '/Applications/LibreOffice.app/Contents/MacOS/soffice');
});

test('nothing installed returns null', () => {
  assert.equal(resolveSofficePath({ env: { PATH: '/bin' }, platform: 'linux', exists: () => false }), null);
});

test('the resolver caches discovery and logs the result exactly once', () => {
  const lines = [];
  const resolve = createSofficeResolver({
    env: { PATH: '/opt/libreoffice/program' },
    platform: 'linux',
    exists: existsIn(new Set(['/opt/libreoffice/program/soffice'])),
    log: line => lines.push(line)
  });
  assert.equal(resolve(), '/opt/libreoffice/program/soffice');
  assert.equal(resolve(), '/opt/libreoffice/program/soffice');
  assert.equal(resolve(), '/opt/libreoffice/program/soffice');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /LibreOffice found at/);
});

test('a missing LibreOffice is reported once, never cached away after install', () => {
  const lines = [];
  let installed = false;
  const resolve = createSofficeResolver({
    env: { PATH: '/bin' },
    platform: 'linux',
    exists: () => installed,
    log: line => lines.push(line)
  });
  assert.equal(resolve(), null);
  assert.match(lines.at(-1), /not found automatically/);
  // A later install is picked up because negative results are not cached.
  installed = true;
  assert.equal(resolve(), '/bin/soffice');
});

test('a configured RIS_SOFFICE_PATH is honored as-is without discovery', () => {
  const lines = [];
  const resolve = createSofficeResolver({ env: { RIS_SOFFICE_PATH: 'C:\\lo\\soffice.exe' }, exists: () => false, log: line => lines.push(line) });
  assert.equal(resolve(), 'C:\\lo\\soffice.exe');
  assert.equal(lines.length, 0);
});
