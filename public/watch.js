import { playCompatibleMedia, supportsMobileStream } from './compatible-playback.js';
import { byId, request, button, element, setStatus } from './ui.js';
import { setupSubtitles } from './watch-subtitles.js';

const video = byId('video');
const stageLayout = byId('watch-stage');
const params = new URLSearchParams(location.search);
const live = params.get('mode') === 'live';
const mobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const id = params.get('id');
const progressKey = 'tvbox-progress:' + JSON.stringify([params.get('sourceKey') || params.get('source'), id, live, params.get('subscription') || 'default']);
let hls, currentVideo, detailRequest, playRequest, playbackTimer, activeEpisode, restoreTime = 0, episodeGroup = 0, providerQuality = 'auto';
let playbackVersion = 0, lastSaved = 0, retryCount = 0;
function sourceRequest(path, query, options) {
  return request('/api/' + path + '?' + new URLSearchParams(query), options);
}
function preference(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function savePreference(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}
function saveProgress(force = false) {
  if (live || !activeEpisode || !video.currentTime || (!force && Date.now() - lastSaved < 5000)) return;
  lastSaved = Date.now();
  const { lineIndex, lines } = currentVideo;
  savePreference(progressKey, { time: video.currentTime, line: lines[lineIndex]?.name, episode: activeEpisode.name });
}
function stopPlayback() {
  playbackVersion++;
  clearTimeout(playbackTimer);
  playRequest?.abort();
  playRequest = undefined;
  activeEpisode = undefined;
  byId('buffer-help').hidden = true;
  byId('buffer-help').replaceChildren();
  byId('quality-control').hidden = true;
  byId('cloud-subtitle-control').hidden = true;
  video.onerror = null;
  video.onplaying = null;
  video.pause();
  hls?.destroy();
  hls = undefined;
  video.removeAttribute('src');
  video.load();
}

function mediaHttpError(status) {
  const messages = {
    403: '片源拒绝访问',
    404: '媒体资源不存在',
    410: '媒体资源已失效',
    412: '媒体服务器拒绝了当前取流会话，请重试以重新解析地址',
    416: '片源无法读取请求的视频范围',
    502: '媒体转发失败，片源响应异常或连接中断',
  };
  return `${messages[status] || '媒体请求失败'}（HTTP ${status}）。`;
}

async function startPlayback(line, episode, alternatives, previousFailures, { forceMobile = false, useNative = false } = {}) {
  stopPlayback();
  activeEpisode = episode;
  const resume = restoreTime;
  restoreTime = 0;
  const version = playbackVersion;
  const requestedAt = performance.now();
  const controller = new AbortController();
  playRequest = controller;
  const quarkEpisode = currentVideo.source.quarkLogin && episode.id && !episode.id.startsWith('baidu:');
  const canTranscode = !document.querySelector('meta[name="tvbox-direct-play"]');
  const mobile = canTranscode && quarkEpisode && forceMobile;
  const preferOriginal = canTranscode && quarkEpisode && mobileDevice && !mobile;
  let started = false;
  let failed = false;
  let nativePlayback = false;
  let checkingNativeError = false;
  let stage = episode.id ? '分集解析' : '媒体加载';
  byId('screen').hidden = false;
  setStatus('player-feedback', mobile ? '正在准备手机兼容播放（最高 720p）…' :
    previousFailures.length ? `正在换线，连接「${line.name}」…` : `正在连接「${line.name}」…`);
  function retryCompatible() {
    if (!canTranscode || !quarkEpisode || mobile || started || failed || version !== playbackVersion) return false;
    restoreTime = resume;
    startPlayback(line, episode, alternatives, previousFailures, { forceMobile: true });
    return true;
  }
  const fail = (text, { action, canSwitch = !started } = {}) => {
    if (failed || version !== playbackVersion) return;
    failed = true;
    clearTimeout(playbackTimer);
    const failures = [...previousFailures, { text: `「${line.name}」${stage}：${text}`, action }];
    if (canSwitch && alternatives.length) {
      const [next, ...remaining] = alternatives;
      Object.assign(currentVideo, next);
      providerQuality = 'auto';
      restoreTime = resume;
      episodeGroup = Math.floor(next.episodeIndex / 50);
      renderPlayer(remaining, failures);
      return;
    }
    stopPlayback();
    const output = byId('player-feedback');
    setStatus('player-feedback', failures.length === 1 ? failures[0].text : '以下线路播放失败', true);
    if (failures.length > 1) {
      const list = element('ul');
      list.append(...failures.map(failure => element('li', '', failure.text)));
      output.append(list);
    }
    for (const [provider, label] of [['quark', '夸克'], ['baidu', '百度网盘']]) {
      if (!failures.some(failure => failure.action === provider + '-login')) continue;
      const link = element('a', 'outline account-link', label + '扫码登录');
      link.href = '/' + provider + '-login';
      link.target = '_blank';
      link.rel = 'noopener';
      output.append(link);
    }
    output.append(button('重试', () => openPlayer(true), undefined, 'outline'));
  };
  function startPlaybackTimer() {
    clearTimeout(playbackTimer);
    playbackTimer = setTimeout(() => {
      if (preferOriginal && stage !== '分集解析' && retryCompatible()) return;
      fail(`${stage}超时，请重试或切换线路。`);
    }, 50_000);
  }
  startPlaybackTimer();
  let media = episode;
  let isHls;
  let mobileResume = -1;
  let continuousMobile = false;
  const streamMobile = mobile && !useNative && window.Hls?.isSupported() &&
    (window.MediaSource || window.ManagedMediaSource);
  function retryNative() {
    if ((!streamMobile && !continuousMobile) || started || failed || version !== playbackVersion ||
        (!window.Hls?.isSupported() && !video.canPlayType('application/vnd.apple.mpegurl'))) return false;
    restoreTime = video.currentTime || resume;
    startPlayback(line, episode, alternatives, previousFailures, { forceMobile: true, useNative: true });
    return true;
  }
  function recover(status) {
    if (![403, 404, 410, 412].includes(status) || live || retryCount || version !== playbackVersion) return false;
    retryCount++;
    saveProgress(true);
    openPlayer(true);
    return true;
  }
  try {
    if (episode.id) {
      const query = { ...currentVideo.selection, episode: episode.id, quality: providerQuality };
      if (mobile) query.mobile = '1';
      else if (preferOriginal) query.mobile = 'original';
      media = await sourceRequest('play', query, { signal: controller.signal });
    }
    stage = '媒体加载';
    if (mobile) {
      continuousMobile = !useNative && media.mobileAudio !== undefined && supportsMobileStream(media);
      stage = '首段转码';
      setStatus('player-feedback', '已取得夸克原画，正在缓冲兼容视频…');
      if (resume > 1 && resume < media.duration - 2) {
        mobileResume = resume;
        if (!continuousMobile && !streamMobile && video.canPlayType('application/vnd.apple.mpegurl')) {
          media.url += '?resume=' + encodeURIComponent(resume);
        }
      }
    }
    isHls = media.hls;
    if (isHls == null) {
      const response = await fetch(media.url, { method: 'HEAD', signal: controller.signal });
      if (!response.ok) { if (recover(response.status)) return; throw new Error(mediaHttpError(response.status)); }
      isHls = /mpegurl/i.test(response.headers.get('Content-Type') ?? '');
    }
  } catch (error) {
    if (preferOriginal && !error.action && !controller.signal.aborted && retryCompatible()) return;
    fail(error instanceof TypeError ? '无法连接媒体转发服务。' : error.message, { action: error.action });
    return;
  }
  if (version !== playbackVersion) return;
  const mediaFailed = async () => {
    const code = video.error?.code;
    if (nativePlayback && (code === 2 || code === 4)) {
      if (checkingNativeError) return;
      checkingNativeError = true;
      try {
        const response = await fetch(media.url, { method: 'HEAD', signal: controller.signal });
        if (!response.ok) {
          if (!recover(response.status)) fail(mediaHttpError(response.status));
          return;
        }
      } catch {
        fail('无法连接媒体转发服务。');
        return;
      }
    }
    if (version !== playbackVersion) return;
    if (code === 3 || code === 4) {
      if (retryCompatible()) return;
      stage = '浏览器解码';
      fail('浏览器无法播放该媒体格式或编码。');
    } else {
      fail('视频数据加载失败，请重试或切换线路。');
    }
  };
  const play = () => {
    if (version !== playbackVersion) return;
    video.play().catch(error => {
      if (version !== playbackVersion) return;
      if (error.name === 'NotAllowedError') {
        clearTimeout(playbackTimer);
        setStatus('player-feedback', '点击播放器上的播放按钮开始。');
        video.addEventListener('play', () => {
          if (!started && version === playbackVersion) startPlaybackTimer();
        }, { once: true, signal: controller.signal });
      }
      else if (error.name !== 'AbortError') {
        if (error.name === 'NotSupportedError' && retryCompatible()) return;
        mediaFailed();
      }
    });
  };
  const setupTracks = instance => {
    const tracks = setupSubtitles(video, byId('subtitle-track'), byId('subtitle-file'), controller.signal,
      text => setStatus('player-feedback', text, true), () => preference('tvbox-subtitle', null),
      value => savePreference('tvbox-subtitle', value), instance);
    const cloud = byId('cloud-subtitle');
    const items = media.externalSubtitles ?? [];
    byId('cloud-subtitle-control').hidden = !items.length;
    cloud.replaceChildren(new Option('选择字幕文件', ''), ...items.map(item => new Option(item.name, item.id)));
    let serial = 0;
    cloud.addEventListener('change', async () => {
      if (!cloud.value) return;
      const turn = ++serial;
      try {
        const result = await sourceRequest('baidu/subtitle', { id: cloud.value }, { signal: controller.signal });
        if (!controller.signal.aborted && turn === serial) tracks.add(result.name, result.text);
      } catch (error) {
        if (!controller.signal.aborted && turn === serial) setStatus('player-feedback', error.message, true);
      } finally { if (!controller.signal.aborted && turn === serial) cloud.value = ''; }
    }, { signal: controller.signal });
    return tracks.sync;
  };
  const metrics = { startedAt: requestedAt, firstFrameMs: null, stalls: 0, stalledMs: 0, bufferSeconds: 0,
    seeks: 0, lastSeekMs: null, lastSeekReadyMs: null, seekTarget: null };
  let waitingAt = null;
  let seekingAt = null;
  let stallTimer;
  window.tvboxPlayback = metrics;
  const endWait = () => {
    clearTimeout(stallTimer);
    if (waitingAt !== null) metrics.stalledMs += Math.round(performance.now() - waitingAt);
    waitingAt = null;
  };
  controller.signal.addEventListener('abort', endWait, { once: true });
  video.addEventListener('waiting', () => {
    if (video.paused || video.seeking || waitingAt !== null) return;
    if (!started) {
      if (mobile) setStatus('player-feedback', '正在等待兼容视频分片…');
      return;
    }
    metrics.stalls++;
    waitingAt = performance.now();
    setStatus('player-feedback', '正在缓冲…');
    if (!live) stallTimer = setTimeout(() => offerFasterLine(line, episode, alternatives, controller.signal), 4500);
  }, { signal: controller.signal });
  for (const event of ['pause', 'seeking', 'ended']) video.addEventListener(event, endWait, { signal: controller.signal });
  video.addEventListener('seeking', () => {
    metrics.seeks++;
    metrics.seekTarget = Math.round(video.currentTime * 10) / 10;
    metrics.lastSeekMs = null;
    metrics.lastSeekReadyMs = null;
    seekingAt = performance.now();
  }, { signal: controller.signal });
  video.addEventListener('seeked', () => {
    if (seekingAt !== null) metrics.lastSeekReadyMs = Math.round(performance.now() - seekingAt);
    // A paused seek is ready without waiting for the user to press Play.
    if (video.paused) seekingAt = null;
  }, { signal: controller.signal });
  video.addEventListener('timeupdate', () => {
    let buffered = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) buffered = video.buffered.end(i) - video.currentTime;
    }
    metrics.bufferSeconds = Math.round(buffered * 10) / 10;
    metrics.droppedFrames = video.getVideoPlaybackQuality?.().droppedVideoFrames;
    metrics.videoSeconds = video.currentTime;
  }, { signal: controller.signal });
  if (resume > 1 && !media.compatible && !mobile) video.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(video.duration) && resume < video.duration - 2) video.currentTime = resume;
  }, { once: true, signal: controller.signal });
  const providerOptions = media.qualities ?? (providerQuality === 'original' ? [
    { id: 'auto', name: '流畅预览优先' }, { id: 'original', name: '原文件' },
  ] : []);
  if (providerOptions.length > 1) {
    const quality = byId('quality');
    quality.replaceChildren(...providerOptions.map(option => new Option(option.name, option.id)));
    quality.value = providerQuality;
    byId('quality-control').hidden = false;
    quality.addEventListener('change', () => {
      providerQuality = quality.value;
      restoreTime = video.currentTime;
      saveProgress(true);
      renderPlayer();
    }, { signal: controller.signal });
  }
  video.onerror = mediaFailed;
  video.onplaying = () => {
    if (seekingAt !== null) metrics.lastSeekMs = Math.round(performance.now() - seekingAt);
    seekingAt = null;
    started = true;
    metrics.firstFrameMs ??= Math.round(performance.now() - metrics.startedAt);
    endWait();
    clearTimeout(playbackTimer);
    setStatus('player-feedback', '');
  };
  if (media.compatible || continuousMobile) {
    stage = continuousMobile ? '兼容视频转码' : '原画封装';
    if (preferOriginal) setStatus('player-feedback', '正在缓冲原画（保留原视频编码）…');
    setupTracks();
    playCompatibleMedia(video, media, controller.signal, play, fail, resume).catch(error => {
      if (!controller.signal.aborted && !retryNative() && !retryCompatible()) fail(error.message);
    });
  } else if (!isHls || (!streamMobile && video.canPlayType('application/vnd.apple.mpegurl'))) {
    nativePlayback = true;
    setupTracks();
    video.src = media.url;
    play();
  } else if (window.Hls?.isSupported()) {
    hls = new window.Hls(live ? {} : {
      maxBufferLength: mobile ? 18 : 45,
      maxMaxBufferLength: mobile ? 24 : 60,
      maxBufferSize: 96 * 1024 ** 2,
      backBufferLength: 30,
      startLevel: -1,
      startPosition: mobileResume,
      progressive: Boolean(streamMobile),
      preferManagedMediaSource: Boolean(streamMobile),
    });
    const instance = hls;
    const sync = setupTracks(instance);
    const quality = byId('quality');
    for (const event of [window.Hls.Events.SUBTITLE_TRACKS_UPDATED, window.Hls.Events.SUBTITLE_TRACK_SWITCH]) {
      instance.on(event, () => queueMicrotask(() => { if (!controller.signal.aborted) sync(); }));
    }
    instance.on(window.Hls.Events.MANIFEST_PARSED, () => {
      sync();
      if (providerOptions.length) return;
      quality.replaceChildren(new Option('自动', '-1'), ...instance.levels.map((level, index) =>
        new Option(level.height ? level.height + 'p' : Math.round(level.bitrate / 1000) + ' kbps', String(index))));
      const savedQuality = preference('tvbox-hls-quality', '');
      quality.value = [...quality.options].find(option => option.text === savedQuality)?.value ?? '-1';
      instance.nextLevel = Number(quality.value);
      byId('quality-control').hidden = instance.levels.length < 2;
    });
    if (!providerOptions.length) quality.addEventListener('change', () => {
      instance.nextLevel = Number(quality.value);
      savePreference('tvbox-hls-quality', quality.selectedOptions[0]?.text ?? '');
    }, { signal: controller.signal });
    instance.on(window.Hls.Events.FRAG_LOADED, (_, { stats }) => {
      const elapsed = stats?.loading?.end - stats?.loading?.first;
      if (elapsed > 0) metrics.segmentMbps = Math.round(stats.loaded * 8 / elapsed / 100) / 10;
    });
    if (streamMobile) {
      instance.on(window.Hls.Events.BUFFER_APPENDED, () => {
        if (started || controller.signal.aborted || !video.buffered.length) return;
        stage = '浏览器开始播放';
        setStatus('player-feedback', video.paused ? '点击播放器上的播放按钮开始。' : '已收到视频，正在开始播放…');
      });
    }
    hls.on(window.Hls.Events.ERROR, (_, info) => {
      const unsupportedVideo = info.details === window.Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR &&
        ['video', 'audiovideo'].includes(info.sourceBufferName);
      if (!info.fatal && !unsupportedVideo) return;
      queueMicrotask(() => {
        if (unsupportedVideo) {
          if (retryNative()) return;
          stage = '浏览器解码';
          fail('浏览器无法解码这条线路的视频。', { canSwitch: video.videoWidth === 0 });
          return;
        }
        if (/^(manifest|level|audioTrack|subtitleTrack)/.test(info.details)) stage = '播放清单';
        else if (/^frag/.test(info.details)) stage = '视频分片';
        else if (/^key/.test(info.details)) stage = '解密密钥';
        else if (/^buffer/.test(info.details)) stage = '浏览器解码';
        const status = info.response?.code;
        if (status >= 400) { if (!recover(status)) fail(mediaHttpError(status)); }
        else if (/timeout/i.test(info.details)) fail('等待片源响应超时。');
        else if (/ParsingError/.test(info.details)) fail('片源返回的数据格式无法解析。');
        else if (stage === '浏览器解码') {
          if (!retryNative()) fail('浏览器无法处理这条线路的音视频数据。');
        }
        else mediaFailed();
      });
    });
    hls.on(window.Hls.Events.MANIFEST_PARSED, play);
    hls.loadSource(media.url);
    hls.attachMedia(video);
  } else {
    fail('当前浏览器缺少 HLS 播放支持，请使用支持 HLS 的浏览器。');
  }
}

function episodeLabel(name) {
  const label = String(name ?? '').normalize('NFKC').trim().toLowerCase();
  const clean = label.replace(/^\[[^\]]*gb\]/, '').replace(/【.*$/, '').replace(/\.(mp4|mkv|mov|m4v|ts|webm)$/, '').trim();
  const number = /^(?:第\s*|ep?\s*)?(\d+)\s*[集话期]?$/.exec(clean);
  return number ? String(Number(number[1])) : label;
}


function chooseEpisode(lineIndex, episodeIndex, position = 0) {
  saveProgress(true);
  restoreTime = position;
  retryCount = 0;
  providerQuality = 'auto';
  currentVideo.lineIndex = lineIndex;
  currentVideo.episodeIndex = episodeIndex;
  episodeGroup = Math.floor(episodeIndex / 50);
  renderPlayer();
}

function normalizedTitle(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

async function findBaiduAlternative(episode, signal) {
  const { source, config, detail } = currentVideo;
  const label = episodeLabel(episode.name);
  const title = normalizedTitle(detail.title);
  if (!title || !label) return null;
  const sources = config.sites.filter(item => item.baiduLogin && item.id !== source.id && item.searchable);
  const results = await Promise.all(sources.map(async item => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(14000)]);
    const query = { config: config.id, source: item.id };
    try {
      const catalog = await sourceRequest('catalog', { ...query, search: detail.title }, { signal: deadline });
      const match = catalog.items.find(entry => normalizedTitle(entry.title) === title);
      if (!match) return null;
      const other = await sourceRequest('detail', { ...query, id: match.id }, { signal: deadline });
      for (const line of other.lines.filter(line => line.name.startsWith('百度网盘'))) {
        const matches = line.episodes.filter(entry => episodeLabel(entry.name) === label);
        if (matches.length === 1) return { item, id: match.id, line: line.name, episode: matches[0].name };
      }
    } catch {}
    return null;
  }));
  return results.find(Boolean);
}

function offerFasterLine(line, episode, alternatives, signal) {
  if (signal.aborted) return;
  const output = byId('buffer-help');
  if (!output.hidden) return;
  output.hidden = false;
  output.append(element('span', '', '这条线路缓冲较慢。'));
  const alternative = alternatives.find(option => currentVideo.lines[option.lineIndex].name.startsWith('百度网盘')) ?? alternatives[0];
  if (alternative) {
    const name = currentVideo.lines[alternative.lineIndex].name;
    output.append(button('切换到' + name, () => chooseEpisode(alternative.lineIndex, alternative.episodeIndex, video.currentTime), undefined, 'outline'));
    return;
  }
  if (line.name.startsWith('百度网盘')) return;
  const find = button('查找同集的百度线路', async () => {
    find.disabled = true;
    find.textContent = '正在查找…';
    const alternative = await findBaiduAlternative(episode, signal);
    if (signal.aborted) return;
    if (!alternative) {
      find.textContent = '未找到同集百度线路';
      return;
    }
    const query = new URLSearchParams({ id: alternative.id, source: alternative.item.id, line: alternative.line,
      episode: alternative.episode, time: String(Math.floor(video.currentTime)) });
    if (alternative.item.key) query.set('sourceKey', alternative.item.key);
    if (params.has('subscription')) query.set('subscription', params.get('subscription'));
    location.assign('/watch?' + query);
  }, undefined, 'outline');
  output.append(find);
}

function renderEpisodes() {
  const { lines, lineIndex, episodeIndex } = currentVideo;
  const line = lines[lineIndex];
  const entries = line?.episodes ?? [];
  const count = Math.ceil(entries.length / 50);
  const group = byId('episode-group');
  byId('group-control').hidden = count <= 1;
  group.replaceChildren(...Array.from({ length: count }, (_, i) => new Option((i * 50 + 1) + '–' + Math.min(entries.length, (i + 1) * 50), String(i))));
  group.value = String(episodeGroup);
  byId('previous-episode').disabled = episodeIndex === 0;
  byId('next-episode').disabled = episodeIndex + 1 >= entries.length;
  const start = episodeGroup * 50;
  byId('episodes').replaceChildren(...entries.slice(start, start + 50).map((item, i) =>
    button(item.name, () => chooseEpisode(lineIndex, start + i), start + i === episodeIndex)));
}

function renderPlayer(remaining, previousFailures = []) {
  const { lines, lineIndex, episodeIndex } = currentVideo;
  const line = lines[lineIndex];
  const episode = line?.episodes[episodeIndex];
  byId('lines').replaceChildren(...lines.map((item, index) => button(item.name, () => {
    if (index === lineIndex) return;
    const match = item.episodes.findIndex(entry => episodeLabel(entry.name) === episodeLabel(episode?.name));
    chooseEpisode(index, Math.max(0, match), match >= 0 ? video.currentTime : 0);
  }, index === lineIndex)));
  renderEpisodes();
  if (!episode) {
    byId('previous-episode').disabled = true;
    byId('next-episode').disabled = true;
    stopPlayback();
    setStatus('player-feedback', '当前没有可播放的分集。', true);
    return;
  }
  byId('player-subtitle').textContent = [currentVideo.source.name, currentVideo.detail.subtitle, episode.name].filter(Boolean).join(' · ');
  const label = episodeLabel(episode.name);
  const alternatives = remaining ?? lines.flatMap((item, index) => {
    if (!label || index === lineIndex) return [];
    const matches = item.episodes.flatMap((entry, i) => episodeLabel(entry.name) === label ? [i] : []);
    return matches.length === 1 ? [{ lineIndex: index, episodeIndex: matches[0] }] : [];
  });
  startPlayback(line, episode, alternatives, previousFailures);
}

let loadedConfig;
async function getConfig(signal) {
  if (loadedConfig) return loadedConfig;
  const url = params.get('subscription') || (await request('/api/default', { signal })).url;
  loadedConfig = await request('/api/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }), signal,
  });
  return loadedConfig;
}

async function openPlayer(preserve = false) {
  const old = currentVideo;
  const previous = preference(progressKey, {});
  const oldEpisode = old?.lines[old.lineIndex]?.episodes[old.episodeIndex];
  const time = preserve ? video.currentTime || (previous.episode === oldEpisode?.name && previous.line === old?.lines[old.lineIndex]?.name ? previous.time : 0) || 0 : 0;
  detailRequest?.abort();
  const controller = new AbortController();
  detailRequest = controller;
  const { signal } = controller;
  stopPlayback();
  setStatus('player-feedback', '正在读取播放信息…');
  try {
    if (!id || !params.get('source')) throw new Error('请先从片库选择影片或频道。');
    const config = await getConfig(signal);
    const sources = live ? config.lives : config.sites;
    const key = params.get('sourceKey');
    const source = sources.find(item => key ? item.key === key : item.id === params.get('source'));
    if (!source) throw new Error('订阅中找不到此片源。');
    const selection = { source: source.id, config: config.id };
    let detail;
    try { detail = await sourceRequest(live ? 'live' : 'detail', { ...selection, id }, { signal }); }
    catch (error) {
      if (error.status !== 404 || error.message !== '订阅已过期，请重新加载。') throw error;
      loadedConfig = undefined;
      const fresh = await getConfig(signal);
      const latest = (live ? fresh.lives : fresh.sites).find(item => key ? item.key === key : item.id === source.id);
      if (!latest) throw error;
      selection.source = latest.id;
      selection.config = fresh.id;
      detail = await sourceRequest(live ? 'live' : 'detail', { ...selection, id }, { signal });
    }
    if (signal.aborted) return;
    byId('player-title').textContent = detail.title || source.name;
    document.title = byId('player-title').textContent + ' · 放映室';
    byId('player-description').textContent = detail.description ?? '';
    byId('player-description').hidden = !detail.description;
    byId('player-subtitle').textContent = source.name;
    const requested = !old && params.has('line') && params.has('episode') ? {
      line: params.get('line'), episode: params.get('episode'), time: Math.max(0, Number(params.get('time')) || 0),
    } : null;
    const saved = live ? {} : preserve && old?.lines[old.lineIndex]?.episodes[old.episodeIndex] ? {
      line: old.lines[old.lineIndex].name, episode: old.lines[old.lineIndex].episodes[old.episodeIndex].name, time,
    } : requested ?? preference(progressKey, {});
    const lines = detail.lines.filter(line => line.episodes.length);
    const lineIndex = Math.max(0, lines.findIndex(line => line.name === saved.line));
    const matched = lines[lineIndex]?.episodes.findIndex(episode => episode.name === saved.episode) ?? -1;
    const episodeIndex = Math.max(0, matched);
    restoreTime = matched >= 0 ? saved.time ?? 0 : 0;
    episodeGroup = Math.floor(episodeIndex / 50);
    currentVideo = { selection, lines, lineIndex, episodeIndex, source, detail, config: loadedConfig };
    if (requested) {
      for (const key of ['line', 'episode', 'time']) params.delete(key);
      history.replaceState(history.state, '', '/watch?' + params);
    }
    renderPlayer();
    if (!lines.length && detail.action === 'baidu-login') {
      const link = element('a', 'outline account-link', '百度网盘扫码登录');
      link.href = '/baidu-login';
      link.target = '_blank';
      link.rel = 'noopener';
      byId('player-feedback').append(link, button('已登录，刷新线路', () => openPlayer(), undefined, 'outline'));
    }
  } catch (error) {
    if (signal.aborted) return;
    setStatus('player-feedback', error.message, true);
    byId('player-feedback').append(button('重试', () => openPlayer(true), undefined, 'outline'));
  }
}

byId('episode-group').addEventListener('change', event => { episodeGroup = Number(event.target.value); renderEpisodes(); });
byId('previous-episode').onclick = () => chooseEpisode(currentVideo.lineIndex, currentVideo.episodeIndex - 1);
byId('next-episode').onclick = () => chooseEpisode(currentVideo.lineIndex, currentVideo.episodeIndex + 1);
video.addEventListener('ended', () => {
  if (video.ended && byId('autoplay-next').checked) byId('next-episode').click();
});
video.addEventListener('timeupdate', () => saveProgress());
video.addEventListener('pause', () => saveProgress(true));
window.addEventListener('pagehide', () => { saveProgress(true); detailRequest?.abort(); stopPlayback(); });
window.addEventListener('pageshow', event => { if (event.persisted) openPlayer(); });

byId('episode-panel').onclick = () => {
  const sidebar = byId('watch-sidebar');
  sidebar.hidden = !sidebar.hidden;
  stageLayout.classList.toggle('panel-closed', sidebar.hidden);
  byId('episode-panel').setAttribute('aria-expanded', String(!sidebar.hidden));
};
byId('back-library').onclick = event => {
  if (params.get('from') === 'library' && history.length > 1) {
    event.preventDefault();
    history.back();
  }
};

function formatTime(seconds) {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60);
  const remainder = String(whole % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes % 60).padStart(2, '0')}:${remainder}` : `${minutes}:${remainder}`;
}

function setupPlayerControls(video, stage, live) {
  const screen = byId('screen');
  const controls = screen.querySelector('.player-controls');
  const play = byId('play-toggle');
  const time = byId('playback-time');
  const position = byId('playback-position');
  const mute = byId('mute-toggle');
  const volume = byId('playback-volume');
  const rate = byId('playback-rate');
  const pictureInPicture = byId('picture-in-picture');
  let previewingSeek = false;
  let controlsTimer;

  function syncCaptionLayout() {
    const captionsVisible = [...video.textTracks].some(track =>
      track.mode === 'showing' && ['subtitles', 'captions'].includes(track.kind));
    screen.classList.toggle('captions-visible', captionsVisible);
  }
  for (const event of ['addtrack', 'removetrack', 'change']) {
    video.textTracks.addEventListener(event, syncCaptionLayout);
  }
  syncCaptionLayout();

  function scheduleControlsHide() {
    clearTimeout(controlsTimer);
    if (video.paused || video.ended) return;
    controlsTimer = setTimeout(() => {
      const usingControls = previewingSeek || controls.matches(':active') || controls.querySelector(':focus-visible');
      if (!usingControls && !video.paused && !video.ended && !video.seeking && video.readyState >= video.HAVE_FUTURE_DATA) {
        screen.classList.add('controls-hidden');
      }
    }, 3000);
  }
  function showControls() {
    screen.classList.remove('controls-hidden');
    scheduleControlsHide();
  }
  for (const event of ['pointerenter', 'pointermove', 'pointerdown']) {
    screen.addEventListener(event, pointer => {
      if (pointer.pointerType !== 'touch') showControls();
    });
  }
  screen.addEventListener('pointerleave', scheduleControlsHide);
  controls.addEventListener('focusin', showControls);
  controls.addEventListener('focusout', scheduleControlsHide);
  controls.addEventListener('pointerup', scheduleControlsHide);

  function syncPlayback() {
    const playing = !video.paused && !video.ended;
    const label = playing ? '暂停' : '播放';
    play.disabled = Boolean(video.error) ||
      video.networkState === video.NETWORK_EMPTY || video.networkState === video.NETWORK_NO_SOURCE;
    play.classList.toggle('is-playing', playing);
    play.setAttribute('aria-label', label);
    play.title = label;
    pictureInPicture.disabled = video.readyState < video.HAVE_METADATA;
    showControls();
  }
  function togglePlayback() {
    if (play.disabled) return;
    if (video.paused || video.ended) video.play().catch(() => {});
    else video.pause();
  }
  play.addEventListener('click', togglePlayback);
  video.addEventListener('click', () => {
    if (screen.classList.contains('controls-hidden')) showControls();
    else togglePlayback();
  });
  for (const event of ['loadstart', 'loadedmetadata', 'emptied', 'play', 'playing', 'pause', 'ended', 'error', 'waiting', 'seeking', 'seeked']) {
    video.addEventListener(event, syncPlayback);
  }

  function showPosition() {
    const current = position.valueAsNumber;
    const end = Number(position.max);
    const remaining = end - current;
    const label = live
      ? (remaining < 2 ? '直播' : `距直播 ${formatTime(remaining)}`)
      : `${formatTime(current)} / ${formatTime(end)}`;
    if (time.textContent === label) return;
    time.textContent = label;
    position.setAttribute('aria-valuetext', label);
  }
  function syncPosition() {
    if (previewingSeek) return;
    const { duration, seekable } = video;
    const hasDuration = Number.isFinite(duration);
    const hasWindow = (live || !hasDuration) && seekable.length > 0;
    const start = hasWindow ? seekable.start(0) : 0;
    const end = hasWindow ? seekable.end(seekable.length - 1) : hasDuration ? duration : 0;
    position.min = String(start);
    position.max = String(end);
    position.disabled = end <= start || video.readyState < video.HAVE_METADATA;
    position.value = String(video.currentTime);
    showPosition();
  }
  function cancelSeek() {
    previewingSeek = false;
    syncPosition();
    showControls();
  }
  for (const event of ['durationchange', 'loadedmetadata', 'progress', 'timeupdate', 'seeked']) {
    video.addEventListener(event, syncPosition);
  }
  video.addEventListener('emptied', cancelSeek);
  position.addEventListener('input', () => {
    previewingSeek = true;
    showPosition();
  });
  position.addEventListener('change', () => {
    if (previewingSeek && !position.disabled && video.readyState >= video.HAVE_METADATA) {
      video.currentTime = position.valueAsNumber;
    }
    cancelSeek();
  });
  position.addEventListener('pointercancel', cancelSeek);
  position.addEventListener('blur', cancelSeek);

  function syncVolume() {
    volume.value = video.muted ? '0' : String(Math.round(video.volume * 100));
    mute.setAttribute('aria-pressed', String(video.muted));
    mute.title = video.muted ? '取消静音' : '静音';
  }
  video.addEventListener('volumechange', syncVolume);
  mute.addEventListener('click', () => { video.muted = !video.muted; });
  volume.addEventListener('input', () => {
    video.volume = volume.valueAsNumber / 100;
    video.muted = false;
  });
  rate.addEventListener('change', () => {
    try {
      video.playbackRate = Number(rate.value);
      video.defaultPlaybackRate = video.playbackRate;
    } catch { rate.value = String(video.playbackRate); }
  });
  video.addEventListener('ratechange', () => { rate.value = String(video.playbackRate); });

  pictureInPicture.hidden = !document.pictureInPictureEnabled || !video.requestPictureInPicture;
  pictureInPicture.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch { /* The browser can decline picture-in-picture for the current video. */ }
  });
  video.addEventListener('enterpictureinpicture', () => { pictureInPicture.textContent = '退出画中画'; });
  video.addEventListener('leavepictureinpicture', () => { pictureInPicture.textContent = '画中画'; });

  syncPlayback();
  syncPosition();
  syncVolume();
  setupFullscreen(video, screen, stage, showControls);
}

function setupFullscreen(video, screen, stage, showControls) {
  const web = byId('web-fullscreen');
  const system = byId('system-fullscreen');

  function setWebFullscreen(enabled) {
    if (enabled === stage.classList.contains('web-fullscreen')) return;
    stage.classList.toggle('web-fullscreen', enabled);
    web.textContent = enabled ? '退出网页全屏' : '网页全屏';
    web.setAttribute('aria-pressed', String(enabled));
    showControls();
  }

  web.addEventListener('click', async () => {
    if (document.fullscreenElement === screen) {
      try { await document.exitFullscreen(); } catch { return; }
      setWebFullscreen(true);
    } else {
      setWebFullscreen(!stage.classList.contains('web-fullscreen'));
    }
  });
  system.addEventListener('click', async () => {
    if (document.fullscreenElement === screen) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    try {
      if (screen.requestFullscreen && document.fullscreenEnabled) {
        await screen.requestFullscreen();
        setWebFullscreen(false);
        return;
      }
    } catch { /* Try the video fullscreen API on Safari. */ }
    if (video.webkitSupportsFullscreen && video.webkitEnterFullscreen) {
      try { video.webkitEnterFullscreen(); return; } catch { /* Use webpage fullscreen. */ }
    }
    setWebFullscreen(true);
  });
  document.addEventListener('fullscreenchange', () => {
    const enabled = document.fullscreenElement === screen;
    system.textContent = enabled ? '退出系统全屏' : '系统全屏';
    system.setAttribute('aria-pressed', String(enabled));
    showControls();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !document.fullscreenElement) setWebFullscreen(false);
  });
}

setupPlayerControls(video, stageLayout, live);
openPlayer();
