import { embeddedSubtitles, splitMedia } from './embedded-subtitles.ts';
import type { CompatibleMediaInfo } from './types.ts';

declare global {
  interface Window {
    ManagedMediaSource?: typeof MediaSource;
  }
}

export interface PlayableCompatibleMedia {
  url: string;
  compatible: CompatibleMediaInfo;
}

interface Mp4Box {
  type: number;
  start: number;
  end: number;
}

function waitFor(target: EventTarget, event: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      target.removeEventListener(event, done);
      signal.removeEventListener('abort', abort);
    };
    const done = () => {
      cleanup();
      resolve();
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    target.addEventListener(event, done, { once: true });
    signal.addEventListener('abort', abort, { once: true });
  });
}

function* mp4Boxes(data: DataView, start = 0, end = data.byteLength): Generator<Mp4Box> {
  for (let offset = start; offset + 8 <= end;) {
    const size = data.getUint32(offset);
    if (size < 8 || offset + size > end) return;
    yield { type: data.getUint32(offset + 4), start: offset + 8, end: offset + size };
    offset += size;
  }
}

function movieStart(bytes: Uint8Array): number | undefined {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const find = (type: number, parent?: Mp4Box) =>
    [...mp4Boxes(data, parent?.start, parent?.end)].find(box => box.type === type);
  const movie = find(0x6d6f6f76); // moov
  if (!movie) return undefined;
  const header = find(0x6d766864, movie); // mvhd
  const track = find(0x7472616b, movie); // First track is video.
  const edit = track && find(0x65647473, track);
  const list = edit && find(0x656c7374, edit);
  if (!header || !list || list.start + 16 > list.end) return 0;
  const timescaleOffset = header.start + (data.getUint8(header.start) ? 20 : 12);
  if (timescaleOffset + 4 > header.end) return 0;
  const timescale = data.getUint32(timescaleOffset);
  if (!timescale) return 0;
  const version = data.getUint8(list.start);
  if (version === 1) {
    return list.start + 24 <= list.end && data.getBigInt64(list.start + 16) === -1n
      ? Number(data.getBigUint64(list.start + 8)) / timescale
      : 0;
  }
  return data.getInt32(list.start + 12) === -1 ? data.getUint32(list.start + 8) / timescale : 0;
}

function mp4Type(codec: string, audio: boolean): string {
  return `video/mp4; codecs="${codec}${audio ? ', mp4a.40.2' : ''}"`;
}

export async function playCompatibleMedia(
  video: HTMLVideoElement,
  media: PlayableCompatibleMedia,
  signal: AbortSignal,
  play: () => void,
  fail: (message: string) => void,
  resume = 0,
): Promise<void> {
  const { codec, audio, subtitles, duration } = media.compatible;
  const type = mp4Type(codec, audio);
  const Source = [window.MediaSource, window.ManagedMediaSource].find(candidate => candidate?.isTypeSupported(type));
  if (!Source) {
    throw new Error('当前浏览器无法播放这条原画的 MP4 视频编码。');
  }
  const source = new Source();
  if (Source === window.ManagedMediaSource) {
    video.disableRemotePlayback = true;
    signal.addEventListener(
      'abort',
      () => {
        video.disableRemotePlayback = false;
      },
      { once: true },
    );
  }
  const objectUrl = URL.createObjectURL(source);
  signal.addEventListener('abort', () => URL.revokeObjectURL(objectUrl), { once: true });
  const opened = waitFor(source, 'sourceopen', signal);
  video.src = objectUrl;
  play();
  await opened;
  const buffer = source.addSourceBuffer(type);
  source.duration = duration;
  const target = Number.isFinite(resume) && resume >= 1 && resume < source.duration - 2 ? resume : 0;
  let resumePending: number | null = target > 0 ? target : null;
  const front = 45;
  const byteLimit = 96 * 1024 ** 2;
  const subtitleReaders = embeddedSubtitles(video, subtitles, signal);

  let requestController: AbortController | undefined;
  let pending = Promise.resolve();
  let loadingStart = 0;
  let seekTimer: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener('abort', () => clearTimeout(seekTimer), { once: true });

  function load(start: number) {
    loadingStart = start;
    requestController?.abort();
    requestController = new AbortController();
    const active = AbortSignal.any([signal, requestController.signal]);
    pending = pending
      .then(async () => {
        let bytesPerSecond = 0;
        let appended = 0;
        active.throwIfAborted();
        if (buffer.updating) await waitFor(buffer, 'updateend', active);
        if (source.readyState === 'open') buffer.abort();
        if (buffer.buffered.length) {
          buffer.remove(0, Infinity);
          await waitFor(buffer, 'updateend', active);
        }
        const query = new URLSearchParams({ start: String(start) });
        const response = await fetch(`${media.url}?${query}`, { signal: active });
        if (!response.ok) throw new Error(`原画音频转换失败（HTTP ${response.status}）。`);
        if (!response.body) throw new Error('媒体流不可用。');
        const reader = response.body.getReader();
        try {
          let init: Uint8Array | null = new Uint8Array();
          const chunks: AsyncIterable<Uint8Array> = subtitleReaders.length
            ? splitMedia(
                reader,
                subtitleReaders.map(createReader => createReader()),
              )
            : {
                [Symbol.asyncIterator]: () => ({
                  next: async () => {
                    const result = await reader.read();
                    return result.done
                      ? { done: true as const, value: undefined }
                      : { done: false as const, value: result.value };
                  },
                }),
              };
          for await (let value of chunks) {
            active.throwIfAborted();
            if (init) {
              const bytes: Uint8Array = new Uint8Array(init.length + value.length);
              bytes.set(init);
              bytes.set(value, init.length);
              const offset = movieStart(bytes);
              if (offset === undefined) {
                if (bytes.length > 1024 * 1024) throw new Error('原画转换缺少 MP4 初始化数据。');
                init = bytes;
                continue;
              }
              // Chromium uses the fragment timeline. FFmpeg puts the seek offset in an empty edit.
              buffer.timestampOffset = offset;
              value = bytes;
              init = null;
            }
            const chunkBuffer = value as BufferSource;
            try {
              buffer.appendBuffer(chunkBuffer);
            } catch (error) {
              if (!(error instanceof Error) || error.name !== 'QuotaExceededError' || !buffer.buffered.length) {
                throw error;
              }
              const cutoff = video.currentTime - 5;
              if (cutoff <= buffer.buffered.start(0)) throw error;
              buffer.remove(0, cutoff);
              await waitFor(buffer, 'updateend', active);
              buffer.appendBuffer(chunkBuffer);
            }
            appended += value.byteLength;
            await waitFor(buffer, 'updateend', active);
            if (
              resumePending !== null &&
              buffer.buffered.length &&
              buffer.buffered.end(buffer.buffered.length - 1) > resumePending
            ) {
              const position = Math.max(resumePending, buffer.buffered.start(0));
              resumePending = null;
              if (video.currentTime < buffer.buffered.start(0) || Math.abs(video.currentTime - position) > 0.02) {
                video.currentTime = position;
              }
            }
            const end = () => (buffer.buffered.length ? buffer.buffered.end(buffer.buffered.length - 1) : start);
            if (end() - start > 2) bytesPerSecond = appended / (end() - start);
            const targetBuffer = bytesPerSecond ? Math.min(front, Math.max(3, byteLimit / bytesPerSecond - 20)) : front;
            while (end() - (resumePending ?? video.currentTime) > targetBuffer) {
              await waitFor(video, 'timeupdate', active);
            }
            const keepFrom = video.currentTime - 20;
            if (buffer.buffered.length && buffer.buffered.start(0) + 5 < keepFrom) {
              buffer.remove(0, keepFrom);
              await waitFor(buffer, 'updateend', active);
            }
          }
          if (
            source.readyState === 'open' &&
            buffer.buffered.length &&
            buffer.buffered.end(buffer.buffered.length - 1) >= duration - 0.5
          ) {
            source.endOfStream();
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      })
      .catch(error => {
        if (!active.aborted) fail(error instanceof Error ? error.message : String(error));
      });
  }

  video.addEventListener(
    'seeking',
    () => {
      clearTimeout(seekTimer);
      const time = video.currentTime;
      if (time === loadingStart && (resumePending !== null || !buffer.buffered.length)) return;
      for (let i = 0; i < buffer.buffered.length; i++) {
        if (time >= buffer.buffered.start(i) && time < buffer.buffered.end(i)) {
          resumePending = null;
          return;
        }
      }
      // Touch scrubbing can emit several positions before the finger settles.
      // Keep the current stream until the final position needs a new request.
      resumePending = null;
      seekTimer = setTimeout(() => {
        resumePending = Math.min(time, duration - 0.001);
        load(resumePending);
      }, 120);
    },
    { signal },
  );
  load(target);
}
