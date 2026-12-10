'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  LOOPBACK_HOST,
  INSECURE_LAN_ACK,
  isLoopbackHost,
  resolveBindHost,
  bindHostServesAddress,
  validateDirectLanBind
} = require('../lib/network-bind-policy');
const systemInfo = require('../lib/system-info');

test('MedCore binds to loopback by default and refuses unencrypted network binding without explicit acceptance', () => {
  assert.equal(resolveBindHost({}), LOOPBACK_HOST);
  assert.equal(resolveBindHost({ MEDCORE_BIND_HOST: '127.0.0.2' }), '127.0.0.2');
  assert.equal(resolveBindHost({ MEDCORE_BIND_HOST: 'localhost' }), 'localhost');
  assert.equal(isLoopbackHost('127.42.0.1'), true);
  assert.equal(isLoopbackHost('192.168.1.20'), false);

  for (const host of ['0.0.0.0', '192.168.1.20']) {
    assert.throws(() => resolveBindHost({ MEDCORE_BIND_HOST: host }), {
      code: 'INSECURE_LAN_HTTP_NOT_ACCEPTED'
    });
    assert.equal(resolveBindHost({ MEDCORE_BIND_HOST: host, [INSECURE_LAN_ACK]: '1' }), host);
  }
  assert.throws(() => resolveBindHost({ MEDCORE_BIND_HOST: '::' }), {
    code: 'MEDCORE_BIND_HOST_INVALID'
  });
});

test('direct LAN HTTP binds only private RFC1918 interfaces and fails closed for non-private addresses', () => {
  const privateAddress = { address: '192.168.1.20', kind: 'private', listening: true };
  assert.equal(validateDirectLanBind('192.168.1.20', [privateAddress]).ok, true);
  assert.equal(validateDirectLanBind('0.0.0.0', [privateAddress]).ok, true);
  assert.equal(validateDirectLanBind('127.0.0.1', []).ok, true);
  assert.throws(() => validateDirectLanBind('10.0.0.4', []), { code: 'MEDCORE_BIND_HOST_NOT_LOCAL' });
  for (const kind of ['public', 'link-local', 'carrier-grade-nat', 'other', 'unknown']) {
    assert.throws(() => validateDirectLanBind('0.0.0.0', [{ address: '198.51.100.10', kind, listening: true }]), {
      code: 'INSECURE_HTTP_BIND_NOT_PRIVATE'
    });
  }
  assert.throws(() => validateDirectLanBind('0.0.0.0', [
    privateAddress,
    { address: '198.51.100.10', kind: 'public', listening: true }
  ]), { code: 'INSECURE_HTTP_BIND_NOT_PRIVATE' });
});

test('network dashboard only advertises a direct LAN URL when the server binds that interface', () => {
  const interfaces = {
    Ethernet: [{ address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    Loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }]
  };
  const loopbackOnly = systemInfo.listNetworkAddresses(interfaces, 3000, { bindHost: '127.0.0.1' });
  assert.equal(loopbackOnly[0].listening, false);
  assert.equal(loopbackOnly[0].reachable_from_lan, false);
  assert.equal(loopbackOnly[0].urls.reception, '');

  const wideBind = systemInfo.listNetworkAddresses(interfaces, 3000, { bindHost: '0.0.0.0' });
  assert.equal(wideBind[0].listening, true);
  assert.equal(wideBind[0].reachable_from_lan, true);
  assert.equal(wideBind[0].urls.reception, 'http://192.168.1.20:3000/');
  assert.equal(bindHostServesAddress('192.168.1.20', '192.168.1.20'), true);
  assert.equal(bindHostServesAddress('127.0.0.1', '192.168.1.20'), false);
});
