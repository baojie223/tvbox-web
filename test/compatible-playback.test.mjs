import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeInitSegment, playCompatibleMedia } from '../web/src/lib/compatible-playback.ts';

test('touch seeks coalesce, cached seeks cancel a pending restart, and teardown cancels timers', async t => {
  let source;
  class Source extends EventTarget {
    static isTypeSupported() {
      return true;
    }
    constructor() {
      super();
      source = this;
      this.readyState = 'open';
    }
    addSourceBuffer() {
      return buffer;
    }
  }
  const buffer = new EventTarget();
  Object.assign(buffer, {
    updating: false,
    buffered: { length: 0 },
    abort() {},
    remove() {
      this.buffered = { length: 0 };
      queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
    },
  });
  const video = new EventTarget();
  Object.assign(video, { currentTime: 0 });
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { MediaSource: Source } });
  t.after(() => (oldWindow ? Object.defineProperty(globalThis, 'window', oldWindow) : delete globalThis.window));
  t.mock.method(URL, 'createObjectURL', () => 'blob:fixture');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  const starts = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    starts.push(Number(new URL(url, 'http://fixture').searchParams.get('start')));
    return new Promise((resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const failures = [];
  const ready = playCompatibleMedia(
    video,
    { compatible: { codec: 'avc1.640028', audio: false, subtitles: [], duration: 300 }, url: '/media/fixture' },
    controller.signal,
    () => queueMicrotask(() => source.dispatchEvent(new Event('sourceopen'))),
    error => failures.push(error),
  );
  await ready;
  await delay(0);
  assert.deepEqual(starts, [0]);
  const seek = time => {
    video.currentTime = time;
    video.dispatchEvent(new Event('seeking'));
  };
  seek(30);
  seek(60);
  seek(90);
  await delay(180);
  assert.deepEqual(starts, [0, 90]);
  buffer.buffered = { length: 1, start: () => 90, end: () => 110 };
  seek(150);
  seek(100);
  await delay(180);
  assert.deepEqual(starts, [0, 90]);
  seek(180);
  controller.abort();
  await delay(180);
  assert.deepEqual(starts, [0, 90]);
  assert.deepEqual(failures, []);
});

function moovBox() {
  // Minimal valid moov box (8-byte header) so movieStart() returns 0.
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 8);
  view.setUint32(4, 0x6d6f6f76);
  return bytes;
}

test('recovers from QuotaExceededError by evicting tightly and waiting for timeupdate, then ends stream cleanly', async t => {
  let source;
  let endOfStreamCalls = 0;
  class Source extends EventTarget {
    static isTypeSupported() {
      return true;
    }
    constructor() {
      super();
      source = this;
      this.readyState = 'open';
    }
    addSourceBuffer() {
      return buffer;
    }
    endOfStream() {
      endOfStreamCalls++;
      this.readyState = 'ended';
    }
  }
  let rangeStart = 0;
  let rangeEnd = 0;
  let hasRange = false;
  let quotaFailuresLeft = 2;
  const removals = [];
  const buffer = new EventTarget();
  Object.defineProperty(buffer, 'buffered', {
    get: () => (hasRange ? { length: 1, start: () => rangeStart, end: () => rangeEnd } : { length: 0 }),
  });
  Object.assign(buffer, {
    updating: false,
    abort() {},
    remove(_start, end) {
      removals.push(end);
      if (end === Infinity) {
        hasRange = false;
      } else if (hasRange) {
        rangeStart = Math.max(rangeStart, end);
      }
      queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
    },
    appendBuffer(chunk) {
      if (!hasRange) {
        hasRange = true;
        rangeStart = 280;
        rangeEnd = 296;
        queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
        return;
      }
      if (quotaFailuresLeft > 0) {
        quotaFailuresLeft--;
        throw new DOMException(
          "Failed to execute 'appendBuffer' on 'SourceBuffer': The SourceBuffer is full, and cannot free space to append additional buffers.",
          'QuotaExceededError',
        );
      }
      rangeEnd = chunk.byteLength > 8 ? 298.5 : 299.8;
      queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
    },
  });
  const video = new EventTarget();
  Object.assign(video, { currentTime: 280.2 });
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { MediaSource: Source } });
  t.after(() => (oldWindow ? Object.defineProperty(globalThis, 'window', oldWindow) : delete globalThis.window));
  t.mock.method(URL, 'createObjectURL', () => 'blob:fixture');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  const payloadChunks = [moovBox(), new Uint8Array(16)];
  let chunkIndex = 0;
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (chunkIndex >= payloadChunks.length) return { done: true, value: undefined };
            return { done: false, value: payloadChunks[chunkIndex++] };
          },
          async cancel() {},
        };
      },
    },
  }));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const failures = [];
  await playCompatibleMedia(
    video,
    { compatible: { codec: 'hvc1.1.6.L153.B0', audio: true, subtitles: [], duration: 300 }, url: '/media/iso' },
    controller.signal,
    () => queueMicrotask(() => source.dispatchEvent(new Event('sourceopen'))),
    error => failures.push(error),
  );
  await delay(20);
  // Playback hasn't advanced yet, so it should be waiting on timeupdate rather than failing.
  assert.deepEqual(failures, []);
  assert.equal(endOfStreamCalls, 0);
  // Advance playback; past buffer can now be evicted and the final chunk appends cleanly.
  video.currentTime = 285;
  video.dispatchEvent(new Event('timeupdate'));
  await delay(20);
  assert.deepEqual(failures, []);
  assert.ok(removals.some(cutoff => cutoff >= 280));
  assert.equal(endOfStreamCalls, 1);
  assert.equal(source.readyState, 'ended');
});

function mp4Box(type, ...parts) {
  const bodyLength = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(8 + bodyLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let pos = 8;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

function mvhdBox(timescale = 1000) {
  const body = new Uint8Array(24);
  const view = new DataView(body.buffer);
  view.setUint32(12, timescale);
  return mp4Box('mvhd', body);
}

function elstBox(entries, version = 0) {
  const entrySize = version === 1 ? 20 : 12;
  const body = new Uint8Array(8 + entries.length * entrySize);
  const view = new DataView(body.buffer);
  view.setUint8(0, version);
  view.setUint32(4, entries.length);
  entries.forEach((entry, index) => {
    const off = 8 + index * entrySize;
    if (version === 1) {
      view.setBigUint64(off, BigInt(entry.segDur));
      view.setBigInt64(off + 8, BigInt(entry.mediaTime));
      view.setUint32(off + 16, 0x00010000);
    } else {
      view.setUint32(off, entry.segDur);
      view.setInt32(off + 4, entry.mediaTime);
      view.setUint32(off + 8, 0x00010000);
    }
  });
  return mp4Box('elst', body);
}

function parseTopBoxes(bytes, start = 0, end = bytes.byteLength) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  for (let off = start; off + 8 <= end;) {
    const size = view.getUint32(off);
    assert.ok(size >= 8 && off + size <= end, `valid box size at ${off}: ${size}`);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    boxes.push({ type, offset: off, start: off + 8, end: off + size });
    off += size;
  }
  return boxes;
}

function readElstEntries(bytes, elst) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(elst.start);
  const count = view.getUint32(elst.start + 4);
  const entrySize = version === 1 ? 20 : 12;
  const entries = [];
  for (let i = 0; i < count; i++) {
    const off = elst.start + 8 + i * entrySize;
    if (version === 1) {
      entries.push({ segDur: Number(view.getBigUint64(off)), mediaTime: Number(view.getBigInt64(off + 8)) });
    } else {
      entries.push({ segDur: view.getUint32(off), mediaTime: view.getInt32(off + 4) });
    }
  }
  return entries;
}

test('normalizeInitSegment moves common empty edit into timestampOffset and preserves A/V skew and trailing moof', () => {
  const ftyp = mp4Box('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d]));
  const videoTrak = mp4Box(
    'trak',
    mp4Box('tkhd', new Uint8Array(12)),
    mp4Box(
      'edts',
      elstBox([
        { segDur: 599015, mediaTime: -1 },
        { segDur: 0, mediaTime: 2672 },
      ]),
    ),
  );
  const audioTrak = mp4Box(
    'trak',
    mp4Box('tkhd', new Uint8Array(12)),
    mp4Box(
      'edts',
      elstBox([
        { segDur: 599018, mediaTime: -1 },
        { segDur: 0, mediaTime: 0 },
      ]),
    ),
  );
  const moov = mp4Box('moov', mvhdBox(1000), videoTrak, audioTrak);
  const moof = mp4Box('moof', new Uint8Array([1, 2, 3, 4]));
  const stream = new Uint8Array(ftyp.length + moov.length + moof.length);
  stream.set(ftyp, 0);
  stream.set(moov, ftyp.length);
  stream.set(moof, ftyp.length + moov.length);

  // Incomplete moov returns undefined.
  assert.equal(normalizeInitSegment(stream.subarray(0, ftyp.length + 12)), undefined);

  const result = normalizeInitSegment(stream);
  assert.ok(result);
  assert.equal(result.offset, 599.015);
  assert.equal(result.bytes.byteLength, stream.byteLength - 12);

  const top = parseTopBoxes(result.bytes);
  assert.deepEqual(
    top.map(b => b.type),
    ['ftyp', 'moov', 'moof'],
  );
  // Trailing moof bytes preserved intact.
  assert.deepEqual(result.bytes.subarray(top[2].offset, top[2].end), moof);

  const moovChildren = parseTopBoxes(result.bytes, top[1].start, top[1].end);
  const traks = moovChildren.filter(b => b.type === 'trak');
  assert.equal(traks.length, 2);

  const vEdts = parseTopBoxes(result.bytes, traks[0].start, traks[0].end).find(b => b.type === 'edts');
  const vElst = parseTopBoxes(result.bytes, vEdts.start, vEdts.end).find(b => b.type === 'elst');
  assert.deepEqual(readElstEntries(result.bytes, vElst), [{ segDur: 0, mediaTime: 2672 }]);

  const aEdts = parseTopBoxes(result.bytes, traks[1].start, traks[1].end).find(b => b.type === 'edts');
  const aElst = parseTopBoxes(result.bytes, aEdts.start, aEdts.end).find(b => b.type === 'elst');
  assert.deepEqual(readElstEntries(result.bytes, aElst), [
    { segDur: 3, mediaTime: -1 },
    { segDur: 0, mediaTime: 0 },
  ]);
});

test('normalizeInitSegment drops single-entry empty edts and handles version 1 elst and zero-offset streams', () => {
  const singleEmptyMoov = mp4Box(
    'moov',
    mvhdBox(1000),
    mp4Box('trak', mp4Box('tkhd', new Uint8Array(8)), mp4Box('edts', elstBox([{ segDur: 12500, mediaTime: -1 }], 1))),
  );
  const normalized = normalizeInitSegment(singleEmptyMoov);
  assert.ok(normalized);
  assert.equal(normalized.offset, 12.5);
  const moov = parseTopBoxes(normalized.bytes)[0];
  const trak = parseTopBoxes(normalized.bytes, moov.start, moov.end).find(b => b.type === 'trak');
  const trakChildren = parseTopBoxes(normalized.bytes, trak.start, trak.end);
  assert.deepEqual(
    trakChildren.map(b => b.type),
    ['tkhd'],
  );

  // At start=0 (no leading empty edit), bytes are returned untouched with offset 0.
  const startZeroMoov = mp4Box(
    'moov',
    mvhdBox(1000),
    mp4Box('trak', mp4Box('edts', elstBox([{ segDur: 0, mediaTime: 2672 }]))),
  );
  const unchanged = normalizeInitSegment(startZeroMoov);
  assert.deepEqual(unchanged, { offset: 0, bytes: startZeroMoov });
});
