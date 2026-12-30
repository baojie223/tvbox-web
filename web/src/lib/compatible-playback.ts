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
  offset: number;
  start: number;
  end: number;
}

const BOX_MOOV = 0x6d6f6f76; // moov
const BOX_MVHD = 0x6d766864; // mvhd
const BOX_TRAK = 0x7472616b; // trak
const BOX_EDTS = 0x65647473; // edts
const BOX_ELST = 0x656c7374; // elst

interface TrackEmptyEdit {
  trak: Mp4Box;
  edts: Mp4Box;
  elst: Mp4Box;
  version: number;
  entryCount: number;
  entrySize: number;
  duration: bigint;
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
    yield { type: data.getUint32(offset + 4), offset, start: offset + 8, end: offset + size };
    offset += size;
  }
}

export function normalizeInitSegment(bytes: Uint8Array): { offset: number; bytes: Uint8Array } | undefined {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const find = (type: number, parent?: Mp4Box) =>
    [...mp4Boxes(data, parent?.start, parent?.end)].find(box => box.type === type);
  const movie = find(BOX_MOOV);
  if (!movie) return undefined;

  const header = find(BOX_MVHD, movie);
  if (!header || header.start + 4 > header.end) return { offset: 0, bytes };
  const timescaleOffset = header.start + (data.getUint8(header.start) ? 20 : 12);
  if (timescaleOffset + 4 > header.end) return { offset: 0, bytes };
  const timescale = data.getUint32(timescaleOffset);
  if (!timescale) return { offset: 0, bytes };

  const tracks = [...mp4Boxes(data, movie.start, movie.end)].filter(box => box.type === BOX_TRAK);
  if (!tracks.length) return { offset: 0, bytes };

  const edits: TrackEmptyEdit[] = [];
  for (const trak of tracks) {
    const edts = find(BOX_EDTS, trak);
    const elst = edts && find(BOX_ELST, edts);
    if (!edts || !elst || elst.start + 8 > elst.end) return { offset: 0, bytes };
    const version = data.getUint8(elst.start);
    if (version !== 0 && version !== 1) return { offset: 0, bytes };
    const entryCount = data.getUint32(elst.start + 4);
    const entrySize = version === 1 ? 20 : 12;
    if (!entryCount || elst.start + 8 + entrySize > elst.end) return { offset: 0, bytes };
    const duration = version === 1 ? data.getBigUint64(elst.start + 8) : BigInt(data.getUint32(elst.start + 8));
    const mediaTime = version === 1 ? data.getBigInt64(elst.start + 16) : BigInt(data.getInt32(elst.start + 12));
    if (mediaTime !== -1n || duration <= 0n) return { offset: 0, bytes };
    edits.push({ trak, edts, elst, version, entryCount, entrySize, duration });
  }

  let commonTicks = edits[0].duration;
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].duration < commonTicks) commonTicks = edits[i].duration;
  }
  if (commonTicks <= 0n) return { offset: 0, bytes };

  const rewrittenTracks = new Map<Mp4Box, Uint8Array>();
  let moovDelta = 0;

  for (const edit of edits) {
    const remaining = edit.duration - commonTicks;
    const trakBytes = bytes.slice(edit.trak.offset, edit.trak.end);
    const edtsRel = edit.edts.offset - edit.trak.offset;
    const elstRel = edit.elst.offset - edit.trak.offset;

    if (remaining > 0n) {
      const view = new DataView(trakBytes.buffer, trakBytes.byteOffset, trakBytes.byteLength);
      const durOffset = elstRel + 16;
      if (edit.version === 1) view.setBigUint64(durOffset, remaining);
      else view.setUint32(durOffset, Number(remaining));
      rewrittenTracks.set(edit.trak, trakBytes);
    } else if (edit.entryCount > 1) {
      const cutStart = elstRel + 16;
      const cutEnd = cutStart + edit.entrySize;
      const next = new Uint8Array(trakBytes.length - edit.entrySize);
      next.set(trakBytes.subarray(0, cutStart), 0);
      next.set(trakBytes.subarray(cutEnd), cutStart);
      const view = new DataView(next.buffer, next.byteOffset, next.byteLength);
      view.setUint32(0, next.length);
      view.setUint32(edtsRel, edit.edts.end - edit.edts.offset - edit.entrySize);
      view.setUint32(elstRel, edit.elst.end - edit.elst.offset - edit.entrySize);
      view.setUint32(elstRel + 12, edit.entryCount - 1);
      rewrittenTracks.set(edit.trak, next);
      moovDelta -= edit.entrySize;
    } else {
      const edtsChildren = [...mp4Boxes(data, edit.edts.start, edit.edts.end)];
      if (edtsChildren.length === 1 && edtsChildren[0].offset === edit.elst.offset) {
        const edtsSize = edit.edts.end - edit.edts.offset;
        const next = new Uint8Array(trakBytes.length - edtsSize);
        next.set(trakBytes.subarray(0, edtsRel), 0);
        next.set(trakBytes.subarray(edtsRel + edtsSize), edtsRel);
        const view = new DataView(next.buffer, next.byteOffset, next.byteLength);
        view.setUint32(0, next.length);
        rewrittenTracks.set(edit.trak, next);
        moovDelta -= edtsSize;
      } else {
        const cutStart = elstRel + 16;
        const cutEnd = cutStart + edit.entrySize;
        const next = new Uint8Array(trakBytes.length - edit.entrySize);
        next.set(trakBytes.subarray(0, cutStart), 0);
        next.set(trakBytes.subarray(cutEnd), cutStart);
        const view = new DataView(next.buffer, next.byteOffset, next.byteLength);
        view.setUint32(0, next.length);
        view.setUint32(edtsRel, edit.edts.end - edit.edts.offset - edit.entrySize);
        view.setUint32(elstRel, edit.elst.end - edit.elst.offset - edit.entrySize);
        view.setUint32(elstRel + 12, 0);
        rewrittenTracks.set(edit.trak, next);
        moovDelta -= edit.entrySize;
      }
    }
  }

  const out = new Uint8Array(bytes.length + moovDelta);
  out.set(bytes.subarray(0, movie.start), 0);
  let pos = movie.start;
  let cursor = movie.start;
  for (const trak of tracks) {
    if (trak.offset > cursor) {
      out.set(bytes.subarray(cursor, trak.offset), pos);
      pos += trak.offset - cursor;
    }
    const replacement = rewrittenTracks.get(trak)!;
    out.set(replacement, pos);
    pos += replacement.length;
    cursor = trak.end;
  }
  if (cursor < bytes.length) {
    out.set(bytes.subarray(cursor), pos);
  }
  const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
  outView.setUint32(movie.offset, movie.end - movie.offset + moovDelta);
  return { offset: Number(commonTicks) / timescale, bytes: out };
}

function mp4Type(codec: string, audio: boolean): string {
  return `video/mp4; codecs="${codec}${audio ? ', mp4a.40.2' : ''}"`;
}

function isQuotaExceeded(error: unknown): boolean {
  return (error instanceof Error || error instanceof DOMException) && error.name === 'QuotaExceededError';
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
  let resumePending: number | null = target;
  const front = 45;
  const byteLimit = 96 * 1024 ** 2;
  let dynamicByteLimit = byteLimit;
  let quotaHit = false;
  const subtitleReaders = embeddedSubtitles(video, subtitles, signal);

  let requestController: AbortController | undefined;
  let pending = Promise.resolve();
  let loadingStart = 0;
  let seekTimer: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener('abort', () => clearTimeout(seekTimer), { once: true });

  function applyPendingResume() {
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
  }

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
        const appendChunk = async (chunkBuffer: BufferSource) => {
          let reducedLimit = false;
          for (;;) {
            active.throwIfAborted();
            try {
              buffer.appendBuffer(chunkBuffer);
              await waitFor(buffer, 'updateend', active);
              return;
            } catch (error) {
              if (!isQuotaExceeded(error) || !buffer.buffered.length) {
                throw error;
              }
              quotaHit = true;
              if (!reducedLimit) {
                reducedLimit = true;
                dynamicByteLimit = Math.max(16 * 1024 ** 2, Math.floor(dynamicByteLimit * 0.7));
              }
              applyPendingResume();
              let appendedAfterEvict = false;
              for (const margin of [5, 1, 0.5]) {
                const cutoff = video.currentTime - margin;
                if (cutoff <= buffer.buffered.start(0) + 0.05) continue;
                buffer.remove(0, cutoff);
                await waitFor(buffer, 'updateend', active);
                try {
                  buffer.appendBuffer(chunkBuffer);
                  await waitFor(buffer, 'updateend', active);
                  appendedAfterEvict = true;
                  break;
                } catch (retryError) {
                  if (!isQuotaExceeded(retryError)) throw retryError;
                }
                if (!buffer.buffered.length) break;
              }
              if (appendedAfterEvict) return;
              if (buffer.buffered.length && buffer.buffered.end(buffer.buffered.length - 1) > video.currentTime + 0.5) {
                await waitFor(video, 'timeupdate', active);
                continue;
              }
              throw error;
            }
          }
        };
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
              const normalized = normalizeInitSegment(bytes);
              if (!normalized) {
                if (bytes.length > 1024 * 1024) throw new Error('原画转换缺少 MP4 初始化数据。');
                init = bytes;
                continue;
              }
              // Move the common seek offset out of elst empty edits into timestampOffset so
              // browsers that apply empty edits (Chrome 159+, Firefox) and browsers that ignore
              // them do not double-shift the seek position.
              buffer.timestampOffset = normalized.offset;
              value = normalized.bytes;
              init = null;
            }
            const chunkBuffer = value as BufferSource;
            await appendChunk(chunkBuffer);
            appended += value.byteLength;
            applyPendingResume();
            const end = () => (buffer.buffered.length ? buffer.buffered.end(buffer.buffered.length - 1) : start);
            if (end() - start > 2) bytesPerSecond = appended / (end() - start);
            const maxBackBuffer = quotaHit ? 5 : 20;
            const backBuffer = bytesPerSecond
              ? Math.min(maxBackBuffer, Math.max(3, (dynamicByteLimit * 0.25) / bytesPerSecond))
              : maxBackBuffer;
            const targetBuffer = bytesPerSecond
              ? Math.min(front, Math.max(3, dynamicByteLimit / bytesPerSecond - backBuffer))
              : front;
            while (end() - (resumePending ?? video.currentTime) > targetBuffer) {
              await waitFor(video, 'timeupdate', active);
            }
            const keepFrom = video.currentTime - backBuffer;
            const evictStep = Math.min(5, backBuffer * 0.5);
            if (buffer.buffered.length && buffer.buffered.start(0) + evictStep < keepFrom) {
              buffer.remove(0, keepFrom);
              await waitFor(buffer, 'updateend', active);
            }
          }
          if (buffer.updating) await waitFor(buffer, 'updateend', active);
          if (
            source.readyState === 'open' &&
            buffer.buffered.length &&
            buffer.buffered.end(buffer.buffered.length - 1) >= Math.max(0, duration - 5)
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
