// Run a page's scripts inside a JSDOM window in document order, the way the
// browser does: local files (common.js, print-engine.js, print-ui.js, ...) are
// read from public/, inline scripts are evaluated as-is. Third-party bundles
// under /vendor are skipped; tests stub what they need from them.
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

function pageScripts(html) {
  const scripts = [];
  for (const match of html.matchAll(SCRIPT_RE)) {
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(match[1])?.[1];
    if (!src) { scripts.push({ inline: true, code: match[2] }); continue; }
    if (/^(?:[a-z]+:)?\/\//i.test(src) || src.startsWith('/vendor/')) continue;
    const file = path.resolve(PUBLIC_DIR, src.replace(/^\//, ''));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new Error(`script outside public/: ${src}`);
    scripts.push({ src, code: fs.readFileSync(file, 'utf8') });
  }
  return scripts;
}

function runPageScripts(win, html, { only } = {}) {
  for (const script of pageScripts(html)) {
    if (only && !only(script)) continue;
    win.eval(script.code);
  }
}

module.exports = { pageScripts, runPageScripts };
