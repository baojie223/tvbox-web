import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http, { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectIsoMediaLayout } from '../src/media/iso-layout.mjs';
import { inspectMediaLayout } from '../src/media/media-layout.mjs';
import { inspectCompatibleMedia, sendCompatibleMedia } from '../src/media/media-compat.mjs';
import { sendLayoutMedia } from '../src/media/media-layout-stream.mjs';
import { sendMobileInput } from '../src/media/mobile-input.mjs';

const require = createRequire(import.meta.url);
let ffmpeg = process.env.TVBOX_FFMPEG;
try {
  ffmpeg ||= require.resolve('@ffmpeg-installer/win32-x64/ffmpeg.exe');
} catch {}

const BS = 2048;

function encodeDString(text) {
  return Buffer.concat([Buffer.from([8]), Buffer.from(text, 'latin1')]);
}

function makeFid(name, icbBlock, icbPartRef, isDir = false) {
  const encoded = encodeDString(name);
  const len = Math.ceil((38 + encoded.length) / 4) * 4;
  const buf = Buffer.alloc(len);
  buf.writeUInt16LE(257, 0);
  buf[18] = isDir ? 2 : 0;
  buf[19] = encoded.length;
  buf.writeUInt32LE(icbBlock, 24);
  buf.writeUInt16LE(icbPartRef, 28);
  encoded.copy(buf, 38);
  return buf;
}

function makeUdfFe(adType, infoLength, adPayload, { extended = true } = {}) {
  const buf = Buffer.alloc(BS);
  const tag = extended ? 266 : 261;
  buf.writeUInt16LE(tag, 0);
  buf.writeUInt16LE(adType, 16 + 18);
  buf.writeBigUInt64LE(BigInt(infoLength), 56);
  const adLenOffset = extended ? 212 : 172;
  const bodyOffset = extended ? 216 : 176;
  buf.writeUInt32LE(adPayload.length, adLenOffset);
  adPayload.copy(buf, bodyOffset);
  return buf;
}

function makeLongAd(length, loc, partRef) {
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(length, 0);
  buf.writeUInt32LE(loc, 4);
  buf.writeUInt16LE(partRef, 8);
  return buf;
}

function makeShortAd(length, loc) {
  const buf = Buffer.alloc(8);
  buf.writeUInt32LE(length, 0);
  buf.writeUInt32LE(loc, 4);
  return buf;
}

function buildSyntheticUdfBdmvIso({ contiguous = true } = {}) {
  const partStart = 288;
  const metaStartRel = 10;
  const metaStart = partStart + metaStartRel;
  const m2tsLoc1 = 40;
  const m2tsLoc2 = contiguous ? 42 : 45;
  const totalSectors = partStart + 60;
  const image = Buffer.alloc(totalSectors * BS);

  // Volume Recognition Sequence at sectors 16..18
  image.write('BEA01', 16 * BS + 1, 'ascii');
  image.write('NSR03', 17 * BS + 1, 'ascii');
  image.write('TEA01', 18 * BS + 1, 'ascii');

  // Anchor Volume Descriptor Pointer at sector 256
  const avdp = 256 * BS;
  image.writeUInt16LE(2, avdp);
  image.writeUInt32LE(4 * BS, avdp + 16);
  image.writeUInt32LE(32, avdp + 20);

  // VDS: Partition Descriptor at sector 32, LVD at sector 33, Terminating at sector 34
  const pd = 32 * BS;
  image.writeUInt16LE(5, pd);
  image.writeUInt16LE(0, pd + 22);
  image.writeUInt32LE(partStart, pd + 188);

  const lvd = 33 * BS;
  image.writeUInt16LE(6, lvd);
  image.writeUInt32LE(BS, lvd + 212);
  image.writeUInt32LE(0, lvd + 252); // fsdBlock
  image.writeUInt16LE(1, lvd + 256); // fsdPartRef = metadata partition
  // Partition maps at offset 440: Map 0 (type 1, len 6), Map 1 (type 2 metadata, len 64)
  image.writeUInt32LE(70, lvd + 264);
  image.writeUInt32LE(2, lvd + 268);
  image[lvd + 440] = 1;
  image[lvd + 441] = 6;
  image.writeUInt16LE(0, lvd + 444);
  const m2 = lvd + 446;
  image[m2] = 2;
  image[m2 + 1] = 64;
  image.write('*UDF Metadata Partition', m2 + 5, 'latin1');
  image.writeUInt16LE(0, m2 + 38); // partNumber
  image.writeUInt32LE(0, m2 + 40); // metaFileLoc relative to partStart

  image.writeUInt16LE(8, 34 * BS);

  // Metadata File FE at partStart + 0 pointing to metaStartRel
  makeUdfFe(0, 10 * BS, makeShortAd(10 * BS, metaStartRel)).copy(image, partStart * BS);

  // Metadata partition layout:
  // block 0: FSD -> root FE at block 1
  // block 1: root FE (inline FID for BDMV -> block 2)
  // block 2: BDMV FE (inline FID for STREAM -> block 3)
  // block 3: STREAM FE (inline FID for 00000.m2ts -> block 4)
  // block 4: 00000.m2ts FE (two Long AD extents in partition 0)
  const fsd = metaStart * BS;
  image.writeUInt16LE(256, fsd);
  image.writeUInt32LE(1, fsd + 404);
  image.writeUInt16LE(1, fsd + 408);

  const rootFid = makeFid('BDMV', 2, 1, true);
  makeUdfFe(3, rootFid.length, rootFid).copy(image, (metaStart + 1) * BS);

  const bdmvFid = makeFid('STREAM', 3, 1, true);
  makeUdfFe(3, bdmvFid.length, bdmvFid).copy(image, (metaStart + 2) * BS);

  const streamFid = makeFid('00000.m2ts', 4, 1, false);
  makeUdfFe(3, streamFid.length, streamFid).copy(image, (metaStart + 3) * BS);

  const m2tsBytes = 2 * BS + 512;
  const m2tsAds = Buffer.concat([makeLongAd(2 * BS, m2tsLoc1, 0), makeLongAd(512, m2tsLoc2, 0)]);
  makeUdfFe(1, m2tsBytes, m2tsAds).copy(image, (metaStart + 4) * BS);

  // Write valid 192-byte M2TS sync packets (4-byte timestamp + 0x47 sync byte)
  const m2tsOffset = (partStart + m2tsLoc1) * BS;
  image[m2tsOffset + 4] = 0x47;
  image[m2tsOffset + 196] = 0x47;
  image[m2tsOffset + 388] = 0x47;

  return { image, m2tsOffset, m2tsLength: m2tsBytes };
}

function buildSyntheticIso9660Mkv() {
  const totalSectors = 24;
  const image = Buffer.alloc(totalSectors * BS);
  const pvd = 16 * BS;
  image[pvd] = 1;
  image.write('CD001', pvd + 1, 'ascii');
  image.writeUInt16LE(BS, pvd + 128);
  image.writeUInt32LE(18, pvd + 156 + 2);
  image.writeUInt32LE(BS, pvd + 156 + 10);

  // Root directory at sector 18 containing EP01.MKV;1 at sector 20 (length 3000)
  const dir = 18 * BS;
  const name = Buffer.from('EP01.MKV;1', 'latin1');
  const recLen = 33 + name.length + (name.length % 2 === 0 ? 1 : 0);
  image[dir] = recLen;
  image.writeUInt32LE(20, dir + 2);
  image.writeUInt32LE(3000, dir + 10);
  image[dir + 25] = 0;
  image[dir + 32] = name.length;
  name.copy(image, dir + 33);

  // EBML signature at sector 20
  const mkvOffset = 20 * BS;
  Buffer.from('1a45dfa3', 'hex').copy(image, mkvOffset);
  return { image, mkvOffset, mkvLength: 3000 };
}

test('parses UDF 2.50 BDMV ISO images and rejects fragmented extents', async () => {
  const { image, m2tsOffset, m2tsLength } = buildSyntheticUdfBdmvIso({ contiguous: true });
  const readRange = async (start, end) => image.subarray(start, end + 1);
  const layout = await inspectIsoMediaLayout(readRange, image.length);
  assert.deepEqual(layout, {
    offset: m2tsOffset,
    length: m2tsLength,
    fileLength: image.length,
    type: 'video/mp2t',
  });

  const fragmented = buildSyntheticUdfBdmvIso({ contiguous: false });
  const bad = await inspectIsoMediaLayout(
    async (start, end) => fragmented.image.subarray(start, end + 1),
    fragmented.image.length,
  );
  assert.equal(bad, null);
});

test('parses ISO 9660 images with embedded Matroska files', async () => {
  const { image, mkvOffset, mkvLength } = buildSyntheticIso9660Mkv();
  const layout = await inspectIsoMediaLayout(async (start, end) => image.subarray(start, end + 1), image.length);
  assert.deepEqual(layout, {
    offset: mkvOffset,
    length: mkvLength,
    fileLength: image.length,
    type: 'video/x-matroska',
  });
});

test('layout streaming and mobile input respect fileLength when trailing ISO metadata exists', async t => {
  const payload = Buffer.from('0123456789abcdef');
  const wrapped = Buffer.concat([Buffer.alloc(100, 0xaa), payload, Buffer.alloc(200, 0xbb)]);
  const upstream = createServer((req, res) => {
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '') ?? [];
    if (!first || !last) return res.writeHead(416).end();
    const s = Number(first);
    const e = Number(last);
    res.writeHead(206, { 'Content-Range': `bytes ${s}-${e}/${wrapped.length}` }).end(wrapped.subarray(s, e + 1));
  }).listen(0, '127.0.0.1');
  t.after(() => upstream.close());
  await once(upstream, 'listening');

  const layout = { offset: 100, length: payload.length, fileLength: wrapped.length, type: 'video/mp2t' };
  const upstreamOrigin = 'http://iso.example.test';
  const fixtureOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const get = http.get;
  t.mock.method(http, 'get', (url, options, callback) => {
    assert.equal(url.origin, upstreamOrigin);
    return get(new URL(url.pathname + url.search, fixtureOrigin), options, callback);
  });
  const upstreamUrl = `${upstreamOrigin}/disc.iso`;
  const proxy = createServer((req, res) => {
    const opts = { signal: AbortSignal.timeout(5000), headers: {} };
    const handle =
      req.url === '/mobile'
        ? sendMobileInput('iso-token', upstreamUrl, opts, layout, req, res)
        : sendLayoutMedia(upstreamUrl, opts, layout, req, res);
    handle.catch(error => {
      if (res.headersSent) res.destroy(error);
      else res.writeHead(502).end();
    });
  }).listen(0, '127.0.0.1');
  t.after(() => proxy.close());
  await once(proxy, 'listening');
  const origin = `http://127.0.0.1:${proxy.address().port}`;

  const direct = await fetch(origin + '/layout', { headers: { Range: 'bytes=4-11' } });
  assert.equal(direct.status, 206);
  assert.equal(direct.headers.get('content-range'), `bytes 4-11/${payload.length}`);
  assert.deepEqual(Buffer.from(await direct.arrayBuffer()), payload.subarray(4, 12));

  const mobile = await fetch(origin + '/mobile', { headers: { Range: 'bytes=0-15' } });
  assert.equal(mobile.status, 206);
  assert.equal(mobile.headers.get('content-range'), `bytes 0-15/${payload.length}`);
  assert.deepEqual(Buffer.from(await mobile.arrayBuffer()), payload);
});

test('inspectMediaLayout strips arbitrary fake file headers before MKV containers', async t => {
  const fakeHeader = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(823, 0x55)]);
  const mkvPayload = Buffer.concat([Buffer.from('1a45dfa39f428681014282886d6174726f736b61', 'hex'), Buffer.alloc(512)]);
  const combined = Buffer.concat([fakeHeader, mkvPayload]);
  const upstream = createServer((req, res) => {
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '') ?? [];
    if (!first || !last) return res.writeHead(416).end();
    const s = Number(first);
    const e = Math.min(Number(last), combined.length - 1);
    res.writeHead(206, { 'Content-Range': `bytes ${s}-${e}/${combined.length}` }).end(combined.subarray(s, e + 1));
  }).listen(0, '127.0.0.1');
  t.after(() => upstream.close());
  await once(upstream, 'listening');

  const upstreamOrigin = 'http://prefixed.example.test';
  const fixtureOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const get = http.get;
  t.mock.method(http, 'get', (url, options, callback) => {
    assert.equal(url.origin, upstreamOrigin);
    return get(new URL(url.pathname + url.search, fixtureOrigin), options, callback);
  });

  const layout = await inspectMediaLayout(`${upstreamOrigin}/06.mp3`, {}, undefined, { fileName: '06.mp3' });
  assert.deepEqual(layout, {
    offset: fakeHeader.length,
    length: mkvPayload.length,
    fileLength: combined.length,
    type: 'video/x-matroska',
  });
});

test('remuxes non-zero start_time MPEG-TS with normalized timeline and accurate seek', { skip: !ffmpeg }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'tvbox-m2ts-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const input = join(folder, 'bdmv.m2ts');
  const generated = spawnSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-t',
      '10',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-g',
      '30',
      '-c:a',
      'aac',
      '-output_ts_offset',
      '600',
      '-f',
      'mpegts',
      '-y',
      input,
    ],
    { windowsHide: true },
  );
  assert.equal(generated.status, 0, generated.stderr.toString());
  const bytes = await readFile(input);

  let origin;
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const url = new URL(req.url, origin);
      if (url.pathname === '/input') {
        const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
        const start = Number(match?.[1] ?? 0);
        const end = Math.min(Number(match?.[2] || bytes.length - 1), bytes.length - 1);
        res.writeHead(match ? 206 : 200, {
          'Content-Type': 'video/mp2t',
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
          ...(match ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}),
        });
        return res.end(bytes.subarray(start, end + 1));
      }
      const startSec = Number(url.searchParams.get('start') ?? 0);
      await sendCompatibleMedia(
        origin + '/input',
        startSec,
        { video: 'h264', audio: 'copy', subtitles: [], mpegts: true },
        controller.signal,
        res,
      );
    } catch (error) {
      if (!res.destroyed) res.destroy(error);
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  origin = `http://127.0.0.1:${server.address().port}`;

  // Even when audio is already AAC, forceRemux must still return compatible info for M2TS.
  const inspected = await inspectCompatibleMedia(origin + '/input', AbortSignal.timeout(10_000), { forceRemux: true });
  assert(inspected);
  assert.equal(inspected.video, 'h264');
  assert.equal(inspected.audio, 'copy');
  assert(inspected.duration >= 9 && inspected.duration <= 11);

  const remuxStart = Buffer.from(await (await fetch(origin + '/remux?start=0')).arrayBuffer());
  const remuxSeek = Buffer.from(await (await fetch(origin + '/remux?start=5')).arrayBuffer());
  for (const [label, buf, expectedMin, expectedMax] of [
    ['start=0', remuxStart, -0.5, 0.5],
    ['start=5', remuxSeek, 4.0, 6.0],
  ]) {
    const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', 'pipe:0'], { input: buf, windowsHide: true });
    const startMatch = /start:\s*(-?[\d.]+)/.exec(probe.stderr.toString());
    assert(startMatch, `${label} output should have readable start timestamp`);
    const actualStart = Number(startMatch[1]);
    assert(
      actualStart >= expectedMin && actualStart <= expectedMax,
      `${label} start timestamp ${actualStart} should be normalized within [${expectedMin}, ${expectedMax}]`,
    );
    const decoded = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 'null', '-'], {
      input: buf,
      windowsHide: true,
    });
    assert.equal(decoded.status, 0, decoded.stderr.toString());
  }
});
