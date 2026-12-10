'use strict';
// Read-only operational facts for the administration dashboard.
// Everything here is best-effort: unavailable platform APIs degrade to null
// instead of failing the request.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

function ipv4Parts(address) {
  if (typeof address !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return null;
  const parts = address.split('.').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function classifyAddress(address) {
  if (typeof address !== 'string' || !address) return 'unknown';
  if (address === '::1' || address.startsWith('127.')) return 'loopback';
  if (/^fe80:/i.test(address)) return 'link-local';
  if (/^f[cd][0-9a-f]{2}:/i.test(address)) return 'private';
  const parts = ipv4Parts(address);
  if (!parts) return isIpAddress(address) ? 'other' : 'unknown';
  if (parts[0] === 169 && parts[1] === 254) return 'link-local';
  if (parts[0] === 10) return 'private';
  if (parts[0] === 192 && parts[1] === 168) return 'private';
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 'private';
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return 'carrier-grade-nat';
  if (parts[0] === 127) return 'loopback';
  if (parts[0] === 0) return 'unspecified';
  if (parts[0] >= 224) return 'multicast-or-reserved';
  return 'public';
}

function isIpAddress(value) {
  try {
    return net.isIP(String(value)) !== 0;
  } catch (_) {
    return false;
  }
}

const VIRTUAL_INTERFACE_RE = /(?:vethernet|virtualbox|vmware|docker|loopback|hyper-v|tap|tun|zerotier|tailscale)/i;

function listNetworkAddresses(interfaces = os.networkInterfaces(), port = 3000, { bindHost = '0.0.0.0' } = {}) {
  const result = [];
  for (const [name, entries] of Object.entries(interfaces || {})) {
    for (const iface of entries || []) {
      if (!iface || iface.internal) continue;
      if (iface.family !== 'IPv4' && iface.family !== 4) continue;
      const kind = classifyAddress(iface.address);
      const listening = bindHost === '0.0.0.0' || bindHost === iface.address;
      result.push({
        interface: name,
        address: iface.address,
        netmask: iface.netmask || '',
        kind,
        virtual: VIRTUAL_INTERFACE_RE.test(name),
        listening,
        reachable_from_lan: listening && kind === 'private',
        urls: listening ? {
          reception: `http://${iface.address}:${port}/`,
          doctor: `http://${iface.address}:${port}/doctor.html`,
          admin: `http://${iface.address}:${port}/admin.html`
        } : { reception: '', doctor: '', admin: '' }
      });
    }
  }
  // Physical private addresses first: that is the address staff should type.
  result.sort((a, b) => {
    if (Boolean(a.virtual) !== Boolean(b.virtual)) return a.virtual ? 1 : -1;
    const rank = (item) => (item.reachable_from_lan ? 0 : item.kind === 'link-local' ? 2 : 1);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return a.address.localeCompare(b.address);
  });
  return result;
}

function diskSpace(target) {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    let stat;
    try {
      stat = fs.statfsSync(target);
    } catch (_) {
      let probe = path.resolve(target || '.');
      while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
      stat = fs.statfsSync(probe);
    }
    const blockSize = Number(stat.bsize) || 4096;
    return {
      free_bytes: (Number(stat.bavail ?? stat.bfree) || 0) * blockSize,
      total_bytes: (Number(stat.blocks) || 0) * blockSize
    };
  } catch (_) {
    return null;
  }
}

function directoryBytes(target) {
  let total = 0;
  const walk = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) { try { total += fs.statSync(full).size; } catch (_) {} }
    }
  };
  try {
    const stat = fs.statSync(target);
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
  } catch (_) {
    return 0;
  }
  walk(target);
  return total;
}

function databaseSize(dbPath) {
  const result = { main_bytes: 0, wal_bytes: 0, shm_bytes: 0, total_bytes: 0 };
  for (const [key, file] of [['main_bytes', dbPath], ['wal_bytes', `${dbPath}-wal`], ['shm_bytes', `${dbPath}-shm`]]) {
    try { result[key] = fs.statSync(file).size; } catch (_) { result[key] = 0; }
  }
  result.total_bytes = result.main_bytes + result.wal_bytes + result.shm_bytes;
  return result;
}

function summarizeSessions(rows = [], now = new Date()) {
  const seen = new Map();
  for (const row of rows) {
    if (!row) continue;
    const expires = row.expires_at ? new Date(`${row.expires_at}Z`) : null;
    if (expires && Number.isFinite(expires.getTime()) && expires <= now) continue;
    const key = row.user_id;
    const existing = seen.get(key);
    const entry = {
      user_id: row.user_id,
      username: row.username || '',
      full_name: row.full_name || '',
      role: row.role || '',
      created_at: row.created_at || '',
      expires_at: row.expires_at || '',
      sessions: (existing ? existing.sessions : 0) + 1
    };
    seen.set(key, entry);
  }
  const users = Array.from(seen.values()).sort((a, b) => a.username.localeCompare(b.username));
  return {
    active_sessions: rows.length,
    active_users: users.length,
    users
  };
}

// CORS for the connectivity tester: only private/LAN or loopback origins may
// call the read-only ping endpoint from a browser.
function parsePrivateOrigin(origin) {
  if (!origin || typeof origin !== 'string') return null;
  let parsed;
  try { parsed = new URL(origin); } catch (_) { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const kind = classifyAddress(host);
  if (kind === 'private' || kind === 'loopback') return parsed.origin;
  // A single-label hostname (e.g. http://medcore-server:3000) is a LAN name;
  // fully qualified public names are never reflected.
  if (!isIpAddress(host) && !host.includes('.')) return parsed.origin;
  return null;
}

function connectionWarnings({ addresses = [], publicOrigin = '', port = 3000, bindHost = '0.0.0.0' } = {}) {
  const warnings = [];
  const publicAddresses = addresses.filter((item) => item.listening && item.kind === 'public');
  if (publicAddresses.length) {
    warnings.push(`هذا الجهاز يستمع على عنوان عام عبر ${publicAddresses.map((item) => item.address).join('، ')}. لا تفتح منفذ ${port} على الإنترنت ولا توجّه عنواناً عاماً إلى الخادم.`);
  }
  const loopbackOnly = bindHost === 'localhost' || String(bindHost).startsWith('127.');
  if (loopbackOnly) {
    warnings.push('الخادم يستمع محلياً فقط على loopback. استخدم وكيلاً عكسياً محلياً مع HTTPS للوصول من محطات العمل؛ لا تفتح منفذ MedCore مباشرة على الشبكة.');
  } else if (!addresses.some((item) => item.reachable_from_lan)) {
    warnings.push('لم يتم العثور على عنوان شبكة محلية يستمع إليه الخادم. تحقق من عنوان الربط وكارت الشبكة.');
  }
  if (publicOrigin) {
    warnings.push(`تم ضبط RIS_PUBLIC_ORIGIN (${publicOrigin}) للوصول عبر وكيل HTTPS موثوق فقط؛ لا تعرض الخادم أو بيانات المرضى مباشرة على الإنترنت.`);
  }
  return warnings;
}

module.exports = {
  classifyAddress,
  listNetworkAddresses,
  diskSpace,
  directoryBytes,
  databaseSize,
  summarizeSessions,
  parsePrivateOrigin,
  connectionWarnings,
  VIRTUAL_INTERFACE_RE
};
