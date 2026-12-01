const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { unzipSync, strFromU8 } = require('fflate');
const { startTestServer } = require('./helpers/server');
const nativeFetch = globalThis.fetch;

async function rawLogin(base, username, password, extraHeaders = {}) {
  const response = await nativeFetch(base + '/api/login', { method: 'POST',
    headers: { origin: base, 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ username, password }) });
  const data = await response.json();
  return { response, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

test('cookie mutations require a session-specific token and exact origin, never forwarded host', { timeout: 60000 }, async t => {
  const { base, call } = await startTestServer(t);
  const admin = await rawLogin(base, 'admin', 'testadmin', { 'x-forwarded-proto': 'https' });
  assert.equal(admin.response.status, 200);
  assert.doesNotMatch(admin.response.headers.get('set-cookie'), /(?:^|; )Secure(?:;|$)/);
  assert.match(admin.response.headers.get('set-cookie'), /SameSite=Lax/);
  assert.match(admin.response.headers.get('cache-control'), /no-store/);
  assert.match(admin.data.csrf_token, /^[0-9a-f]{64}$/);
  const me = await nativeFetch(base + '/api/me', { headers: { cookie: admin.cookie } });
  assert.equal((await me.json()).csrf_token, admin.data.csrf_token);
  assert.match(me.headers.get('cache-control'), /no-store/);
  const body = JSON.stringify({ title: 'protected', amount: 1, category: 'نثريات أخرى' });
  const post = (headers, method = 'POST', url = '/api/expenses') => nativeFetch(base + url, {
    method, headers: { cookie: admin.cookie, 'content-type': 'application/json', ...headers }, body
  });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await post({}, method);
    assert.equal(response.status, 403, `missing origin on ${method}`);
    assert.equal((await response.json()).code, 'CSRF_ORIGIN');
    const noToken = await post({ origin: base }, method);
    assert.equal(noToken.status, 403, `missing token on ${method}`);
    assert.equal((await noToken.json()).code, 'CSRF_TOKEN');
  }
  const malformed = await nativeFetch(base + '/api/expenses', { method: 'POST',
    headers: { cookie: admin.cookie, 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(malformed.status, 403);
  const token = admin.data.csrf_token;
  for (const headers of [
    { origin: 'https://attacker.example', 'x-forwarded-host': 'attacker.example', 'x-csrf-token': token },
    { origin: 'null', 'x-csrf-token': token },
    { origin: base + '/path', 'x-csrf-token': token },
    { origin: base.replace('http:', 'https:'), 'x-csrf-token': token },
    { referer: 'https://attacker.example/path', 'x-csrf-token': token },
    { origin: base, referer: 'https://attacker.example/path', 'x-csrf-token': token },
    { origin: base, 'x-csrf-token': '0'.repeat(64) },
    { origin: base, 'x-csrf-token': token.slice(1) }
  ]) assert.equal((await post(headers)).status, 403, JSON.stringify(headers));
  assert.equal((await call('/api/expenses', { cookie: admin.cookie })).data.length, 0);
  assert.equal((await post({ referer: base + '/admin.html', 'x-csrf-token': token })).status, 201);
  assert.equal((await post({ origin: base, 'x-forwarded-host': 'attacker.example', 'x-csrf-token': token })).status, 201);

  const loginNoProof = await nativeFetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'testadmin' }) });
  assert.equal(loginNoProof.status, 403);
  const loginNoHeader = await nativeFetch(base + '/api/login', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'testadmin' }) });
  assert.equal(loginNoHeader.status, 403);
  const other = await rawLogin(base, 'admin', 'testadmin');
  assert.equal(other.response.status, 200); assert.notEqual(other.data.csrf_token, token);
  assert.equal((await nativeFetch(base + '/api/expenses', { method: 'POST', headers: { cookie: other.cookie, origin: base,
    'x-csrf-token': token, 'content-type': 'application/json' }, body })).status, 403);
  const logout = await nativeFetch(base + '/api/logout', { method: 'POST', headers: { cookie: admin.cookie, origin: base, 'x-csrf-token': token } });
  assert.equal(logout.status, 200);
  assert.equal((await post({ origin: base, 'x-csrf-token': token })).status, 401);
});

test('untrusted forwarded addresses cannot bypass login or manager PIN limits', { timeout: 60000 }, async t => {
  const { base, call, login } = await startTestServer(t);
  const admin = await login('admin', 'testadmin');
  await call('/api/users', { cookie: admin, method: 'POST', expected: 201,
    body: { username: 'reception', full_name: 'Reception', role: 'reception', password: 'testpass' } });
  await call('/api/admin/manager-pin', { cookie: admin, method: 'PUT', body: { manager_pin: '8391' } });
  const reception = await login('reception');
  const recMe = await nativeFetch(base + '/api/me', { headers: { cookie: reception } });
  const token = (await recMe.json()).csrf_token;
  const study = (await call('/api/studies', { cookie: reception, method: 'POST', expected: 201,
    body: { full_name: 'Rate limit', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
  const attempts = Array.from({ length: 13 }, (_, index) => index + 1);
  const logins = await Promise.all(attempts.map(i => rawLogin(base, 'admin', 'wrong-password', { 'x-forwarded-for': `192.0.2.${i}` })));
  assert.equal(logins.filter(result => result.response.status === 401).length, 12);
  assert.equal(logins.filter(result => result.response.status === 429).length, 1);
  const pins = await Promise.all(attempts.map(i => nativeFetch(base + `/api/studies/${study.id}/edit-details`, { method: 'PUT',
    headers: { cookie: reception, origin: base, 'x-csrf-token': token, 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${i}` },
    body: JSON.stringify({ manager_pin: '0000', reason: 'wrong', study_name: 'x' }) })));
  assert.equal(pins.filter(result => result.status === 403).length, 12);
  assert.equal(pins.filter(result => result.status === 429).length, 1);
  const stillBlocked = await rawLogin(base, 'admin', 'testadmin', { 'x-forwarded-for': '203.0.113.77' });
  assert.equal(stillBlocked.response.status, 429);
  const goodPin = await nativeFetch(base + `/api/studies/${study.id}/edit-details`, { method: 'PUT',
    headers: { cookie: reception, origin: base, 'x-csrf-token': token, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77' },
    body: JSON.stringify({ manager_pin: '8391', reason: 'valid', study_name: 'x' }) });
  assert.equal(goodPin.status, 429);
});

test('explicit trusted proxy and public origin are honored without trusting forwarded host', { timeout: 60000 }, async t => {
  const { base } = await startTestServer(t, { RIS_TRUST_PROXY: 'loopback', RIS_PUBLIC_ORIGIN: 'https://ris.example.test' });
  const origin = 'https://ris.example.test';
  const proxied = await rawLogin(base, 'admin', 'testadmin', { origin, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'attacker.example' });
  assert.equal(proxied.response.status, 200);
  assert.match(proxied.response.headers.get('set-cookie'), /Secure/);
  const headers = { cookie: proxied.cookie, origin: 'https://attacker.example', 'x-forwarded-host': 'attacker.example',
    'x-forwarded-proto': 'https', 'x-csrf-token': proxied.data.csrf_token, 'content-type': 'application/json' };
  const options = { method: 'POST', headers, body: JSON.stringify({ title: 'proxy', amount: 1, category: 'نثريات أخرى' }) };
  assert.equal((await nativeFetch(base + '/api/expenses', options)).status, 403);
  headers.origin = origin;
  assert.equal((await nativeFetch(base + '/api/expenses', options)).status, 201);
});

function assertSafeFragment(html) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`);
  try {
    const allowed = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'SUB', 'SUP', 'H1', 'H2', 'H3', 'H4',
      'P', 'BR', 'UL', 'OL', 'LI', 'DIV', 'SPAN', 'FONT', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'COLGROUP', 'COL']);
    for (const element of dom.window.document.body.querySelectorAll('*')) {
      assert.ok(allowed.has(element.tagName), `${element.tagName}: ${html}`);
      for (const attr of element.attributes) {
        assert.ok(['style', 'align', 'dir', 'face', 'size', 'color', 'colspan', 'rowspan'].includes(attr.name), `${attr.name}: ${html}`);
        assert.doesNotMatch(attr.value, /(?:javascript:|url\s*\(|expression\s*\(|alert\s*\()/i);
      }
    }
  } finally { dom.window.close(); }
}

test('parser sanitizes malformed reports and templates, including old data in standalone exports', { timeout: 60000 }, async t => {
  const { base, login, call, run, all } = await startTestServer(t);
  const admin = await login('admin', 'testadmin');
  const study = (await call('/api/studies', { cookie: admin, method: 'POST', expected: 201,
    body: { full_name: 'HTML test', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } })).data;
  const payloads = [
    '<p>Finding <b>normal</b><script/x>alert(1)</script><img src=x onerror=alert(1)></p>',
    '<p dir="rtl" align="center" style="color:red;text-align:center;background-image:url(javascript:alert(1));font-size:16px">نتيجة سليمة</p>',
    '<svg><a><animate onbegin=alert(1) attributeName=href values=javascript:alert(1) /></a></svg><math><mtext><img src=x onerror=alert(1)></mtext></math><p>Safe</p>',
    '<math><mtext><table><mglyph><style><!--</style><img title="--><img src=x onerror=alert(1)>"></math><p>After</p>',
    '<p title="</p><img src=x onerror=alert(1)>" onclick="alert(1)">Visible &lt;script&gt;</p><iframe srcdoc="<script>alert(1)</script>"></iframe>',
    '<div style="color:expression(alert(1));font-family:Arial;direction:rtl" onmouseover=alert(1)>Test</div><a href="javascript:alert(1)">Link</a>',
    '<table><tbody><tr><td colspan="2" onclick="alert(1)"><strong>Finding</strong></td></tr></tbody></table>'
  ];
  for (const payload of payloads) {
    const result = (await call(`/api/studies/${study.id}/report`, { cookie: admin, method: 'PUT',
      body: { status: 'in_progress', report_text: payload } })).data;
    assertSafeFragment(result.report_text);
    assert.equal((await all('SELECT report_text FROM studies WHERE id=?', [study.id]))[0].report_text, result.report_text);
    const fetched = (await call(`/api/studies/${study.id}`, { cookie: admin })).data;
    assert.equal(fetched.report_text, result.report_text);
  }
  const safe = (await call(`/api/studies/${study.id}/report`, { cookie: admin, method: 'PUT',
    body: { status: 'in_progress', report_text: payloads[1] } })).data.report_text;
  assert.match(safe, /نتيجة سليمة/); assert.match(safe, /text-align:\s*center/); assert.match(safe, /font-size:\s*16px/);
  const tpl = (await call('/api/templates', { cookie: admin, method: 'POST', expected: 201,
    body: { title: 'Safe template', modality: 'CT', template_body: payloads[0] } })).data;
  assertSafeFragment(tpl.template_body);
  const changed = (await call(`/api/templates/${tpl.id}`, { cookie: admin, method: 'PUT', body: { template_body: payloads[2] } })).data;
  assertSafeFragment(changed.template_body);
  await run('UPDATE report_templates SET template_body=? WHERE id=?', [payloads[0], tpl.id]);
  assertSafeFragment((await call(`/api/templates/${tpl.id}`, { cookie: admin })).data.template_body);
  assertSafeFragment((await call('/api/templates', { cookie: admin })).data.find(row => row.id === tpl.id).template_body);
  // Legacy or restored rows may predate the sanitizer: export must sanitize again.
  for (const payload of payloads) {
    await run('UPDATE studies SET report_text=? WHERE id=?', [payload, study.id]);
    assertSafeFragment((await call(`/api/studies/${study.id}`, { cookie: admin })).data.report_text);
    const patient = (await call(`/api/patients/${study.patient_id}`, { cookie: admin })).data;
    assertSafeFragment(patient.studies.find(row => row.id === study.id).report_text);
    const zipResponse = await nativeFetch(base + `/api/studies/${study.id}/download-zip`, { headers: { cookie: admin } });
    assert.equal(zipResponse.status, 200);
    const zip = unzipSync(new Uint8Array(await zipResponse.arrayBuffer()));
    const htmlName = Object.keys(zip).find(name => name.endsWith('.html'));
    assert.ok(htmlName);
    const html = strFromU8(zip[htmlName]);
    const dom = new JSDOM(html);
    try {
      const doc = dom.window.document;
      assert.equal(doc.querySelectorAll('script,svg,math,iframe,img,object,embed').length, 0, payload);
      for (const element of doc.querySelectorAll('*')) for (const attr of element.attributes) {
        assert.doesNotMatch(attr.name, /^on/i, payload);
        assert.doesNotMatch(attr.value, /(?:javascript:|expression\s*\(|url\s*\()/i, payload);
      }
    } finally { dom.window.close(); }
  }
});

test('browser helpers send CSRF proof for JSON, binary PDFs and progress uploads', { timeout: 60000 }, async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const sharp = require('sharp');
  const { base } = await startTestServer(t);
  const first = await rawLogin(base, 'admin', 'testadmin');
  let cookie = first.cookie;
  const dom = new JSDOM('<!doctype html><body></body>', { url: base + '/admin.html', runScripts: 'outside-only' });
  const win = dom.window, requests = [];
  dom.cookieJar.setCookieSync(first.response.headers.get('set-cookie'), base);
  win.fetch = async (target, options = {}) => {
    const url = new URL(target, base);
    const headers = new Headers(options.headers || {});
    requests.push({ url: url.href, method: options.method || 'GET', headers });
    if (url.origin !== base) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    headers.set('cookie', cookie);
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes((options.method || 'GET').toUpperCase())) headers.set('origin', base);
    return nativeFetch(url, { ...options, headers });
  };
  try {
    win.eval(fs.readFileSync(path.join(__dirname, '../public/common.js'), 'utf8'));
    const expense = await win.RIS.apiFetch('/api/expenses', { method: 'POST', body: { title: 'Browser', amount: 1, category: 'نثريات أخرى' } });
    assert.ok(expense.id);
    assert.equal(requests.find(r => r.method === 'POST').headers.get('x-csrf-token'), first.data.csrf_token);
    const study = await win.RIS.apiFetch('/api/studies', { method: 'POST',
      body: { full_name: 'Browser upload', modality: 'CT', study_name: 'CT', price: 0, paid_amount: 0 } });
    const image = await sharp({ create: { width: 5, height: 5, channels: 3, background: '#00aabb' } }).png().toBuffer();
    const files = [new win.File([image], 'scan.png', { type: 'image/png' })];
    const upload = await win.RIS.uploadStudyImagesWithProgress(study.id, files, () => {});
    assert.equal(upload.images.length, 1);
    // Use Node's Blob in this fetch shim while exercising the production helper.
    const pdf = new Blob(['%PDF-1.4\nexample'], { type: 'application/pdf' });
    win.Blob = Blob;
    const compiled = await win.RIS.saveCompiledPdf(study.id, pdf, 'test.pdf');
    assert.ok(compiled);
    assert.equal(requests.find(r => r.url.includes('/save-compiled')).headers.get('x-csrf-token'), first.data.csrf_token);
    await win.RIS.apiFetch('https://external.example.test/path', { method: 'POST' });
    assert.equal(requests.find(r => r.url.startsWith('https://external.example.test')).headers.has('x-csrf-token'), false);
    // Another tab replaced the cookie: only a guard-rejected request is retried.
    const second = await rawLogin(base, 'admin', 'testadmin');
    cookie = second.cookie;
    await win.RIS.apiFetch('/api/expenses', { method: 'POST', body: { title: 'New session', amount: 1, category: 'نثريات أخرى' } });
    const expenseRequests = requests.filter(r => r.url.endsWith('/api/expenses') && r.method === 'POST');
    assert.equal(expenseRequests.length, 3);
    assert.equal(expenseRequests[1].headers.get('x-csrf-token'), first.data.csrf_token);
    assert.equal(expenseRequests[2].headers.get('x-csrf-token'), second.data.csrf_token);
  } finally { dom.window.close(); }
});
