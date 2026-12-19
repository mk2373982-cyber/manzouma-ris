'use strict';

// Measured, repeating stationery for the server PDF renderer. The text helper
// handles bidi/shaping; all coordinates here remain in PDF points.
const sharp = require('sharp');
const { genderToEnglish, studyNameToEnglish } = require('../public/clinical-terms');
const mm = value => value * 72 / 25.4;
const ink = '#1e293b', teal = '#0f766e', muted = '#475569';
function margin(value, fallback) {
  const number = Number(value);
  return value !== undefined && value !== null && Number.isFinite(number) && number >= 0 ? Math.min(number, 120) : fallback;
}
const single = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
function reportDate(value) {
  const source = String(value || '');
  if (!source) return '—';
  const date = new Date(source.includes('T') ? source : source.replace(' ', 'T') + 'Z');
  return Number.isNaN(date.getTime()) ? source : date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function resolveLetterheadVocabulary(study, settings) {
  const mode = String((settings && (settings.facility_mode || settings.facility_type)) || 'radiology').toLowerCase();
  const mod = String((study && study.modality) || '').toUpperCase();
  if (study && study._customDocumentTitle) {
    const subTitle = mode === 'polyclinic'
      ? 'Comprehensive Medical Polyclinic'
      : mode === 'physio'
        ? 'Physiotherapy & Rehabilitation Center'
        : mode === 'clinic'
          ? 'Specialized Medical Clinic'
          : mode === 'lab'
            ? 'Medical Analysis Laboratory'
            : 'Diagnostic Radiology Center';
    return [subTitle, String(study._customDocumentTitle)];
  }
  if (mode === 'polyclinic') {
    if (mod === 'LAB') return ['Comprehensive Medical Polyclinic', 'LABORATORY REPORT'];
    if (mod === 'CLINIC') return ['Comprehensive Medical Polyclinic', 'MEDICAL REPORT & PRESCRIPTION'];
    if (mod === 'PHYSIO') return ['Comprehensive Medical Polyclinic', 'PHYSIOTHERAPY & REHABILITATION REPORT'];
    return ['Comprehensive Medical Polyclinic', 'RADIOLOGY REPORT'];
  }
  if (mode === 'physio') return ['Physiotherapy & Rehabilitation Center', 'PHYSIOTHERAPY & REHABILITATION REPORT'];
  if (mode === 'clinic') return ['Specialized Medical Clinic', 'MEDICAL REPORT & PRESCRIPTION'];
  if (mode === 'lab') return ['Medical Analysis Laboratory', 'LABORATORY REPORT'];
  return ['Diagnostic Radiology Center', 'RADIOLOGY REPORT'];
}

async function createPdfLetterhead(doc, study, settings, assets, { text, height }) {
  const a5 = settings.report_paper_size === 'A5';
  const width = doc.page.width, pageHeight = doc.page.height, side = 45, contentWidth = width - side * 2;
  const preprinted = settings.print_mode === 'preprinted_paper';
  const custom = !preprinted && Boolean(Number(settings.use_custom_letterhead) && settings.letterhead_path);
  const builtIn = !preprinted && !custom;
  const png = input => sharp(input, { limitInputPixels: 40000000 }).rotate().resize({ width: 1800, height: 2200, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  if (custom && !assets.letterhead) throw new Error('The configured report letterhead is unavailable');
  const background = custom ? doc.openImage(await png(assets.letterhead)) : null;
  const logo = builtIn ? doc.openImage(await png(assets.logo || require('./word-letterhead').defaultLogo)) : null;
  const qr = assets.qr ? doc.openImage(await png(assets.qr)) : null;
  const vocabulary = resolveLetterheadVocabulary(study, settings);
  const operations = [];
  const measure = (value, size, lineWidth) => { doc.fontSize(size); return height(doc, single(value), lineWidth); };
  const label = (value, x, y, lineWidth, size, align, color = ink) => {
    const valueText = single(value);
    if (valueText) operations.push(() => { doc.fontSize(size).fillColor(color); text(doc, valueText, x, y, lineWidth, align, { paginate: false }); });
  };
  const rule = (y, color = teal) => operations.push(() => doc.strokeColor(color).lineWidth(0.8).moveTo(side, y).lineTo(width - side, y).stroke());
  let y = mm(margin(settings.top_margin_mm, 42));
  if (builtIn) {
    y = mm(12);
    const logoSize = a5 ? 34 : 44, gap = 10;
    const englishWidth = contentWidth * .51 - logoSize - gap, arabicWidth = contentWidth * .45;
    const nameSize = a5 ? 10 : 13, subSize = a5 ? 7 : 8;
    const en = single(settings.center_name_en), ar = single(settings.center_name_ar);
    const enHeight = en ? measure(en, nameSize, englishWidth) + 3 : 0;
    const arHeight = ar ? measure(ar, nameSize, arabicWidth) + 3 : 0;
    label(en, side + logoSize + gap, y, englishWidth, nameSize, 'left');
    label(vocabulary[0], side + logoSize + gap, y + enHeight, englishWidth, subSize, 'left', teal);
    label(ar, width - side - arabicWidth, y, arabicWidth, nameSize, 'right');
    label(settings.tagline, width - side - arabicWidth, y + arHeight, arabicWidth, subSize, 'right', teal);
    const bottom = y + Math.max(logoSize, enHeight + measure(vocabulary[0], subSize, englishWidth),
      arHeight + (settings.tagline ? measure(settings.tagline, subSize, arabicWidth) : 0));
    operations.push(() => doc.image(logo, side, mm(12), { fit: [logoSize, logoSize] }));
    y = bottom + 9; rule(y); y += 10;
  }

  const gender = single(genderToEnglish(study.gender)) || '—';
  const fields = Array.isArray(study._customFields) ? study._customFields : [
    [['Patient Name · اسم المريض', study.full_name], ['Age / Sex · السن / النوع', `${study.age ?? '—'} Y / ${gender}`], ['Date · التاريخ', reportDate(study.created_at)]],
    [['Case / Accession · كود الحالة', `${study.patient_code || study.patient_id || '—'}${study.accession_number ? ' · ' + study.accession_number : ''}`],
      ['Examination · الفحص', `${studyNameToEnglish(study) || '—'}${study.modality ? ' (' + study.modality + ')' : ''}`],
      ['Referring Physician · الطبيب المحوّل', study.referring_doctor || 'Self / Not specified']]
  ];
  const widths = [.4, .3, .3].map(fraction => fraction * contentWidth), pad = 6;
  for (const row of fields) {
    const size = a5 ? 8 : 9, labelSize = a5 ? 6 : 6.5;
    const labelHeights = row.map(([title], index) => measure(title, labelSize, widths[index] - pad * 2));
    const rowHeight = Math.max(...row.map(([, value], index) => labelHeights[index] + 4 + measure(value || '—', size, widths[index] - pad * 2))) + pad * 2;
    let x = side;
    row.forEach(([title, value], index) => {
      const left = x, top = y, cellWidth = widths[index];
      operations.push(() => doc.rect(left, top, cellWidth, rowHeight).fillAndStroke('#f8fafc', '#cbd5e1'));
      label(title, left + pad, top + pad, cellWidth - pad * 2, labelSize, undefined, muted);
      label(value || '—', left + pad, top + pad + labelHeights[index] + 4, cellWidth - pad * 2, size);
      x += cellWidth;
    });
    y += rowHeight;
  }
  y += 10;
  const titleSize = a5 ? 9 : 10;
  label(vocabulary[1], side, y, contentWidth, titleSize, 'center', teal);
  y += measure(vocabulary[1], titleSize, contentWidth) + 12;
  const bodyTop = y;

  // Contact information and QR belong at the physical page bottom, not beside
  // the header. Their measured height is reserved before flowing report text.
  const qrSize = mm(18), qrWidth = qr ? 76 : 0, contactWidth = contentWidth - qrWidth - (qr ? 12 : 0);
  const contact = builtIn ? [
    [settings.center_name_ar || settings.center_name_en, 9],
    [settings.address, 8], [settings.phones, 8]
  ].filter(([value]) => single(value)) : [];
  const contactHeight = contact.reduce((total, [value, size]) => total + measure(value, size, contactWidth) + 3, 0);
  const qrLabel = single(settings.social_qr_label) || 'تواصل مع المركز';
  const qrHeight = qr ? qrSize + 4 + measure(qrLabel, 7, qrWidth) : 0;
  const footerHeight = Math.max(contactHeight, qrHeight), footerY = pageHeight - mm(7) - footerHeight;
  if (footerHeight) {
    rule(footerY - 8, '#94a3b8');
    let contactY = footerY;
    for (const [value, size] of contact) {
      label(value, side + qrWidth + (qr ? 12 : 0), contactY, contactWidth, size, 'right', muted);
      contactY += measure(value, size, contactWidth) + 3;
    }
    if (qr) {
      operations.push(() => doc.image(qr, side + (qrWidth - qrSize) / 2, footerY, { width: qrSize, height: qrSize }));
      label(qrLabel, side, footerY + qrSize + 4, qrWidth, 7, 'center', muted);
    }
  }
  const rawBottomReserve = pageHeight - mm(margin(settings.bottom_margin_mm, 28));
  const bodyBottom = footerHeight
    ? Math.min(rawBottomReserve, footerY - 18)
    : (preprinted ? rawBottomReserve : Math.min(rawBottomReserve, pageHeight - 35));
  if (bodyBottom - bodyTop < 72) throw Object.assign(new Error('مساحة التقرير غير كافية بعد الترويسة والتذييل. قلّل الهوامش أو اختصر بيانات هوية المركز.'), { status: 400 });
  const markSize = Math.min(mm(100), contentWidth * .72);
  function paint() {
    const x = doc.x, y = doc.y, size = doc._fontSize;
    doc.save();
    if (background) doc.image(background, 0, 0, { width, height: pageHeight });
    if (logo) {
      const scale = Math.min(markSize / logo.width, markSize / logo.height);
      const markWidth = logo.width * scale, markHeight = logo.height * scale;
      doc.save().opacity(0.05).image(logo, (width - markWidth) / 2, (pageHeight - markHeight) / 2, { width: markWidth, height: markHeight }).restore();
    }
    operations.forEach(operation => operation());
    doc.restore(); doc.fontSize(size); doc.x = x; doc.y = y;
  }
  return { bodyTop, bodyBottom, side, contentWidth, paint };
}
module.exports = { createPdfLetterhead };
