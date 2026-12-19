'use strict';

// Native Word layout: branding lives in repeating headers/footers, not in the
// editable clinical body. Images are embedded, never linked to the RIS server.
const sharp = require('sharp');
const { genderToEnglish, studyNameToEnglish } = require('../public/clinical-terms');
const {
  Document, Packer, Header, Footer, Paragraph, TextRun, ImageRun,
  Table, TableRow, TableCell, BorderStyle, WidthType, AlignmentType,
  HorizontalPositionRelativeFrom, VerticalPositionRelativeFrom, TextWrappingType
} = require('docx');

const mm = value => Math.round(value * 1440 / 25.4);
const px = value => value * 96 / 25.4;
const emu = value => Math.round(value * 36000);
const navy = '1E293B', teal = '0F766E';
const noBorder = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const border = { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' };
const defaultLogo = Buffer.from('<svg width="240" height="240" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><circle cx="32" cy="32" r="30" fill="#0f3b68"/><circle cx="32" cy="32" r="24" fill="none" stroke="#00a8e8" stroke-width="2.4" stroke-dasharray="110 20" stroke-linecap="round"/><circle cx="32" cy="32" r="15" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="1.6"/><path d="M20 32H44M32 20V44" stroke="#00a8e8" stroke-width="2.6" stroke-linecap="round"/><circle cx="32" cy="32" r="5" fill="#fff"/><circle cx="32" cy="32" r="2.3" fill="#00a8e8"/></svg>');

function text(value, options = {}) {
  const content = String(value ?? '');
  return new TextRun({ text: content, font: 'Arial', size: 20, color: navy,
    ...( /[\u0600-\u06ff]/.test(content) ? { rightToLeft: true } : {}), ...options });
}
function para(value, options = {}, runOptions = {}) {
  return new Paragraph({ children: [text(value, runOptions)], spacing: { after: 70 }, ...options });
}
function tableCell(children, width, shaded = false) {
  return new TableCell({ children, width: { size: width, type: WidthType.PERCENTAGE },
    margins: { top: 65, bottom: 65, left: 100, right: 100 },
    borders: { top: shaded ? border : noBorder, bottom: shaded ? border : noBorder,
      left: shaded ? border : noBorder, right: shaded ? border : noBorder },
    ...(shaded ? { shading: { fill: 'F8FAFC' } } : {}) });
}
function table(rows, widths) {
  return new Table({ width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths: widths, rows: rows.map(children => new TableRow({ cantSplit: true, children })) });
}
async function png(input, width = 1600, height = 2200) {
  return sharp(input, { limitInputPixels: 40000000 }).rotate()
    .resize({ width, height, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
}
function image(data, width, height, floating, name) {
  return new ImageRun({ type: 'png', data, transformation: { width: px(width), height: px(height) },
    altText: { name, title: name, description: name }, ...(floating ? { floating } : {}) });
}
function behind(x, y) {
  return { behindDocument: true, allowOverlap: true, layoutInCell: false, lockAnchor: true,
    wrap: { type: TextWrappingType.NONE },
    horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: emu(x) },
    verticalPosition: { relative: VerticalPositionRelativeFrom.PAGE, offset: emu(y) } };
}
function margin(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.min(number, 80) : fallback;
}
function date(value) {
  // Match the editor's English date display, treating stored UTC timestamps as UTC.
  const source = String(value || '');
  if (!source) return '—';
  const parsed = new Date(source.includes('T') ? source : source.replace(' ', 'T') + 'Z');
  return Number.isNaN(parsed.getTime()) ? source : parsed.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function normalizeCustomProperties(customProps) {
  if (!customProps || typeof customProps !== 'object') return [];
  return Object.entries(customProps)
    .filter(([key, val]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && val !== undefined && val !== null && String(val) !== '')
    .map(([name, value]) => ({ name, value: String(value) }));
}

async function makeBrandedWord(study, settings, body, signer, assets, customProps = null, typography = null) {
  const a5 = settings.report_paper_size === 'A5';
  const width = a5 ? 148 : 210, height = a5 ? 210 : 297;
  const side = a5 ? 11 : 17;
  const preprinted = settings.print_mode === 'preprinted_paper';
  const custom = Boolean(Number(settings.use_custom_letterhead) && settings.letterhead_path);
  const header = [], footer = [];
  const mode = String((settings && (settings.facility_mode || settings.facility_type)) || 'radiology').toLowerCase();
  const mod = String((study && study.modality) || '').toUpperCase();
  const vocabulary = mode === 'polyclinic'
    ? [
        'Comprehensive Medical Polyclinic',
        mod === 'LAB'
          ? 'LABORATORY REPORT'
          : mod === 'CLINIC'
            ? 'MEDICAL REPORT & PRESCRIPTION'
            : mod === 'PHYSIO'
              ? 'PHYSIOTHERAPY & REHABILITATION REPORT'
              : 'RADIOLOGY REPORT'
      ]
    : mode === 'physio'
      ? ['Physiotherapy & Rehabilitation Center', 'PHYSIOTHERAPY & REHABILITATION REPORT']
      : mode === 'clinic'
        ? ['Specialized Medical Clinic', 'MEDICAL REPORT & PRESCRIPTION']
        : mode === 'lab'
          ? ['Medical Analysis Laboratory', 'LABORATORY REPORT']
          : ['Diagnostic Radiology Center', 'RADIOLOGY REPORT'];

  if (!preprinted && custom) {
    if (!assets.letterhead) throw new Error('The configured report letterhead is unavailable');
    header.push(new Paragraph({ children: [image(await png(assets.letterhead), width, height, behind(0, 0), 'Report letterhead')], spacing: { after: 0, line: 1 } }));
  } else if (!preprinted) {
    const logo = await png(assets.logo || defaultLogo, 600, 600);
    const dimensions = await sharp(logo).metadata();
    const fit = Math.min(17 / dimensions.width, 17 / dimensions.height);
    // Materialize RGBA first: libvips can run linear before ensureAlpha's band
    // expansion, which rejects RGB/grayscale uploads (notably JPEG logos).
    // Scale only alpha, preserving both RGB colours and existing transparency.
    const { data, info } = await sharp(logo).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (let offset = 3; offset < data.length; offset += 4) data[offset] = Math.round(data[offset] * 0.05);
    const watermark = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
    const markSize = Math.min(105, width * 0.62);
    const markFit = Math.min(markSize / dimensions.width, markSize / dimensions.height);
    const markWidth = dimensions.width * markFit, markHeight = dimensions.height * markFit;
    header.push(new Paragraph({ children: [image(watermark, markWidth, markHeight,
      behind((width - markWidth) / 2, (height - markHeight) / 2 - 5), 'Center watermark')], spacing: { after: 0, line: 1 } }));
    header.push(table([[tableCell([new Paragraph({ children: [image(logo, dimensions.width * fit, dimensions.height * fit, null, 'Center logo')] })], 14),
      tableCell([para(settings.center_name_en || '', {}, { bold: true, size: a5 ? 22 : 28 }), para(vocabulary[0], {}, { color: teal, size: 16 })], 43),
      tableCell([para(settings.center_name_ar || '', { alignment: AlignmentType.RIGHT, bidirectional: true }, { bold: true, size: a5 ? 24 : 30 }),
        para(settings.tagline || '', { alignment: AlignmentType.RIGHT, bidirectional: true }, { color: teal, size: 18 })], 43)
    ]], [mm((width - side * 2) * .14), mm((width - side * 2) * .43), mm((width - side * 2) * .43)]));
    header.push(para('', { border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: teal } }, spacing: { before: 60, after: 120 } }));
  }

  const field = (en, ar, value, percent) => tableCell([
    new Paragraph({ children: [text(en + ' · ', { size: 15, bold: true, color: '475569' }), text(ar, { size: 15, bold: true, color: '475569' })], spacing: { after: 45 } }),
    para(value || '—', {}, { bold: true, size: a5 ? 18 : 20 })
  ], percent, true);
  const gender = genderToEnglish(study.gender) || '—';
  const cols = [40, 30, 30].map(percent => mm((width - side * 2) * percent / 100));
  header.push(table([
    [field('Patient Name', 'اسم المريض', study.full_name, 40), field('Age / Sex', 'السن / النوع', `${study.age ?? '—'} Y / ${gender}`, 30), field('Date', 'التاريخ', date(study.created_at), 30)],
    [field('Case Code', 'كود الحالة', `${study.patient_code || study.patient_id || '—'}${study.accession_number ? ' · ' + study.accession_number : ''}`, 40),
      field('Examination', 'الفحص', `${studyNameToEnglish(study) || '—'}${study.modality ? ' (' + study.modality + ')' : ''}`, 30),
      field('Referring Physician', 'الطبيب المعالج', study.referring_doctor || 'Self / Not specified', 30)]
  ], cols));
  header.push(para(vocabulary[1], { alignment: AlignmentType.CENTER, spacing: { before: 130, after: 130 } }, { bold: true, color: teal, size: 21 }));

  const qr = assets.qr ? image(await png(assets.qr, 400, 400), 18, 18, null, 'Center contact QR') : null;
  if (qr || (!custom && !preprinted)) {
    const contact = !custom && !preprinted ? [
      para([settings.center_name_ar, settings.center_name_en].filter(Boolean).join(' · '), { alignment: AlignmentType.RIGHT }, { bold: true, size: 18 }),
      para(settings.address || '', { alignment: AlignmentType.RIGHT }, { size: 16 }),
      para(settings.phones || '', { alignment: AlignmentType.RIGHT }, { size: 16 })
    ] : [para('')];
    const qrCell = qr ? [new Paragraph({ children: [qr] }), para(settings.social_qr_label || 'تواصل مع المركز', {}, { size: 14 })] : [para('')];
    footer.push(table([[tableCell(qrCell, 25), tableCell(contact, 75)]], [mm((width - 2 * side) * .25), mm((width - 2 * side) * .75)]));
  }
  if (!footer.length) footer.push(para(''));
  const children = [...body];
  const singlePage = Boolean(typography && typography.singlePageFit);
  const bodyFontHalfPt = typography && Number.isFinite(typography.fontSizePt)
    ? Math.max(11, Math.min(48, Math.round(typography.fontSizePt * 2)))
    : 22;
  const bodyLineTwips = typography && Number.isFinite(typography.lineHeight)
    ? Math.max(220, Math.min(720, Math.round(typography.lineHeight * 240)))
    : 330;
  const bodyAfterTwips = singlePage ? Math.max(20, Math.round(bodyFontHalfPt * 1.6)) : 110;
  // A draft never acquires a signature just because a default doctor was set.
  if (signer) {
    children.push(para(`Signed by: ${signer}`, {
      alignment: AlignmentType.RIGHT,
      spacing: { before: singlePage ? 40 : 90, after: singlePage ? 20 : 70 }
    }, { bold: true, size: Math.max(14, Math.min(20, bodyFontHalfPt)) }));
  }
  const top = custom || preprinted ? margin(settings.top_margin_mm, 42) : (a5 ? 9 : 13);
  const bottom = custom || preprinted ? margin(settings.bottom_margin_mm, 28) : 25;
  const customProperties = normalizeCustomProperties(customProps);
  return Packer.toBuffer(new Document({
    ...(customProperties.length ? { customProperties } : {}),
    styles: { default: { document: { run: { font: 'Arial', size: bodyFontHalfPt, color: navy }, paragraph: { spacing: { after: bodyAfterTwips, line: bodyLineTwips } } } } },
    sections: [{ properties: { page: { size: { width: mm(width), height: mm(height) },
      margin: { top: mm(top + (custom || preprinted ? 35 : 60)), bottom: mm(Math.max(bottom, qr ? 29 : 0)),
        left: mm(side), right: mm(side), header: mm(top), footer: mm(6) } } },
      headers: { default: new Header({ children: header }) }, footers: { default: new Footer({ children: footer }) }, children }]
  }));
}

module.exports = { makeBrandedWord, defaultLogo, normalizeCustomProperties };
