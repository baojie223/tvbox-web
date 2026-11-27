import type { SubtitleTrackSpec } from './types.ts';

const managedTracks = new WeakSet<TextTrack>();
const retiredTracks = new WeakSet<TextTrack>();

export function managedSubtitle(video: HTMLVideoElement, label: string, language = '') {
  const track = video.addTextTrack('subtitles', label, language);
  managedTracks.add(track);
  track.mode = 'hidden';
  return {
    track,
    remove() {
      retiredTracks.add(track);
      track.mode = 'hidden';
      for (const cue of Array.from(track.cues ?? [])) track.removeCue(cue);
      track.mode = 'disabled';
      video.textTracks.dispatchEvent(new Event('change'));
    },
  };
}

export function visibleSubtitleTrack(track: TextTrack, hls: unknown): boolean {
  return (
    !retiredTracks.has(track) && (!hls || managedTracks.has(track)) && ['subtitles', 'captions'].includes(track.kind)
  );
}

function cueTime(value: string): number {
  return value.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

export type SubtitleWriter = (bytes?: Uint8Array) => void;

export function embeddedSubtitles(
  video: HTMLVideoElement,
  subtitles: SubtitleTrackSpec[],
  signal: AbortSignal,
): Array<() => SubtitleWriter> {
  const preferred = subtitles.findIndex(track => track.lang === 'zh-Hans');
  return subtitles.map(({ lang, label }, index) => {
    const entry = managedSubtitle(video, label, lang);
    const track = entry.track;
    track.mode = index === (preferred === -1 ? 0 : preferred) ? 'showing' : 'hidden';
    signal.addEventListener('abort', () => entry.remove(), { once: true });
    const seen = new Set<string>();
    return () => {
      const decoder = new TextDecoder();
      let pending = '';
      return (bytes?: Uint8Array) => {
        pending += decoder.decode(bytes, { stream: Boolean(bytes) });
        let end: number;
        while ((end = pending.indexOf('\n\n')) !== -1 || (!bytes && pending)) {
          const block = end === -1 ? pending : pending.slice(0, end);
          pending = end === -1 ? '' : pending.slice(end + 2);
          const lines = block.trim().split('\n');
          const timing = lines.findIndex(line => line.includes(' --> '));
          if (timing < 0) continue;
          const [start, finish] = lines[timing].split(' --> ');
          const from = cueTime(start);
          const to = cueTime(finish.split(' ')[0]);
          if (!(from >= 0 && to > from && Number.isFinite(to))) continue;
          const text = lines.slice(timing + 1).join('\n');
          const key = `${from}/${to}/${text}`;
          if (seen.has(key)) continue;
          track.addCue(new VTTCue(from, to, text));
          seen.add(key);
        }
      };
    };
  });
}

// Each record begins with its channel and payload length as two big-endian uint32 values.
export async function* splitMedia(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  subtitles: SubtitleWriter[],
): AsyncGenerator<Uint8Array> {
  const header = new Uint8Array(8);
  let filled = 0;
  let remaining = 0;
  let channel = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    for (let offset = 0; offset < value.length;) {
      if (!remaining) {
        const size = Math.min(8 - filled, value.length - offset);
        header.set(value.subarray(offset, offset + size), filled);
        filled += size;
        offset += size;
        if (filled < 8) continue;
        const data = new DataView(header.buffer);
        channel = data.getUint32(0);
        remaining = data.getUint32(4);
        filled = 0;
        if (!remaining || channel > subtitles.length) throw new Error('原画字幕数据格式无效。');
      }
      const size = Math.min(remaining, value.length - offset);
      if (!size) continue;
      const bytes = value.subarray(offset, offset + size);
      offset += size;
      remaining -= size;
      if (channel === 0) yield bytes;
      else subtitles[channel - 1](bytes);
    }
  }
  if (filled || remaining) throw new Error('原画字幕数据传输中断。');
  for (const finish of subtitles) finish();
}
