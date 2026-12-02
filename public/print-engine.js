/*
 * print-engine.js — Unified Case PDF builder + Word (.docx) importer.
 *
 * Works 100% offline (all assets are served locally from /vendor). Two jobs:
 *
 *   1. buildUnifiedCasePdf(studies, options)
 *      Assembles ONE final PDF using pdf-lib:
 *        • the medical report (paginated, with repeating header/footer + page X/Y),
 *        • organised pages of the uploaded exam images (1–2 per A4 with the
 *          patient name + accession number),
 *        • any attached PDF documents (vector pages copied in natively).
 *      The report/image pages are rasterized with html2canvas (so Arabic rich
 *      text and tables render exactly as authored) and embedded as JPEG pages;
 *      pdf-lib is the orchestration / merge engine that produces the single file.
 *
 *   2. importDocx(file) → HTML
 *      Parses a .docx (OOXML zip) with the browser's DecompressionStream and
 *      converts paragraphs, runs (bold/italic/underline/colour/size), headings,
 *      lists and tables into the same HTML the editor understands.
 */
(function () {
  'use strict';

  var RIS = (window.RIS = window.RIS || {});
  var PT_PER_MM = 72 / 25.4;

  function escapeHtml(value) {
    if (RIS.escapeHtml) return RIS.escapeHtml(value);
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getLib() {
    if (typeof window.PDFLib === 'undefined') {
      throw new Error('مكتبة pdf-lib غير محمّلة — أعد تحميل الصفحة.');
    }
    return window.PDFLib;
  }

  function settings(override) {
    var cfg = Object.assign({}, (typeof RIS.getCenterSettings === 'function' ? RIS.getCenterSettings() : {}) || {}, override || {});
    cfg.report_paper_size = cfg.report_paper_size === 'A5' ? 'A5' : 'A4';
    return cfg;
  }

  function pageDims(cfg) {
    return cfg.report_paper_size === 'A5' ? { w: 148, h: 210 } : { w: 210, h: 297 };
  }

  function mmToPt(mm) { return mm * PT_PER_MM; }

  function safeUrl(rawUrl) {
    if (!rawUrl) throw new Error('رابط ملف غير صالح.');
    var url = new URL(rawUrl, location.origin);
    if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) {
      throw new Error('رابط ملف خارجي غير مسموح به.');
    }
    return url.href;
  }

  function makeStage() {
    var el = document.createElement('div');
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:absolute;left:-15000px;top:0;width:max-content;pointer-events:none;background:#fff;';
    document.body.appendChild(el);
    return el;
  }

  async function waitReady(el) {
    if (document.fonts && document.fonts.ready) { try { await document.fonts.ready; } catch (_) {} }
    await Promise.all(Array.from(el.querySelectorAll('img')).map(function (img) {
      return new Promise(function (resolve) {
        if (img.complete) return resolve();
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      });
    }));
    await new Promise(function (resolve) { requestAnimationFrame(resolve); });
  }

  function assertImagesLoaded(pageEl) {
    var images = pageEl.querySelectorAll('img');
    for (var i = 0; i < images.length; i++) {
      if (!images[i].complete || !images[i].naturalWidth) {
        throw new Error('تعذر تحميل إحدى صور الفحص؛ لم يتم حفظ PDF ناقص.');
      }
    }
  }

  async function rasterizePage(pageEl, widthMm) {
    if (typeof window.html2canvas !== 'function') {
      throw new Error('تعذر تحميل مكتبة رسم الورقة (html2canvas).');
    }
    return window.html2canvas(pageEl, {
      scale: 2,
      useCORS: true,
      backgroundColor: '#ffffff',
      logging: false,
      windowWidth: Math.ceil((widthMm * 96) / 25.4)
    });
  }

  function canvasToJpgBytes(canvas) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(async function (blob) {
        if (!blob) return reject(new Error('فشل تحويل الورقة إلى صورة.'));
        try { resolve(new Uint8Array(await blob.arrayBuffer())); } catch (e) { reject(e); }
      }, 'image/jpeg', 0.95);
    });
  }

  async function fetchBytes(url) {
    var abs = safeUrl(url);
    var res = await fetch(abs, {
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'XMLHttpRequest' }
    });
    if (!res.ok) throw new Error('فشل تحميل الملف (' + res.status + ').');
    return new Uint8Array(await res.arrayBuffer());
  }

  async function fetchAttachments(study, options) {
    options = options || {};
    var images = Array.isArray(study.images) ? study.images
      : (Array.isArray(options.images) ? options.images : null);
    var documents = Array.isArray(study.documents) ? study.documents
      : (Array.isArray(options.documents) ? options.documents : null);
    if (images === null || documents === null) {
      try {
        var data = await RIS.apiFetch('/api/studies/' + encodeURIComponent(study.id) + '/images');
        if (images === null) images = (data && data.images) || [];
        if (documents === null) documents = (data && data.documents) || [];
      } catch (_) {
        throw new Error('تعذر تحميل قائمة المرفقات؛ لن يتم إنشاء ملف ناقص.');
      }
    }
    return { images: images || [], documents: documents || [] };
  }

  function buildImagePages(cfg, images, study) {
    var dims = pageDims(cfg);
    var perPage = 2;
    var pages = [];
    for (var i = 0; i < images.length; i += perPage) {
      var group = images.slice(i, i + perPage);
      var sheet = document.createElement('div');
      sheet.className = 'alamal-a4-sheet configured-sheet alamal-a4-page';
      sheet.style.setProperty('--paper-w', dims.w + 'mm');
      sheet.style.setProperty('--paper-h', dims.h + 'mm');
      sheet.style.cssText += ';box-sizing:border-box;background:#fff;display:flex;flex-direction:column;';
      sheet.dataset.imgCount = String(group.length);
      var header =
        '<div style="display:flex;justify-content:space-between;align-items:center;padding:8mm 10mm 2mm;' +
        'font-size:12px;font-weight:700;color:#0f3b68;" dir="auto">' +
        '<span>' + escapeHtml(study.full_name || '') + '</span>' +
        '<span style="font-family:monospace;font-weight:700;">' + escapeHtml(study.accession_number || '') + '</span>' +
        '</div>';
      var items = group.map(function (img, idx) {
        var abs = safeUrl(img.url || img.path || '');
        var n = i + idx + 1;
        return (
          '<div style="flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:0 10mm;">' +
          '<img src="' + escapeHtml(abs) + '" style="max-width:100%;max-height:100%;object-fit:contain;box-shadow:0 1px 6px rgba(0,0,0,.15);" alt="" />' +
          '<div style="margin-top:3mm;font-size:9px;color:#64748b;direction:ltr;">Image ' + n + ' / ' + images.length + '</div>' +
          '</div>'
        );
      }).join('<div style="height:5mm"></div>');
      var body = '<div style="flex:1;min-height:0;display:flex;flex-direction:column;gap:4mm;padding-bottom:8mm;">' + items + '</div>';
      sheet.innerHTML = header + body;
      pages.push(sheet);
    }
    return pages;
  }

  async function buildUnifiedCasePdf(studies, options) {
    options = options || {};
    if (!Array.isArray(studies) || !studies.length || studies.some(function (s) { return !s || !s.id; })) {
      throw new Error('بيانات الحالة غير مكتملة.');
    }
    var lib = getLib();
    var progress = typeof options.onProgress === 'function' ? options.onProgress : function () {};
    if (typeof RIS.loadCenterSettings === 'function') {
      // Refresh the cached facility settings (paper size, margins) before rendering.
      try { await RIS.loadCenterSettings(true); } catch (_) {}
    }
    var cfg = settings(options.override);
    var dims = pageDims(cfg);
    var content = options.content || 'all';
    var includeReport = ['report', 'report_images', 'report_documents', 'all'].indexOf(content) !== -1;
    var includeImages = ['images', 'report_images', 'all'].indexOf(content) !== -1;
    var includeDocuments = ['documents', 'report_documents', 'all'].indexOf(content) !== -1;
    if (!includeReport && !includeImages && !includeDocuments) {
      throw new Error('المحتوى المطلوب لا يحتوي على أي عنصر قابل للتصدير.');
    }

    var merged = await lib.PDFDocument.create();
    var pageCount = 0, imageCount = 0, documentCount = 0, studyCount = studies.length;

    async function addCanvasPage(canvas) {
      var bytes = await canvasToJpgBytes(canvas);
      var jpg = await merged.embedJpg(bytes);
      var page = merged.addPage([mmToPt(dims.w), mmToPt(dims.h)]);
      page.drawImage(jpg, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
      pageCount += 1;
      canvas.width = 1; canvas.height = 1;
    }

    for (var s = 0; s < studies.length; s++) {
      var study = studies[s];
      var doctorName = options.doctorName || study.signed_by_name || study.assigned_doctor_name || '';

      if (includeReport) {
        progress('تجهيز صفحات التقرير الطبي…');
        if (typeof RIS.paginateConfiguredReport !== 'function') {
          throw new Error('مكوّن ترقيم صفحات التقرير غير متاح.');
        }
        var reserve = study.status === 'completed' || study.include_signature;
        // Shared pagination renders the configured contact QR (never a verification token)
        // and waitReady below ensures the local branding image is ready before rasterizing.
        var pages = await RIS.paginateConfiguredReport(study, doctorName, cfg, { reserveApprovalSpace: reserve });
        var rHost = makeStage();
        try {
          for (var p = 0; p < pages.length; p++) {
            rHost.appendChild(pages[p]);
            await waitReady(rHost);
            var rc = await rasterizePage(pages[p], dims.w);
            await addCanvasPage(rc);
          }
        } finally { rHost.remove(); }
      }

      if (includeImages || includeDocuments) {
        var att = await fetchAttachments(study, options);
        if (includeImages && att.images.length) {
          progress('إضافة ' + att.images.length + ' صورة فحص…');
          var iHost = makeStage();
          try {
            var imgPages = buildImagePages(cfg, att.images, study);
            for (var ip = 0; ip < imgPages.length; ip++) {
              iHost.appendChild(imgPages[ip]);
              await waitReady(iHost);
              // A broken image would leave a blank gap in a medical record; refuse
              // to produce the file instead of saving an incomplete PDF.
              assertImagesLoaded(imgPages[ip]);
              var ic = await rasterizePage(imgPages[ip], dims.w);
              await addCanvasPage(ic);
              imageCount += Number(imgPages[ip].dataset.imgCount) || 1;
            }
          } finally { iHost.remove(); }
        }
        if (includeDocuments && att.documents.length) {
          progress('إضافة ' + att.documents.length + ' ملف PDF مرفق…');
          for (var d = 0; d < att.documents.length; d++) {
            try {
              var docBytes = await fetchBytes(att.documents[d].url);
              var srcDoc = await lib.PDFDocument.load(docBytes, { ignoreEncryption: true });
              var copied = await merged.copyPages(srcDoc, srcDoc.getPageIndices());
              for (var cp = 0; cp < copied.length; cp++) { merged.addPage(copied[cp]); pageCount += 1; }
              documentCount += 1;
            } catch (_) {
              throw new Error('تعذر دمج أحد مرفقات PDF؛ أصلح الملف قبل متابعة التصدير.');
            }
          }
        }
      }
    }

    if (Array.isArray(options.extraDocuments)) {
      progress('إضافة أرشيف المريض…');
      for (var e = 0; e < options.extraDocuments.length; e++) {
        try {
          var exBytes = await fetchBytes(options.extraDocuments[e].url);
          var exDoc = await lib.PDFDocument.load(exBytes, { ignoreEncryption: true });
          var exCopied = await merged.copyPages(exDoc, exDoc.getPageIndices());
          for (var ec = 0; ec < exCopied.length; ec++) { merged.addPage(exCopied[ec]); pageCount += 1; }
          documentCount += 1;
        } catch (_) {
          throw new Error('تعذر دمج أحد ملفات أرشيف المريض؛ لم يتم حفظ PDF ناقص.');
        }
      }
    }

    progress('حفظ الملف الموحّد…');
    var bytes = await merged.save();
    var filename = String(options.filename ||
      (studies[0].full_name || 'Patient') + '_' + (studies.length > 1 ? 'ملف_طبي' : (studies[0].study_name || 'Report')))
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 150).replace(/\.pdf$/i, '') + '.pdf';
    var blob = new Blob([bytes], { type: 'application/pdf' });
    return {
      bytes: bytes,
      blob: blob,
      filename: filename,
      pageCount: pageCount,
      imageCount: imageCount,
      documentCount: documentCount,
      studyCount: studyCount
    };
  }

  /* ───────────────────────── Word (.docx) importer ───────────────────────── */

  async function inflateRaw(bytes) {
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    var ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  function readZipEntries(buffer) {
    var dv = new DataView(buffer);
    var u8 = new Uint8Array(buffer);
    var eocd = -1;
    for (var i = u8.length - 22; i >= 0; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ملف غير صالح (ليس مستند Word).');
    var total = dv.getUint16(eocd + 10, true);
    var cdOffset = dv.getUint32(eocd + 16, true);
    var entries = [];
    var p = cdOffset;
    for (var n = 0; n < total; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      var method = dv.getUint16(p + 10, true);
      var compressedSize = dv.getUint32(p + 20, true);
      var fnLen = dv.getUint16(p + 28, true);
      var extraLen = dv.getUint16(p + 30, true);
      var commentLen = dv.getUint16(p + 32, true);
      var localOffset = dv.getUint32(p + 42, true);
      var name = new TextDecoder('utf-8').decode(u8.subarray(p + 46, p + 46 + fnLen));
      var lfnLen = dv.getUint16(localOffset + 26, true);
      var lextraLen = dv.getUint16(localOffset + 28, true);
      var dataStart = localOffset + 30 + lfnLen + lextraLen;
      var compressed = u8.subarray(dataStart, dataStart + compressedSize);
      entries.push({ name: name, method: method, compressed: compressed });
      p += 46 + fnLen + extraLen + commentLen;
    }
    return entries;
  }

  function mapAlign(val) {
    if (val === 'right') return 'right';
    if (val === 'center') return 'center';
    if (val === 'both' || val === 'justify') return 'justify';
    return 'left';
  }

  function runsToHtml(container) {
    var runs = container.getElementsByTagName('w:r');
    var out = '';
    for (var r = 0; r < runs.length; r++) {
      var run = runs[r];
      var rPr = run.getElementsByTagName('w:rPr')[0];
      var bold = false, italic = false, underline = false, color = '', sz = '';
      if (rPr) {
        bold = !!rPr.getElementsByTagName('w:b')[0];
        italic = !!rPr.getElementsByTagName('w:i')[0];
        var u = rPr.getElementsByTagName('w:u')[0];
        if (u) { var uv = u.getAttribute('w:val'); underline = !uv || (uv !== 'none' && uv !== '0'); }
        var c = rPr.getElementsByTagName('w:color')[0];
        if (c) { var cv = c.getAttribute('w:val'); if (cv && cv !== 'auto' && cv !== '000000') color = '#' + cv; }
        var s = rPr.getElementsByTagName('w:sz')[0];
        if (s) { var sv = Number(s.getAttribute('w:val')); if (sv) sz = (sv / 2) + 'pt'; }
      }
      var text = '';
      var children = run.childNodes;
      for (var ci = 0; ci < children.length; ci++) {
        var t = children[ci];
        if (t.nodeType !== 1) continue;
        var lt = t.localName;
        if (lt === 't') text += (t.textContent || '');
        else if (lt === 'tab') text += '    ';
        else if (lt === 'br' || lt === 'cr') text += '<br>';
      }
      if (!text) continue;
      var span = text;
      if (color || sz) {
        var st = [];
        if (color) st.push('color:' + color);
        if (sz) st.push('font-size:' + sz);
        span = '<span style="' + st.join(';') + '">' + span + '</span>';
      }
      if (bold) span = '<strong>' + span + '</strong>';
      if (italic) span = '<em>' + span + '</em>';
      if (underline) span = '<u>' + span + '</u>';
      out += span;
    }
    return out;
  }

  function paragraphToHtml(pEl) {
    var pPr = pEl.getElementsByTagName('w:pPr')[0];
    var pStyle = '', align = '', numId = null, ilvl = 0;
    if (pPr) {
      var styleEl = pPr.getElementsByTagName('w:pStyle')[0];
      if (styleEl) pStyle = (styleEl.getAttribute('w:val') || '').toLowerCase();
      var jc = pPr.getElementsByTagName('w:jc')[0];
      if (jc) align = (jc.getAttribute('w:val') || '');
      var numPr = pPr.getElementsByTagName('w:numPr')[0];
      if (numPr) {
        var numIdEl = numPr.getElementsByTagName('w:numId')[0];
        if (numIdEl) numId = numIdEl.getAttribute('w:val');
        var ilvlEl = numPr.getElementsByTagName('w:ilvl')[0];
        if (ilvlEl) ilvl = Number(ilvlEl.getAttribute('w:val') || 0);
      }
    }
    var tag = 'p';
    if (/^(heading1|title)$/.test(pStyle) || /heading\s*1/i.test(pStyle)) tag = 'h1';
    else if (/^heading2$/.test(pStyle) || /heading\s*2/i.test(pStyle)) tag = 'h2';
    else if (/^heading3$/.test(pStyle) || /heading\s*3/i.test(pStyle)) tag = 'h3';
    else if (/^heading4$/.test(pStyle) || /heading\s*4/i.test(pStyle)) tag = 'h4';

    var inner = runsToHtml(pEl);
    var plain = inner.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, '').length > 0;

    if (numId != null) {
      var liStyle = ilvl ? ' style="margin-right:' + (ilvl * 18) + 'px"' : '';
      return { isList: true, html: '<li' + liStyle + '>' + (inner || '') + '</li>' };
    }
    if (!plain) return { isList: false, html: '<p><br></p>' };
    var styleAttr = align && align !== 'left' ? ' style="text-align:' + mapAlign(align) + '"' : '';
    return { isList: false, html: '<' + tag + styleAttr + '>' + inner + '</' + tag + '>' };
  }

  function tableToHtml(tblEl) {
    var rows = tblEl.getElementsByTagName('w:tr');
    var html = '<table class="report-table" style="border-collapse:collapse;width:100%;margin:6px 0;table-layout:fixed;">';
    for (var ri = 0; ri < rows.length; ri++) {
      html += '<tr>';
      var cells = rows[ri].getElementsByTagName('w:tc');
      for (var ci = 0; ci < cells.length; ci++) {
        var ps = cells[ci].getElementsByTagName('w:p');
        var inner = '';
        for (var pi = 0; pi < ps.length; pi++) inner += paragraphToHtml(ps[pi]).html;
        html += '<td style="border:1px solid #334155;padding:5px 7px;vertical-align:top;overflow-wrap:anywhere;">' + (inner || '<br>') + '</td>';
      }
      html += '</tr>';
    }
    html += '</table>';
    return html;
  }

  function parseDocxDocumentXml(xml) {
    var doc = new DOMParser().parseFromString(xml, 'application/xml');
    var body = doc.getElementsByTagName('w:body')[0];
    if (!body) throw new Error('مستند Word فارغ أو تالف.');
    var blocks = [];
    var listBuffer = null;
    function flushList() {
      if (listBuffer) {
        blocks.push('<' + listBuffer.type + '>' + listBuffer.items.join('') + '</' + listBuffer.type + '>');
        listBuffer = null;
      }
    }
    var nodes = body.childNodes;
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.nodeType !== 1) continue;
      var local = node.localName;
      if (local === 'p') {
        var p = paragraphToHtml(node);
        if (p.isList) {
          if (!listBuffer || listBuffer.type !== 'ul') { flushList(); listBuffer = { type: 'ul', items: [] }; }
          listBuffer.items.push(p.html);
        } else {
          flushList();
          blocks.push(p.html);
        }
      } else if (local === 'tbl') {
        flushList();
        blocks.push(tableToHtml(node));
      }
    }
    flushList();
    return blocks.join('\n');
  }

  async function importDocx(file) {
    if (!file) throw new Error('لم يتم اختيار ملف Word.');
    if (!/\.docx$/i.test(file.name) && file.type !== 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      throw new Error('الرجاء اختيار ملف Word بصيغة .docx');
    }
    var buf = await file.arrayBuffer();
    var u8 = new Uint8Array(buf);
    // A genuine .docx always starts with the ZIP magic "PK\x03\x04" (or an empty-zip
    // marker). Anything else — e.g. the old binary .doc format (D0 CF 11 E0) saved
    // with a .docx extension — gets a clear, actionable message instead of a cryptic one.
    var isZip = u8.length > 4 && u8[0] === 0x50 && u8[1] === 0x4b &&
      ((u8[2] === 3 && u8[3] === 4) || (u8[2] === 5 && u8[3] === 6) || (u8[2] === 7 && u8[3] === 8));
    if (!isZip) {
      throw new Error('الملف ليس بصيغة Word الحديثة (.docx) — افتحه في Word ثم «حفظ باسم» واختر النوع «مستند Word (*.docx)» وأعد المحاولة.');
    }
    var xml = null;
    // Primary reader: fflate (served locally from /vendor/fflate.js) — a pure-JS zip
    // reader that works on every browser (no DecompressionStream needed) and handles
    // real Word files: deflate-compressed entries, data descriptors, extra fields.
    try {
      if (typeof window !== 'undefined' && window.fflate && typeof window.fflate.unzipSync === 'function') {
        var files = window.fflate.unzipSync(u8);
        for (var key in files) {
          if (Object.prototype.hasOwnProperty.call(files, key) && /word\/document\.xml$/i.test(key)) {
            xml = new TextDecoder('utf-8').decode(files[key]);
            break;
          }
        }
      }
    } catch (fflateError) {
      console.warn('fflate unzip failed, falling back to DecompressionStream:', fflateError && fflateError.message);
    }
    // Fallback reader: built-in central-directory parser + DecompressionStream
    // (kept for resilience if the fflate script failed to load).
    if (xml === null) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('تعذر فك ضغط ملف Word — أعد تحميل الصفحة (لضمان تحميل مكتبة الضغط) ثم أعد المحاولة.');
      }
      var entries = await readZipEntries(buf);
      var docEntry = entries.filter(function (e) { return /word\/document\.xml$/i.test(e.name); })[0];
      if (!docEntry) throw new Error('لم يُعثر على محتوى المستند داخل ملف Word.');
      xml = new TextDecoder('utf-8').decode(docEntry.method === 0 ? docEntry.compressed : await inflateRaw(docEntry.compressed));
    }
    if (!xml) {
      throw new Error('لم يُعثر على محتوى المستند داخل ملف Word — تأكد من حفظ الملف من Word بصيغة «مستند Word (*.docx)».');
    }
    var html = parseDocxDocumentXml(xml);
    if (!html.trim()) throw new Error('ملف Word لا يحتوي على نص قابل للاستيراد.');
    return html;
  }

  RIS.printEngine = {
    buildUnifiedCasePdf: buildUnifiedCasePdf,
    importDocx: importDocx,
    mmToPt: mmToPt
  };
  RIS.buildUnifiedCasePdf = function (studies, options) { return buildUnifiedCasePdf(studies, options); };
  RIS.importDocx = function (file) { return importDocx(file); };
})();
