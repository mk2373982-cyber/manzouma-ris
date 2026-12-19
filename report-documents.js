// Safe Word import and server-owned report PDFs. Uploaded Office archives are
// bounded before parsing; LibreOffice only sees a newly generated, macro-free DOCX.
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { PassThrough } = require('node:stream');
const yauzl = require('yauzl');
const { WordImportError } = require('./lib/word-import-error');
const mammoth = require('mammoth');
const { Document, Header, Footer, Paragraph, TextRun, Table, TableRow, TableCell, Packer } = require('docx');
const PDFDocument = require('pdfkit');
const bidi = require('bidi-js')();
const LineBreaker = require('linebreak');
const { PDFDocument: PdfLib } = require('pdf-lib');
const { Parser, parseDocument } = require('htmlparser2');
const { createSofficeResolver } = require('./lib/soffice-locator');
const { genderToEnglish, studyNameToEnglish } = require('./public/clinical-terms');
const execFileAsync = promisify(execFile);
// Auto-discovered once per process: RIS_SOFFICE_PATH wins, then PATH and the
// default LibreOffice install locations (Windows installers never set PATH).
const resolveSoffice = createSofficeResolver();
const fontPath = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf');

function plainText(html) {
  let result = '';
  const parser = new Parser({
    onopentag(name) { if (name === 'br') result += '\n'; },
    ontext(text) { result += text; },
    onclosetag(name) { if (['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4'].includes(name)) result += '\n'; else if (['td', 'th'].includes(name)) result += '  '; }
  }, { decodeEntities: true });
  parser.end(html || '');
  return result.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

function details(study, settings) {
  return [settings.center_name_ar || settings.center_name_en || 'Radiology Center',
    settings.address || '', settings.phones || '',
    `Patient: ${study.full_name || ''}   Age: ${study.age ?? '-'}   Sex: ${genderToEnglish(study.gender) || '-'}`,
    `Date: ${(study.created_at || '').slice(0, 10)}   ID: ${study.patient_code || ''}   Accession: ${study.accession_number || ''}`,
    `Examination: ${studyNameToEnglish(study) || ''} (${study.modality || ''})`].filter(Boolean);
}

function parseStyleProp(styleAttr, propName) {
  if (!styleAttr || typeof styleAttr !== 'string') return '';
  const regex = new RegExp(`(?:^|;)\\s*${propName}\\s*:\\s*([^;]+)`, 'i');
  const match = regex.exec(styleAttr);
  return match ? match[1].trim() : '';
}

function parseCssFontSizePt(raw) {
  if (!raw) return null;
  const match = /^(\d+(?:\.\d+)?)\s*(pt|px)?$/i.exec(raw.trim());
  if (!match) return null;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = (match[2] || 'pt').toLowerCase();
  const pt = unit === 'px' ? val * 0.75 : val;
  return Math.max(5.5, Math.min(24, pt));
}

function parseCssLineHeight(raw, refFontPt = 11) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isFinite(val) && val > 0 ? Math.max(0.95, Math.min(3, val)) : null;
  }
  const unitMatch = /^(\d+(?:\.\d+)?)\s*(pt|px|%)/i.exec(trimmed);
  if (!unitMatch) return null;
  const val = Number(unitMatch[1]);
  const unit = unitMatch[2].toLowerCase();
  if (!Number.isFinite(val) || val <= 0) return null;
  const ratio = unit === '%' ? val / 100 : (unit === 'px' ? (val * 0.75) / refFontPt : val / refFontPt);
  return Math.max(0.95, Math.min(3, ratio));
}

function parseReportTypography(html, options = null) {
  const root = parseDocument(html || '');
  let singlePageFit = Boolean(options && options.singlePageFit);
  let fontSizePt = options && Number.isFinite(options.fontSizePt) ? options.fontSizePt : null;
  let lineHeight = options && Number.isFinite(options.lineHeight) ? options.lineHeight : null;

  function inspectNode(node, depth = 0) {
    if (!node || depth > 2) return;
    if (node.attribs) {
      if (node.attribs['data-single-page'] === '1') singlePageFit = true;
      const style = node.attribs.style || '';
      if (style && depth <= 1) {
        if (fontSizePt === null) {
          const parsedSize = parseCssFontSizePt(parseStyleProp(style, 'font-size'));
          if (parsedSize !== null) fontSizePt = parsedSize;
        }
        if (lineHeight === null) {
          const parsedLh = parseCssLineHeight(parseStyleProp(style, 'line-height'), fontSizePt || 11);
          if (parsedLh !== null) lineHeight = parsedLh;
        }
      }
    }
    for (const child of node.children || []) inspectNode(child, depth + 1);
  }
  for (const child of root.children || []) inspectNode(child, 0);
  return { singlePageFit, fontSizePt, lineHeight };
}

function htmlBlocks(html, typography = null) {
  const root = parseDocument(html || '');
  const blocks = [];
  const defaultHalfPt = typography && Number.isFinite(typography.fontSizePt)
    ? Math.max(11, Math.min(48, Math.round(typography.fontSizePt * 2)))
    : undefined;
  const defaultLineTwips = typography && Number.isFinite(typography.lineHeight)
    ? Math.max(220, Math.min(720, Math.round(typography.lineHeight * 240)))
    : undefined;
  const singlePage = Boolean(typography && typography.singlePageFit);

  function runs(node, style = {}) {
    if (node.type === 'text') return [new TextRun({ text: node.data, ...style })];
    if (node.name === 'br') return [new TextRun({ text: '', break: 1 })];
    const next = { ...style };
    if (['b', 'strong', 'h1', 'h2', 'h3', 'h4', 'th'].includes(node.name)) next.bold = true;
    if (['i', 'em'].includes(node.name)) next.italics = true;
    if (node.name === 'u') next.underline = {};
    const nodeStyle = node.attribs && node.attribs.style;
    if (nodeStyle) {
      const inlinePt = parseCssFontSizePt(parseStyleProp(nodeStyle, 'font-size'));
      if (inlinePt !== null) next.size = Math.max(11, Math.min(48, Math.round(inlinePt * 2)));
    }
    return (node.children || []).flatMap(child => runs(child, next));
  }
  const baseRunStyle = defaultHalfPt ? { size: defaultHalfPt } : {};
  const paraSpacing = (defaultLineTwips || singlePage)
    ? {
        spacing: {
          ...(defaultLineTwips ? { line: defaultLineTwips } : {}),
          after: singlePage ? Math.max(18, Math.round((defaultHalfPt || 20) * 1.5)) : 110
        }
      }
    : {};
  function walk(node) {
    if (node.name === 'table') {
      const rows = [];
      function collectRows(item) {
        if (item.name === 'tr') {
          const cells = (item.children || []).filter(cell => ['td', 'th'].includes(cell.name));
          if (cells.length) rows.push(new TableRow({ children: cells.map(cell => new TableCell({ children: [new Paragraph({ ...paraSpacing, children: runs(cell, baseRunStyle) })] })) }));
        } else (item.children || []).forEach(collectRows);
      }
      collectRows(node);
      if (rows.length) blocks.push(new Table({ rows }));
    } else if (['p', 'li', 'h1', 'h2', 'h3', 'h4'].includes(node.name)) {
      blocks.push(new Paragraph({ ...paraSpacing, children: runs(node, baseRunStyle) }));
    } else if (node.type === 'text' && node.data.trim()) {
      blocks.push(new Paragraph({ ...paraSpacing, children: runs(node, baseRunStyle) }));
    } else (node.children || []).forEach(walk);
  }
  (root.children || []).forEach(walk);
  return blocks.length ? blocks : [new Paragraph(' ')];
}
async function makeDocx(study, settings, html, signer = '', assets = null, customProps = null, typographyOverride = null) {
  const { makeBrandedWord, normalizeCustomProperties } = require('./lib/word-letterhead');
  const typography = typographyOverride || parseReportTypography(html);
  if (assets) return makeBrandedWord(study, settings, htmlBlocks(html, typography), signer, assets, customProps, typography);
  const customProperties = normalizeCustomProperties(customProps);
  const header = details(study, settings).map(text => new Paragraph({ children: [new TextRun({ text, bold: true })] }));
  const footer = signer ? [new Paragraph({ children: [new TextRun({ text: `Signed by: ${signer}`, bold: true })] })] : [];
  return Packer.toBuffer(new Document({
    ...(customProperties.length ? { customProperties } : {}),
    sections: [{ headers: { default: new Header({ children: header }) },
      footers: { default: new Footer({ children: footer }) }, children: htmlBlocks(html, typography) }]
  }));
}

async function readDocxCustomProperties(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return {};
  const zip = await new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false }, (err, z) => (err ? reject(err) : resolve(z)));
  });
  try {
    return await new Promise((resolve, reject) => {
      let result = {};
      let done = false;
      const finish = (err, val) => {
        if (done) return;
        done = true;
        if (err) reject(err);
        else resolve(val);
      };
      zip.on('error', err => finish(err));
      zip.on('end', () => finish(null, result));
      zip.on('entry', entry => {
        if (entry.fileName !== 'docProps/custom.xml') {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (err, stream) => {
          if (err) return finish(err);
          const chunks = [];
          stream.on('data', c => chunks.push(c));
          stream.on('error', e => finish(e));
          stream.on('end', () => {
            const xml = Buffer.concat(chunks).toString('utf8');
            const parsed = {};
            const propRe = /<property\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/property>/g;
            let match;
            while ((match = propRe.exec(xml)) !== null) {
              const key = match[1];
              const inner = match[2];
              const valMatch = /<vt:[^>]+>([\s\S]*?)<\/vt:[^>]+>/.exec(inner);
              if (valMatch) {
                parsed[key] = valMatch[1]
                  .replace(/&lt;/g, '<')
                  .replace(/&gt;/g, '>')
                  .replace(/&quot;/g, '"')
                  .replace(/&apos;/g, "'")
                  .replace(/&amp;/g, '&');
              }
            }
            result = parsed;
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

// Validate central directory and actual decompressed sizes before passing any bytes
// to the DOCX parser. Reject encryption, macros, duplicates and oversized entries.
async function validateDocx(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) throw new WordImportError('WORD_INVALID_ARCHIVE');
  if (buffer.length > 10 * 1024 * 1024) throw new WordImportError('WORD_SIZE_LIMIT');
  const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, strictFileNames: true }, (err, z) => err ? reject(err) : resolve(z)));
  try {
    await new Promise((resolve, reject) => {
      const names = new Set(); let count = 0, total = 0, found = false, done = false;
      const fail = error => { if (!done) { done = true; reject(error); } };
      zip.on('error', fail);
      zip.on('end', () => { if (!done) { done = true; found ? resolve() : reject(new WordImportError('WORD_INVALID_ARCHIVE')); } });
      zip.on('entry', entry => {
        const name = entry.fileName;
        // Word can add opaque printer DEVMODE data when saving a document.
        // It is bounded and ignored, never interpreted or handed to Office.
        // Do not exempt other .bin files (macros, OLE objects, ActiveX, etc.).
        const printerSettings = /^word\/printerSettings\/printerSettings[0-9]+\.bin$/.test(name);
        if (++count > 2000 || names.has(name) || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..') ||
            (entry.generalPurposeBitFlag & 1) || (/vbaProject|\.exe$/i.test(name) || (/\.bin$/i.test(name) && !printerSettings)) || entry.uncompressedSize > 12 * 1024 * 1024 ||
            (total += entry.uncompressedSize) > 40 * 1024 * 1024) return fail(new WordImportError('WORD_UNSAFE_ARCHIVE'));
        names.add(name); if (name === 'word/document.xml') found = true;
        if (name.endsWith('/')) return zip.readEntry();
        zip.openReadStream(entry, (err, stream) => {
          if (err) return fail(err);
          let size = 0; const chunks = [];
          const inspect = name === 'word/document.xml' || name.endsWith('.rels');
          stream.on('data', chunk => {
            size += chunk.length;
            if (size > entry.uncompressedSize) stream.destroy(new Error('Invalid archive size'));
            else if (inspect) chunks.push(chunk);
          });
          stream.on('error', fail);
          stream.on('end', () => {
            if (size !== entry.uncompressedSize) return fail(new Error('Invalid archive size'));
            const xml = inspect ? Buffer.concat(chunks).toString('utf8') : '';
            // Do not silently omit figures, equations, fields or linked objects
            // from a clinical report when reconstructing sanitized Office content.
            if (name === 'word/document.xml') {
              if (/<w:(?:drawing|pict|object)\b/i.test(xml)) return fail(new WordImportError('WORD_BODY_IMAGES'));
              if (/<w:(?:instrText|fldSimple)\b/i.test(xml)) return fail(new WordImportError('WORD_BODY_FIELDS'));
              if (/<m:oMath\b/i.test(xml)) return fail(new WordImportError('WORD_BODY_EQUATIONS'));
            }
            if (name.endsWith('.rels') && /\bTargetMode\s*=\s*["']External["']/i.test(xml)) return fail(new WordImportError('WORD_EXTERNAL_LINKS'));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  } finally { zip.close(); }
}
async function importDocx(buffer, sanitizeHtml) {
  try {
    await validateDocx(buffer);
    // Page and column breaks may occur inside a paragraph. Mammoth otherwise
    // removes them and can join separate clinical words or numbers together.
    // Embedded style maps are untrusted and could deliberately discard text.
    const result = await mammoth.convertToHtml({ buffer }, {
      convertImage: mammoth.images.imgElement(() => ({ src: '' })),
      includeEmbeddedStyleMap: false,
      styleMap: ["br[type='page'] => br", "br[type='column'] => br"]
    });
    // Common Word symbol-font glyphs (for example ± and bullets) are mapped by
    // Mammoth. An unmappable symbol must not silently disappear from a report.
    if (result.messages.some(message => /w:sym element with an unsupported character/.test(message.message || ''))) {
      throw new WordImportError('WORD_BODY_EQUATIONS');
    }
    const html = sanitizeHtml(result.value);
    if (!plainText(html).replace(/[\s\u200b-\u200d\ufeff]/g, '')) throw new WordImportError('WORD_EMPTY_REPORT');
    return html;
  } catch (error) {
    if (error instanceof WordImportError) throw error;
    // Never expose XML, report text, filesystem paths or parser internals.
    throw new WordImportError('WORD_INVALID_ARCHIVE');
  }
}

// PDFKit/fontkit shapes Arabic, but PDFKit alone lays out words in logical
// order and reverses embedded Latin within an RTL run. Resolve UAX #9 levels
// per paragraph and reorder *lines*, after wrapping. Shape homogeneous runs
// independently so Latin acronyms/numbers stay LTR and Arabic letters connect.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
// PDF.js reverses the code points of multi-character Arabic ligature mappings
// during extraction. Keep contextual shaping, but disable discretionary and
// required ligatures so each Arabic letter has its own Unicode mapping.
const fallbackFeatures = { liga: false, rlig: false };

function bidiRuns(text, embedding, start, end) {
  const logical = [], byIndex = new Map();
  const mirrored = bidi.getMirroredCharactersMap(text, embedding.levels, start, end - 1);
  for (const { segment, index: offset } of graphemes.segment(text.slice(start, end))) {
    const index = start + offset, level = embedding.levels[index];
    let run = logical[logical.length - 1];
    if (!run || run.level !== level) {
      run = { level, text: '', start: index };
      logical.push(run);
    }
    for (let j = 0; j < segment.length; j++) byIndex.set(index + j, run);
    // Bidi format controls influence the algorithm but have no visible glyph.
    for (let j = 0; j < segment.length; j++) {
      const character = segment[j];
      if (!/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(character)) {
        run.text += mirrored.get(index + j) || character;
      }
    }
  }
  // getReorderSegments is line-scoped and does not allocate an array the size
  // of the entire paragraph for every line of a long report.
  const indices = Array.from({ length: end - start }, (_, i) => start + i);
  for (const [first, last] of bidi.getReorderSegments(text, embedding, start, end - 1)) {
    let left = first - start, right = last - start;
    while (left < right) { [indices[left], indices[right]] = [indices[right], indices[left]]; left++; right--; }
  }
  const visual = [], seen = new Set();
  for (const index of indices) {
    const run = byIndex.get(index);
    if (run && !seen.has(run)) { visual.push(run); seen.add(run); }
  }
  return { logical, visual };
}

function fallbackWidth(doc, text) {
  return doc.widthOfString(text, { features: fallbackFeatures });
}

function measureFallbackRange(doc, text, embedding, start, end) {
  let width = 0, run = '', level = -1;
  for (let index = start; index < end; index++) {
    const current = embedding.levels[index];
    if (current !== level) {
      if (run) width += fallbackWidth(doc, run);
      run = ''; level = current;
    }
    const character = text[index];
    if (!/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(character)) {
      run += (current & 1 ? bidi.getMirroredCharacter(character) : null) || character;
    }
  }
  return width + (run ? fallbackWidth(doc, run) : 0);
}

function wrapFallbackParagraph(doc, text, width, embedding) {
  if (!text) return [[0, 0]];
  const lines = [], breaker = new LineBreaker(text);
  let start = 0, last = 0, current;
  while ((current = breaker.nextBreak())) {
    const end = current.position;
    if (measureFallbackRange(doc, text, embedding, start, end) <= width) { last = end; continue; }
    if (last > start) { lines.push([start, last]); start = last; }
    // Break an overlong unspaced word at grapheme boundaries, never inside a
    // surrogate pair or combining sequence. This also prevents overflow.
    if (measureFallbackRange(doc, text, embedding, start, end) > width) {
      let pieceStart = start, pieceEnd = start;
      for (const part of graphemes.segment(text.slice(start, end))) {
        const next = start + part.index + part.segment.length;
        if (pieceEnd > pieceStart && measureFallbackRange(doc, text, embedding, pieceStart, next) > width) {
          lines.push([pieceStart, pieceEnd]); pieceStart = pieceEnd;
        }
        pieceEnd = next;
      }
      start = pieceStart; last = pieceEnd;
    } else last = end;
  }
  if (start < text.length) lines.push([start, text.length]);
  return lines;
}

function fallbackHeight(doc, value, width, lineStep = null) {
  const step = lineStep || doc.currentLineHeight(true);
  return String(value || '').split('\n').reduce((total, text) => total +
    wrapFallbackParagraph(doc, text, width, text ? bidi.getEmbeddingLevels(text) : null).length * step, 0);
}

function fallbackText(doc, value, x, y, width, alignment, { paginate = true, lineStep = null } = {}) {
  const paragraphs = String(value || '').replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\t/g, '    ').split('\n');
  doc.x = x; doc.y = y;
  for (const text of paragraphs) {
    const embedding = text ? bidi.getEmbeddingLevels(text) : null;
    const rtl = Boolean(embedding?.paragraphs[0]?.level & 1);
    for (const [start, end] of wrapFallbackParagraph(doc, text, width, embedding)) {
      const height = lineStep || doc.currentLineHeight(true);
      if (paginate && doc.y + height > doc.page.height - doc.page.margins.bottom) {
        doc.addPage(); doc.y = doc.page.margins.top;
      }
      const lineY = doc.y;
      if (start !== end) {
        const { logical, visual } = bidiRuns(text, embedding, start, end);
        const lineWidth = visual.reduce((sum, run) => sum + fallbackWidth(doc, run.text), 0);
        let cursor = x + (alignment === 'center' ? Math.max(0, (width - lineWidth) / 2) : (alignment === 'right' || (!alignment && rtl)) ? Math.max(0, width - lineWidth) : 0);
        for (const run of visual) { run.x = cursor; cursor += fallbackWidth(doc, run.text); }
        // Emit in logical reading order for extractors while positioning the
        // shaped runs in their visual order on the page.
        for (const run of logical) {
          if (run.text) doc.text(run.text, run.x, lineY, { lineBreak: false, features: fallbackFeatures });
        }
      }
      doc.x = x; doc.y = lineY + height;
    }
  }
}

function fitSinglePageMetrics(doc, bodyText, signer, doctorTitle, contentWidth, availableHeight, preferredFontPt, preferredLineHeight) {
  const startFont = Number.isFinite(preferredFontPt) ? Math.min(14, Math.max(5.5, preferredFontPt)) : 11;
  const startLh = Number.isFinite(preferredLineHeight) ? Math.min(1.8, Math.max(1.0, preferredLineHeight)) : 1.32;
  const candidates = [{ fontPt: startFont, lh: startLh }];
  for (let f = Math.min(startFont, 11); f >= 5.0; f = Math.round((f - 0.5) * 10) / 10) {
    const lh = f >= 10.5 ? Math.min(startLh, 1.26)
      : f >= 9.5 ? Math.min(startLh, 1.18)
        : f >= 8.5 ? Math.min(startLh, 1.12)
          : f >= 7.0 ? 1.06
            : 1.01;
    candidates.push({ fontPt: f, lh });
  }

  function measureAt(fontPt, lh) {
    doc.fontSize(fontPt);
    const lineStep = fontPt * lh;
    const bodyH = fallbackHeight(doc, bodyText, contentWidth, lineStep);
    const sigFontPt = Math.max(6.5, Math.min(10.5, fontPt));
    const titleFontPt = Math.max(6, Math.min(8.5, sigFontPt - 1.5));
    let sigTotalH = 0;
    let sigGap = 0;
    let sigMainH = 0;
    let sigTitleH = 0;
    if (signer) {
      sigGap = Math.max(5, Math.min(14, fontPt * 0.85));
      doc.fontSize(sigFontPt);
      sigMainH = fallbackHeight(doc, `Signed by: ${signer}`, contentWidth, sigFontPt * 1.18);
      if (doctorTitle) {
        doc.fontSize(titleFontPt);
        sigTitleH = 2 + fallbackHeight(doc, doctorTitle, contentWidth, titleFontPt * 1.15);
      }
      sigTotalH = sigGap + sigMainH + sigTitleH;
    }
    return { fontPt, lh, lineStep, bodyH, sigGap, sigFontPt, titleFontPt, sigMainH, sigTitleH, totalH: bodyH + sigTotalH };
  }

  let chosen = null;
  for (const cand of candidates) {
    const m = measureAt(cand.fontPt, cand.lh);
    if (m.totalH <= availableHeight - 2) {
      chosen = m;
      break;
    }
    chosen = m;
  }
  // Extreme dense text safeguard: scale font & lineStep proportionally if still exceeding availableHeight
  if (chosen && chosen.totalH > availableHeight - 2 && chosen.totalH > 0) {
    const ratio = Math.max(0.45, (availableHeight - 4) / chosen.totalH);
    chosen = measureAt(Math.max(4.0, chosen.fontPt * ratio), 1.0);
    if (chosen.totalH > availableHeight - 2 && chosen.bodyH > 0) {
      const remainingForBody = Math.max(24, availableHeight - 4 - (chosen.totalH - chosen.bodyH));
      chosen.lineStep = Math.max(3.8, chosen.lineStep * (remainingForBody / chosen.bodyH));
    }
  }
  return chosen;
}

async function fallbackReport(study, settings, html, signer, qrPath, logoPath, letterheadPath, options = null) {
  const doc = new PDFDocument({ size: settings.report_paper_size === 'A5' ? 'A5' : 'A4', margin: 45, bufferPages: false });
  const stream = new PassThrough(); const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const done = new Promise((resolve, reject) => { stream.on('end', () => resolve(Buffer.concat(chunks))); stream.on('error', reject); doc.on('error', reject); });
  doc.pipe(stream); doc.font(fontPath);
  const typography = parseReportTypography(html, options);
  try {
    const layout = await require('./lib/pdf-letterhead').createPdfLetterhead(doc, study, settings,
      { qr: qrPath, logo: logoPath, letterhead: letterheadPath }, { text: fallbackText, height: fallbackHeight });
    const paintPage = () => {
      doc.page.margins.top = layout.bodyTop;
      doc.page.margins.bottom = doc.page.height - layout.bodyBottom;
      doc.page.margins.left = doc.page.margins.right = layout.side;
      layout.paint();
      doc.fillColor('#1e293b');
      doc.x = layout.side; doc.y = layout.bodyTop;
    };
    paintPage(); doc.on('pageAdded', paintPage);
    const bodyPlain = plainText(html);
    if (typography.singlePageFit) {
      const availableH = Math.max(72, layout.bodyBottom - layout.bodyTop);
      const fit = fitSinglePageMetrics(
        doc,
        bodyPlain,
        signer,
        settings.default_doctor_title,
        layout.contentWidth,
        availableH,
        typography.fontSizePt,
        typography.lineHeight
      );
      doc.fillColor('#1e293b').fontSize(fit.fontPt);
      fallbackText(doc, bodyPlain, layout.side, layout.bodyTop, layout.contentWidth, undefined, {
        paginate: false,
        lineStep: fit.lineStep
      });
      if (signer) {
        const sigBlockH = fit.sigMainH + fit.sigTitleH;
        const sigStartY = Math.min(
          layout.bodyBottom - sigBlockH - 1,
          Math.max(doc.y + fit.sigGap, layout.bodyBottom - sigBlockH - 6)
        );
        doc.fillColor('#1e293b').fontSize(fit.sigFontPt);
        fallbackText(doc, `Signed by: ${signer}`, layout.side, sigStartY, layout.contentWidth, 'right', {
          paginate: false,
          lineStep: fit.sigFontPt * 1.18
        });
        if (settings.default_doctor_title) {
          doc.fontSize(fit.titleFontPt);
          fallbackText(doc, settings.default_doctor_title, layout.side, doc.y + 2, layout.contentWidth, 'right', {
            paginate: false,
            lineStep: fit.titleFontPt * 1.15
          });
        }
      }
    } else {
      const baseFontPt = typography.fontSizePt || 11;
      const customLineStep = typography.lineHeight ? baseFontPt * typography.lineHeight : null;
      doc.fillColor('#1e293b').fontSize(baseFontPt);
      fallbackText(doc, bodyPlain, layout.side, layout.bodyTop, layout.contentWidth, undefined, {
        paginate: true,
        lineStep: customLineStep
      });
      if (signer) {
        doc.moveDown(2).fontSize(Math.min(11, baseFontPt));
        fallbackText(doc, `Signed by: ${signer}`, layout.side, doc.y, layout.contentWidth, 'right');
        if (settings.default_doctor_title) {
          doc.fontSize(9);
          fallbackText(doc, settings.default_doctor_title, layout.side, doc.y + 4, layout.contentWidth, 'right');
        }
      }
    }
  } catch (error) {
    doc.end(); await done;
    throw error;
  }
  doc.end(); return done;
}
async function renderStructuredLabPdf(study, settings, html, signer, qrPath, logoPath, letterheadPath, clinicalData) {
  const doc = new PDFDocument({ size: settings.report_paper_size === 'A5' ? 'A5' : 'A4', margin: 45, bufferPages: false });
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    doc.on('error', reject);
  });
  doc.pipe(stream);
  doc.font(fontPath);

  try {
    const labSettings = { ...settings, facility_type: settings.facility_type === 'polyclinic' ? 'polyclinic' : 'lab' };
    const layout = await require('./lib/pdf-letterhead').createPdfLetterhead(
      doc,
      { ...study, modality: study.modality || 'LAB' },
      labSettings,
      { qr: qrPath, logo: logoPath, letterhead: letterheadPath },
      { text: fallbackText, height: fallbackHeight }
    );
    const paintPage = () => {
      doc.page.margins.top = layout.bodyTop;
      doc.page.margins.bottom = doc.page.height - layout.bodyBottom;
      doc.page.margins.left = doc.page.margins.right = layout.side;
      layout.paint();
      doc.fillColor('#1e293b');
      doc.x = layout.side;
      doc.y = layout.bodyTop;
    };
    paintPage();
    doc.on('pageAdded', paintPage);

    const a5 = settings.report_paper_size === 'A5';
    const baseFont = a5 ? 8.2 : 9.4;
    let curY = layout.bodyTop;
    const x0 = layout.side;
    const w = layout.contentWidth;

    if (clinicalData.sample_type) {
      const sampleText = `Sample Type · نوع العينة: ${clinicalData.sample_type}`;
      doc.fontSize(baseFont);
      const sh = fallbackHeight(doc, sampleText, w - 16) + 10;
      doc.rect(x0, curY, w, sh).fillAndStroke('#f0fdfa', '#99f6e4');
      doc.fillColor('#0f766e').fontSize(baseFont);
      fallbackText(doc, sampleText, x0 + 8, curY + 5, w - 16, 'right', { paginate: false });
      curY += sh + 8;
    }

    const colFracs = [0.34, 0.16, 0.14, 0.14, 0.22];
    const colWidths = colFracs.map(f => f * w);
    const headers = ['Test / التحليل', 'Result / النتيجة', 'Flag', 'Unit / الوحدة', 'Ref. Range / الطبيعي'];

    const drawTableHeader = (topY) => {
      const hHeight = a5 ? 20 : 23;
      doc.rect(x0, topY, w, hHeight).fillAndStroke('#0b1f3a', '#0b1f3a');
      let cx = x0;
      headers.forEach((hLabel, idx) => {
        doc.fillColor('#ffffff').fontSize(a5 ? 7.2 : 8.2);
        fallbackText(doc, hLabel, cx + 4, topY + 6, colWidths[idx] - 8, idx === 0 ? 'left' : 'center', { paginate: false });
        cx += colWidths[idx];
      });
      return topY + hHeight;
    };

    curY = drawTableHeader(curY);
    const rows = Array.isArray(clinicalData.lab_rows) ? clinicalData.lab_rows : [];

    rows.forEach((row, rIdx) => {
      const flag = String(row.flag || '').toLowerCase();
      const flagLabel = flag === 'high' ? 'HIGH ↑' : flag === 'low' ? 'LOW ↓' : (row.result ? 'Normal' : '—');
      const cells = [
        row.test_name || '—',
        row.result || '—',
        flagLabel,
        row.unit || '—',
        row.normal_range || '—'
      ];
      doc.fontSize(baseFont);
      const cellHeights = cells.map((val, idx) => fallbackHeight(doc, String(val), colWidths[idx] - 10));
      const rowH = Math.max(a5 ? 18 : 21, Math.max(...cellHeights) + 10);

      if (curY + rowH > layout.bodyBottom - 42) {
        doc.addPage();
        curY = drawTableHeader(layout.bodyTop);
      }

      const bg = flag === 'high'
        ? '#fef2f2'
        : flag === 'low'
          ? '#fffbeb'
          : (rIdx % 2 === 0 ? '#ffffff' : '#f8fafc');
      const stroke = flag === 'high' ? '#fecaca' : flag === 'low' ? '#fde68a' : '#e2e8f0';
      doc.rect(x0, curY, w, rowH).fillAndStroke(bg, stroke);

      let cx = x0;
      cells.forEach((val, idx) => {
        const textColor = (idx === 1 || idx === 2) && flag === 'high'
          ? '#b91c1c'
          : (idx === 1 || idx === 2) && flag === 'low'
            ? '#b45309'
            : idx === 2 && flagLabel === 'Normal'
              ? '#0f766e'
              : '#1e293b';
        doc.fillColor(textColor).fontSize(baseFont);
        const align = idx === 0 ? undefined : 'center';
        fallbackText(doc, String(val), cx + 5, curY + 5, colWidths[idx] - 10, align, { paginate: false });
        cx += colWidths[idx];
      });
      curY += rowH;
    });

    const comment = String(clinicalData.lab_comment || '').trim();
    if (comment) {
      curY += 10;
      doc.fontSize(baseFont);
      const ch = fallbackHeight(doc, comment, w - 16) + 22;
      if (curY + ch > layout.bodyBottom - 36) {
        doc.addPage();
        curY = layout.bodyTop;
      }
      doc.rect(x0, curY, w, ch).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.fillColor('#0f766e').fontSize(baseFont - 0.5);
      fallbackText(doc, 'Interpretation & Lab Notes · التعليق الطبي والتوصيات:', x0 + 8, curY + 5, w - 16, 'right', { paginate: false });
      doc.fillColor('#1e293b').fontSize(baseFont);
      fallbackText(doc, comment, x0 + 8, curY + 18, w - 16, undefined, { paginate: false });
      curY += ch;
    }

    if (signer) {
      if (curY + 34 > layout.bodyBottom) {
        doc.addPage();
        curY = layout.bodyTop;
      }
      const sigY = Math.max(curY + 12, layout.bodyBottom - 34);
      doc.fillColor('#1e293b').fontSize(a5 ? 9 : 10);
      fallbackText(doc, `Signed by: ${signer}`, x0, sigY, w, 'right', { paginate: false });
      if (settings.default_doctor_title) {
        doc.fillColor('#475569').fontSize(a5 ? 7.5 : 8.5);
        fallbackText(doc, settings.default_doctor_title, x0, doc.y + 2, w, 'right', { paginate: false });
      }
    }
  } catch (error) {
    doc.end();
    await done;
    throw error;
  }
  doc.end();
  return done;
}

async function renderStructuredPrescriptionPdf(study, settings, html, signer, qrPath, logoPath, letterheadPath, clinicalData) {
  const doc = new PDFDocument({ size: settings.report_paper_size === 'A5' ? 'A5' : 'A4', margin: 45, bufferPages: false });
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    doc.on('error', reject);
  });
  doc.pipe(stream);
  doc.font(fontPath);

  try {
    const clinicSettings = { ...settings, facility_type: settings.facility_type === 'polyclinic' ? 'polyclinic' : 'clinic' };
    const layout = await require('./lib/pdf-letterhead').createPdfLetterhead(
      doc,
      { ...study, modality: study.modality || 'CLINIC' },
      clinicSettings,
      { qr: qrPath, logo: logoPath, letterhead: letterheadPath },
      { text: fallbackText, height: fallbackHeight }
    );
    const paintPage = () => {
      doc.page.margins.top = layout.bodyTop;
      doc.page.margins.bottom = doc.page.height - layout.bodyBottom;
      doc.page.margins.left = doc.page.margins.right = layout.side;
      layout.paint();
      doc.fillColor('#1e293b');
      doc.x = layout.side;
      doc.y = layout.bodyTop;
    };
    paintPage();
    doc.on('pageAdded', paintPage);

    const a5 = settings.report_paper_size === 'A5';
    const baseFont = a5 ? 8.8 : 10;
    let curY = layout.bodyTop;
    const x0 = layout.side;
    const w = layout.contentWidth;

    const vitals = clinicalData.vitals && typeof clinicalData.vitals === 'object' ? clinicalData.vitals : {};
    const vitalParts = [
      vitals.bp ? `BP: ${vitals.bp}` : '',
      vitals.pulse ? `HR: ${vitals.pulse} bpm` : '',
      vitals.temp ? `Temp: ${vitals.temp} °C` : '',
      vitals.weight ? `Wt: ${vitals.weight} kg` : '',
      vitals.spo2 ? `SpO2: ${vitals.spo2}%` : ''
    ].filter(Boolean);

    if (vitalParts.length) {
      const vLine = `Vitals · العلامات الحيوية:   ${vitalParts.join('   |   ')}`;
      doc.fontSize(baseFont - 0.8);
      const vh = fallbackHeight(doc, vLine, w - 16) + 10;
      doc.rect(x0, curY, w, vh).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.fillColor('#334155').fontSize(baseFont - 0.8);
      fallbackText(doc, vLine, x0 + 8, curY + 5, w - 16, 'left', { paginate: false });
      curY += vh + 7;
    }

    const complaint = String(clinicalData.chief_complaint || '').trim();
    const diagnosis = String(clinicalData.diagnosis || '').trim();
    if (complaint || diagnosis) {
      const diagLines = [
        complaint ? `الشكوى (Chief Complaint): ${complaint}` : '',
        diagnosis ? `التشخيص الطبي (Diagnosis): ${diagnosis}` : ''
      ].filter(Boolean).join('\n');
      doc.fontSize(baseFont);
      const dh = fallbackHeight(doc, diagLines, w - 18) + 12;
      doc.rect(x0, curY, w, dh).fillAndStroke('#f0fdfa', '#99f6e4');
      doc.fillColor('#0f172a').fontSize(baseFont);
      fallbackText(doc, diagLines, x0 + 9, curY + 6, w - 18, undefined, { paginate: false });
      curY += dh + 10;
    }

    // Iconic Rx Prescription Banner
    const rxBannerH = a5 ? 22 : 25;
    doc.rect(x0, curY, w, rxBannerH).fillAndStroke('#0b1f3a', '#0b1f3a');
    doc.fillColor('#ffffff').fontSize(a5 ? 10 : 11.5);
    fallbackText(doc, 'Rx   —   MEDICAL PRESCRIPTION · الروشتة الطبية والعلاج الموصوف', x0 + 10, curY + 6, w - 20, 'left', { paginate: false });
    curY += rxBannerH + 8;

    const meds = Array.isArray(clinicalData.medications) ? clinicalData.medications : [];
    meds.forEach((med, idx) => {
      const titleLine = `${idx + 1}. ${med.drug_name || 'Medication'}${med.dosage ? '  —  ' + med.dosage : ''}`;
      const detailParts = [
        med.frequency ? `الجرعة والاستعمال: ${med.frequency}` : '',
        med.duration ? `المدة: ${med.duration}` : '',
        med.notes ? `ملاحظات: ${med.notes}` : ''
      ].filter(Boolean).join('   ·   ');

      doc.fontSize(baseFont + 0.5);
      const tH = fallbackHeight(doc, titleLine, w - 20);
      doc.fontSize(baseFont - 0.5);
      const dH = detailParts ? fallbackHeight(doc, detailParts, w - 20) + 3 : 0;
      const boxH = tH + dH + 12;

      if (curY + boxH > layout.bodyBottom - 40) {
        doc.addPage();
        curY = layout.bodyTop;
      }

      doc.rect(x0, curY, w, boxH).fillAndStroke(idx % 2 === 0 ? '#ffffff' : '#f8fafc', '#cbd5e1');
      doc.fillColor('#0b1f3a').fontSize(baseFont + 0.5);
      fallbackText(doc, titleLine, x0 + 10, curY + 5, w - 20, 'left', { paginate: false });
      if (detailParts) {
        doc.fillColor('#334155').fontSize(baseFont - 0.5);
        fallbackText(doc, detailParts, x0 + 10, curY + 6 + tH + 2, w - 20, undefined, { paginate: false });
      }
      curY += boxH + 5;
    });

    const notesAndFollowUp = [
      clinicalData.clinical_notes ? `تعليمات وملاحظات الطبيب: ${clinicalData.clinical_notes}` : '',
      clinicalData.follow_up ? `موعد الاستشارة / المتابعة القادمة: ${clinicalData.follow_up}` : ''
    ].filter(Boolean).join('\n');

    if (notesAndFollowUp) {
      curY += 4;
      doc.fontSize(baseFont - 0.3);
      const nh = fallbackHeight(doc, notesAndFollowUp, w - 16) + 12;
      if (curY + nh > layout.bodyBottom - 36) {
        doc.addPage();
        curY = layout.bodyTop;
      }
      doc.rect(x0, curY, w, nh).fillAndStroke('#fffbeb', '#fde68a');
      doc.fillColor('#1e293b').fontSize(baseFont - 0.3);
      fallbackText(doc, notesAndFollowUp, x0 + 8, curY + 6, w - 16, undefined, { paginate: false });
      curY += nh;
    }

    if (signer) {
      if (curY + 34 > layout.bodyBottom) {
        doc.addPage();
        curY = layout.bodyTop;
      }
      const sigY = Math.max(curY + 12, layout.bodyBottom - 34);
      doc.fillColor('#1e293b').fontSize(a5 ? 9 : 10);
      fallbackText(doc, `Signed by: ${signer}`, x0, sigY, w, 'right', { paginate: false });
      if (settings.default_doctor_title) {
        doc.fillColor('#475569').fontSize(a5 ? 7.5 : 8.5);
        fallbackText(doc, settings.default_doctor_title, x0, doc.y + 2, w, 'right', { paginate: false });
      }
    }
  } catch (error) {
    doc.end();
    await done;
    throw error;
  }
  doc.end();
  return done;
}

async function renderStructuredPhysioPdf(study, settings, html, signer, qrPath, logoPath, letterheadPath, clinicalData) {
  const doc = new PDFDocument({ size: settings.report_paper_size === 'A5' ? 'A5' : 'A4', margin: 45, bufferPages: false });
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    doc.on('error', reject);
  });
  doc.pipe(stream);
  doc.font(fontPath);

  try {
    const physioSettings = { ...settings, facility_type: settings.facility_type === 'polyclinic' ? 'polyclinic' : 'physio' };
    const layout = await require('./lib/pdf-letterhead').createPdfLetterhead(
      doc,
      { ...study, modality: study.modality || 'PHYSIO' },
      physioSettings,
      { qr: qrPath, logo: logoPath, letterhead: letterheadPath },
      { text: fallbackText, height: fallbackHeight }
    );
    const paintPage = () => {
      doc.page.margins.top = layout.bodyTop;
      doc.page.margins.bottom = doc.page.height - layout.bodyBottom;
      doc.page.margins.left = doc.page.margins.right = layout.side;
      layout.paint();
      doc.fillColor('#1e293b');
      doc.x = layout.side;
      doc.y = layout.bodyTop;
    };
    paintPage();
    doc.on('pageAdded', paintPage);

    const a5 = settings.report_paper_size === 'A5';
    const baseFont = a5 ? 8.6 : 9.8;
    let curY = layout.bodyTop;
    const x0 = layout.side;
    const w = layout.contentWidth;

    const bannerH = a5 ? 21 : 24;
    const sessionTag = String(clinicalData.session_label || '').trim();
    const bannerTitle = sessionTag
      ? `PHYSIOTHERAPY & REHABILITATION PROGRESS REPORT  —  ${sessionTag}`
      : 'PHYSIOTHERAPY & REHABILITATION PROGRESS REPORT · تقرير التقييم ومتابعة العلاج الطبيعي';
    doc.rect(x0, curY, w, bannerH).fillAndStroke('#0b1f3a', '#0b1f3a');
    doc.fillColor('#ffffff').fontSize(a5 ? 8.6 : 9.8);
    fallbackText(doc, bannerTitle, x0 + 10, curY + 6, w - 20, 'center', { paginate: false });
    curY += bannerH + 8;

    // Pain Scale (1-10 VAS) visual bar
    const painRaw = Number(clinicalData.pain_scale);
    if (Number.isFinite(painRaw) && painRaw >= 1 && painRaw <= 10) {
      const pain = Math.round(painRaw);
      const severityEn = pain <= 3 ? 'Mild Pain' : pain <= 6 ? 'Moderate Pain' : 'Severe Pain';
      const severityAr = pain <= 3 ? 'ألم خفيف' : pain <= 6 ? 'ألم متوسط' : 'ألم شديد';
      const painColor = pain <= 3 ? '#059669' : pain <= 6 ? '#d97706' : '#dc2626';
      const painBg = pain <= 3 ? '#ecfdf5' : pain <= 6 ? '#fffbeb' : '#fef2f2';
      const boxH = a5 ? 44 : 48;
      if (curY + boxH > layout.bodyBottom - 40) {
        doc.addPage();
        curY = layout.bodyTop;
      }
      doc.rect(x0, curY, w, boxH).fillAndStroke(painBg, '#cbd5e1');
      doc.fillColor(painColor).fontSize(baseFont);
      fallbackText(
        doc,
        `Pain Scale (VAS): ${pain} / 10 (${severityEn} · ${severityAr})`,
        x0 + 10,
        curY + 6,
        w - 20,
        'left',
        { paginate: false }
      );
      const barTop = curY + (a5 ? 22 : 24);
      const cellGap = 3;
      const cellW = (w - 20 - cellGap * 9) / 10;
      const cellH = a5 ? 15 : 17;
      for (let step = 1; step <= 10; step += 1) {
        const cx = x0 + 10 + (step - 1) * (cellW + cellGap);
        const active = step === pain;
        const fill = active
          ? painColor
          : (step <= pain ? (pain <= 3 ? '#a7f3d0' : pain <= 6 ? '#fde68a' : '#fecaca') : '#ffffff');
        doc.rect(cx, barTop, cellW, cellH).fillAndStroke(fill, active ? painColor : '#cbd5e1');
        doc.fillColor(active ? '#ffffff' : '#334155').fontSize(a5 ? 7.2 : 8);
        fallbackText(doc, String(step), cx, barTop + 3, cellW, 'center', { paginate: false });
      }
      curY += boxH + 8;
    }

    const drawSectionBox = (title, body, bg = '#f8fafc', stroke = '#cbd5e1', titleColor = '#0f766e') => {
      const content = String(body || '').trim();
      if (!content) return;
      doc.fontSize(baseFont - 0.6);
      const tH = fallbackHeight(doc, title, w - 18);
      doc.fontSize(baseFont);
      const bH = fallbackHeight(doc, content, w - 18);
      const totalH = tH + bH + 16;
      if (curY + totalH > layout.bodyBottom - 36) {
        doc.addPage();
        curY = layout.bodyTop;
      }
      doc.rect(x0, curY, w, totalH).fillAndStroke(bg, stroke);
      doc.fillColor(titleColor).fontSize(baseFont - 0.6);
      fallbackText(doc, title, x0 + 9, curY + 5, w - 18, undefined, { paginate: false });
      doc.fillColor('#0f172a').fontSize(baseFont);
      fallbackText(doc, content, x0 + 9, curY + 7 + tH + 2, w - 18, undefined, { paginate: false });
      curY += totalH + 7;
    };

    drawSectionBox(
      'Clinical & Functional Diagnosis · التشخيص الطبي والوظيفي:',
      clinicalData.physio_diagnosis || clinicalData.diagnosis,
      '#f0fdfa',
      '#99f6e4',
      '#0f766e'
    );

    const romAndStrength = [
      clinicalData.rom ? `Range of Motion (ROM) · مدى الحركة المفصلية: ${clinicalData.rom}` : '',
      clinicalData.muscle_strength ? `Muscle Strength & Functional Score · قوة العضلات والتقييم الوظيفي: ${clinicalData.muscle_strength}` : ''
    ].filter(Boolean).join('\n');
    drawSectionBox(
      'Biomechanical & ROM Assessment · قياس مدى الحركة والقوة العضلية:',
      romAndStrength,
      '#ffffff',
      '#cbd5e1',
      '#0b1f3a'
    );

    const devicesVal = Array.isArray(clinicalData.devices_used)
      ? clinicalData.devices_used.filter(Boolean).join('  ·  ')
      : String(clinicalData.devices_used || '').trim();
    drawSectionBox(
      'Modalities & Rehab Devices Used · الأجهزة والوسائل العلاجية المستخدمة في الجلسة:',
      devicesVal,
      '#f8fafc',
      '#cbd5e1',
      '#0f766e'
    );

    drawSectionBox(
      'Therapeutic Exercises & Home Program · التمارين العلاجية والبرنامج التأهيلي:',
      clinicalData.exercises,
      '#ffffff',
      '#cbd5e1',
      '#0b1f3a'
    );

    drawSectionBox(
      'Clinical Progress & Next Plan · تطور الحالة وخطة الجلسات القادمة:',
      clinicalData.progress_plan,
      '#fffbeb',
      '#fde68a',
      '#b45309'
    );

    if (signer) {
      if (curY + 34 > layout.bodyBottom) {
        doc.addPage();
        curY = layout.bodyTop;
      }
      const sigY = Math.max(curY + 12, layout.bodyBottom - 34);
      doc.fillColor('#1e293b').fontSize(a5 ? 9 : 10);
      fallbackText(doc, `Signed by: ${signer}`, x0, sigY, w, 'right', { paginate: false });
      if (settings.default_doctor_title) {
        doc.fillColor('#475569').fontSize(a5 ? 7.5 : 8.5);
        fallbackText(doc, settings.default_doctor_title, x0, doc.y + 2, w, 'right', { paginate: false });
      }
    }
  } catch (error) {
    doc.end();
    await done;
    throw error;
  }
  doc.end();
  return done;
}

async function renderEntityClaimPdf(entity, claimData, settings, qrPath, logoPath, letterheadPath) {
  const doc = new PDFDocument({ size: 'A4', margin: 45, bufferPages: false });
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    doc.on('error', reject);
  });
  doc.pipe(stream);
  doc.font(fontPath);

  try {
    const entityTypeLabel = entity.entity_type === 'syndicate'
      ? 'Syndicate · نقابة مهنية'
      : entity.entity_type === 'doctor'
        ? 'Referring Doctor · طبيب متعاقد'
        : 'Corporate / Insurance · شركة متعاقدة';
    const periodText = claimData.from && claimData.to
      ? `${claimData.from}  →  ${claimData.to}`
      : 'All Open & Period Items · كشف شامل';
    const items = Array.isArray(claimData.items) ? claimData.items : [];
    const syntheticStudy = {
      modality: 'CLAIM',
      _customDocumentTitle: 'CONTRACTED ENTITY CLAIM STATEMENT · مطالبة مالية وكشف حساب جهة متعاقدة',
      _customFields: [
        [
          ['Contracted Entity · الجهة المتعاقدة', entity.name || '—'],
          ['Entity Type · التصنيف', entityTypeLabel],
          ['Statement Period · فترة المطالبة', periodText]
        ],
        [
          ['Contact / Phone · مسؤول التواصل', [entity.contact_person, entity.phone].filter(Boolean).join(' · ') || '—'],
          ['Items Count · عدد الحالات والباقات', String(items.length)],
          ['Issue Date · تاريخ الإصدار', new Date().toISOString().slice(0, 10)]
        ]
      ]
    };

    const layout = await require('./lib/pdf-letterhead').createPdfLetterhead(
      doc,
      syntheticStudy,
      { ...settings, report_paper_size: 'A4' },
      { qr: qrPath, logo: logoPath, letterhead: letterheadPath },
      { text: fallbackText, height: fallbackHeight }
    );
    const paintPage = () => {
      doc.page.margins.top = layout.bodyTop;
      doc.page.margins.bottom = doc.page.height - layout.bodyBottom;
      doc.page.margins.left = doc.page.margins.right = layout.side;
      layout.paint();
      doc.fillColor('#1e293b');
      doc.x = layout.side;
      doc.y = layout.bodyTop;
    };
    paintPage();
    doc.on('pageAdded', paintPage);

    let curY = layout.bodyTop;
    const x0 = layout.side;
    const w = layout.contentWidth;
    const fmtAmt = (n) => `${(Math.round((Number(n) || 0) * 100) / 100).toFixed(2)} EGP`;

    // 3 Financial Summary Boxes
    const boxGap = 8;
    const boxW = (w - boxGap * 2) / 3;
    const boxH = 38;
    const cards = [
      { label: 'Total Billed · إجمالي الفواتير', val: fmtAmt(claimData.total_amount), bg: '#f8fafc', stroke: '#cbd5e1', color: '#0f172a' },
      { label: 'Paid / Settled · المسدد', val: fmtAmt(claimData.paid_amount), bg: '#ecfdf5', stroke: '#a7f3d0', color: '#047857' },
      { label: 'Net Claim Due · صافي المطالبة المستحقة', val: fmtAmt(claimData.remaining_amount), bg: '#fef2f2', stroke: '#fecaca', color: '#b91c1c' }
    ];
    cards.forEach((c, idx) => {
      const bx = x0 + idx * (boxW + boxGap);
      doc.rect(bx, curY, boxW, boxH).fillAndStroke(c.bg, c.stroke);
      doc.fillColor('#475569').fontSize(7.4);
      fallbackText(doc, c.label, bx + 6, curY + 5, boxW - 12, 'center', { paginate: false });
      doc.fillColor(c.color).fontSize(10.5);
      fallbackText(doc, c.val, bx + 6, curY + 19, boxW - 12, 'center', { paginate: false });
    });
    curY += boxH + 10;

    // Claim Line-Items Table
    const colFracs = [0.13, 0.17, 0.22, 0.22, 0.085, 0.085, 0.09];
    const colWidths = colFracs.map(f => f * w);
    const headers = ['Date', 'Ref / Code', 'Patient · المريض', 'Service · الفحص/الباقة', 'Total', 'Paid', 'Due · المتبقي'];

    const drawHeader = (topY) => {
      const hH = 22;
      doc.rect(x0, topY, w, hH).fillAndStroke('#0b1f3a', '#0b1f3a');
      let cx = x0;
      headers.forEach((h, idx) => {
        doc.fillColor('#ffffff').fontSize(7.6);
        fallbackText(doc, h, cx + 3, topY + 6, colWidths[idx] - 6, 'center', { paginate: false });
        cx += colWidths[idx];
      });
      return topY + hH;
    };

    curY = drawHeader(curY);
    if (!items.length) {
      doc.rect(x0, curY, w, 24).fillAndStroke('#ffffff', '#cbd5e1');
      doc.fillColor('#64748b').fontSize(9);
      fallbackText(doc, 'لا توجد حركات مسجلة ضمن الفترة المحددة · No items in selected range', x0 + 8, curY + 6, w - 16, 'center', { paginate: false });
      curY += 24;
    } else {
      items.forEach((it, idx) => {
        const cells = [
          String(it.created_at || '').slice(0, 10) || '—',
          it.ref_code || '—',
          it.patient_name || '—',
          it.service_name || '—',
          String(Math.round((Number(it.total_amount) || 0) * 100) / 100),
          String(Math.round((Number(it.paid_amount) || 0) * 100) / 100),
          String(Math.round((Number(it.remaining_amount) || 0) * 100) / 100)
        ];
        doc.fontSize(8.2);
        const heights = cells.map((v, cIdx) => fallbackHeight(doc, String(v), colWidths[cIdx] - 6));
        const rowH = Math.max(20, Math.max(...heights) + 8);
        if (curY + rowH > layout.bodyBottom - 48) {
          doc.addPage();
          curY = drawHeader(layout.bodyTop);
        }
        const duePositive = Number(it.remaining_amount) > 0;
        doc.rect(x0, curY, w, rowH).fillAndStroke(idx % 2 === 0 ? '#ffffff' : '#f8fafc', '#e2e8f0');
        let cx = x0;
        cells.forEach((v, cIdx) => {
          doc.fillColor(cIdx === 6 && duePositive ? '#b91c1c' : '#1e293b').fontSize(8.2);
          fallbackText(doc, String(v), cx + 3, curY + 4, colWidths[cIdx] - 6, cIdx === 2 || cIdx === 3 ? undefined : 'center', { paginate: false });
          cx += colWidths[cIdx];
        });
        curY += rowH;
      });
    }

    if (curY + 42 > layout.bodyBottom) {
      doc.addPage();
      curY = layout.bodyTop;
    }
    const sigY = Math.max(curY + 14, layout.bodyBottom - 36);
    doc.fillColor('#334155').fontSize(8.8);
    fallbackText(doc, 'Financial Administration · اعتماد الإدارة المالية: ______________________', x0, sigY, w * 0.48, 'left', { paginate: false });
    fallbackText(doc, 'Entity Stamp & Signature · توقيع وختم الجهة: ______________________', x0 + w * 0.52, sigY, w * 0.48, 'right', { paginate: false });
  } catch (error) {
    doc.end();
    await done;
    throw error;
  }
  doc.end();
  return done;
}

async function renderCommissionStatementPdf(statementData, settings, qrPath, logoPath, letterheadPath) {
  const doc = new PDFDocument({ size: 'A4', margin: 45, bufferPages: false });
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    doc.on('error', reject);
  });
  doc.pipe(stream);
  doc.font(fontPath);

  try {
    const kindLabel = statementData.kind === 'referring'
      ? 'Referring Doctor · طبيب مُحوِّل'
      : 'Performing Provider · القائم بالخدمة (طبيب / أخصائي)';
    const periodText = statementData.from && statementData.to
      ? `${statementData.from}  →  ${statementData.to}`
      : 'All Eligible Cases · كشف شامل';
    const items = Array.isArray(statementData.items) ? statementData.items : [];
    const syntheticStudy = {
      modality: 'COMMISSION',
      _customDocumentTitle: 'PROVIDER & DOCTOR COMMISSION STATEMENT · كشف حساب مستحقات ونسب الأطباء والأخصائيين',
      _customFields: [
        [
          ['Beneficiary · المستفيد', statementData.target_name || '—'],
          ['Category · الصفة', kindLabel],
          ['Statement Period · الفترة الزمنية', periodText]
        ],
        [
          ['Default Rule · القاعدة الافتراضية', statementData.default_rule_label || '—'],
          ['Cases Count · عدد الحالات', String(items.length)],
          ['Issue Date · تاريخ الإصدار', new Date().toISOString().slice(0, 10)]
        ]
      ]
    };

    const layout = await require('./lib/pdf-letterhead').createPdfLetterhead(
      doc,
      syntheticStudy,
      { ...settings, report_paper_size: 'A4' },
      { qr: qrPath, logo: logoPath, letterhead: letterheadPath },
      { text: fallbackText, height: fallbackHeight }
    );
    const paintPage = () => {
      doc.page.margins.top = layout.bodyTop;
      doc.page.margins.bottom = doc.page.height - layout.bodyBottom;
      doc.page.margins.left = doc.page.margins.right = layout.side;
      layout.paint();
      doc.fillColor('#1e293b');
      doc.x = layout.side;
      doc.y = layout.bodyTop;
    };
    paintPage();
    doc.on('pageAdded', paintPage);

    let curY = layout.bodyTop;
    const x0 = layout.side;
    const w = layout.contentWidth;
    const fmtAmt = (n) => `${(Math.round((Number(n) || 0) * 100) / 100).toFixed(2)} EGP`;

    const boxGap = 8;
    const boxW = (w - boxGap * 2) / 3;
    const boxH = 38;
    const cards = [
      { label: 'Total Service Value · إجمالي قيمة الخدمات', val: fmtAmt(statementData.total_revenue), bg: '#f8fafc', stroke: '#cbd5e1', color: '#0f172a' },
      { label: 'Total Entitlement · إجمالي المستحقات', val: fmtAmt(statementData.total_commission), bg: '#f0fdfa', stroke: '#99f6e4', color: '#0f766e' },
      { label: 'Unpaid Balance · الرصيد غير المسوّى', val: fmtAmt(statementData.unpaid_commission), bg: '#fffbeb', stroke: '#fde68a', color: '#b45309' }
    ];
    cards.forEach((c, idx) => {
      const bx = x0 + idx * (boxW + boxGap);
      doc.rect(bx, curY, boxW, boxH).fillAndStroke(c.bg, c.stroke);
      doc.fillColor('#475569').fontSize(7.4);
      fallbackText(doc, c.label, bx + 6, curY + 5, boxW - 12, 'center', { paginate: false });
      doc.fillColor(c.color).fontSize(10.5);
      fallbackText(doc, c.val, bx + 6, curY + 19, boxW - 12, 'center', { paginate: false });
    });
    curY += boxH + 10;

    const colFracs = [0.13, 0.16, 0.21, 0.22, 0.09, 0.10, 0.09];
    const colWidths = colFracs.map(f => f * w);
    const headers = ['Date', 'Accession', 'Patient · المريض', 'Service · الخدمة', 'Price', 'Rule · النسبة', 'Commission'];

    const drawHeader = (topY) => {
      const hH = 22;
      doc.rect(x0, topY, w, hH).fillAndStroke('#0b1f3a', '#0b1f3a');
      let cx = x0;
      headers.forEach((h, idx) => {
        doc.fillColor('#ffffff').fontSize(7.6);
        fallbackText(doc, h, cx + 3, topY + 6, colWidths[idx] - 6, 'center', { paginate: false });
        cx += colWidths[idx];
      });
      return topY + hH;
    };

    curY = drawHeader(curY);
    if (!items.length) {
      doc.rect(x0, curY, w, 24).fillAndStroke('#ffffff', '#cbd5e1');
      doc.fillColor('#64748b').fontSize(9);
      fallbackText(doc, 'لا توجد حالات ضمن الفترة المحددة · No cases in selected range', x0 + 8, curY + 6, w - 16, 'center', { paginate: false });
      curY += 24;
    } else {
      items.forEach((it, idx) => {
        const cells = [
          String(it.created_at || '').slice(0, 10) || '—',
          it.accession_number || '—',
          it.patient_name || '—',
          it.study_name || '—',
          String(Math.round((Number(it.price) || 0) * 100) / 100),
          it.rule_label || '—',
          String(Math.round((Number(it.commission_amount) || 0) * 100) / 100)
        ];
        doc.fontSize(8.2);
        const heights = cells.map((v, cIdx) => fallbackHeight(doc, String(v), colWidths[cIdx] - 6));
        const rowH = Math.max(20, Math.max(...heights) + 8);
        if (curY + rowH > layout.bodyBottom - 48) {
          doc.addPage();
          curY = drawHeader(layout.bodyTop);
        }
        doc.rect(x0, curY, w, rowH).fillAndStroke(idx % 2 === 0 ? '#ffffff' : '#f8fafc', '#e2e8f0');
        let cx = x0;
        cells.forEach((v, cIdx) => {
          doc.fillColor(cIdx === 6 ? '#0f766e' : '#1e293b').fontSize(8.2);
          fallbackText(doc, String(v), cx + 3, curY + 4, colWidths[cIdx] - 6, cIdx === 2 || cIdx === 3 ? undefined : 'center', { paginate: false });
          cx += colWidths[cIdx];
        });
        curY += rowH;
      });
    }

    if (curY + 42 > layout.bodyBottom) {
      doc.addPage();
      curY = layout.bodyTop;
    }
    const sigY = Math.max(curY + 14, layout.bodyBottom - 36);
    doc.fillColor('#334155').fontSize(8.8);
    fallbackText(doc, 'Financial Administration · اعتماد الإدارة المالية: ______________________', x0, sigY, w * 0.48, 'left', { paginate: false });
    fallbackText(doc, 'Beneficiary Signature · توقيع المستفيد بالاستلام: ______________________', x0 + w * 0.52, sigY, w * 0.48, 'right', { paginate: false });
  } catch (error) {
    doc.end();
    await done;
    throw error;
  }
  doc.end();
  return done;
}

async function renderReport(study, settings, html, signer, qrPath, logoPath, letterheadPath, options = null) {
  const clinicalData = options && options.clinicalData && typeof options.clinicalData === 'object'
    ? options.clinicalData
    : null;
  const effectiveMode = String((settings && (settings.facility_mode || settings.facility_type)) || 'radiology').toLowerCase();
  const studyMod = String((study && study.modality) || '').toUpperCase();

  const isLabCase = studyMod === 'LAB' || effectiveMode === 'lab' || (clinicalData && clinicalData.department === 'lab');
  if (isLabCase && clinicalData && Array.isArray(clinicalData.lab_rows) && clinicalData.lab_rows.length > 0) {
    return {
      bytes: await renderStructuredLabPdf(study, settings, html, signer, qrPath, logoPath, letterheadPath, clinicalData),
      renderer: 'lab-pdf'
    };
  }

  const isClinicCase = studyMod === 'CLINIC' || effectiveMode === 'clinic' || (clinicalData && clinicalData.department === 'clinic');
  if (
    isClinicCase &&
    clinicalData &&
    ((Array.isArray(clinicalData.medications) && clinicalData.medications.length > 0) ||
      Boolean(clinicalData.diagnosis) ||
      Boolean(clinicalData.chief_complaint))
  ) {
    return {
      bytes: await renderStructuredPrescriptionPdf(study, settings, html, signer, qrPath, logoPath, letterheadPath, clinicalData),
      renderer: 'prescription-pdf'
    };
  }

  const isPhysioCase = studyMod === 'PHYSIO' || effectiveMode === 'physio' || (clinicalData && clinicalData.department === 'physio');
  if (
    isPhysioCase &&
    clinicalData &&
    (Boolean(clinicalData.physio_diagnosis) ||
      Boolean(clinicalData.rom) ||
      Boolean(clinicalData.devices_used) ||
      Boolean(clinicalData.exercises) ||
      Boolean(clinicalData.progress_plan) ||
      Number.isFinite(Number(clinicalData.pain_scale)))
  ) {
    return {
      bytes: await renderStructuredPhysioPdf(study, settings, html, signer, qrPath, logoPath, letterheadPath, clinicalData),
      renderer: 'physio-pdf'
    };
  }

  // Do not hand untrusted uploaded Office data to LibreOffice. Rebuild a clean
  // DOCX from sanitized text in a private directory with a disposable profile.
  const typography = parseReportTypography(html, options);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ris-word-render-'));
  try {
    const input = path.join(dir, 'report.docx');
    try {
      // Word generation is part of the optional Office path too. Its failure
      // must not prevent the independent server PDF renderer from being tried.
      await fsp.writeFile(input, await makeDocx(study, settings, html, signer, { logo: logoPath, qr: qrPath, letterhead: letterheadPath }, null, typography), { mode: 0o600 });
      const profile = pathToFileURL(path.join(dir, 'profile')).href;
      const soffice = resolveSoffice() || 'soffice';
      await execFileAsync(soffice, [`-env:UserInstallation=${profile}`, '--headless', '--convert-to', 'pdf', '--outdir', dir, input], { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true });
      let pdf = await fsp.readFile(path.join(dir, 'report.pdf'));
      let loaded = await PdfLib.load(pdf);
      if (typography.singlePageFit && loaded.getPageCount() > 1) {
        const tighter = {
          singlePageFit: true,
          fontSizePt: Math.max(6, (typography.fontSizePt || 10) * 0.82),
          lineHeight: 1.04
        };
        await fsp.writeFile(input, await makeDocx(study, settings, html, signer, { logo: logoPath, qr: qrPath, letterhead: letterheadPath }, null, tighter), { mode: 0o600 });
        await execFileAsync(soffice, [`-env:UserInstallation=${profile}`, '--headless', '--convert-to', 'pdf', '--outdir', dir, input], { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true });
        pdf = await fsp.readFile(path.join(dir, 'report.pdf'));
        loaded = await PdfLib.load(pdf);
        if (loaded.getPageCount() > 1) {
          return { bytes: await fallbackReport(study, settings, html, signer, qrPath, logoPath, letterheadPath, { ...options, singlePageFit: true }), renderer: 'fallback' };
        }
      }
      // The clean DOCX already has repeating native stationery and its QR.
      // Do not prepend a second, empty cover or duplicate the signer/contact data.
      return { bytes: Buffer.from(pdf), renderer: 'libreoffice' };
    } catch (error) {
      // Keep the reason so "why was the fallback renderer used?" can be answered.
      const reason = error && error.code === 'ENOENT' ? 'LibreOffice (soffice) not found' : (error && error.message) || String(error);
      console.warn(`LibreOffice conversion unavailable; using fallback PDF renderer: ${String(reason).slice(0, 300)}`);
      return { bytes: await fallbackReport(study, settings, html, signer, qrPath, logoPath, letterheadPath, options), renderer: 'fallback' };
    }
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
}
async function mergeAttachments(report, images = [], documents = []) {
  const output = await PdfLib.create();
  const source = await PdfLib.load(report);
  for (const page of await output.copyPages(source, source.getPageIndices())) output.addPage(page);
  for (const image of images) {
    // Supports JPG, PNG, and server-generated WebP previews seamlessly.
    const sharp = require('sharp');
    const bytes = await sharp(image).rotate().jpeg({ quality: 92 }).toBuffer();
    const embedded = await output.embedJpg(bytes); const page = output.addPage([595.28, 841.89]);
    const scaled = embedded.scaleToFit(515, 760);
    page.drawImage(embedded, { x: (595.28 - scaled.width) / 2, y: (841.89 - scaled.height) / 2, width: scaled.width, height: scaled.height });
  }
  for (const document of documents) {
    const rawPdf = Buffer.isBuffer(document) ? document : await fsp.readFile(document);
    const pdf = await PdfLib.load(rawPdf);
    for (const page of await output.copyPages(pdf, pdf.getPageIndices())) output.addPage(page);
  }
  return Buffer.from(await output.save());
}
module.exports = { makeDocx, importDocx, renderReport, renderEntityClaimPdf, renderCommissionStatementPdf, mergeAttachments, plainText, readDocxCustomProperties, parseReportTypography };
