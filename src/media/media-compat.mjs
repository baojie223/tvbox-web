import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream/promises';

const require = createRequire(import.meta.url);
const ffmpeg = process.env.TVBOX_FFMPEG || (() => {
  try { return require.resolve('@ffmpeg-installer/win32-x64/ffmpeg.exe'); }
  catch { return 'ffmpeg'; }
})();

function openMedia(url, signal, input = [], output = [], subtitleCount = 0) {
  return spawn(ffmpeg, [
    '-hide_banner', '-nostdin', '-protocol_whitelist', 'http,tcp', '-rw_timeout', '15000000',
    '-analyzeduration', '1000000', '-probesize', '1048576', ...input, '-i', url, ...output,
  ], { stdio: ['ignore', 'pipe', 'pipe', ...Array(subtitleCount).fill('pipe')], windowsHide: true, signal });
}

const textSubtitles = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'text', 'mov_text']);

function subtitleTracks(info) {
  const tracks = [];
  const stream = /(?:^|\n)[ \t]*Stream #0:(\d+)(?:\(([^)]+)\))?: (\w+): (\w+)[^\r\n]*([\s\S]*?)(?=\r?\n[ \t]*Stream #|$)/g;
  for (const [, index, language, type, codec, metadata] of info.matchAll(stream)) {
    if (type !== 'Subtitle' || !textSubtitles.has(codec)) continue;
    const title = /^\s*title\s*:\s*(.+)$/m.exec(metadata)?.[1]?.trim();
    const chinese = /^(?:chi|zho|cmn|zh)(?:[-_]|$)/i.test(language ?? '');
    let lang = language === 'eng' ? 'en' : language ?? 'und';
    let label = title || (language === 'eng' ? 'English' : `字幕 ${tracks.length + 1}`);
    if (chinese || /simplified|traditional|简体|繁體|繁体/i.test(title ?? '')) {
      const traditional = /traditional|繁體|繁体|hant/i.test(`${title} ${language}`);
      lang = traditional ? 'zh-Hant' : 'zh-Hans';
      label = traditional ? '繁體中文' : '简体中文';
    }
    tracks.push({ index: Number(index), lang, label });
  }
  return tracks;
}

async function inspectMedia(url, signal) {
  const child = openMedia(url, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
  child.stdout.resume();
  let info = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { info = (info + chunk).slice(-32768); });
  await new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', error => reject(error.code === 'ENOENT'
      ? new Error('网盘原画需要 FFmpeg 检查音轨。请运行 npm ci，或通过 TVBOX_FFMPEG 指定 FFmpeg。')
      : new Error('网盘原画音轨检查超时或中断。')));
  });
  const [, video, profile, videoInfo] = /Stream #\d+:\d+[^\r\n]*: Video: (\w+)(?: \(([^)]+)\))?([^\r\n]*)/.exec(info) ?? [];
  if (!video) throw new Error('无法读取网盘原画的音视频轨道。');
  const audio = /Stream #\d+:\d+[^\r\n]*: Audio: (\w+)/.exec(info)?.[1];
  const subtitles = subtitleTracks(info);
  const time = /Duration: (\d+):(\d+):([\d.]+)/.exec(info);
  const duration = time && (Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]));
  const color = /\((?:tv|pc|unknown),\s*([^/(),]+)\/([^/(),]+)\/([^/(),]+)\)/.exec(videoInfo);
  const transfer = /\b(?:smpte2084|arib-std-b67)\b/.exec(videoInfo)?.[0];
  const hdr = transfer ? {
    transfer,
    assumeMatrix: !color || color[1] === 'unknown',
    assumePrimaries: !color || color[2] === 'unknown',
  } : undefined;
  return { video, profile, audio, subtitles, duration, hdr };
}

export async function inspectMobileMedia(url, signal) {
  const { duration, hdr, audio } = await inspectMedia(url, signal);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('无法读取原画时长，不能生成兼容播放清单。');
  return { duration, hdr, audio: Boolean(audio) };
}

export async function inspectCompatibleMedia(url, signal, { preserveVideo = false } = {}) {
  const { video, profile, audio, subtitles, duration } = await inspectMedia(url, signal);
  const convertAudio = audio && !['aac', 'mp3', 'opus', 'vorbis'].includes(audio);
  const canRemux = duration && ['hevc', 'h264'].includes(video);
  if (!convertAudio && (!canRemux || (!preserveVideo && !subtitles.length))) return null;
  if (!canRemux) throw new Error('此原画格式无法转换为浏览器兼容播放。');
  const codec = video === 'hevc'
    ? (profile === 'Main 10' ? 'hvc1.2.4.L153.B0' : 'hvc1.1.6.L153.B0')
    : ({ Main: 'avc1.4d0028', 'Constrained Baseline': 'avc1.42e028', Baseline: 'avc1.420028' })[profile] ?? 'avc1.640028';
  return { duration, video, codec, audio: audio ? (audio === 'aac' ? 'copy' : 'aac') : null, subtitles };
}

async function sendMobileVideo(url, start, hdr, output, contentType, signal, res) {
  const startedAt = performance.now();
  const filters = [
    "scale=w='max(2,trunc(iw*min(1,min(1280/iw,720/ih))/2)*2)':h='max(2,trunc(ih*min(1,min(1280/iw,720/ih))/2)*2)':out_range=tv",
    'setsar=1',
  ];
  if (hdr) {
    // Tone mapping works on linear light before the output is encoded as BT.709 SDR.
    const linear = ['transferin=' + hdr.transfer, 'transfer=linear', 'npl=100', 'rangein=limited'];
    if (hdr.assumeMatrix) linear.push('matrixin=bt2020nc');
    if (hdr.assumePrimaries) linear.push('primariesin=bt2020');
    filters.push('zscale=' + linear.join(':'), 'format=gbrpf32le',
      'tonemap=tonemap=mobius:desat=2:peak=10',
      'zscale=primaries=bt709:transfer=bt709:matrix=bt709:range=limited:dither=ordered');
  }
  const colorTags = hdr ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : [];
  const seek = start > 0 ? ['-ss', String(start)] : [];
  const child = openMedia(url, signal, ['-loglevel', 'error', '-threads', '4', '-analyzeduration', '350000', '-probesize', '524288', ...seek], [
    '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1',
    '-filter_threads', '2',
    '-vf', filters.join(','), '-color_range', 'tv', ...colorTags,
    '-r', '30', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'superfast', '-tune', 'zerolatency', '-g', '30',
    '-profile:v', 'main', '-level:v', '3.1', '-threads:v', '2', '-crf', '22', '-maxrate', '3500k', '-bufsize', '7000k',
    '-c:a', 'aac', '-ac', '2', '-b:a', '128k', '-ar', '48000',
    ...output, 'pipe:1',
  ]);
  await sendEncodedMedia(child, [], contentType, signal, res, startedAt);
}

export function sendMobileSegment(url, start, duration, hdr, signal, res) {
  return sendMobileVideo(url, start, hdr, [
    '-t', String(duration), '-output_ts_offset', String(start), '-muxdelay', '0',
    '-mpegts_flags', '+resend_headers', '-f', 'mpegts',
  ], 'video/mp2t', signal, res);
}

export function sendMobileStream(url, start, hdr, signal, res) {
  return sendMobileVideo(url, start, hdr, [
    '-movflags', '+empty_moov+default_base_moof+frag_keyframe',
    '-frag_duration', '500000', '-f', 'mp4',
  ], 'video/mp4', signal, res);
}

export async function sendCompatibleMedia(url, start, media, signal, res) {
  const startedAt = performance.now();
  const { video, audio, subtitles } = media;
  // Reuse the original video and its timestamps so the browser can seek on the original timeline.
  const audioArgs = audio === 'copy' ? ['-map', '0:a:0', '-c:a', 'copy']
    : audio ? ['-map', '0:a:0', '-c:a', 'aac', '-ac', '2', '-b:a', '192k'] : [];
  const child = openMedia(url, signal, ['-loglevel', 'error', '-ss', String(start), '-copyts', '-noaccurate_seek'], [
    '-map', '0:v:0', ...audioArgs, '-map_chapters', '-1', '-c:v', 'copy', '-tag:v', video === 'hevc' ? 'hvc1' : 'avc1',
    '-avoid_negative_ts', 'disabled',
    '-movflags', '+delay_moov+default_base_moof+frag_keyframe',
    '-frag_duration', '500000', '-f', 'mp4', 'pipe:1',
    ...subtitles.flatMap(({ index }, i) => [
      '-map', `0:${index}`, '-map_chapters', '-1', '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', `pipe:${i + 3}`,
    ]),
  ], subtitles.length);
  await sendEncodedMedia(child, subtitles, subtitles.length ? 'application/octet-stream' : 'video/mp4', signal, res, startedAt);
}

async function sendEncodedMedia(child, subtitles, contentType, signal, res, startedAt) {
  child.stderr.resume();
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  closed.catch(() => {});
  // Wait for output before sending success, and terminate the subprocess if playback stops.
  try {
    const chunks = subtitles.length ? multiplex([child.stdout, ...child.stdio.slice(3)]) : child.stdout[Symbol.asyncIterator]();
    const first = await chunks.next();
    if (first.done) {
      await closed;
      throw new Error('原画转换没有产生数据。');
    }
    res.setHeader('Content-Type', contentType);
    if (startedAt !== undefined) res.setHeader('Server-Timing', `first_output;dur=${Math.round(performance.now() - startedAt)}`);
    await pipeline((async function* () {
      yield first.value;
      yield* { [Symbol.asyncIterator]: () => chunks };
      if (await closed !== 0) throw new Error('原画转换中断。');
    })(), res, { signal });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function* multiplex(streams) {
  const iterators = streams.map(stream => stream[Symbol.asyncIterator]());
  const ready = [];
  let wake;
  let open = streams.length;
  function enqueue(result) {
    ready.push(result);
    wake?.();
  }
  const next = index => iterators[index].next().then(
    result => enqueue({ index, ...result }),
    error => enqueue({ error }),
  );
  iterators.forEach((_, index) => next(index));
  while (open) {
    if (!ready.length) await new Promise(resolve => { wake = resolve; });
    wake = undefined;
    const { index, done, value, error } = ready.shift();
    if (error) throw error;
    if (done) {
      open--;
      continue;
    }
    const header = Buffer.allocUnsafe(8);
    header.writeUInt32BE(index, 0);
    header.writeUInt32BE(value.length, 4);
    yield Buffer.concat([header, value]);
    next(index);
  }
}
