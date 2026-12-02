// Unit tests for the modules split out of server.js (lib/ and routes/). They run
// without a server or database, so failures point at one module directly.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const worklist = require('../lib/worklist-format');
const { sanitizeHtml, escapeHtmlServer, cleanText } = require('../lib/sanitize');
const validation = require('../lib/validation');
const { securityHeaders, parseFrameAncestors } = require('../lib/security-headers');
const { createEventBus } = require('../lib/realtime');
const registerWorklistRoutes = require('../routes/worklist');

function withTimeZone(tz, fn) {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; }
}

test('worklist-format escapes HL7/DICOM text, reads SQLite UTC times and keeps a stable UID', () => {
  assert.equal(worklist.hl7Escape('a|b^c~d\\e&f\r\nPID|evil'), 'a\\F\\b\\S\\c\\R\\d\\E\\e\\T\\f PID\\F\\evil');
  assert.equal(worklist.hl7Escape(null), '');
  assert.equal(worklist.dicomText('Doe^John\nX'), 'Doe John X');
  assert.equal(worklist.parseSqliteUtc('2026-12-02 08:30:00').toISOString(), '2026-12-02T08:30:00.000Z');
  assert.equal(worklist.parseSqliteUtc('2026-12-02T08:30:00+02:00').toISOString(), '2026-12-02T06:30:00.000Z');
  assert.equal(worklist.parseSqliteUtc('not a date'), null);
  assert.equal(worklist.parseSqliteUtc(''), null);

  const uid = worklist.studyInstanceUidFor({ id: 5, accession_number: 'ACC-5' });
  assert.match(uid, /^2\.25\.\d{10,39}$/);
  assert.ok(uid.length <= 64, 'DICOM UI values are at most 64 characters');
  assert.equal(worklist.studyInstanceUidFor({ id: 5, accession_number: 'ACC-5' }), uid);
  assert.notEqual(worklist.studyInstanceUidFor({ id: 6, accession_number: 'ACC-5' }), uid);

  withTimeZone('Etc/GMT-3', () => { // UTC+3
    const item = worklist.buildDicomAndHl7Item({ id: 9, accession_number: 'A|9', patient_code: 'P-1', full_name: 'Ali^Hassan\r\nOBX|1',
      modality: 'MRI', gender: 'ذكر', age: 7, phone: '010', referring_doctor: 'Dr ~X', study_name: 'MRI Brain', status: 'waiting',
      created_at: '2026-12-02 21:15:05' });
    const segments = item.hl7_orm_o01.split('\r\n');
    assert.deepEqual(segments.map(line => line.slice(0, 3)), ['MSH', 'PID', 'PV1', 'ORC', 'OBR']);
    assert.equal(segments[0].split('|')[6], '20261203001505', 'MSH-7 is local time (UTC+3)');
    assert.equal(segments[1].split('|')[5], 'Ali\\S\\Hassan OBX\\F\\1');
    assert.equal(item.dicom_mwl['00100010'].Value[0].Alphabetic, 'Ali Hassan OBX|1');
    assert.equal(item.dicom_mwl['00080060'].Value[0], 'MR');
    assert.equal(item.dicom_mwl['00101010'].Value[0], '007Y');
    assert.equal(item.dicom_mwl['00100040'].Value[0], 'M');
    assert.equal(item.dicom_mwl['00400100'].Value[0]['00400002'].Value[0], '20261203');
    assert.equal(item.dicom_mwl['00400100'].Value[0]['00400020'].Value[0], 'SCHEDULED');
  });
});

test('sanitize keeps report formatting and strips anything executable or external', () => {
  const dirty = '<p style="color:red;background-image:url(x)" onclick="x()">Hi<script>alert(1)</script></p>'
    + '<img src=x onerror=alert(1)><a href="javascript:x">link</a><svg><circle/></svg>'
    + '<table><tr><td colspan="2" rowspan="abc">c</td></tr></table><font color="javascript:x" size="3">f</font>';
  const clean = sanitizeHtml(dirty);
  assert.doesNotMatch(clean, /script|onerror|onclick|<img|<a |javascript|<svg|url\(/i);
  assert.match(clean, /<p style="color:red">Hi<\/p>/);
  assert.match(clean, /<td colspan="2">c<\/td>/);
  assert.match(clean, /<font size="3">f<\/font>/);
  assert.equal(sanitizeHtml(42), '');
  assert.equal(escapeHtmlServer(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  assert.equal(escapeHtmlServer(null), '');
  assert.equal(cleanText('  padded  '), 'padded');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(cleanText(undefined), '');
});

test('validation parses ids, amounts and calendar dates strictly', () => {
  const { parsePositiveId, parseNonNegativeNumber, isValidDateString, getTodayDateString, getMonthPrefixString } = validation;
  assert.equal(parsePositiveId('01'), 1);
  assert.equal(parsePositiveId(7), 7);
  for (const bad of ['0', '-1', '1.5', 'abc', '', null, undefined, '1e400']) assert.equal(parsePositiveId(bad), null, String(bad));
  assert.equal(parseNonNegativeNumber('12.345'), 12.35);
  assert.equal(parseNonNegativeNumber(''), 0);
  assert.equal(parseNonNegativeNumber(undefined, 5), 5);
  assert.equal(parseNonNegativeNumber('-1'), null);
  assert.equal(parseNonNegativeNumber('Infinity'), null);
  assert.equal(isValidDateString('2028-02-29'), true);
  assert.equal(isValidDateString('2026-02-30'), false);
  assert.equal(isValidDateString('2026-2-3'), false);
  assert.match(getTodayDateString(), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(getMonthPrefixString(), getTodayDateString().slice(0, 7));
});

test('security headers default to same-origin framing and reject unsafe CSP lists', () => {
  const run = options => {
    const headers = {}; let nextCalled = false;
    securityHeaders(options)({}, { setHeader: (name, value) => { headers[name] = value; } }, () => { nextCalled = true; });
    assert.ok(nextCalled);
    return headers;
  };
  assert.deepEqual(run({}), { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "frame-ancestors 'self'", 'X-Frame-Options': 'SAMEORIGIN' });
  assert.equal(run({ frameAncestors: "'none'" })['X-Frame-Options'], 'DENY');
  const custom = run({ frameAncestors: "'self' https://portal.example.com" });
  assert.equal(custom['Content-Security-Policy'], "frame-ancestors 'self' https://portal.example.com");
  assert.equal(custom['X-Frame-Options'], undefined, 'X-Frame-Options cannot express an allowlist');
  for (const bad of ["'self'; script-src *", "'self', https://x", 'https://x"']) assert.throws(() => parseFrameAncestors(bad), /RIS_FRAME_ANCESTORS/);
});

test('realtime bus broadcasts, ends streams per session/user and drops revoked sessions', async () => {
  const valid = new Set(['tok-a']);
  const fakeDb = { getDb: () => ({}), all: async (_sql, hashes) => hashes.filter(hash => valid.has(hash)).map(token_hash => ({ token_hash })) };
  const bus = createEventBus({ db: fakeDb, keepAliveMs: 60000 });
  try {
    const client = () => ({ frames: [], ended: false, write(frame) { if (this.broken) throw new Error('closed'); this.frames.push(frame); }, end() { this.ended = true; } });
    const a = client(), b = client(), c = client(), broken = { ...client(), broken: true };
    bus.sseClients.set(a, { tokenHash: 'tok-a', userId: 1 });
    bus.sseClients.set(b, { tokenHash: 'tok-b', userId: 2 });
    bus.sseClients.set(c, { tokenHash: 'tok-c', userId: 2 });
    bus.sseClients.set(broken, { tokenHash: 'tok-a', userId: 1 });

    bus.broadcastEvent('study:updated', { id: 4 });
    assert.match(a.frames[0], /^event: study:updated\ndata: \{"id":4,"timestamp":\d+\}\n\n$/);
    assert.equal(bus.sseClients.has(broken), false, 'a failing stream is dropped');

    bus.closeEventStreams({ userId: 2, exceptTokenHash: 'tok-c' });
    assert.ok(b.ended && b.frames.at(-1).startsWith('event: session:ended'));
    assert.ok(!c.ended && bus.sseClients.has(c), 'the session that changed the password keeps its stream');

    await bus.revalidateEventStreams();
    assert.ok(c.ended, 'expired/revoked session (tok-c) is closed');
    assert.ok(!a.ended && bus.sseClients.has(a), 'valid session stays open');
    assert.equal(bus.sseClients.size, 1);
  } finally { bus.stop(); }
  assert.throws(() => createEventBus({}), /database module/);
});

test('worklist route serves HL7 and JSON and returns 404 for an unknown study', async () => {
  const routes = {};
  const app = { get: (path, guard, handler) => { routes[path] = { guard, handler }; } };
  const rows = [{ id: 3, accession_number: 'ACC-3', patient_code: 'P-3', full_name: 'Sara', modality: 'CT', status: 'waiting', created_at: '2026-12-02 10:00:00' }];
  const calls = [];
  const db = { all: async (sql, params = []) => { calls.push({ sql, params }); return params[0] === 99 ? [] : rows; } };
  registerWorklistRoutes(app, { db, requireRoles: (...roles) => ({ roles }), allowedStatuses: ['waiting', 'completed'] });
  const route = routes['/api/dicom/worklist-export'];
  assert.deepEqual(route.guard.roles, ['reception', 'admin']);

  const response = () => {
    const res = { statusCode: 200, headers: {}, body: undefined };
    res.status = code => { res.statusCode = code; return res; };
    res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
    res.send = body => { res.body = body; return res; };
    res.json = body => { res.body = body; return res; };
    return res;
  };
  let res = response();
  await route.handler({ query: { format: 'hl7', download: '1' } }, res);
  assert.match(res.body, /^MSH\|/);
  assert.match(res.headers['content-disposition'], /^attachment; filename="worklist-\d{4}-\d{2}-\d{2}\.hl7"$/);
  assert.match(calls.at(-1).sql, /status IN \('waiting', 'in_progress'\)/);

  res = response();
  await route.handler({ query: { status: 'completed' } }, res);
  assert.equal(res.body.station_count, 1);
  assert.equal(res.body.worklist[0].accession_number, 'ACC-3');
  assert.deepEqual(calls.at(-1).params, ['completed']);

  res = response();
  await route.handler({ query: { study_id: '99' } }, res);
  assert.equal(res.statusCode, 404);
});
