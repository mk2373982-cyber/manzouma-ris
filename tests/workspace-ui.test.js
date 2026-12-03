'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '../public');
const chrome = fs.readFileSync(path.join(root, 'workspace.js'), 'utf8');

function fixture(t, pathname = '/', { clarity = null, blockStorage = false } = {}) {
  const dom = new JSDOM(`<!doctype html><body class="ris-workspace ris-reception">
    <a class="workspace-skip-link" href="#workspaceMain">المحتوى</a>
    <header class="workspace-topbar"><nav class="workspace-nav"><a href="index.html">الاستقبال</a><a href="doctor.html">الطبيب</a></nav></header>
    <button data-clarity-toggle aria-pressed="false">وضوح أعلى</button><a href="#workspaceMain" data-workspace-focus="entry">تسجيل</a>
    <main id="workspaceMain" tabindex="-1"><input id="caseIdLookupInput"><input id="entry"><div contenteditable="true"><span id="clinical">نتيجة</span></div></main>
    <details class="workspace-account"><summary>الحساب</summary><button id="accountAction">خروج</button></details>
  </body>`, { url: 'http://localhost' + pathname, runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  if (clarity !== null) dom.window.localStorage.setItem('ris_ui_clarity', clarity);
  if (blockStorage) Object.defineProperty(dom.window, 'localStorage', { get() { throw new Error('Storage unavailable'); } });
  dom.window.eval(chrome);
  dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  return dom.window;
}
function press(win, target, key, extra = {}) {
  const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
  target.dispatchEvent(event);
  return event;
}

test('all workspaces share screen-only chrome and an accessible skip target without touching print pages', () => {
  for (const page of ['index', 'doctor', 'admin', 'login']) {
    const dom = new JSDOM(fs.readFileSync(path.join(root, page + '.html'), 'utf8'));
    try {
      const doc = dom.window.document;
      assert.equal(doc.querySelector('link[href="/workspace.css"]').media, 'screen');
      assert.ok(doc.querySelector('script[src="/workspace.js"][defer]'));
      const target = doc.querySelector(doc.querySelector('.workspace-skip-link').getAttribute('href'));
      assert.equal(target.tagName, 'MAIN');
      assert.equal(target.tabIndex, -1);
      assert.ok(doc.body.classList.contains('ris-workspace'));
      if (page !== 'login') assert.ok(doc.querySelector('.workspace-nav[aria-label]'));
    } finally { dom.window.close(); }
  }
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'approved-print.html'), 'utf8'), /workspace\.(css|js)/);
});

test('navigation announces the current page and slash search never steals clinical input or browser shortcuts', t => {
  const win = fixture(t), doc = win.document;
  assert.equal(doc.querySelector('a[href="index.html"]').getAttribute('aria-current'), 'page');
  assert.equal(press(win, doc.body, '/').defaultPrevented, true);
  assert.equal(doc.activeElement.id, 'caseIdLookupInput');
  const entry = doc.getElementById('entry'); entry.focus();
  assert.equal(press(win, entry, '/').defaultPrevented, false);
  assert.equal(doc.activeElement, entry);
  assert.equal(press(win, doc.getElementById('clinical'), '/').defaultPrevented, false);
  assert.equal(press(win, doc.body, '/', { ctrlKey: true }).defaultPrevented, false);
  assert.equal(press(win, doc.body, '/', { isComposing: true }).defaultPrevented, false);
  const dialog = doc.createElement('div'); dialog.setAttribute('role', 'dialog'); doc.body.append(dialog);
  assert.equal(press(win, doc.body, '/').defaultPrevented, false);
  dialog.hidden = true;
  assert.equal(press(win, doc.body, '/').defaultPrevented, true);
});

test('account disclosure closes on Escape/outside click and restores focus on keyboard dismissal', t => {
  const win = fixture(t), doc = win.document, account = doc.querySelector('details');
  account.open = true; doc.getElementById('accountAction').focus();
  press(win, doc.activeElement, 'Escape');
  assert.equal(account.open, false);
  assert.equal(doc.activeElement, account.querySelector('summary'));
  account.open = true; doc.getElementById('workspaceMain').click();
  assert.equal(account.open, false);
  doc.querySelector('.workspace-skip-link').click();
  assert.equal(doc.activeElement.id, 'workspaceMain');
});

test('offline notice is truthful about browser connectivity and clears without a fake server-sync claim', t => {
  const win = fixture(t), doc = win.document;
  const notice = doc.getElementById('workspaceNetworkNotice');
  assert.equal(notice.hidden, true);
  Object.defineProperty(win.navigator, 'onLine', { configurable: true, value: false });
  win.dispatchEvent(new win.Event('offline'));
  assert.equal(notice.hidden, false);
  assert.equal(notice.getAttribute('role'), 'status');
  assert.match(notice.textContent, /قد لا تُحفظ/);
  Object.defineProperty(win.navigator, 'onLine', { configurable: true, value: true });
  win.dispatchEvent(new win.Event('online'));
  assert.equal(notice.hidden, true);
});


test('clarity is opt-in, announces its state and persists only the accessibility preference', t => {
  const win = fixture(t), doc = win.document, toggle = doc.querySelector('[data-clarity-toggle]');
  assert.equal(doc.body.classList.contains('workspace-clarity'), false);
  toggle.click();
  assert.equal(doc.body.classList.contains('workspace-clarity'), true);
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(win.localStorage.getItem('ris_ui_clarity'), '1');
  assert.equal(win.localStorage.length, 1);
  toggle.click();
  assert.equal(doc.body.classList.contains('workspace-clarity'), false);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(win.localStorage.getItem('ris_ui_clarity'), '0');
  const restored = fixture(t, '/', { clarity: '1' });
  assert.equal(restored.document.body.classList.contains('workspace-clarity'), true);
  assert.equal(restored.document.querySelector('[data-clarity-toggle]').getAttribute('aria-pressed'), 'true');
});

test('blocked storage does not break clarity or new-registration keyboard focus', t => {
  const win = fixture(t, '/', { blockStorage: true }), doc = win.document;
  doc.querySelector('[data-clarity-toggle]').click();
  assert.equal(doc.body.classList.contains('workspace-clarity'), true);
  doc.querySelector('[data-workspace-focus]').click();
  assert.equal(doc.activeElement.id, 'entry');
  doc.getElementById('entry').disabled = true;
  doc.getElementById('caseIdLookupInput').focus();
  doc.querySelector('[data-workspace-focus]').click();
  assert.equal(doc.activeElement.id, 'caseIdLookupInput');
});
