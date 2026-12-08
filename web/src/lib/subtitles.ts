export interface SubtitleCueSpec {
  start: number;
  end: number;
  text: string;
}

export type SubtitleSize = 'small' | 'medium' | 'large';

export interface SubtitleStylePreference {
  offset: number;
  size: SubtitleSize;
}

export interface SubtitleTrackOption {
  id: string;
  kind: 'native' | 'hls';
  index: number;
  label: string;
  key: string;
}

export function subtitleTrackKey(language = '', label = ''): string {
  return JSON.stringify([language, label]);
}

export function clampSubtitleOffset(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-30, Math.min(30, value));
}

function parseTimestamp(value: string): number {
  return value
    .trim()
    .replace(',', '.')
    .split(':')
    .reduce((sum, part) => sum * 60 + Number(part), 0);
}

/** Parse SRT, WebVTT, ASS, or SSA subtitle text into timed cues. */
export function parseSubtitleCues(text: string, extension: string): SubtitleCueSpec[] {
  const ext = extension.toLowerCase();
  const raw =
    ext === 'ass' || ext === 'ssa'
      ? (() => {
          let inEvents = false;
          let fields: string[] = [];
          return text.split(/\r?\n/).flatMap(line => {
            if (/^\s*\[/.test(line)) inEvents = /^\s*\[Events\]/i.test(line);
            if (!inEvents) return [];
            if (/^\s*Format:/i.test(line)) {
              fields = line
                .slice(line.indexOf(':') + 1)
                .split(',')
                .map(v => v.trim().toLowerCase());
            }
            const dialog = /^\s*Dialogue:\s*(.*)/i.exec(line)?.[1];
            if (!dialog || !fields.length || fields.at(-1) !== 'text') return [];
            const startIdx = fields.indexOf('start');
            const endIdx = fields.indexOf('end');
            if (startIdx < 0 || endIdx < 0) return [];
            const parts = dialog.split(',');
            return [
              {
                start: parseTimestamp(parts[startIdx] ?? ''),
                end: parseTimestamp(parts[endIdx] ?? ''),
                text: parts
                  .slice(fields.length - 1)
                  .join(',')
                  .replace(/\{[^}]*\}/g, '')
                  .replace(/\\[nN]/g, '\n'),
              },
            ];
          });
        })()
      : text
          .replace(/^\uFEFF/, '')
          .replace(/\r/g, '')
          .split(/\n\s*\n/)
          .flatMap(block => {
            const rows = block.trim().split('\n');
            const index = rows.findIndex(row => row.includes(' --> '));
            if (index < 0) return [];
            const [start, end] = rows[index].split(/\s*-->\s*/);
            if (!end?.trim()) return [];
            return [
              {
                start: parseTimestamp(start),
                end: parseTimestamp(end.trim().split(/\s+/)[0]),
                text: rows.slice(index + 1).join('\n'),
              },
            ];
          });

  return raw.filter(
    cue => Number.isFinite(cue.start) && cue.start >= 0 && Number.isFinite(cue.end) && cue.end > cue.start,
  );
}

/** Apply a relative time offset (in seconds) to all cues while preserving original timings. */
export function applyCueOffset(
  tracks: TextTrackList,
  originalTimes: WeakMap<TextTrackCue, [number, number, number | undefined]>,
  offset: number,
): void {
  const clamped = clampSubtitleOffset(offset);
  for (const track of tracks) {
    for (const cue of track.cues ?? []) {
      let times = originalTimes.get(cue);
      if (!times) {
        times = [cue.startTime, cue.endTime, undefined];
        originalTimes.set(cue, times);
      }
      if (times[2] === clamped) continue;
      times[2] = clamped;
      cue.startTime = Math.max(0, times[0] + clamped);
      cue.endTime = Math.max(cue.startTime + 0.001, times[1] + clamped);
    }
  }
}
