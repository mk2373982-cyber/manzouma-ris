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
    `Patient: ${study.full_name || ''}   Age: ${study.age ?? '-'}   Sex: ${study.gender || '-'}`,
    `Date: ${(study.created_at || '').slice(0, 10)}   ID: ${study.patient_code || ''}   Accession: ${study.accession_number || ''}`,
    `Examination: ${study.study_name || ''} (${study.modality || ''})`].filter(Boolean);
}

function htmlBlocks(html) {
  const root = parseDocument(html || '');
  const blocks = [];
  function runs(node, style = {}) {
    if (node.type === 'text') return [new TextRun({ text: node.data, ...style })];
    if (node.name === 'br') return [new TextRun({ text: '', break: 1 })];
    const next = { ...style };
    if (['b', 'strong'].includes(node.name)) next.bold = true;
    if (['i', 'em'].includes(node.name)) next.italics = true;
    if (node.name === 'u') next.underline = {};
    return (node.children || []).flatMap(child => runs(child, next));
  }
  function walk(node) {
    if (node.name === 'table') {
      const rows = [];
      function collectRows(item) {
        if (item.name === 'tr') {
          const cells = (item.children || []).filter(cell => ['td', 'th'].includes(cell.name));
          if (cells.length) rows.push(new TableRow({ children: cells.map(cell => new TableCell({ children: [new Paragraph({ children: runs(cell) })] })) }));
        } else (item.children || []).forEach(collectRows);
      }
      collectRows(node);
      if (rows.length) blocks.push(new Table({ rows }));
    } else if (['p', 'li', 'h1', 'h2', 'h3', 'h4'].includes(node.name)) {
      blocks.push(new Paragraph({ children: runs(node) }));
    } else if (node.type === 'text' && node.data.trim()) {
      blocks.push(new Paragraph({ children: runs(node) }));
    } else (node.children || []).forEach(walk);
  }
  (root.children || []).forEach(walk);
  return blocks.length ? blocks : [new Paragraph(' ')];
}
async function makeDocx(study, settings, html, signer = '', assets = null, customProps = null) {
  const { makeBrandedWord, normalizeCustomProperties } = require('./lib/word-letterhead');
  if (assets) return makeBrandedWord(study, settings, htmlBlocks(html), signer, assets, customProps);
  const customProperties = normalizeCustomProperties(customProps);
  const header = details(study, settings).map(text => new Paragraph({ children: [new TextRun({ text, bold: true })] }));
  const footer = signer ? [new Paragraph({ children: [new TextRun({ text: `Signed by: ${signer}`, bold: true })] })] : [];
  return Packer.toBuffer(new Document({
    ...(customProperties.length ? { customProperties } : {}),
    sections: [{ headers: { default: new Header({ children: header }) },
      footers: { default: new Footer({ children: footer }) }, children: htmlBlocks(html) }]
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

function fallbackHeight(doc, value, width) {
  return String(value || '').split('\n').reduce((total, text) => total +
    wrapFallbackParagraph(doc, text, width, text ? bidi.getEmbeddingLevels(text) : null).length * doc.currentLineHeight(true), 0);
}

function fallbackText(doc, value, x, y, width, alignment, { paginate = true } = {}) {
  const paragraphs = String(value || '').replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\t/g, '    ').split('\n');
  doc.x = x; doc.y = y;
  for (const text of paragraphs) {
    const embedding = text ? bidi.getEmbeddingLevels(text) : null;
    const rtl = Boolean(embedding?.paragraphs[0]?.level & 1);
    for (const [start, end] of wrapFallbackParagraph(doc, text, width, embedding)) {
      const height = doc.currentLineHeight(true);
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

async function fallbackReport(study, settings, html, signer, qrPath, logoPath, letterheadPath) {
  const doc = new PDFDocument({ size: settings.report_paper_size === 'A5' ? 'A5' : 'A4', margin: 45, bufferPages: false });
  const stream = new PassThrough(); const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const done = new Promise((resolve, reject) => { stream.on('end', () => resolve(Buffer.concat(chunks))); stream.on('error', reject); doc.on('error', reject); });
  doc.pipe(stream); doc.font(fontPath);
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
    doc.fillColor('#1e293b').fontSize(11);
    fallbackText(doc, plainText(html), layout.side, layout.bodyTop, layout.contentWidth);
    if (signer) {
      doc.moveDown(2).fontSize(11);
      fallbackText(doc, `Signed by: ${signer}`, layout.side, doc.y, layout.contentWidth, 'right');
      if (settings.default_doctor_title) {
        doc.fontSize(9);
        fallbackText(doc, settings.default_doctor_title, layout.side, doc.y + 4, layout.contentWidth, 'right');
      }
    }
  } catch (error) {
    doc.end(); await done;
    throw error;
  }
  doc.end(); return done;
}
async function renderReport(study, settings, html, signer, qrPath, logoPath, letterheadPath) {
  // Do not hand untrusted uploaded Office data to LibreOffice. Rebuild a clean
  // DOCX from sanitized text in a private directory with a disposable profile.
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ris-word-render-'));
  try {
    const input = path.join(dir, 'report.docx');
    try {
      // Word generation is part of the optional Office path too. Its failure
      // must not prevent the independent server PDF renderer from being tried.
      await fsp.writeFile(input, await makeDocx(study, settings, html, signer, { logo: logoPath, qr: qrPath, letterhead: letterheadPath }), { mode: 0o600 });
      const profile = pathToFileURL(path.join(dir, 'profile')).href;
      const soffice = resolveSoffice() || 'soffice';
      await execFileAsync(soffice, [`-env:UserInstallation=${profile}`, '--headless', '--convert-to', 'pdf', '--outdir', dir, input], { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true });
      const pdf = await fsp.readFile(path.join(dir, 'report.pdf'));
      await PdfLib.load(pdf);
      // The clean DOCX already has repeating native stationery and its QR.
      // Do not prepend a second, empty cover or duplicate the signer/contact data.
      return { bytes: Buffer.from(pdf), renderer: 'libreoffice' };
    } catch (error) {
      // Keep the reason so "why was the fallback renderer used?" can be answered.
      const reason = error && error.code === 'ENOENT' ? 'LibreOffice (soffice) not found' : (error && error.message) || String(error);
      console.warn(`LibreOffice conversion unavailable; using fallback PDF renderer: ${String(reason).slice(0, 300)}`);
      return { bytes: await fallbackReport(study, settings, html, signer, qrPath, logoPath, letterheadPath), renderer: 'fallback' };
    }
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
}
async function mergeAttachments(report, images, documents) {
  const output = await PdfLib.create();
  const source = await PdfLib.load(report);
  for (const page of await output.copyPages(source, source.getPageIndices())) output.addPage(page);
  for (const image of images) {
    // Images passed by the caller are validated, server-generated WebP previews.
    const sharp = require('sharp');
    const bytes = await sharp(image).jpeg({ quality: 90 }).toBuffer();
    const embedded = await output.embedJpg(bytes); const page = output.addPage([595.28, 841.89]);
    const scaled = embedded.scaleToFit(515, 760);
    page.drawImage(embedded, { x: (595.28 - scaled.width) / 2, y: (841.89 - scaled.height) / 2, width: scaled.width, height: scaled.height });
  }
  for (const document of documents) {
    const pdf = await PdfLib.load(await fsp.readFile(document));
    for (const page of await output.copyPages(pdf, pdf.getPageIndices())) output.addPage(page);
  }
  return Buffer.from(await output.save());
}
module.exports = { makeDocx, importDocx, renderReport, mergeAttachments, plainText, readDocxCustomProperties };
