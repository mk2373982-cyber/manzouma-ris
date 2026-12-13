const fetch = require('./helpers/fetch');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runPageScripts } = require('./helpers/page');
const licensing = require('../lib/licensing');
const root = path.resolve(__dirname, '..');

test('admin contact QR settings, legacy verification retirement and full backup round trip', { timeout: 60000 }, async () => {
  const sharp = require('sharp');
  const qrcode = require('qrcode');
  const crypto = require('node:crypto');
  const sqlite3 = require('sqlite3');
  const { unzipSync } = require('fflate');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-social-qr-'));
  const port = 32000 + Math.floor(Math.random() * 20000);
  const testKeys = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const env = { ...process.env, PORT: String(port), RIS_LICENSE_ENFORCEMENT: 'true', RIS_DB_PATH: path.join(temp, 'db.sqlite'),
    RIS_UPLOADS_DIR: path.join(temp, 'uploads'), RIS_BRANDING_DIR: path.join(temp, 'branding'), DEFAULT_ADMIN_PASSWORD: 'testadmin', RIS_LICENSE_PUBLIC_KEY: testKeys.publicKey };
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
    async function call(url, { cookie, method = 'GET', body, expected = 200 } = {}) {
      const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const data = await res.json(); assert.equal(res.status, expected, `${method} ${url}: ${JSON.stringify(data)}\n${output}`);
      return { data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
    }
    let admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    const licenseStatus = (await call('/api/license/status', { cookie: admin })).data;
    const testLicense = licensing.signLicensePayload({
      hardware_id: licenseStatus.hardware_id, facility_name: 'QR Test Center', facility_mode: 'radiology',
      expires_at: 'lifetime', plan_type: 'lifetime'
    }, testKeys.privateKey);
    await call('/api/license/activate', { cookie: admin, method: 'POST', body: { license_key: testLicense } });
    for (const role of ['doctor', 'reception']) await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
      body: { username: role, full_name: role, role, password: 'testpass' } });
    const doctor = (await call('/api/login', { method: 'POST', body: { username: 'doctor', password: 'testpass' } })).cookie;
    const reception = (await call('/api/login', { method: 'POST', body: { username: 'reception', password: 'testpass' } })).cookie;
    const study = (await call('/api/studies', { cookie: admin, method: 'POST', expected: 201,
      body: { full_name: 'Private patient', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
    const initial = (await call('/api/settings')).data;
    assert.equal(initial.social_qr_mode, 'disabled'); assert.equal(initial.social_qr_path, '');
    const url = 'https://wa.me/201012345678?text=Hello';
    for (const cookie of [doctor, reception]) {
      await call('/api/admin/social-qr', { cookie, method: 'PUT', expected: 403, body: { mode: 'url', url, label: 'x' } });
      await call('/api/settings', { cookie, method: 'POST', expected: 403, body: { social_qr_mode: 'url', social_qr_url: url } });
      const form = new FormData(); form.set('mode', 'image'); form.set('label', 'x');
      form.set('qr_image', new Blob([Buffer.from('image')], { type: 'image/png' }), 'qr.png');
      const res = await fetch(base + '/api/admin/social-qr', { method: 'PUT', headers: { cookie }, body: form });
      assert.equal(res.status, 403);
    }
    assert.equal((await call('/api/settings')).data.social_qr_mode, 'disabled');
    for (const invalid of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:password@example.com/', 'https://test/contains space']) {
      await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', expected: 400, body: { mode: 'url', url: invalid, label: 'hello' } });
    }
    await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', expected: 400, body: { mode: 'url', url, label: 'x'.repeat(101) } });
    const generated = (await call('/api/admin/social-qr', { cookie: admin, method: 'PUT',
      body: { mode: 'url', url, label: 'تواصل عبر واتساب' } })).data;
    assert.equal(generated.social_qr_mode, 'url'); assert.equal(generated.social_qr_url, url);
    assert.equal(generated.social_qr_label, 'تواصل عبر واتساب');
    assert.match(generated.social_qr_path, /^\/uploads\/branding\/social-qr-[a-f0-9]{32}\.png$/);
    const generatedBytes = Buffer.from(await (await fetch(base + generated.social_qr_path)).arrayBuffer());
    assert.deepEqual(generatedBytes, await qrcode.toBuffer(url, { type: 'png', width: 512, margin: 4, errorCorrectionLevel: 'M' }));

    async function setImage(bytes, name = 'contact.png', type = 'image/png', expected = 200) {
      const form = new FormData(); form.set('mode', 'image'); form.set('label', 'صفحتنا على فيسبوك');
      form.set('qr_image', new Blob([bytes], { type }), name);
      const res = await fetch(base + '/api/admin/social-qr', { method: 'PUT', headers: { cookie: admin }, body: form });
      const data = await res.json(); assert.equal(res.status, expected, JSON.stringify(data) + output); return data;
    }
    const img = await sharp({ create: { width: 150, height: 150, channels: 3, background: '#224466' } }).png().toBuffer();
    await setImage(Buffer.from('invalid'), 'contact.png', 'image/png', 400);
    await setImage(img, 'contact.jpg', 'image/jpeg', 400);
    await setImage(img, 'contact.svg', 'image/svg+xml', 400);
    assert.equal((await call('/api/settings')).data.social_qr_path, generated.social_qr_path);
    for (const [name, type, bytes] of [
      ['contact.jpg', 'image/jpeg', await sharp(img).jpeg().toBuffer()],
      ['contact.webp', 'image/webp', await sharp(img).webp().toBuffer()]
    ]) {
      const saved = await setImage(bytes, name, type);
      assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(saved.social_qr_path))), bytes);
    }
    const uploaded = await setImage(img);
    assert.equal(uploaded.social_qr_mode, 'image'); assert.equal(uploaded.social_qr_url, '');
    assert.equal(uploaded.social_qr_label, 'صفحتنا على فيسبوك');
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(uploaded.social_qr_path))), img);
    await call('/api/settings', { cookie: admin, method: 'POST', body: { logo_path: uploaded.social_qr_path } });
    await call('/api/settings', { cookie: admin, method: 'POST', body: { remove_logo: true } });
    assert.deepEqual(fs.readFileSync(path.join(env.RIS_BRANDING_DIR, path.basename(uploaded.social_qr_path))), img);
    assert.equal(fs.existsSync(path.join(env.RIS_BRANDING_DIR, path.basename(generated.social_qr_path))), false);
    const relabel = (await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', body: { mode: 'image', label: 'اسم جديد' } })).data;
    assert.equal(relabel.social_qr_path, uploaded.social_qr_path);
    assert.equal(relabel.social_qr_label, 'اسم جديد');
    const backupRes = await fetch(base + '/api/backup/full', { headers: { cookie: admin } });
    assert.equal(backupRes.status, 200);
    const archive = Buffer.from(await backupRes.arrayBuffer());
    const zip = unzipSync(archive);
    assert.deepEqual(Buffer.from(zip[`public${uploaded.social_qr_path}`]), img);
    await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', body: { mode: 'url', url, label: 'Changed' } });
    assert.equal(fs.existsSync(path.join(env.RIS_BRANDING_DIR, path.basename(uploaded.social_qr_path))), false);
    const form = new FormData(); form.set('backup', new Blob([archive], { type: 'application/zip' }), 'full.zip');
    const restore = await fetch(base + '/api/restore/full', { method: 'POST', headers: { cookie: admin }, body: form });
    assert.equal(restore.status, 200, await restore.text());
    admin = (await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'testadmin' } })).cookie;
    const restored = (await call('/api/settings')).data;
    assert.equal(restored.social_qr_mode, 'image'); assert.equal(restored.social_qr_path, uploaded.social_qr_path);
    assert.equal(restored.social_qr_label, 'اسم جديد');
    assert.deepEqual(Buffer.from(await (await fetch(base + restored.social_qr_path)).arrayBuffer()), img);
    // Manufacture an old, genuinely valid HMAC and a completed record. Neither route may disclose or certify it.
    const secret = 'old-test-secret';
    const raw = new sqlite3.Database(env.RIS_DB_PATH);
    await new Promise((resolve, reject) => raw.run('INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)', ['report_verify_secret', secret], err => err ? reject(err) : resolve()));
    await new Promise((resolve, reject) => raw.run("UPDATE studies SET status='completed' WHERE id=?", [study.id], err => err ? reject(err) : resolve()));
    await new Promise(resolve => raw.close(resolve));
    const token = crypto.createHmac('sha256', secret).update(`report-verify:${study.accession_number}`).digest('base64url').slice(0, 22);
    const legacy = await fetch(base + `/verify/${study.accession_number}?t=${token}`);
    assert.equal(legacy.status, 410); assert.equal(legacy.headers.get('cache-control'), 'no-store');
    const message = await legacy.text();
    assert.doesNotMatch(message, /Private patient|معتمد|موثّق|verified|approved/i);
    assert.equal((await fetch(base + `/api/studies/${study.id}/verify-qr.png`, { headers: { cookie: admin } })).status, 410);
    const disabled = (await call('/api/admin/social-qr', { cookie: admin, method: 'PUT', body: { mode: 'url', url: '', label: 'x' } })).data;
    assert.equal(disabled.social_qr_mode, 'disabled'); assert.equal(disabled.social_qr_path, '');
    assert.equal(fs.existsSync(path.join(env.RIS_BRANDING_DIR, path.basename(uploaded.social_qr_path))), false);
    // Exercise the actual admin form and its independent save button.
    const { JSDOM } = require('jsdom');
    const markup = fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8');
    const page = new JSDOM(markup, { url: base + '/admin.html', runScripts: 'outside-only', pretendToBeVisual: true });
    try {
      const w = page.window, errors = [];
      w.addEventListener('error', e => errors.push(e.error || e.message));
      w.FormData = FormData;
      w.fetch = (target, options = {}) => fetch(new URL(target, base), { ...options, headers: { ...options.headers, cookie: admin } });
      w.EventSource = class { addEventListener() {} close() {} };
      runPageScripts(w, markup);
      await new Promise(r => setTimeout(r, 300));
      const mode = w.document.getElementById('socialQrMode');
      assert.equal(mode.value, 'disabled');
      mode.value = 'url'; mode.dispatchEvent(new w.Event('change', { bubbles: true }));
      assert.equal(w.document.getElementById('socialQrUrlRow').classList.contains('hidden'), false);
      w.document.getElementById('socialQrUrl').value = url;
      w.document.getElementById('socialQrLabel').value = 'إعداد من لوحة الإدارة';
      w.document.getElementById('socialQrForm').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      let saved;
      for (let i = 0; i < 100; i++) {
        saved = (await call('/api/settings')).data;
        if (saved.social_qr_label === 'إعداد من لوحة الإدارة') break;
        await new Promise(r => setTimeout(r, 30));
      }
      assert.equal(saved.social_qr_mode, 'url'); assert.equal(saved.social_qr_label, 'إعداد من لوحة الإدارة');
      assert.deepEqual(errors, []);
    } finally { page.window.close(); }
  } finally { child.kill(); await closed; fs.rmSync(temp, { recursive: true, force: true }); }
});

test('report templates use the configured contact QR without verification claims in every paper mode', () => {
  const { JSDOM } = require('jsdom');
  const settings = { social_qr_mode: 'url', social_qr_path: '/uploads/branding/social-qr.png',
    social_qr_label: 'تواصل & <معنا>', report_paper_size: 'A4', top_margin_mm: 10, bottom_margin_mm: 5 };
  const study = { id: 1, full_name: 'Patient', status: 'completed', report_text: '<p>Report</p>' };
  // Every page prints through the same shared print-ui.js (the admin copy used to lack the QR).
  for (const file of ['public/index.html', 'public/doctor.html', 'public/admin.html']) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
    try {
      const w = dom.window;
      w.fetch = async () => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) });
      const html = fs.readFileSync(path.join(root, file), 'utf8');
      // Load only the page's shared scripts (common.js → print-engine.js → print-ui.js), in page order.
      runPageScripts(w, html, { only: script => Boolean(script.src) });
      assert.match(html, /<script src="print-ui\.js"><\/script>/, file);
      for (const mode of ['default', 'custom', 'preprinted']) {
        const cfg = { ...settings, print_mode: mode === 'preprinted' ? 'preprinted_paper' : 'digital_letterhead',
          use_custom_letterhead: mode === 'custom' ? 1 : 0, letterhead_path: mode === 'custom' ? '/letterhead.png' : '' };
        const container = w.document.createElement('div'); container.innerHTML = w.RIS.buildA4ReportHtml(study, 'Doctor', cfg);
        assert.equal(container.querySelectorAll('.lh-footer-qr img').length, 1, `${file} ${mode}`);
        assert.equal(container.querySelector('.lh-footer-qr img').getAttribute('src'), settings.social_qr_path);
        assert.equal(container.querySelector('.lh-footer-qr-label').textContent, settings.social_qr_label);
        assert.equal(container.querySelector('.lh-footer-qr-label').querySelector('معنا'), null);
        assert.equal(container.querySelectorAll('.contact-qr-overlay').length, mode === 'default' ? 0 : 1);
        if (mode !== 'default') assert.match(container.querySelector('.alamal-a4-inner').style.padding, /27mm/);
        assert.doesNotMatch(container.textContent, /verification|verified|verify|التحقق|موثّق/i);
      }
      const disabled = w.RIS.buildA4ReportHtml(study, 'Doctor', { ...settings, social_qr_mode: 'disabled', social_qr_path: '' });
      assert.doesNotMatch(disabled, /lh-footer-qr|verify-qr|Verification QR/i);
    } finally { dom.window.close(); }
  }
});
