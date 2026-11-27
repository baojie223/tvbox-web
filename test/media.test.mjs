import assert from 'node:assert/strict';
import { once } from 'node:events';
import http, { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { sendMobileInput } from '../src/media/mobile-input.mjs';

test('the proxy handles HLS, byte ranges, upstream errors and private media cookies', async t => {
  const segment = Buffer.concat([Buffer.from('....ftyp'), Buffer.alloc(40)]);
  const chunkSize = 4 * 1024 * 1024;
  const matroska = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.alloc(chunkSize + 40, 1)]);
  const wrapped = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), matroska]);
  const wrappedRanges = [];
  const mp4 = Buffer.concat([segment, Buffer.alloc(chunkSize, 2)]);
  const mp4Ranges = [];
  let firstChunkFinished = false;
  let secondChunkStartedEarly = false;
  let releaseFirst;
  const upstream = createServer(async (req, res) => {
    const part = new URL(req.url, 'http://127.0.0.1').searchParams.get('part');
    if (part === 'missing') return res.writeHead(404).end();
    if (part === 'session') return res.writeHead(412).end();
    if (part === 'mp4') {
      mp4Ranges.push(req.headers.range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (!match) return res.writeHead(416).end();
      const [, first, last] = match;
      return res
        .writeHead(206, { 'Content-Range': `bytes ${first}-${last}/${mp4.length}` })
        .end(mp4.subarray(Number(first), Number(last) + 1));
    }
    if (part === 'cookie') {
      if (req.headers.cookie !== '__pugs=fixture-session') return res.writeHead(403).end();
      return res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(segment);
    }
    if (part === 'wrapped') {
      wrappedRanges.push(req.headers.range);
      const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range) ?? [];
      if (!first || !last) return res.writeHead(416).end();
      const bytes = wrapped.subarray(Number(first), Number(last) + 1);
      res.writeHead(206, { 'Content-Range': `bytes ${first}-${last}/${wrapped.length}` });
      if (Number(first) === 8 && bytes.length === chunkSize) {
        res.write(bytes.subarray(0, 1024));
        await Promise.race([
          new Promise(resolve => {
            releaseFirst = resolve;
          }),
          setTimeout(500),
        ]);
        firstChunkFinished = true;
        return res.end(bytes.subarray(1024));
      }
      if (Number(first) === chunkSize + 8 && releaseFirst) {
        secondChunkStartedEarly = !firstChunkFinished;
        releaseFirst();
      }
      return res.end(bytes);
    }
    if (part === 'redirect-playlist') {
      return res.writeHead(302, { Location: '/fixture?part=playlist' }).end();
    }
    if (part === 'flv') {
      return res.writeHead(200, { 'Content-Type': 'video/x-flv' }).end(Buffer.from('FLV\x01\x05\0\0\0\x09\0\0\0\0'));
    }
    if (part === 'ts') {
      const ts = Buffer.alloc(188 * 2);
      ts[0] = 0x47;
      ts[188] = 0x47;
      return res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(ts);
    }
    if (part === 'segment') {
      if (req.headers.range === 'bytes=0-15') {
        return res.writeHead(206, { 'Content-Range': 'bytes 0-15/48' }).end(segment.subarray(0, 16));
      }
      return res.end(segment);
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.write('#EX');
    await setTimeout(25);
    res.end('TM3U\n#EXTINF:4,\n/fixture?part=segment\n');
  }).listen(0, '127.0.0.1');
  t.after(() => upstream.close());
  await once(upstream, 'listening');
  const upstreamOrigin = 'http://media.example.test';
  const fixtureOrigin = 'http://127.0.0.1:' + upstream.address().port;
  const get = http.get;
  t.mock.method(http, 'get', (url, options, callback) => {
    assert.equal(url.origin, upstreamOrigin);
    return get(new URL(url.pathname + url.search, fixtureOrigin), options, callback);
  });
  const { playback, sendMedia } = await import('../src/media/media.mjs');
  const proxy = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const response =
      pathname === '/mobile-input'
        ? sendMobileInput(
            'fixture-token',
            mp4Url,
            { signal: AbortSignal.timeout(5000) },
            {
              offset: 0,
              length: mp4.length,
              type: 'video/mp4',
            },
            req,
            res,
          )
        : sendMedia(pathname.slice(7), req, res, origin, searchParams);
    response.catch(error => {
      if (res.headersSent) res.destroy(error);
      else res.writeHead(502).end();
    });
  }).listen(0, '127.0.0.1');
  t.after(() => proxy.close());
  await once(proxy, 'listening');
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  const media = part => playback({ url: `${upstreamOrigin}/fixture?part=${part}` });

  const playlist = media('playlist');
  assert.equal(playlist.hls, null);
  const head = await fetch(origin + playlist.url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /mpegurl/);
  assert.equal(await head.text(), '');

  const manifest = await fetch(origin + playlist.url).then(res => res.text());
  const rewrittenSegment = manifest.split('\n').find(line => line.startsWith('/media/'));
  assert(rewrittenSegment);
  const range = await fetch(origin + rewrittenSegment, { headers: { Range: 'bytes=0-15' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-type'), 'video/mp4');
  assert.equal(range.headers.get('content-range'), 'bytes 0-15/48');
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), segment.subarray(0, 16));

  const tsSegment = await fetch(origin + media('ts').url);
  assert.equal(tsSegment.status, 200);
  assert.equal(tsSegment.headers.get('content-type'), 'video/mp2t');
  assert.equal((await tsSegment.arrayBuffer()).byteLength, 188 * 2);

  const redirectedPlaylist = await fetch(origin + media('redirect-playlist').url, { redirect: 'manual' });
  assert.equal(redirectedPlaylist.status, 302);
  const pinnedLocation = redirectedPlaylist.headers.get('location');
  assert(pinnedLocation?.startsWith('/media/'));
  const pinnedPlaylist = await fetch(origin + pinnedLocation, { redirect: 'manual' });
  assert.equal(pinnedPlaylist.status, 200);
  assert.match(await pinnedPlaylist.text(), /^#EXTM3U/);

  const flvHead = await fetch(origin + media('flv').url, { method: 'HEAD' });
  assert.equal(flvHead.status, 200);
  assert.equal(flvHead.headers.get('content-type'), 'video/mp4');

  const local = playback({ url: fixtureOrigin + '/fixture?part=segment' });
  assert.equal((await fetch(origin + local.url)).status, 502);

  const missing = await fetch(origin + media('missing').url, { method: 'HEAD' });
  assert.equal(missing.status, 404);
  const rejectedSession = await fetch(origin + media('session').url, { method: 'HEAD' });
  assert.equal(rejectedSession.status, 412);

  const privateMedia = playback({
    url: `${upstreamOrigin}/fixture?part=cookie`,
    privateCookie: '__pugs=fixture-session',
  });
  const payload = JSON.parse(Buffer.from(privateMedia.url.slice(7).split('.')[0], 'base64url').toString('utf8'));
  assert(payload.encryptedCookie);
  assert(!JSON.stringify(payload).includes('fixture-session'));
  const authorized = await fetch(origin + privateMedia.url);
  assert.equal(authorized.status, 200);
  assert.deepEqual(Buffer.from(await authorized.arrayBuffer()), segment);

  const virtual = playback({
    url: `${upstreamOrigin}/fixture?part=wrapped`,
    layout: { offset: 8, length: matroska.length, type: 'video/x-matroska' },
  });
  const ranged = await fetch(origin + virtual.url, { headers: { Range: 'bytes=0-7' } });
  assert.equal(ranged.headers.get('content-range'), `bytes 0-7/${matroska.length}`);
  assert.equal(ranged.headers.get('content-type'), 'video/x-matroska');
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), matroska.subarray(0, 8));
  const suffix = await fetch(origin + virtual.url, { headers: { Range: 'bytes=-4' } });
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), matroska.subarray(-4));
  const whole = await fetch(origin + virtual.url);
  assert.equal(whole.status, 200);
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), matroska);
  assert(secondChunkStartedEarly, 'prefetch starts while the previous range is still streaming');
  assert.deepEqual(wrappedRanges.slice(-2), [
    `bytes=8-${chunkSize + 7}`,
    `bytes=${chunkSize + 8}-${wrapped.length - 1}`,
  ]);

  const mp4Url = `${upstreamOrigin}/fixture?part=mp4`;
  const { inspectMediaLayout } = await import('../src/media/media-layout.mjs');
  const layout = await inspectMediaLayout(mp4Url, {});
  const mp4Media = playback({ url: mp4Url, layout });
  const mp4Response = await fetch(origin + mp4Media.url, { headers: { Range: 'bytes=0-' } });
  assert.equal(mp4Response.status, 206);
  assert.equal(mp4Response.headers.get('content-type'), 'video/mp4');
  assert.equal(mp4Response.headers.get('content-range'), `bytes 0-${mp4.length - 1}/${mp4.length}`);
  assert.deepEqual(Buffer.from(await mp4Response.arrayBuffer()), mp4);
  assert.deepEqual(mp4Ranges, ['bytes=0-31', `bytes=0-${chunkSize - 1}`, `bytes=${chunkSize}-${mp4.length - 1}`]);

  const blockSize = 512 * 1024;
  const beforeMobile = mp4Ranges.length;
  const requests = await Promise.all([
    fetch(origin + '/mobile-input', { headers: { Range: `bytes=0-${blockSize + 7}` } }),
    fetch(origin + '/mobile-input', { headers: { Range: `bytes=${blockSize - 4}-${blockSize + 15}` } }),
  ]);
  assert.deepEqual(
    requests.map(response => response.status),
    [206, 206],
  );
  assert.deepEqual(Buffer.from(await requests[0].arrayBuffer()), mp4.subarray(0, blockSize + 8));
  assert.deepEqual(Buffer.from(await requests[1].arrayBuffer()), mp4.subarray(blockSize - 4, blockSize + 16));
  assert.deepEqual(mp4Ranges.slice(beforeMobile), [
    `bytes=0-${blockSize - 1}`,
    `bytes=${blockSize}-${2 * blockSize - 1}`,
  ]);
  const beforeSeek = mp4Ranges.length;
  const repeatedHeader = await fetch(origin + '/mobile-input', { headers: { Range: 'bytes=0-31' } });
  assert.deepEqual(Buffer.from(await repeatedHeader.arrayBuffer()), mp4.subarray(0, 32));
  assert.equal(mp4Ranges.length, beforeSeek, 'seeking reuses cached input headers without another upstream request');
});
