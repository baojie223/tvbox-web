import { managedSubtitle, visibleSubtitleTrack } from './embedded-subtitles.js';

function seconds(time) {
  return time.trim().replace(',', '.').split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
}

export function subtitleCues(text, extension) {
  if (extension === 'ass' || extension === 'ssa') {
    let events = false;
    let fields = [];
    return text.split(/\r?\n/).flatMap(line => {
      if (/^\s*\[/.test(line)) events = /^\s*\[Events\]/i.test(line);
      if (!events) return [];
      if (/^\s*Format:/i.test(line)) fields = line.split(':')[1].split(',').map(v => v.trim().toLowerCase());
      const dialog = /^\s*Dialogue:\s*(.*)/i.exec(line)?.[1];
      if (!dialog || !fields.length || fields.at(-1) !== 'text') return [];
      const parts = dialog.split(',');
      return [[seconds(parts[fields.indexOf('start')] || ''), seconds(parts[fields.indexOf('end')] || ''),
        parts.slice(fields.length - 1).join(',').replace(/\{[^}]*\}/g, '').replace(/\\[nN]/g, '\n')]];
    });
  }
  return text.replace(/\r/g, '').split(/\n\s*\n/).flatMap(block => {
    const rows = block.trim().split('\n');
    const index = rows.findIndex(row => row.includes(' --> '));
    if (index < 0) return [];
    const [start, end] = rows[index].split(/\s*-->\s*/);
    return end?.trim() ? [[seconds(start), seconds(end.trim().split(/\s+/)[0]), rows.slice(index + 1).join('\n')]] : [];
  });
}

export function setupSubtitles(video, select, file, signal, onError, getPreference, savePreference, hls) {
  let selected = getPreference();

  let ownTrack;
  const nativeCues = new WeakMap();
  const offset = document.getElementById('subtitle-offset');
  const font = document.getElementById('subtitle-size');
  const savedStyle = (() => { try { return JSON.parse(localStorage.getItem('tvbox-subtitle-style')) || {}; } catch { return {}; } })();
  offset.value = String(Number(savedStyle.offset) || 0);
  font.value = ['small', 'medium', 'large'].includes(savedStyle.size) ? savedStyle.size : 'medium';
  let revision = 0;
  const key = track => JSON.stringify([track.language, track.label]);
  const tracks = () => [...video.textTracks].filter(track => visibleSubtitleTrack(track, hls));
  function updateStyle(persist = false) {
    const value = Math.max(-30, Math.min(30, Number(offset.value) || 0));
    video.dataset.subtitleSize = font.value;
    for (const track of video.textTracks) {
      for (const cue of track.cues ?? []) {
        let times = nativeCues.get(cue);
        if (!times) { times = [cue.startTime, cue.endTime, undefined]; nativeCues.set(cue, times); }
        if (times[2] === value) continue;
        times[2] = value;
        cue.startTime = Math.max(0, times[0] + value);
        cue.endTime = Math.max(cue.startTime + 0.001, times[1] + value);
      }
    }
    if (persist) { try { localStorage.setItem('tvbox-subtitle-style', JSON.stringify({ offset: value, size: font.value })); } catch {} }
  }
  for (const input of [offset, font]) input.addEventListener('change', () => updateStyle(true), { signal });
  video.addEventListener('timeupdate', () => { if (Number(offset.value)) updateStyle(); }, { signal });
  function sync() {
    const native = tracks();
    const remote = hls?.subtitleTracks ?? [];
    select.replaceChildren(new Option('关闭', ''),
      ...native.map((track, i) => new Option(track.label || track.language || `字幕 ${i + 1}`, 'native:' + i)),
      ...remote.map((track, i) => new Option(track.name || track.lang || `字幕 ${i + 1}`, 'hls:' + i)));
    const n = native.findIndex(track => key(track) === selected);
    const r = remote.findIndex(track => JSON.stringify([track.lang ?? '', track.name ?? '']) === selected);
    const fallback = selected === null ? native.findIndex(track => track.mode === 'showing' || track.language === 'zh-Hans') : -1;
    select.value = n >= 0 ? 'native:' + n : r >= 0 ? 'hls:' + r : fallback >= 0 ? 'native:' + fallback : '';
    apply();
    updateStyle();
  }
  function apply() {
    const [kind, index] = select.value.split(':');
    tracks().forEach((track, i) => {
      const mode = kind === 'native' && Number(index) === i ? 'showing' : 'hidden';
      if (track.mode !== mode) track.mode = mode;
    });
    if (hls) {
      const track = kind === 'hls' ? Number(index) : -1;
      if (hls.subtitleTrack !== track) hls.subtitleTrack = track;
      hls.subtitleDisplay = track >= 0;
    }
  }
  select.addEventListener('change', () => {
    const [kind, index] = select.value.split(':');
    const track = kind === 'hls' ? hls.subtitleTracks[Number(index)] : tracks()[Number(index)];
    selected = track ? kind === 'hls' ? JSON.stringify([track.lang ?? '', track.name ?? '']) : key(track) : '';
    if (!ownTrack || track !== ownTrack.track) savePreference(selected);
    apply();
  }, { signal });
  function add(name, text) {
    const cues = subtitleCues(text, name.split('.').at(-1).toLowerCase())
      .filter(([start, end]) => Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end > start);
    if (!cues.length) throw new Error('没有读到有效字幕，请选择 UTF-8 编码的 SRT、VTT 或 ASS。');
    ownTrack?.remove();
    ownTrack = managedSubtitle(video, name);
    for (const [start, end, value] of cues) ownTrack.track.addCue(new VTTCue(start, end, value));
    selected = key(ownTrack.track);
    sync();
  }
  file.addEventListener('change', async () => {
    const input = file.files?.[0];
    file.value = '';
    if (!input) return;
    const turn = ++revision;
    try {
      if (input.size > 4 * 1024 * 1024) throw new Error('字幕文件超过 4 MB。');
      const text = await input.text();
      if (!signal.aborted && turn === revision) add(input.name, text);
    } catch (error) { if (!signal.aborted) onError(error.message); }
  }, { signal });
  video.textTracks.addEventListener('addtrack', sync, { signal });
  video.textTracks.addEventListener('removetrack', sync, { signal });
  signal.addEventListener('abort', () => {
    ownTrack?.remove();
    select.replaceChildren(new Option('关闭', ''));
  }, { once: true });
  sync();
  return { sync, add };
}
