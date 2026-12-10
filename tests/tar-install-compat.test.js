'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const tar = require('tar');
const engine = require('tar-engine');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-tar-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), dest = path.join(root, 'dest');
  fs.mkdirSync(path.join(source, 'package'), { recursive: true });
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(source, 'package', 'node.h'), 'test header');
  fs.writeFileSync(path.join(source, 'package', 'skip.txt'), 'not a header');
  const file = path.join(root, 'source.tar.gz');
  engine.createSync({ cwd: source, file, gzip: true, portable: true }, ['package']);
  return { root, source, dest, file };
}

test('sqlite3 and node-gyp resolve only the patched extraction adapter', () => {
  const adapter = require.resolve('tar');
  for (const consumer of ['sqlite3', 'node-gyp']) {
    assert.equal(require.resolve('tar', { paths: [require.resolve(consumer)] }), adapter);
  }
  assert.equal(require('tar-engine/package.json').version, '8.1.0');
});

test('sqlite3 actual bundled extractor retains synchronous extraction and VERSION cleanup', t => {
  const { root, source, dest } = fixture(t);
  fs.writeFileSync(path.join(source, 'package', 'VERSION'), '3.52.0');
  const archive = path.join(root, 'package.tar.gz');
  engine.createSync({ cwd: source, file: archive, gzip: true, portable: true }, ['package']);
  const script = path.join(path.dirname(require.resolve('sqlite3/package.json')), 'deps', 'extract.js');
  const result = spawnSync(process.execPath, [script, archive, dest], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(dest, 'package', 'node.h'), 'utf8'), 'test header');
  assert.equal(fs.existsSync(path.join(dest, 'package', 'VERSION')), false);
});

test('file and streamed extraction honor strip/filter and await completed writes', async t => {
  const { dest, file } = fixture(t);
  const opts = { cwd: dest, strip: 1, filter: name => name.endsWith('.h') };
  await tar.extract({ ...opts, file });
  assert.equal(fs.readFileSync(path.join(dest, 'node.h'), 'utf8'), 'test header');
  fs.unlinkSync(path.join(dest, 'node.h'));
  const bytes = fs.readFileSync(file);
  await pipeline(Readable.from((function* () {
    for (let i = 0; i < bytes.length; i += 7) yield bytes.subarray(i, i + 7);
  })()), tar.extract(opts));
  assert.equal(fs.readFileSync(path.join(dest, 'node.h'), 'utf8'), 'test header');
  assert.equal(fs.existsSync(path.join(dest, 'skip.txt')), false);
});

test('stream errors, malformed archives and early consumer errors reject without hanging', { timeout: 10000 }, async t => {
  const { dest, file } = fixture(t);
  await assert.rejects(pipeline(Readable.from([Buffer.from('not a tar archive')]), tar.extract({ cwd: dest, strict: true })));
  await assert.rejects(pipeline(Readable.from((async function* () {
    yield fs.readFileSync(file).subarray(0, 10);
    throw new Error('source interrupted');
  })()), tar.extract({ cwd: dest })), /source interrupted/);
  await assert.rejects(pipeline(Readable.from([fs.readFileSync(file)]), tar.extract({ cwd: path.join(dest, 'absent') })));
});

test('patched engine rejects parent-path traversal through the adapter', async t => {
  const { root, source, dest } = fixture(t);
  fs.writeFileSync(path.join(root, 'escape.txt'), 'must not escape');
  const file = path.join(root, 'unsafe.tar');
  engine.createSync({ cwd: source, file, preservePaths: true, portable: true }, ['../escape.txt']);
  const warnings = [];
  await tar.extract({ file, cwd: dest, onwarn: (...args) => warnings.push(args) });
  assert.ok(warnings.length);
  assert.equal(fs.existsSync(path.join(dest, 'escape.txt')), false);
  assert.equal(fs.readFileSync(path.join(root, 'escape.txt'), 'utf8'), 'must not escape');
});

test('actual node-gyp network header installer preserves checksum and streaming extraction', { timeout: 30000 }, async t => {
  const { root, source, file } = fixture(t);
  const prefix = 'node-v22.12.0';
  fs.renameSync(path.join(source, 'package'), path.join(source, prefix));
  engine.createSync({ cwd: source, file, gzip: true, portable: true }, [prefix]);
  const archive = fs.readFileSync(file), lib = Buffer.from('fixture node.lib');
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const sums = `${hash(archive)}  ${prefix}-headers.tar.gz\n` +
    ['x64', 'x86', 'arm64'].map(arch => `${hash(lib)}  win-${arch}/node.lib\n`).join('');
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url.endsWith('-headers.tar.gz')) res.end(archive);
    else if (req.url.endsWith('SHASUMS256.txt')) res.end(sums);
    else if (req.url.endsWith('node.lib')) res.end(lib);
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const devdir = path.join(root, 'headers');
  const bin = path.join(path.dirname(require.resolve('node-gyp/package.json')), 'bin', 'node-gyp.js');
  const child = spawn(process.execPath, [bin, 'install', '--target=22.12.0', `--dist-url=http://127.0.0.1:${server.address().port}`, `--devdir=${devdir}`], {
    env: { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1' }
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  assert.equal(code, 0, output);
  assert.equal(fs.readFileSync(path.join(devdir, '22.12.0', 'node.h'), 'utf8'), 'test header');
  assert.equal(fs.existsSync(path.join(devdir, '22.12.0', 'skip.txt')), false);
  assert.ok(requests.some(url => url.endsWith('SHASUMS256.txt')));
});

test('security policy no longer exempts tar advisories', () => {
  const { evaluate, ALLOWED } = require('../scripts/check-audit');
  assert.equal(Object.hasOwn(ALLOWED, 'tar'), false);
  const result = evaluate({ vulnerabilities: { tar: { severity: 'high', range: '<=8.0.1', via: [{ title: 'regression' }] } } });
  assert.equal(result.failures.length, 1);
  assert.equal(result.accepted.length, 0);
});
