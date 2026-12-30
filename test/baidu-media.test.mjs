import assert from 'node:assert/strict';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { baiduAccount, clearBaiduAccount, createBaiduLogin, pollBaiduLogin } from '../src/cloud/baidu-auth.mjs';
import { baiduShareEpisodes, readBaiduEpisode, readBaiduManifest } from '../src/cloud/baidu-media.mjs';

test('Baidu lists nested shares and gates playable media on a confirmed scan', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tvbox-baidu-test-'));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = directory;
  t.after(async () => {
    await clearBaiduAccount();
    await rmdir(join(directory, 'TVBoxWeb')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rmdir(directory);
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  });
  let approved = false;
  let exchanges = 0;
  const listed = [];
  const entry = (name, path, id, dir = false, size = '0') => ({
    server_filename: name,
    path,
    fs_id: id,
    isdir: dir ? '1' : '0',
    size,
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const q = url.searchParams;
    switch (url.pathname) {
      case '/v2/api/getqrcode':
        return Response.json(
          { errno: 0, sign: 'test-fixture-signature', imgurl: 'passport.baidu.com/v2/api/qrcode?sign=test' },
          {
            headers: {
              'Set-Cookie': 'BAIDUID=fixture-visitor; Domain=baidu.com',
            },
          },
        );
      case '/v2/api/qrcode':
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
      case '/channel/unicast':
        assert.match(options.headers.cookie, /BAIDUID=fixture-visitor/);
        return new Response(
          q.get('callback') +
            '(' +
            JSON.stringify({
              errno: 0,
              channel_v: JSON.stringify({ status: approved ? 0 : 1, v: 'temporary-test-approval' }),
            }) +
            ')',
        );
      case '/v3/login/main/qrbdusslogin':
        exchanges++;
        assert.equal(q.get('bduss'), 'temporary-test-approval');
        return new Response('', { headers: { 'Set-Cookie': 'BDUSS=fixture-session; Domain=baidu.com' } });
      case '/share/wxlist': {
        const dir = options.body.get('dir') ?? '';
        const page = options.body.get('page');
        listed.push([dir, page]);
        const list =
          dir === ''
            ? [entry('Season', '/Season', '1', true)]
            : page === '1'
              ? [
                  entry('02.mp4', '/Season/02.mp4', '2', false, '3221225472'),
                  entry('01.zh.srt', '/Season/01.zh.srt', '3'),
                ]
              : [entry('01.mp4', '/Season/01.mp4', '4', false, '2147483648')];
        return Response.json({
          errno: 0,
          data: { uk: '99', shareid: '88', seckey: 'fixture-key', has_more: dir && page === '1' ? 1 : 0, list },
        });
      }
      case '/s/1fixtureShare':
        if (!options.headers.cookie.includes('STOKEN=fixture-web'))
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://passport.baidu.com/v3/login/api/auth/' },
          });
        if (!q.has('fid')) return new Response('locals.mset({"bdstoken":"fixture-bdstoken-123456"});');
        assert.match(options.headers.cookie, /BDCLND=already%2Bencoded/);
        return new Response(
          'locals.mset({"bdstoken":"fixture-bdstoken-123456"});' +
            "eval(decodeURIComponent('" +
            encodeURIComponent('function fn(a){window.jsToken = a};fn("' + 'a'.repeat(96) + '")') +
            "'));",
        );
      case '/v3/login/api/auth/':
        return new Response(null, {
          status: 302,
          headers: {
            Location: 'https://pan.baidu.com/s/1fixtureShare',
            'Set-Cookie': 'STOKEN=fixture-web; Domain=baidu.com',
          },
        });
      case '/share/verify':
        return Response.json(
          { errno: 0, randsk: 'already%2Bencoded' },
          {
            headers: { 'Set-Cookie': 'BDCLND=already%2Bencoded; Domain=baidu.com' },
          },
        );
      case '/share/tplconfig':
        assert.equal(q.get('surl'), '1fixtureShare');
        assert.match(options.headers.cookie, /BDUSS=fixture-session/);
        return Response.json({ errno: 0, data: { sign: 'fixture-share-sign', timestamp: 100 } });
      case '/share/streaming':
        assert.equal(q.get('fid'), '4');
        assert.equal(q.get('jsToken'), 'a'.repeat(96));
        return new Response('#EXTM3U\n#EXT-X-ENDLIST\n');
      case '/api/sharedownload':
        assert.equal(options.body.get('fid_list'), '[4]');
        return Response.json({ errno: 0, list: [{ dlink: 'https://d.pcs.baidu.com/file/fixture.mp4' }] });
      default:
        throw new Error('Unexpected mock endpoint: ' + url.pathname);
    }
  });
  const episodes = await baiduShareEpisodes('https://pan.baidu.com/s/1fixtureShare?pwd=abcd');
  assert.deepEqual(
    episodes.map(file => file.name),
    ['01.mp4', '02.mp4'],
  );
  assert.deepEqual(
    episodes.map(file => file.size),
    [2147483648, 3221225472],
  );
  assert.deepEqual(listed, [
    ['', '1'],
    ['/Season', '1'],
    ['/Season', '2'],
  ]);
  await assert.rejects(readBaiduEpisode(episodes[0].id), { action: 'baidu-login' });
  const login = await createBaiduLogin();
  assert.deepEqual(Object.keys(login), ['id', 'qr']);
  assert.match(login.qr, /^data:image\/png;base64,/);
  assert.deepEqual(await pollBaiduLogin(login.id), { state: 'waiting' });
  assert.equal(exchanges, 0);
  approved = true;
  assert.deepEqual(await Promise.all([pollBaiduLogin(login.id), pollBaiduLogin(login.id)]), [
    { state: 'logged-in' },
    { state: 'logged-in' },
  ]);
  assert.equal(exchanges, 1);
  const preview = await readBaiduEpisode(episodes[0].id);
  assert.equal(preview.hls, true);
  assert.equal(readBaiduManifest(preview.baiduManifest).session, baiduAccount().id);
  assert.deepEqual(
    preview.externalSubtitles.map(subtitle => subtitle.name),
    ['01.zh.srt'],
  );
  const original = await readBaiduEpisode(episodes[0].id, undefined, 'original');
  assert.equal(original.hls, false);
  assert.equal(original.headers['user-agent'], 'netdisk');
  assert.equal(original.privateCookie, undefined);
});
