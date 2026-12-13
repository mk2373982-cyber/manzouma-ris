const fetch = require('./helpers/fetch');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createTestLicenseKeys, activateTestLicense } = require('./helpers/license-fixture');
const root = path.resolve(__dirname, '..');

test('image attachments retain exact originals, serve labelled derivatives and survive backups', { timeout: 60000 }, async () => {
  const sharp = require('sharp');
  const { unzipSync, strFromU8 } = require('fflate');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-images-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const licenseKeys = createTestLicenseKeys();
  const env = { ...process.env, PORT: String(port), RIS_LICENSE_ENFORCEMENT: 'true', RIS_LICENSE_PUBLIC_KEY: licenseKeys.publicKey, RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = '';
  child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function json(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const data = await r.json();
      assert.equal(r.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: r.headers.get('set-cookie')?.split(';')[0] };
    }
    const admin = (await json('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    await activateTestLicense(fetch, base, admin, licenseKeys);
    const study = (await json('/api/studies', { cookie: admin, method: 'POST', expected: 201,
      body: { full_name: 'Images test', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
    const endpoint = `/api/studies/${study.id}/images`;
    // Original contains EXIF and exceeds the preview dimensions in both axes.
    const original = await sharp({ create: { width: 3100, height: 2400, channels: 3, background: '#648db7' } })
      .png().withMetadata({ orientation: 1 }).toBuffer();
    async function upload(parts, expected = 201) {
      const form = new FormData();
      for (const [name, type, bytes] of parts) form.append('images', new Blob([bytes], { type }), name);
      const r = await fetch(base + endpoint, { method: 'POST', headers: { cookie: admin }, body: form });
      const data = await r.json();
      assert.equal(r.status, expected, JSON.stringify(data) + '\n' + output);
      return data;
    }
    const result = await upload([['scan.png', 'image/png', original]]);
    const image = result.images[0];
    assert.equal(image.original_available, true); assert.equal(image.legacy, false);
    assert.equal(image.original_name, 'scan.png');
    assert.match(image.original_path, /^images\/[a-f0-9]{32}\/original\.png$/);
    assert.match(image.display_path, /^images\/[a-f0-9]{32}\/display\.webp$/);
    const dir = path.join(env.RIS_UPLOADS_DIR, result.folder_path.replace(/^uploads\//, ''));
    // folder_path may be relative to the configured uploads root rather than its parent.
    const studyDir = fs.existsSync(path.join(dir, image.original_path)) ? dir : path.join(env.RIS_UPLOADS_DIR, `patient_${study.patient_id}_study_${study.id}`);
    assert.deepEqual(fs.readFileSync(path.join(studyDir, image.original_path)), original);
    const preview = fs.readFileSync(path.join(studyDir, image.display_path));
    const manifestFile = path.join(path.dirname(path.join(studyDir, image.original_path)), 'attachment.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile));
    assert.equal(result.stored_bytes, original.length + preview.length + fs.statSync(manifestFile).size);
    assert.equal(manifest.original_width, 3100); assert.equal(manifest.original_height, 2400);
    const displayMetadata = await sharp(preview).metadata();
    assert.equal(displayMetadata.format, 'webp'); assert.equal(displayMetadata.width, 2048);
    assert.ok(displayMetadata.height <= 2048);
    const gallery = await fetch(base + image.url, { headers: { cookie: admin } });
    assert.equal(gallery.headers.get('content-type'), 'image/webp');
    assert.deepEqual(Buffer.from(await gallery.arrayBuffer()), preview);
    const download = await fetch(base + image.original_url, { headers: { cookie: admin } });
    assert.equal(download.status, 200); assert.match(download.headers.get('content-disposition'), /attachment/);
    assert.equal(download.headers.get('content-type'), 'image/png');
    const originalDownload = Buffer.from(await download.arrayBuffer());
    assert.deepEqual(originalDownload, original);
    const originalMetadata = await sharp(originalDownload).metadata();
    assert.equal(originalMetadata.width, 3100); assert.equal(originalMetadata.height, 2400);
    assert.notEqual((await fetch(base + image.original_url)).status, 200);
    await json(`${image.url}?quality=invalid`, { cookie: admin, expected: 400 });
    await json(`${endpoint}/${encodeURIComponent('../original.png')}`, { cookie: admin, expected: 400 });

    // Previously stored flat images remain visible but cannot claim an original.
    fs.writeFileSync(path.join(studyDir, 'legacy.webp'), preview);
    const list = (await json(endpoint, { cookie: admin })).data;
    const legacy = list.images.find(item => item.filename === 'legacy.webp');
    assert.equal(legacy.legacy, true); assert.equal(legacy.original_url, null);
    assert.equal((await fetch(base + legacy.url, { headers: { cookie: admin } })).status, 200);
    const unavailable = (await json(`${legacy.url}?quality=original`, { cookie: admin, expected: 404 })).data;
    assert.equal(unavailable.code, 'ORIGINAL_UNAVAILABLE');

    const exportResponse = await fetch(base + `/api/studies/${study.id}/download-zip`, { headers: { cookie: admin } });
    assert.equal(exportResponse.status, 200);
    const exported = unzipSync(new Uint8Array(await exportResponse.arrayBuffer()));
    const info = JSON.parse(strFromU8(exported['Study_Info.json']));
    const item = info.image_attachments.find(i => i.filename === image.filename);
    assert.deepEqual(Buffer.from(exported[item.original]), original);
    assert.deepEqual(Buffer.from(exported[item.display]), preview);
    assert.equal(info.image_attachments.find(i => i.filename === legacy.filename).original, null);
    const backupResponse = await fetch(base + '/api/backup/full', { headers: { cookie: admin } });
    assert.equal(backupResponse.status, 200);
    const backup = unzipSync(new Uint8Array(await backupResponse.arrayBuffer()));
    const originalKey = Object.keys(backup).find(k => k.endsWith(`/patient_${study.patient_id}_study_${study.id}/${image.original_path}`));
    const previewKey = Object.keys(backup).find(k => k.endsWith(`/patient_${study.patient_id}_study_${study.id}/${image.display_path}`));
    assert.ok(originalKey && previewKey, Object.keys(backup).join('\n'));
    assert.deepEqual(Buffer.from(backup[originalKey]), original); assert.deepEqual(Buffer.from(backup[previewKey]), preview);

    // A later corrupt or mismatched image rolls back earlier completed attachments.
    const before = fs.readdirSync(path.join(studyDir, 'images')).sort();
    await upload([['good.png', 'image/png', original], ['bad.png', 'image/png', Buffer.from('not an image')]], 400);
    await upload([['wrong.jpg', 'image/jpeg', original]], 400);
    assert.deepEqual(fs.readdirSync(path.join(studyDir, 'images')).sort(), before);
    assert.equal((await json(endpoint, { cookie: admin })).data.image_count, 2);
    // If the display is lost, the original remains downloadable and listed.
    fs.unlinkSync(path.join(studyDir, image.display_path));
    const missing = (await json(endpoint, { cookie: admin })).data.images.find(i => i.filename === image.filename);
    assert.equal(missing.display_available, false); assert.equal(missing.original_available, true);
    assert.equal((await fetch(base + image.url, { headers: { cookie: admin } })).status, 404);
    assert.deepEqual(Buffer.from(await (await fetch(base + image.original_url, { headers: { cookie: admin } })).arrayBuffer()), original);
    await json(image.url, { cookie: admin, method: 'DELETE' });
    assert.equal(fs.existsSync(path.join(studyDir, image.original_path)), false);
    await json(legacy.url, { cookie: admin, method: 'DELETE' });
    assert.equal(fs.existsSync(path.join(studyDir, 'legacy.webp')), false);
    const jpeg = await sharp({ create: { width: 100, height: 80, channels: 3, background: '#335577' } }).jpeg().toBuffer();
    const another = (await upload([['scan.jpg', 'image/jpeg', jpeg]])).images[0];
    assert.deepEqual(fs.readFileSync(path.join(studyDir, another.original_path)), jpeg);
    const smallDisplay = await sharp(path.join(studyDir, another.display_path)).metadata();
    assert.equal(smallDisplay.width, 100); assert.equal(smallDisplay.height, 80);
    const jpegResponse = await fetch(base + another.original_url, { headers: { cookie: admin } });
    assert.equal(jpegResponse.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await jpegResponse.arrayBuffer()), jpeg);
    fs.unlinkSync(path.join(studyDir, another.original_path));
    const noOriginal = (await json(endpoint, { cookie: admin })).data.images[0];
    assert.equal(noOriginal.original_available, false); assert.equal(noOriginal.original_url, null);
    await json(`${another.url}?quality=original`, { cookie: admin, expected: 404 });
    assert.equal((await fetch(base + another.url, { headers: { cookie: admin } })).status, 200);
    await json(`/api/studies/${study.id}`, { cookie: admin, method: 'DELETE', body: {} });
    assert.equal(fs.existsSync(studyDir), false);
  } finally {
    child.kill(); await closed;
    // Windows releases the child's file locks slightly after 'close'; retried
    // removal avoids a spurious EPERM on the temp tree.
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('image lightbox distinguishes original downloads from previews and legacy files', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only' });
  try {
    const w = dom.window;
    w.eval(fs.readFileSync(path.join(root, 'public/common.js'), 'utf8'));
    w.RIS.openImageLightbox([
      { filename: 'display.webp', url: '/preview', size: 100, original_available: true, original_url: '/original?quality=original', original_name: 'scan.png' },
      { filename: 'legacy.webp', url: '/legacy', size: 10, original_available: false, original_url: null }
    ]);
    const modal = w.document.getElementById('risLightboxModal');
    const original = modal.querySelector('#lbOriginal');
    assert.equal(original.hidden, false); assert.equal(original.getAttribute('href'), '/original?quality=original');
    assert.equal(original.getAttribute('download'), 'scan.png');
    assert.equal(modal.querySelector('#lbDownload').getAttribute('href'), '/preview');
    assert.match(modal.querySelector('#lbMeta').textContent, /غير تشخيصية/);
    modal.querySelector('[data-lb="next"]').click();
    assert.equal(original.hidden, true); assert.equal(original.hasAttribute('href'), false);
    assert.match(modal.querySelector('#lbMeta').textContent, /الأصل غير متوفر/);
    modal.querySelector('[data-lb="close"]').click();
  } finally { dom.window.close(); }
});

test('full backup and restore roll back database, originals, previews and branding together', { timeout: 90000 }, async () => {
  const sharp = require('sharp');
  const http = require('node:http');
  const crypto = require('node:crypto');
  const { unzipSync, zipSync, strFromU8, strToU8 } = require('fflate');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-full-roundtrip-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const licenseKeys = createTestLicenseKeys();
  const env = { ...process.env, PORT: String(port), RIS_LICENSE_ENFORCEMENT: 'true', RIS_LICENSE_PUBLIC_KEY: licenseKeys.publicKey, RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      if (child.exitCode !== null) throw new Error(output);
      try { ready = (await fetch(base + '/api/settings')).ok; } catch {}
      if (!ready) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, output);
    async function json(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const data = await r.json();
      assert.equal(r.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: r.headers.get('set-cookie')?.split(';')[0] };
    }
    let admin = (await json('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    await activateTestLicense(fetch, base, admin, licenseKeys);
    assert.notEqual((await fetch(base + '/api/backup/full')).status, 200);
    assert.notEqual((await fetch(base + '/api/restore/full', { method: 'POST' })).status, 200);
    const createStudy = async name => (await json('/api/studies', { cookie: admin, method: 'POST', expected: 201,
      body: { full_name: name, modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
    const image = await sharp({ create: { width: 2200, height: 1600, channels: 3, background: '#4182a0' } }).png().toBuffer();
    const brand1 = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#05aa22' } }).png().toBuffer();
    const brand2 = await sharp({ create: { width: 30, height: 30, channels: 3, background: '#dd2211' } }).png().toBuffer();
    async function setBrand(bytes, label) {
      const data = new FormData(); data.set('logo', new Blob([bytes], { type: 'image/png' }), 'logo.png'); data.set('center_name_en', label);
      const r = await fetch(base + '/api/settings', { method: 'POST', headers: { cookie: admin }, body: data });
      assert.equal(r.status, 200, await r.text());
      return (await json('/api/settings')).data;
    }
    const beforeBrand = await setBrand(brand1, 'Before');
    const originalStudy = await createStudy('Original patient');
    const imageUrl = `/api/studies/${originalStudy.id}/images`;

    // An upload already in progress must finish before the DB/files snapshot.
    const boundary = 'ris-test-boundary';
    const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="original.png"\r\nContent-Type: image/png\r\n\r\n`);
    const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
    const csrf = (await (await fetch(base + '/api/me', { headers: { cookie: admin } })).json()).csrf_token;
    let req;
    const uploadDone = new Promise((resolve, reject) => {
      req = http.request(base + imageUrl, { method: 'POST', headers: { cookie: admin, origin: base, 'x-csrf-token': csrf,
        'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': prefix.length + image.length + suffix.length } },
      response => { const parts = []; response.on('data', b => parts.push(b)); response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(parts).toString() })); });
      req.on('error', reject);
    });
    req.write(prefix); req.write(image.subarray(0, Math.floor(image.length / 2)));
    await new Promise(r => setTimeout(r, 150));
    let backupFinished = false;
    const backupPromise = fetch(base + '/api/backup/full', { headers: { cookie: admin } }).then(r => { backupFinished = true; return r; });
    await new Promise(r => setTimeout(r, 250));
    assert.equal(backupFinished, false, 'backup must wait for the ongoing image upload');
    assert.equal((await fetch(base + '/api/settings')).status, 503, 'maintenance rejects new requests while draining');
    req.end(Buffer.concat([image.subarray(Math.floor(image.length / 2)), suffix]));
    const uploaded = await uploadDone;
    assert.equal(uploaded.status, 201, uploaded.body + output);
    const firstImage = JSON.parse(uploaded.body).images[0];
    const response = await backupPromise;
    assert.equal(response.status, 200, output);
    const snapshot = Buffer.from(await response.arrayBuffer());
    const archive = unzipSync(snapshot);
    const manifest = JSON.parse(strFromU8(archive['backup-manifest.json']));
    assert.equal(manifest.format, 'ris-full-backup'); assert.equal(manifest.format_version, 1);
    assert.equal(manifest.file_count, Object.keys(archive).length - 1);
    assert.ok(Number.isInteger(manifest.schema_version)); assert.ok(Number.isFinite(Date.parse(manifest.created_at)));
    for (const entry of manifest.files) {
      assert.equal(entry.size, archive[entry.path].length);
      assert.equal(entry.sha256, crypto.createHash('sha256').update(archive[entry.path]).digest('hex'));
    }
    const firstFolder = `patient_${originalStudy.patient_id}_study_${originalStudy.id}`;
    const originalKey = `uploads/${firstFolder}/${firstImage.original_path}`;
    const displayKey = `uploads/${firstFolder}/${firstImage.display_path}`;
    assert.deepEqual(Buffer.from(archive[originalKey]), image);
    assert.equal((await sharp(archive[displayKey]).metadata()).format, 'webp');
    assert.deepEqual(Buffer.from(archive[`public${beforeBrand.logo_path}`]), brand1);

    const newer = await createStudy('Newer patient');
    const data = new FormData(); data.set('images', new Blob([image], { type: 'image/png' }), 'newer.png');
    const newUpload = await fetch(base + `/api/studies/${newer.id}/images`, { method: 'POST', headers: { cookie: admin }, body: data });
    assert.equal(newUpload.status, 201); const newerImage = (await newUpload.json()).images[0];
    const newBrand = await setBrand(brand2, 'After');
    // A changed file in an existing study must also be reverted, not merely removed for new studies.
    fs.writeFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.original_path), Buffer.from('modified'));
    const newerFolder = path.join(env.RIS_UPLOADS_DIR, `patient_${newer.patient_id}_study_${newer.id}`);
    assert.ok(fs.existsSync(newerFolder));
    async function restoreArchive(bytes, expected) {
      const body = new FormData(); body.set('backup', new Blob([bytes], { type: 'application/zip' }), 'backup.zip');
      const r = await fetch(base + '/api/restore/full', { method: 'POST', headers: { cookie: admin }, body });
      const text = await r.text(); assert.equal(r.status, expected, `${text}\n${output}`);
      if (expected === 200) {
        assert.notEqual((await fetch(base + '/api/users', { headers: { cookie: admin } })).status, 200);
        admin = (await json('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
      }
      return JSON.parse(text);
    }
    // Corruption, extra paths and traversal are rejected before any live files change.
    const damaged = { ...archive, [originalKey]: strToU8('tampered') };
    await restoreArchive(zipSync(damaged), 400);
    await restoreArchive(zipSync({ ...archive, '../escape': strToU8('evil') }), 400);
    await restoreArchive(zipSync({ ...archive, 'uploads/extra.txt': strToU8('unlisted') }), 400);
    assert.equal((await json(`/api/studies/${newer.id}`, { cookie: admin })).data.id, newer.id);
    assert.equal(fs.readFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.original_path), 'utf8'), 'modified');
    assert.equal(fs.existsSync(`${env.RIS_DB_PATH}.pre-restore-full.zip`), false);
    // This archive passes checksums and SQLite quick_check, but cannot be migrated.
    // A failure after swapping must put all three live targets back.
    const sqlite3 = require('sqlite3');
    const badFile = path.join(temp, 'bad.sqlite');
    const badDb = new sqlite3.Database(badFile);
    await new Promise((resolve, reject) => badDb.run('CREATE TABLE users (id INTEGER PRIMARY KEY)', err => err ? reject(err) : resolve()));
    await new Promise((resolve, reject) => badDb.close(err => err ? reject(err) : resolve()));
    const badBytes = fs.readFileSync(badFile);
    const badManifest = JSON.parse(JSON.stringify(manifest));
    const dbEntry = badManifest.files.find(f => f.path === 'radiology.db');
    badManifest.total_bytes += badBytes.length - dbEntry.size;
    dbEntry.size = badBytes.length; dbEntry.sha256 = crypto.createHash('sha256').update(badBytes).digest('hex');
    const incompatible = { ...archive, 'radiology.db': badBytes, 'backup-manifest.json': strToU8(JSON.stringify(badManifest)) };
    await restoreArchive(zipSync(incompatible), 400);
    assert.equal((await json(`/api/studies/${newer.id}`, { cookie: admin })).data.id, newer.id);
    assert.equal(fs.readFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.original_path), 'utf8'), 'modified');
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(newBrand.logo_path))), brand2);
    assert.equal(fs.existsSync(path.join(temp, '.ris-full-restore-journal.json')), false);
    assert.ok(fs.existsSync(`${env.RIS_DB_PATH}.pre-restore-full.zip`));

    const events = await fetch(base + '/api/events', { headers: { cookie: admin }, signal: AbortSignal.timeout(10000) });
    assert.equal(events.status, 200);
    const eventText = events.text();
    const restored = await restoreArchive(snapshot, 200);
    assert.match(await eventText, /event: system:restored/);
    assert.equal(restored.safety_backup, 'db.sqlite.pre-restore-full.zip');
    const safety = fs.readFileSync(`${env.RIS_DB_PATH}.pre-restore-full.zip`);
    const safetyArchive = unzipSync(safety);
    assert.equal(Buffer.from(safetyArchive[originalKey]).toString(), 'modified');
    assert.deepEqual(Buffer.from(safetyArchive[`public${newBrand.logo_path}`]), brand2);
    assert.ok(safetyArchive[`uploads/patient_${newer.patient_id}_study_${newer.id}/${newerImage.original_path}`]);
    await json(`/api/studies/${newer.id}`, { cookie: admin, expected: 404 });
    assert.equal(fs.existsSync(newerFolder), false);
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.original_path)), image);
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_UPLOADS_DIR, firstFolder, firstImage.display_path)), Buffer.from(archive[displayKey]));
    const currentBrand = (await json('/api/settings')).data;
    assert.equal(currentBrand.center_name_en, 'Before'); assert.equal(currentBrand.logo_path, beforeBrand.logo_path);
    assert.deepEqual(Buffer.from(await (await fetch(base + currentBrand.logo_path)).arrayBuffer()), brand1);
    assert.equal(fs.existsSync(path.join(env.RIS_BRANDING_DIR, path.basename(newBrand.logo_path))), false);
    assert.equal((await fetch(base + newBrand.logo_path)).status, 404);
    const reused = await createStudy('Reused ID patient');
    assert.equal(reused.id, newer.id); assert.equal(reused.patient_id, newer.patient_id);
    assert.equal((await json(`/api/studies/${reused.id}/images`, { cookie: admin })).data.image_count, 0);
    // The safety archive itself is a valid full backup and restores the pre-restore state.
    await restoreArchive(safety, 200);
    assert.equal((await json(`/api/studies/${newer.id}`, { cookie: admin })).data.full_name, 'Newer patient');
    assert.equal((await json(`/api/studies/${newer.id}/images`, { cookie: admin })).data.image_count, 1);
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(newBrand.logo_path))), brand2);
    assert.equal(fs.existsSync(path.join(temp, '.ris-full-restore-journal.json')), false);
    assert.equal(fs.readdirSync(temp).some(name => /^\.ris-(restore|previous)-/.test(name)), false);
  } finally {
    child.kill(); await closed;
    // Same Windows lock-release lag as the images test above.
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('restore fsync helpers keep Unix durability and tolerate the Windows limitation', () => {
  const restore = require('../full-restore');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-fsync-helpers-'));
  try {
    const file = path.join(temp, 'staged');
    fs.writeFileSync(file, 'x');
    // Existing files and directories sync without throwing.
    restore.syncFile(file);
    restore.syncDir(temp);
    // On Unix a sync failure must propagate (never weaken durability); the
    // Windows-only tolerance is the catch that ignores EPERM on win32 alone.
    assert.throws(() => restore.syncFile(path.join(temp, 'missing')), /ENOENT/);
    assert.throws(() => restore.syncDir(path.join(temp, 'missing')), /ENOENT/);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('full restore journal recovers interrupted swaps and preserves committed swaps', async () => {
  const restore = require('../full-restore');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-restore-journal-'));
  try {
    const targets = [path.join(temp, 'db'), path.join(temp, 'uploads'), path.join(temp, 'branding')];
    fs.writeFileSync(targets[0], 'old-db'); fs.mkdirSync(targets[1]); fs.mkdirSync(targets[2]);
    fs.writeFileSync(path.join(targets[1], 'old'), 'old-image'); fs.writeFileSync(path.join(targets[2], 'old'), 'old-logo');
    const extracted = path.join(temp, 'extract');
    fs.mkdirSync(path.join(extracted, 'uploads'), { recursive: true });
    fs.mkdirSync(path.join(extracted, 'public/uploads/branding'), { recursive: true });
    fs.writeFileSync(path.join(extracted, 'radiology.db'), 'new-db');
    fs.writeFileSync(path.join(extracted, 'uploads', 'new'), 'new-image');
    fs.writeFileSync(path.join(extracted, 'public/uploads/branding', 'new'), 'new-logo');
    let plan = await restore.prepare(extracted, targets);
    // Simulate interruption after only one original directory has been renamed.
    fs.writeFileSync(plan.journal, JSON.stringify({ version: 1, id: plan.id, state: 'swapping' }));
    fs.renameSync(plan.items[0].live, plan.items[0].old);
    restore.recover(targets);
    assert.equal(fs.readFileSync(targets[0], 'utf8'), 'old-db');
    assert.equal(fs.readFileSync(path.join(targets[1], 'old'), 'utf8'), 'old-image');
    assert.equal(fs.existsSync(plan.journal), false);
    plan = await restore.prepare(extracted, targets);
    restore.begin(plan); restore.recover(targets);
    assert.equal(fs.readFileSync(targets[0], 'utf8'), 'old-db');
    assert.equal(fs.readFileSync(path.join(targets[2], 'old'), 'utf8'), 'old-logo');
    plan = await restore.prepare(extracted, targets);
    restore.begin(plan); restore.commit(plan); restore.recover(targets);
    assert.equal(fs.readFileSync(targets[0], 'utf8'), 'new-db');
    assert.equal(fs.readFileSync(path.join(targets[1], 'new'), 'utf8'), 'new-image');
    assert.equal(fs.existsSync(plan.items[0].old), false);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
