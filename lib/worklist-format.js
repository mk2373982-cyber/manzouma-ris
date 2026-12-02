'use strict';
// DICOM Modality Worklist (JSON) and HL7 v2.5 ORM^O01 builders for one study.
// Pure functions: no database or request access, so they are unit-tested directly.
const crypto = require('crypto');

function formatDicomDate(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function formatDicomTime(dateObj) {
  const hh = String(dateObj.getHours()).padStart(2, '0');
  const mm = String(dateObj.getMinutes()).padStart(2, '0');
  const ss = String(dateObj.getSeconds()).padStart(2, '0');
  return `${hh}${mm}${ss}`;
}

// SQLite CURRENT_TIMESTAMP values ("YYYY-MM-DD HH:MM:SS") are UTC. Parse them
// as UTC; DICOM DA/TM and HL7 timestamps are then emitted in server-local time.
function parseSqliteUtc(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text.replace(' ', 'T') : `${text.replace(' ', 'T')}Z`;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// HL7 v2 escape sequences for the standard delimiters (MSH-2 "^~\\&" plus "|").
// Control characters (CR/LF in particular) would start a new segment, so they
// are collapsed to spaces before escaping.
function hl7Escape(value) {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\\/g, '\\E\\')
    .replace(/\|/g, '\\F\\')
    .replace(/\^/g, '\\S\\')
    .replace(/~/g, '\\R\\')
    .replace(/&/g, '\\T\\');
}

// DICOM PN/LO values: "^" separates PN components and control characters are invalid.
function dicomText(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\^/g, ' ');
}

// Deterministic UUID-derived UID (ISO/IEC 9834-8 "2.25" arc) so the center
// does not need to own an OID root and re-exports keep the same Study UID.
function studyInstanceUidFor(study) {
  const bytes = crypto.createHash('sha256').update(`ris-study-uid:${study.id}:${study.accession_number || ''}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80; // UUID version 8 (custom, name-based)
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  return `2.25.${BigInt(`0x${bytes.toString('hex')}`).toString(10)}`;
}

function buildDicomAndHl7Item(study) {
  const validDate = parseSqliteUtc(study.created_at) || new Date();
  const dicomDate = formatDicomDate(validDate);
  const dicomTime = formatDicomTime(validDate);
  const hl7Timestamp = `${dicomDate}${dicomTime}`;
  const dicomModalityMap = { 'X-Ray': 'CR', 'CT': 'CT', 'MRI': 'MR', 'US': 'US' };
  const dicomModality = dicomModalityMap[study.modality] || 'OT';
  const dicomSex = study.gender === 'أنثى' ? 'F' : study.gender === 'ذكر' ? 'M' : 'O';
  const ageNumber = Number(study.age);
  const dicomAge = Number.isInteger(ageNumber) && ageNumber > 0 && ageNumber < 1000 ? `${String(ageNumber).padStart(3, '0')}Y` : '';
  const studyInstanceUid = studyInstanceUidFor(study);
  const safeName = dicomText(study.full_name);
  const safeDoc = dicomText(study.referring_doctor);
  const studyName = dicomText(study.study_name);
  const h = hl7Escape;

  const hl7Lines = [
    `MSH|^~\\&|RIS_LOCAL|RADIOLOGY_CENTER|MODALITY_MWL|${dicomModality}_STATION|${hl7Timestamp}||ORM^O01|MSG${study.id}|P|2.5`,
    `PID|1||${h(study.patient_code)}^^^RAD_CENTER||${h(study.full_name)}||${dicomAge}|${dicomSex}|||||${h(study.phone)}`,
    `PV1|1|O||||||${h(study.referring_doctor)}`,
    `ORC|NW|${h(study.accession_number)}|${h(study.accession_number)}||SC||||${hl7Timestamp}|||${h(study.referring_doctor)}`,
    `OBR|1|${h(study.accession_number)}|${h(study.accession_number)}|${dicomModality}^${h(study.study_name)}|||${hl7Timestamp}|||||||||${h(study.referring_doctor)}||||||||${dicomModality}`
  ];

  return {
    study_id: study.id,
    accession_number: study.accession_number,
    patient_code: study.patient_code,
    status: study.status,
    dicom_mwl: {
      '00080005': { vr: 'CS', Value: ['ISO_IR 192'] },
      '00080050': { vr: 'SH', Value: [study.accession_number] },
      '00080060': { vr: 'CS', Value: [dicomModality] },
      '00080090': { vr: 'PN', Value: [{ Alphabetic: safeDoc }] },
      '00100010': { vr: 'PN', Value: [{ Alphabetic: safeName }] },
      '00100020': { vr: 'LO', Value: [study.patient_code] },
      '00100040': { vr: 'CS', Value: [dicomSex] },
      '00101010': { vr: 'AS', Value: dicomAge ? [dicomAge] : [] },
      '0020000D': { vr: 'UI', Value: [studyInstanceUid] },
      '00321060': { vr: 'LO', Value: [studyName] },
      '00400100': {
        vr: 'SQ',
        Value: [
          {
            '00080060': { vr: 'CS', Value: [dicomModality] },
            '00400001': { vr: 'AE', Value: [`${dicomModality}_AET`] },
            '00400002': { vr: 'DA', Value: [dicomDate] },
            '00400003': { vr: 'TM', Value: [dicomTime] },
            '00400007': { vr: 'LO', Value: [studyName] },
            '00400009': { vr: 'SH', Value: [`SPS-${study.id}`] },
            '00400020': { vr: 'CS', Value: [study.status === 'completed' ? 'COMPLETED' : 'SCHEDULED'] }
          }
        ]
      }
    },
    hl7_orm_o01: hl7Lines.join('\r\n')
  };
}

module.exports = { formatDicomDate, formatDicomTime, parseSqliteUtc, hl7Escape, dicomText, studyInstanceUidFor, buildDicomAndHl7Item };
