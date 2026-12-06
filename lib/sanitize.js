'use strict';
// Report/template HTML sanitization and plain-text helpers shared by the API.
const sanitize = require('sanitize-html');

const ALLOWED_HTML_TAGS = new Set([
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'sub', 'sup',
  'h1', 'h2', 'h3', 'h4', 'p', 'br', 'ul', 'ol', 'li', 'div', 'span', 'font',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'colgroup', 'col'
]);

// sanitize-html uses an HTML parser and parses CSS declarations before applying
// anchored allowlists. Never admit URLs, event handlers, SVG/MathML or scripts.
const SAFE_CSS_COLOR_RE = /^(?:#[0-9a-f]{3,8}|transparent|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|[a-z]{3,20})$/i;
const reportSanitizerOptions = {
  allowedTags: [...ALLOWED_HTML_TAGS],
  allowedAttributes: { '*': ['style', 'align', 'dir', 'data-single-page'], font: ['face', 'size', 'color'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] },
  allowedStyles: { '*': {
    'text-align': [/^(?:left|right|center|justify|start|end)$/i],
    'font-size': [/^\d+(?:\.\d+)?(?:px|pt|em|rem|%)$/i],
    'font-family': [/^[a-zA-Z0-9\s,'"-]{1,120}$/],
    'font-weight': [/^(?:normal|bold|[1-9]00)$/i],
    'font-style': [/^(?:normal|italic)$/i],
    'text-decoration': [/^(?:none|underline|line-through|underline\s+line-through|line-through\s+underline)$/i],
    color: [SAFE_CSS_COLOR_RE], 'background-color': [SAFE_CSS_COLOR_RE],
    'line-height': [/^(?:[0-3](?:\.\d{1,2})?|\d+(?:\.\d+)?(?:px|pt|%))$/i],
    direction: [/^(?:ltr|rtl)$/i],
    'border-collapse': [/^(?:collapse|separate)$/i],
    'vertical-align': [/^(?:top|middle|bottom|baseline)$/i]
  } },
  nonTextTags: ['script', 'style', 'textarea', 'option', 'svg', 'math', 'iframe', 'object', 'form', 'select', 'button', 'noscript', 'template'],
  transformTags: { '*': (tagName, attribs) => {
    if (attribs.align && !/^(?:left|right|center|justify)$/i.test(attribs.align)) delete attribs.align;
    if (attribs.dir && !/^(?:ltr|rtl)$/i.test(attribs.dir)) delete attribs.dir;
    if (attribs['data-single-page'] && attribs['data-single-page'] !== '1') delete attribs['data-single-page'];
    if (attribs.face && !/^[a-zA-Z0-9\s,'-]{1,80}$/.test(attribs.face)) delete attribs.face;
    if (attribs.size && !/^[1-7]$/.test(attribs.size)) delete attribs.size;
    if (attribs.color && !SAFE_CSS_COLOR_RE.test(attribs.color)) delete attribs.color;
    for (const attr of ['colspan', 'rowspan']) if (attribs[attr] && !/^[1-9]\d?$/.test(attribs[attr])) delete attribs[attr];
    return { tagName, attribs };
  } }
};
function sanitizeHtml(input) {
  return typeof input === 'string' ? sanitize(input, reportSanitizerOptions).trim() : '';
}

function escapeHtmlServer(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanText(val, maxLen = 300) {
  if (val === undefined || val === null) return '';
  return String(val).trim().slice(0, maxLen);
}

module.exports = { ALLOWED_HTML_TAGS, SAFE_CSS_COLOR_RE, reportSanitizerOptions, sanitizeHtml, escapeHtmlServer, cleanText };
