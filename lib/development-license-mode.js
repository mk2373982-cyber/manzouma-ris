'use strict';

const licensing = require('./licensing');

const DEVELOPMENT_LICENSE_MODE_ENV = 'MEDCORE_DEV_LICENSE_BYPASS';

function isLoopbackBinding(host) {
  const value = String(host || '').trim().toLowerCase();
  if (value === 'localhost') return true;
  const octets = value.split('.');
  return octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) && Number(octets[0]) === 127;
}

// This is deliberately narrower than a generic license override: callers must
// opt in explicitly, be running an unpackaged development process, stay out of
// Windows service mode, and bind only to loopback. Invalid/incompatible
// requests simply leave the normal license state untouched.
function isDevelopmentLicenseModeEnabled({ env = process.env, isPackaged = Boolean(process.pkg), bindHost } = {}) {
  if (String(env[DEVELOPMENT_LICENSE_MODE_ENV] || '') !== '1') return false;
  if (env.NODE_ENV !== 'development' || isPackaged || env.MEDCORE_SERVICE_MODE === '1') return false;

  const configuredHost = bindHost === undefined ? env.MEDCORE_BIND_HOST : bindHost;
  if (!String(configuredHost || '').trim()) return false;
  return isLoopbackBinding(configuredHost);
}

// Development mode only supplies a clearly marked, non-commercial radiology
// state for a database with no stored key. Existing, expired, malformed, or
// forged keys continue through the normal signature/expiry checks unchanged.
function createDevelopmentLicenseState(state) {
  if (!state || state.status !== 'missing') return state;
  const mode = licensing.getFacilityModeMeta('radiology');
  return {
    ...state,
    is_active: true,
    status: 'development',
    code: 'LICENSE_DEVELOPMENT_MODE',
    message: 'وضع تطوير محلي فقط؛ لا يمثل ترخيصاً تجارياً ولا يُستخدم في الإنتاج.',
    facility_mode: mode.mode,
    facility_mode_label_ar: mode.labelAr,
    facility_mode_label_en: mode.labelEn,
    facility_mode_badge_ar: mode.badgeAr,
    allowed_modalities: [...mode.modalities],
    capabilities: { ...mode.capabilities },
    licensed_facility_name: 'بيئة تطوير محلية',
    features: [],
    expires_at: null,
    is_lifetime: false,
    days_remaining: 0,
    renewal_warning: false,
    in_grace_period: false,
    grace_days_remaining: 0,
    issued_at: null,
    plan_type: 'development',
    trial: null,
    development_mode: true
  };
}

module.exports = {
  DEVELOPMENT_LICENSE_MODE_ENV,
  isDevelopmentLicenseModeEnabled,
  createDevelopmentLicenseState
};
