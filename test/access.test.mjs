import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { networkAccess } from '../src/http/access.mjs';

const loopback = '127.0.0.1';
const port = 4380;

function request(localAddress, remoteAddress, host, headers = {}, method = 'GET') {
  return { method, socket: { localAddress, remoteAddress }, headers: { host, ...headers } };
}

test('loopback access rejects foreign hosts, origins and non-JSON writes', () => {
  const access = networkAccess('off', loopback);
  const origin = 'http://localhost:4380';
  const local = (headers, method) => request(loopback, loopback, 'localhost:4380', headers, method);
  assert.equal(access.listenHost, loopback);
  assert.equal(access.origin(local(), port), origin);
  assert.equal(
    access.origin(local({ origin, 'content-type': 'application/json; charset=utf-8' }, 'POST'), port),
    origin,
  );
  assert.equal(access.origin(local({ origin }, 'POST'), port), undefined);
  assert.equal(access.origin(local({ origin: 'https://foreign.test' }), port), undefined);
  assert.equal(access.origin(local({ 'sec-fetch-site': 'cross-site' }), port), undefined);
  assert.equal(access.origin(local({ host: 'foreign.test:4380' }), port), undefined);
  assert.throws(() => networkAccess(loopback, loopback), /TVBOX_LAN_IP/);
});

const lan = Object.values(networkInterfaces())
  .flat()
  .find(entry => entry.family === 'IPv4' && !entry.internal && entry.cidr);

test('default access accepts same-subnet clients on the detected LAN interface', () => {
  const access = networkAccess(undefined, loopback);
  const { lanIp } = access;
  assert.equal(access.listenHost, lanIp ? '0.0.0.0' : loopback);
  if (lanIp) {
    const host = `${lanIp}:${port}`;
    assert.equal(access.origin(request(lanIp, lanIp, host), port), `http://${host}`);
    assert.equal(access.origin(request(lanIp, '203.0.113.4', host), port), undefined);
  }
});

test('LAN access validates the destination interface, client subnet and host', { skip: !lan }, () => {
  const { address } = lan;
  const access = networkAccess(address, loopback);
  const host = address + ':' + port;
  assert.equal(access.origin(request(address, address, host), port), 'http://' + host);
  assert.equal(access.origin(request(address, address, 'localhost:4380'), port), undefined);
  assert.equal(access.origin(request(loopback, address, host), port), undefined);
  assert.equal(access.origin(request(address, '::1', host), port), undefined);
  assert.equal(access.origin(request(address, '203.0.113.4', host), port), undefined);
  assert.equal(access.origin(request(loopback, loopback, 'localhost:4380'), port), 'http://localhost:4380');
});
