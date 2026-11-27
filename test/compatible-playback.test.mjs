import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { playCompatibleMedia } from '../web/src/lib/compatible-playback.ts';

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
