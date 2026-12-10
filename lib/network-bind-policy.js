'use strict';

const LOOPBACK_HOST = '127.0.0.1';
const INSECURE_LAN_ACK = 'MEDCORE_ALLOW_INSECURE_LAN_HTTP';

function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase();
  return value === 'localhost' || value.startsWith('127.');
}

function resolveBindHost(env = process.env) {
  const raw = String(env.MEDCORE_BIND_HOST || '').trim();
  if (!raw) return LOOPBACK_HOST;

  const parts = raw.split('.');
  const valid = raw.toLowerCase() === 'localhost' ||
    (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255));
  if (!valid) {
    throw Object.assign(new Error('MEDCORE_BIND_HOST must be localhost or a valid IPv4 address of one of this server\'s network cards.'), {
      code: 'MEDCORE_BIND_HOST_INVALID'
    });
  }

  if (!isLoopbackHost(raw) && String(env[INSECURE_LAN_ACK] || '') !== '1') {
    throw Object.assign(new Error(
      `MedCore refuses non-loopback HTTP binding by default. Use a same-host HTTPS reverse proxy, or set ${INSECURE_LAN_ACK}=1 only after the site has signed the LAN HTTP risk acceptance.`
    ), { code: 'INSECURE_LAN_HTTP_NOT_ACCEPTED' });
  }
  return raw;
}

function bindHostServesAddress(bindHost, address) {
  const host = String(bindHost || '').trim().toLowerCase();
  return host === '0.0.0.0' || host === String(address || '').trim();
}

function validateDirectLanBind(bindHost, addresses = []) {
  if (isLoopbackHost(bindHost)) return { ok: true, listening: [] };
  const listening = (Array.isArray(addresses) ? addresses : []).filter((item) => item && item.listening);
  if (!listening.length) {
    throw Object.assign(new Error('MEDCORE_BIND_HOST does not match an active IPv4 address on this server.'), {
      code: 'MEDCORE_BIND_HOST_NOT_LOCAL'
    });
  }
  const nonPrivate = listening.filter((item) => item.kind !== 'private');
  if (nonPrivate.length) {
    throw Object.assign(new Error('Direct HTTP may bind only to RFC1918 private IPv4 interfaces. Use a same-host HTTPS reverse proxy for other interfaces.'), {
      code: 'INSECURE_HTTP_BIND_NOT_PRIVATE',
      addresses: nonPrivate.map((item) => item.address)
    });
  }
  return { ok: true, listening };
}

module.exports = {
  LOOPBACK_HOST,
  INSECURE_LAN_ACK,
  isLoopbackHost,
  resolveBindHost,
  bindHostServesAddress,
  validateDirectLanBind
};
