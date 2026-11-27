import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../dist/server/index.js';

const origin = 'https://tvbox.example';
const upstream = 'http://192.0.2.10';
const viewer = 'desktop-owner';
const picture = Buffer.from('0000ftypTestVideoPayload');

const database = new DatabaseSync(':memory:');
database.exec(await readFile(new URL('../drizzle/0001_player.sql', import.meta.url), 'utf8'));
const DB = {
  prepare(sql) {
    const stmt = database.prepare(sql);
    return {
      bind(...args) {
        return {
          first: async () => stmt.get(...args),
          run: async () => ({ meta: stmt.run(...args) }),
        };
      },
    };
  },
  batch: async stmts => Promise.all(stmts.map(stmt => stmt.run())),
};
const env = { DB, TVBOX_SECRET: 'test-key-generated-for-this-test-only' };

function send(path, { user = viewer, body, headers } = {}) {
  const requestHeaders = new Headers(headers);
  if (user) requestHeaders.set('oai-authenticated-user-id', user);
  if (body !== undefined) {
    requestHeaders.set('origin', origin);
    requestHeaders.set('content-type', 'application/json');
  }
  return worker.fetch(new Request(origin + path, {
    method: body === undefined ? 'GET' : 'POST', headers: requestHeaders, body: JSON.stringify(body),
  }), env);
}

test('Sites serves the desktop app and plays MP4 and HLS from separate requests', async t => {
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, upstream);
    if (url.pathname === '/config') return Response.json({
      sites: [{ key: 'fixture', name: '点播测试', type: 1, api: upstream + '/vod' }],
    });
    if (url.pathname === '/vod') return Response.json({
      list: [{
        vod_id: '1', vod_name: '桌面样片', vod_pic: upstream + '/cover.jpg',
        vod_play_from: '自动', vod_play_url: '原画$' + upstream + '/video.mp4#直播$' + upstream + '/video.m3u8',
      }],
    });
    if (url.pathname === '/video.m3u8') return new Response('#EXTM3U\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST\n');
    if (url.pathname === '/segment.ts') return new Response('synthetic segment', { headers: { 'content-type': 'video/mp2t' } });
    assert.equal(url.pathname, '/video.mp4');
    if (options.headers.get('range') === 'bytes=0-7') {
      return new Response(picture.subarray(0, 8), { status: 206, headers: {
        'content-range': 'bytes 0-7/' + picture.length, 'content-type': 'video/mp4',
      } });
    }
    return new Response(picture, { headers: { 'content-type': 'video/mp4' } });
  });
  assert.equal((await send('/api/default', { user: null })).status, 401);
  assert.match(await (await send('/watch')).text(), /tvbox-direct-play/);
  const added = await send('/api/config', { body: { url: upstream + '/config' } });
  assert.equal(added.status, 200);
  const { id } = await added.json();
  const params = 'config=' + id + '&source=0';
  const detail = await (await send('/api/detail?' + params + '&id=1')).json();
  const [video, playlist] = detail.lines[0].episodes;
  assert.equal(await (await send(video.url)).text(), picture.toString());
  assert.equal((await send(video.url, { user: 'another-viewer' })).status, 404);
  const range = await send(video.url, { headers: { Range: 'bytes=0-7' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '0000ftyp');
  const manifest = await (await send(playlist.url)).text();
  assert.match(manifest, /^#EXTM3U/);
  const segment = manifest.split('\n').find(line => line.startsWith('/media/'));
  assert.equal(await (await send(segment)).text(), 'synthetic segment');
  const search = await (await send('/api/search?' + params + '&mode=vod&q=桌面')).text();
  assert.match(search, /桌面样片/);
  assert.match(search, /"type":"done"/);
});

test('a Sites Quark login remains available across requests and logout clears it', async t => {
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('getTokenForQrcodeLogin')) {
      return Response.json({ status: 2000000, data: { members: { token: 'example-token' } } });
    }
    if (url.pathname.endsWith('getServiceTicketByQrcodeToken')) {
      assert.equal(url.searchParams.get('token'), 'example-token');
      return Response.json({ status: 2000000, data: { members: { service_ticket: 'example-ticket' } } });
    }
    if (url.pathname === '/desktop/account/login') {
      return Response.json({ data: { pus: 'example-account-credential', uid: '1234' } });
    }
    assert.equal(url.pathname, '/1/clouddrive/auth/pc/flush');
    return Response.json({ code: 0 });
  });
  const login = await (await send('/api/quark/login', { body: {} })).json();
  assert.match(login.qr, /^data:image\/svg\+xml;base64,/);
  assert.deepEqual(await (await send('/api/quark/poll', { body: { id: login.id } })).json(), { state: 'logged-in' });
  assert.deepEqual(await (await send('/api/quark/status')).json(), { loggedIn: true });
  assert.deepEqual(await (await send('/api/quark/status', { user: 'another-viewer' })).json(), { loggedIn: false });
  assert.doesNotMatch(database.prepare('SELECT value FROM tvbox_quark WHERE viewer = ?').get(viewer).value, /example-account-credential/);
  await send('/api/quark/logout', { body: {} });
  assert.deepEqual(await (await send('/api/quark/status')).json(), { loggedIn: false });
});
