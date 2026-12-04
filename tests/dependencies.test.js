// Dependency hygiene: the audit gate logic, and the override that keeps
// archiver (used for full backups) off the vulnerable minimatch line.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { evaluate, ALLOWED } = require('../scripts/check-audit');

const advisory = { title: 'example', severity: 'high' };

test('jsdom stays on the tested version compatible with the minimum Node release', () => {
  const manifest = require('../package.json');
  const installed = require('jsdom/package.json');
  // jsdom 31 requires Node 22.22.2+, while the application supports 22.12.0;
  // it also changes CSS behavior used by the browser simulation tests.
  assert.equal(manifest.devDependencies.jsdom, '26.1.0');
  assert.equal(installed.version, '26.1.0');
});

test('audit gate fails on new advisories, accepts documented ones and flags stale exceptions', () => {
  const report = { vulnerabilities: {
    tar: { severity: 'high', range: '<=8.0.1', via: [advisory] },
    minimatch: { severity: 'moderate', range: '7.0.0 - 11.0.7', via: [{ ...advisory, severity: 'moderate' }] },
    'readdir-glob': { severity: 'moderate', range: '2.0.0 - 3.0.0', via: ['minimatch'] },
    tiny: { severity: 'low', range: '*', via: [{ ...advisory, severity: 'low' }] }
  } };
  const result = evaluate(report, { tar: { reason: 'Synthetic exception used only to exercise the policy evaluator.', review: '2027-03-01' }, 'left-pad': { reason: 'old', review: '2020-01-01' } });
  assert.deepEqual(result.failures.map(item => item.name), ['minimatch']);
  assert.deepEqual(result.accepted.map(item => item.name), ['tar']);
  assert.deepEqual(result.stale, ['left-pad']);
  assert.deepEqual(evaluate({ vulnerabilities: {} }, {}).failures, []);
  for (const entry of Object.values(ALLOWED)) {
    assert.ok(entry.reason.length > 40, 'every exception needs a real reason');
    assert.match(entry.review, /^\d{4}-\d{2}-\d{2}$/);
  }
});

// Node's lookup order: <dir>/node_modules/<name>, then each parent directory.
function findPackageDir(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (path.dirname(dir) === dir) throw new Error(`${name} not found from ${fromDir}`);
  }
}
const versionOf = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;

test('archiver uses a readdir-glob/minimatch release without the globstar DoS', async () => {
  const archiverDir = findPackageDir('archiver', path.resolve(__dirname, '..'));
  const readdirGlobDir = findPackageDir('readdir-glob', archiverDir);
  const readdirGlob = versionOf(readdirGlobDir);
  assert.ok(Number(readdirGlob.split('.')[0]) >= 4, `readdir-glob ${readdirGlob}`);
  const [major, minor, patch] = versionOf(findPackageDir('minimatch', readdirGlobDir)).split('.').map(Number);
  assert.ok(major > 11 || (major === 11 && (minor > 0 || patch >= 8)), `minimatch ${major}.${minor}.${patch}`);

  // archiver still zips a directory through the overridden glob walker.
  const archiver = require('archiver'); // same loading as full-backup.js
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-zip-'));
  try {
    fs.mkdirSync(path.join(dir, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.txt'), 'a');
    fs.writeFileSync(path.join(dir, 'src', 'nested', 'b.pdf'), 'b');
    const archive = typeof archiver === 'function' ? archiver('zip') : new archiver.ZipArchive();
    const names = [];
    archive.on('entry', entry => names.push(entry.name));
    const chunks = [];
    archive.on('data', chunk => chunks.push(chunk));
    const done = new Promise((resolve, reject) => { archive.on('end', resolve); archive.on('error', reject); });
    archive.glob('**/*', { cwd: path.join(dir, 'src') });
    await archive.finalize();
    await done;
    // Same entries as readdir-glob 3 produced (directories included).
    assert.deepEqual(names.sort(), ['a.txt', 'nested/', 'nested/b.pdf']);
    assert.ok(Buffer.concat(chunks).subarray(0, 2).toString() === 'PK');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
