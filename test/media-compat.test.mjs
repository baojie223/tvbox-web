import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { sendCompatibleMedia } from '../src/media/media-compat.mjs';

const require = createRequire(import.meta.url);
let ffmpeg = process.env.TVBOX_FFMPEG;
try {
  ffmpeg ||= require.resolve('@ffmpeg-installer/win32-x64/ffmpeg.exe');
} catch {}

test('long-GOP remux emits smaller first fragments and preserves decodable seek output', { skip: !ffmpeg }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'tvbox-seek-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const input = join(folder, 'long-gop.mkv');
  const generated = spawnSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=960x540:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-t',
      '14',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '20',
      '-g',
      '180',
      '-keyint_min',
      '180',
      '-sc_threshold',
      '0',
      '-c:a',
      'eac3',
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
      if (req.url === '/input') {
        const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
        const start = Number(match?.[1] ?? 0);
        const end = Math.min(Number(match?.[2] || bytes.length - 1), bytes.length - 1);
        res.writeHead(match ? 206 : 200, {
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
          ...(match ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}),
        });
        for (let offset = start; offset <= end && !res.destroyed; offset += 16384) {
          res.write(bytes.subarray(offset, Math.min(offset + 16384, end + 1)));
          await delay(10, undefined, { signal: controller.signal });
        }
        return res.end();
      }
      if (req.url === '/optimized') {
        await sendCompatibleMedia(
          origin + '/input',
          7,
          { video: 'h264', audio: 'aac', subtitles: [] },
          controller.signal,
          res,
        );
      } else {
        const child = spawn(
          ffmpeg,
          [
            '-hide_banner',
            '-nostdin',
            '-loglevel',
            'error',
            '-analyzeduration',
            '1000000',
            '-probesize',
            '1048576',
            '-ss',
            '7',
            '-copyts',
            '-noaccurate_seek',
            '-i',
            origin + '/input',
            '-map',
            '0:v:0',
            '-map',
            '0:a:0',
            '-c:a',
            'aac',
            '-ac',
            '2',
            '-b:a',
            '192k',
            '-map_chapters',
            '-1',
            '-c:v',
            'copy',
            '-tag:v',
            'avc1',
            '-avoid_negative_ts',
            'disabled',
            '-movflags',
            '+delay_moov+default_base_moof+frag_keyframe',
            '-f',
            'mp4',
            'pipe:1',
          ],
          { windowsHide: true, signal: controller.signal, stdio: ['ignore', 'pipe', 'ignore'] },
        );
        child.on('error', () => {});
        try {
          await pipeline(child.stdout, res);
        } finally {
          if (child.exitCode === null) child.kill();
        }
      }
    } catch (error) {
      if (!res.destroyed) res.destroy(error);
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  async function measure(path) {
    const started = performance.now();
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    let output = Buffer.alloc(0),
      offset = 0,
      firstFragment;
    for await (const chunk of response.body) {
      output = Buffer.concat([output, chunk]);
      while (offset + 8 <= output.length) {
        const size = output.readUInt32BE(offset);
        if (size < 8 || offset + size > output.length) break;
        if (output.toString('ascii', offset + 4, offset + 8) === 'mdat') {
          firstFragment ??= { ms: Math.round(performance.now() - started), bytes: size };
        }
        offset += size;
      }
    }
    const decoded = spawnSync(
      ffmpeg,
      ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-max_muxing_queue_size', '4096', '-f', 'null', '-'],
      { input: output, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert.equal(decoded.stderr.toString(), '', 'seek output decodes without timestamp or codec errors');
    assert(firstFragment);
    return firstFragment;
  }
  const baseline = await measure('/baseline');
  const optimized = await measure('/optimized');
  assert(optimized.bytes < baseline.bytes / 2, 'first playable fragment no longer waits for the full six-second GOP');
  t.diagnostic(JSON.stringify({ fixture: 'local throttled H.264/E-AC-3, seek 7s, GOP 6s', baseline, optimized }));
});
