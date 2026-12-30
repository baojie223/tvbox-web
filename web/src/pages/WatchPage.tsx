import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  ArrowLeft,
  Captions,
  Check,
  Cloud,
  Expand,
  Film,
  ListVideo,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Shrink,
  SkipBack,
  SkipForward,
  Upload,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { request, sourceRequest, type ApiError } from '@/lib/api';
import { playCompatibleMedia } from '@/lib/compatible-playback';
import { managedSubtitle, visibleSubtitleTrack } from '@/lib/embedded-subtitles';
import {
  applyCueOffset,
  clampSubtitleOffset,
  parseSubtitleCues,
  subtitleTrackKey,
  type SubtitleSize,
  type SubtitleStylePreference,
  type SubtitleTrackOption,
} from '@/lib/subtitles';
import type {
  EpisodeItem,
  ExternalSubtitleItem,
  LiveSource,
  MediaDetail,
  PlayLine,
  QualityOption,
  SubscriptionConfig,
  VodCatalogResponse,
  VodSource,
} from '@/lib/types';
import { cn, formatSize, formatTime, readPreference, writePreference } from '@/lib/utils';
import { upsertWatchHistory } from '@/lib/watch-history';

declare global {
  interface Window {
    tvboxPlayback?: Record<string, unknown>;
    webkitAudioContext?: typeof AudioContext;
  }
  interface HTMLVideoElement {
    webkitSupportsFullscreen?: boolean;
    webkitEnterFullscreen?: () => void;
  }
}

interface CurrentVideoState {
  selection: { source: string; config: string };
  lines: PlayLine[];
  lineIndex: number;
  episodeIndex: number;
  source: LiveSource | VodSource;
  detail: MediaDetail;
  config: SubscriptionConfig;
}

interface AlternativeTarget {
  lineIndex: number;
  episodeIndex: number;
}

interface FailureRecord {
  text: string;
  action?: string;
}

interface SavedProgress {
  time?: number;
  line?: string;
  episode?: string;
}

interface BufferHelpState {
  alternative?: { name: string; lineIndex: number; episodeIndex: number };
  canSearchBaidu: boolean;
  searchingBaidu: boolean;
  baiduNotFound: boolean;
  episode?: EpisodeItem;
}

function episodeLabel(name?: string): string {
  const label = String(name ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase();
  const clean = label
    .replace(/^\[[^\]]*gb\]/, '')
    .replace(/【.*$/, '')
    .replace(
      /\.(mp4|mkv|mov|m4v|ts|m2ts|webm|iso|mp3|flac|wav|aac|ogg|m4a|png|jpe?g|webp|gif|bmp|pdf|txt|dat|bin|exe|apk|docx?)$/,
      '',
    )
    .trim();
  const match = /^(?:第\s*|ep?\s*)?(\d+)\s*[集话期]?$/.exec(clean);
  return match ? String(Number(match[1])) : label;
}

function normalizedTitle(value?: string): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function mediaHttpError(status: number): string {
  const messages: Record<number, string> = {
    403: '片源拒绝访问',
    404: '媒体资源不存在',
    410: '媒体资源已失效',
    412: '媒体服务器拒绝了当前取流会话，请重试以重新解析地址',
    416: '片源无法读取请求的视频范围',
    502: '媒体转发失败，片源响应异常或连接中断',
  };
  return `${messages[status] || '媒体请求失败'}（HTTP ${status}）。`;
}

const RATES = [
  { value: '0.25', label: '0.25×' },
  { value: '0.5', label: '0.5×' },
  { value: '0.75', label: '0.75×' },
  { value: '1', label: '倍速' },
  { value: '1.25', label: '1.25×' },
  { value: '1.5', label: '1.5×' },
  { value: '1.75', label: '1.75×' },
  { value: '2', label: '2×' },
];

const BOOSTS = [
  { value: '1', label: '增益' },
  { value: '2', label: '增益 2×' },
  { value: '3', label: '增益 3×' },
  { value: '5', label: '增益 5×' },
  { value: '8', label: '增益 8×' },
  { value: '12', label: '增益 12×' },
];

function readSubtitleStyle(): SubtitleStylePreference {
  const saved = readPreference<Partial<SubtitleStylePreference>>('tvbox-subtitle-style', {});
  return {
    offset: clampSubtitleOffset(Number(saved.offset) || 0),
    size: saved.size === 'small' || saved.size === 'large' ? saved.size : 'medium',
  };
}

export function WatchPage() {
  const params = useMemo(() => new URLSearchParams(location.search), []);
  const live = params.get('mode') === 'live';
  const mediaId = params.get('id');
  const sourceParam = params.get('source');
  const sourceKeyParam = params.get('sourceKey');
  const fromLibrary = params.get('from') === 'library';

  const mobileDevice = useMemo(
    () =>
      /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
    [],
  );

  const progressKey = useMemo(
    () => 'tvbox-progress:' + JSON.stringify([sourceKeyParam || sourceParam, mediaId, live, 'default']),
    [live, mediaId, sourceKeyParam, sourceParam],
  );

  const videoRef = useRef<HTMLVideoElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const subtitleButtonRef = useRef<HTMLButtonElement>(null);
  const subtitlePopoverRef = useRef<HTMLDivElement>(null);
  const subtitleFileInputRef = useRef<HTMLInputElement>(null);

  // Playback lifecycle refs (imperative media handles)
  const hlsRef = useRef<Hls | null>(null);
  const loadedConfigRef = useRef<SubscriptionConfig | null>(null);
  const currentVideoRef = useRef<CurrentVideoState | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const playAbortRef = useRef<AbortController | null>(null);
  const playbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeEpisodeRef = useRef<EpisodeItem | undefined>(undefined);
  const restoreTimeRef = useRef(0);
  const providerQualityRef = useRef('auto');
  const playbackVersionRef = useRef(0);
  const lastSavedRef = useRef(0);
  const retryCountRef = useRef(0);
  const previewingSeekRef = useRef(false);
  const controlsTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const audioBoostRef = useRef<{ context: AudioContext; gain: GainNode } | null>(null);
  const autoplayNextRef = useRef(true);
  const ownTrackRef = useRef<{ track: TextTrack; remove: () => void } | null>(null);
  const ownTrackSelectedRef = useRef(false);
  const loadedCloudIdRef = useRef<string | null>(null);
  const cloudSubtitleCacheRef = useRef<Map<string, { name: string; text: string }>>(new Map());
  const subtitlePrefRef = useRef<string | null>(readPreference<string | null>('tvbox-subtitle', null));
  const subtitleStyleRef = useRef<SubtitleStylePreference>(readSubtitleStyle());
  const cueOriginalTimesRef = useRef<WeakMap<TextTrackCue, [number, number, number | undefined]>>(new WeakMap());
  const subtitleMenuOpenRef = useRef(false);
  const dismissedSubtitleMenuRef = useRef(false);
  const subtitleFileRevisionRef = useRef(0);
  const cloudSubtitleSerialRef = useRef(0);
  const syncSubtitlesRef = useRef<() => void>(() => {});

  // React UI state
  const [title, setTitle] = useState('放映室');
  const [subtitleParts, setSubtitleParts] = useState<string[]>([]);
  const [description, setDescription] = useState('');
  const [lines, setLines] = useState<PlayLine[]>([]);
  const [lineIndex, setLineIndex] = useState(0);
  const [episodeIndex, setEpisodeIndex] = useState(0);
  const [episodeGroup, setEpisodeGroup] = useState(0);
  const [panelOpen, setPanelOpen] = useState(true);
  const [autoplayNext, setAutoplayNext] = useState(true);

  const [feedback, setFeedback] = useState<{
    text: string;
    error: boolean;
    failures?: FailureRecord[];
    showRetry?: boolean;
    loginLinks?: Array<{ provider: 'quark' | 'baidu'; label: string }>;
    showRefreshAfterBaidu?: boolean;
  }>({ text: '正在读取播放信息…', error: false });

  const [bufferHelp, setBufferHelp] = useState<BufferHelpState | null>(null);

  // Player controls UI state
  const [playing, setPlaying] = useState(false);
  const [playDisabled, setPlayDisabled] = useState(true);
  const [canSeek, setCanSeek] = useState(false);
  const [rangeMin, setRangeMin] = useState(0);
  const [rangeMax, setRangeMax] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(100);
  const [playbackRate, setPlaybackRate] = useState('1');
  const [volumeBoost, setVolumeBoost] = useState('1');
  const [controlsHidden, setControlsHidden] = useState(false);
  const [captionsVisible, setCaptionsVisible] = useState(false);
  const [pipActive, setPipActive] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const [pipDisabled, setPipDisabled] = useState(true);
  const [webFullscreen, setWebFullscreen] = useState(false);
  const [systemFullscreen, setSystemFullscreen] = useState(false);

  const [qualityMode, setQualityMode] = useState<'none' | 'provider' | 'hls'>('none');
  const [qualityOptions, setQualityOptions] = useState<QualityOption[]>([]);
  const [qualityValue, setQualityValue] = useState('auto');

  const [subtitleOptions, setSubtitleOptions] = useState<SubtitleTrackOption[]>([]);
  const [selectedSubtitle, setSelectedSubtitle] = useState('off');
  const [cloudSubtitles, setCloudSubtitles] = useState<ExternalSubtitleItem[]>([]);
  const [loadingCloudSubtitleId, setLoadingCloudSubtitleId] = useState<string | null>(null);
  const [subtitleError, setSubtitleError] = useState<string | null>(null);
  const [subtitleMenuOpen, setSubtitleMenuOpen] = useState(false);
  const [subtitleSize, setSubtitleSize] = useState<SubtitleSize>(() => subtitleStyleRef.current.size);
  const [subtitleOffset, setSubtitleOffset] = useState<number>(() => subtitleStyleRef.current.offset);

  const supportsAudioBoost = useMemo(
    () => typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext),
    [],
  );

  useEffect(() => {
    autoplayNextRef.current = autoplayNext;
  }, [autoplayNext]);

  useEffect(() => {
    subtitleMenuOpenRef.current = subtitleMenuOpen;
  }, [subtitleMenuOpen]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) video.dataset.subtitleSize = subtitleSize;
  }, [subtitleSize]);

  const applySubtitleSelection = useCallback((targetValue: string) => {
    const video = videoRef.current;
    if (!video) return;
    const hls = hlsRef.current;
    const nativeTracks = [...video.textTracks].filter(track => visibleSubtitleTrack(track, hls));

    let activeNativeTrack: TextTrack | null = null;
    let activeHlsIndex = -1;

    if (targetValue.startsWith('cloud:')) {
      activeNativeTrack = ownTrackRef.current?.track ?? null;
    } else if (targetValue.startsWith('native:')) {
      const index = Number(targetValue.slice(7));
      activeNativeTrack = nativeTracks[index] ?? null;
    } else if (targetValue.startsWith('hls:')) {
      activeHlsIndex = Number(targetValue.slice(4));
    }

    for (const track of nativeTracks) {
      const mode: TextTrackMode = track === activeNativeTrack ? 'showing' : 'hidden';
      if (track.mode !== mode) track.mode = mode;
    }
    if (hls) {
      if (hls.subtitleTrack !== activeHlsIndex) hls.subtitleTrack = activeHlsIndex;
      hls.subtitleDisplay = activeHlsIndex >= 0;
    }
    applyCueOffset(video.textTracks, cueOriginalTimesRef.current, subtitleStyleRef.current.offset);
    video.textTracks.dispatchEvent(new Event('change'));
  }, []);

  const syncSubtitles = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const hls = hlsRef.current;
    const nativeTracks = [...video.textTracks].filter(track => visibleSubtitleTrack(track, hls));
    const remoteTracks = hls?.subtitleTracks ?? [];

    const options: SubtitleTrackOption[] = [];
    let ownOptionId: string | null = null;

    nativeTracks.forEach((track, index) => {
      if (loadedCloudIdRef.current && ownTrackRef.current?.track === track) {
        ownOptionId = `cloud:${loadedCloudIdRef.current}`;
        return;
      }
      const id = `native:${index}`;
      if (ownTrackRef.current?.track === track) ownOptionId = id;
      options.push({
        id,
        kind: 'native',
        index,
        label: track.label || track.language || `字幕 ${index + 1}`,
        key: subtitleTrackKey(track.language, track.label),
      });
    });

    remoteTracks.forEach((track, index) => {
      options.push({
        id: `hls:${index}`,
        kind: 'hls',
        index,
        label: track.name || track.lang || `字幕 ${index + 1}`,
        key: subtitleTrackKey(track.lang ?? '', track.name ?? ''),
      });
    });

    let nextSelected = 'off';
    const pref = subtitlePrefRef.current;
    if (ownTrackSelectedRef.current && ownOptionId) {
      nextSelected = ownOptionId;
    } else if (pref === '') {
      nextSelected = 'off';
    } else if (pref !== null) {
      nextSelected = options.find(opt => opt.key === pref)?.id ?? 'off';
    } else {
      const fallbackIdx = nativeTracks.findIndex(
        track => track !== ownTrackRef.current?.track && (track.mode === 'showing' || track.language === 'zh-Hans'),
      );
      if (fallbackIdx >= 0) nextSelected = `native:${fallbackIdx}`;
    }

    setSubtitleOptions(options);
    setSelectedSubtitle(nextSelected);
    applySubtitleSelection(nextSelected);
  }, [applySubtitleSelection]);

  syncSubtitlesRef.current = syncSubtitles;

  const addExternalSubtitle = useCallback(
    (name: string, text: string, cloudId: string | null = null) => {
      const video = videoRef.current;
      if (!video) return;
      const extension = name.split('.').pop()?.toLowerCase() ?? '';
      const cues = parseSubtitleCues(text, extension);
      if (!cues.length) {
        throw new Error('没有读到有效字幕，请选择 UTF-8 编码的 SRT、VTT 或 ASS。');
      }
      ownTrackRef.current?.remove();
      const entry = managedSubtitle(video, name);
      for (const cue of cues) entry.track.addCue(new VTTCue(cue.start, cue.end, cue.text));
      ownTrackRef.current = entry;
      loadedCloudIdRef.current = cloudId;
      ownTrackSelectedRef.current = true;
      setSubtitleError(null);
      syncSubtitles();
    },
    [syncSubtitles],
  );

  const saveProgress = useCallback(
    (force = false) => {
      const video = videoRef.current;
      const cv = currentVideoRef.current;
      if (
        live ||
        !video ||
        !cv ||
        !activeEpisodeRef.current ||
        !video.currentTime ||
        (!force && Date.now() - lastSavedRef.current < 5000)
      ) {
        return;
      }
      lastSavedRef.current = Date.now();
      const lineName = cv.lines[cv.lineIndex]?.name ?? '';
      const episodeName = activeEpisodeRef.current.name;
      writePreference(progressKey, {
        time: video.currentTime,
        line: lineName,
        episode: episodeName,
      });
      if (mediaId) {
        upsertWatchHistory({
          mediaId,
          sourceId: cv.source.id,
          sourceKey: cv.source.key || sourceKeyParam || undefined,
          sourceName: cv.source.name,
          title: cv.detail.title || cv.source.name,
          line: lineName,
          episode: episodeName,
          time: video.currentTime,
          duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined,
        });
      }
    },
    [live, mediaId, progressKey, sourceKeyParam],
  );

  const stopPlayback = useCallback(() => {
    playbackVersionRef.current++;
    clearTimeout(playbackTimerRef.current);
    playAbortRef.current?.abort();
    playAbortRef.current = null;
    activeEpisodeRef.current = undefined;
    ownTrackRef.current?.remove();
    ownTrackRef.current = null;
    ownTrackSelectedRef.current = false;
    loadedCloudIdRef.current = null;
    cloudSubtitleCacheRef.current.clear();
    cloudSubtitleSerialRef.current++;
    subtitleFileRevisionRef.current++;
    setBufferHelp(null);
    setQualityMode('none');
    setQualityOptions([]);
    setCloudSubtitles([]);
    setSubtitleOptions([]);
    setSelectedSubtitle('off');
    setLoadingCloudSubtitleId(null);
    setSubtitleError(null);
    const video = videoRef.current;
    if (video) {
      video.onerror = null;
      video.onplaying = null;
      video.pause();
      hlsRef.current?.destroy();
      hlsRef.current = null;
      video.removeAttribute('src');
      video.load();
    }
  }, []);

  const getConfig = useCallback(async (signal: AbortSignal): Promise<SubscriptionConfig> => {
    if (loadedConfigRef.current) return loadedConfigRef.current;
    loadedConfigRef.current = await request<SubscriptionConfig>('/api/config', { signal });
    return loadedConfigRef.current;
  }, []);

  const scheduleControlsHide = useCallback(() => {
    clearTimeout(controlsTimerRef.current);
    const video = videoRef.current;
    if (!video || video.paused || video.ended || subtitleMenuOpenRef.current) return;
    controlsTimerRef.current = setTimeout(() => {
      const controls = controlsRef.current;
      const usingControls =
        previewingSeekRef.current ||
        subtitleMenuOpenRef.current ||
        Boolean(controls?.matches(':active')) ||
        Boolean(controls?.querySelector(':focus-visible'));
      if (
        !usingControls &&
        !video.paused &&
        !video.ended &&
        !video.seeking &&
        video.readyState >= video.HAVE_FUTURE_DATA
      ) {
        setControlsHidden(true);
      }
    }, 3000);
  }, []);

  const showControls = useCallback(() => {
    setControlsHidden(false);
    scheduleControlsHide();
  }, [scheduleControlsHide]);

  // Forward declarations via refs for mutual recursion
  const openPlayerRef = useRef<(preserve?: boolean) => Promise<void>>(async () => {});
  const renderPlayerRef = useRef<(remaining?: AlternativeTarget[], previousFailures?: FailureRecord[]) => void>(
    () => {},
  );

  const chooseEpisode = useCallback(
    (nextLineIndex: number, nextEpisodeIndex: number, position = 0) => {
      const cv = currentVideoRef.current;
      if (!cv) return;
      saveProgress(true);
      restoreTimeRef.current = position;
      retryCountRef.current = 0;
      providerQualityRef.current = 'auto';
      cv.lineIndex = nextLineIndex;
      cv.episodeIndex = nextEpisodeIndex;
      setLineIndex(nextLineIndex);
      setEpisodeIndex(nextEpisodeIndex);
      setEpisodeGroup(Math.floor(nextEpisodeIndex / 50));
      renderPlayerRef.current();
    },
    [saveProgress],
  );

  const findBaiduAlternative = useCallback(async (episode: EpisodeItem, signal: AbortSignal) => {
    const cv = currentVideoRef.current;
    if (!cv) return null;
    const { source, config, detail } = cv;
    const label = episodeLabel(episode.name);
    const normTitle = normalizedTitle(detail.title);
    if (!normTitle || !label) return null;
    const sources = config.sites.filter(item => item.baiduLogin && item.id !== source.id && item.searchable);
    const results = await Promise.all(
      sources.map(async item => {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(14000)]);
        const query = { config: config.id, source: item.id };
        try {
          const catalog = await sourceRequest<VodCatalogResponse>(
            'catalog',
            { ...query, search: detail.title },
            { signal: deadline },
          );
          const match = catalog.items.find(entry => normalizedTitle(entry.title) === normTitle);
          if (!match) return null;
          const other = await sourceRequest<MediaDetail>('detail', { ...query, id: match.id }, { signal: deadline });
          for (const line of other.lines.filter(l => l.name.startsWith('百度网盘'))) {
            const matches = line.episodes.filter(entry => episodeLabel(entry.name) === label);
            if (matches.length === 1) return { item, id: match.id, line: line.name, episode: matches[0].name };
          }
        } catch {
          // Ignore individual source search errors.
        }
        return null;
      }),
    );
    return results.find(Boolean) ?? null;
  }, []);

  const offerFasterLine = useCallback(
    (line: PlayLine, episode: EpisodeItem, alternatives: AlternativeTarget[], signal: AbortSignal) => {
      if (signal.aborted) return;
      const cv = currentVideoRef.current;
      if (!cv) return;
      setBufferHelp(prev => {
        if (prev) return prev;
        const alt =
          alternatives.find(option => cv.lines[option.lineIndex]?.name.startsWith('百度网盘')) ?? alternatives[0];
        if (alt) {
          return {
            alternative: {
              name: cv.lines[alt.lineIndex].name,
              lineIndex: alt.lineIndex,
              episodeIndex: alt.episodeIndex,
            },
            canSearchBaidu: false,
            searchingBaidu: false,
            baiduNotFound: false,
          };
        }
        return {
          canSearchBaidu: !line.name.startsWith('百度网盘'),
          searchingBaidu: false,
          baiduNotFound: false,
          episode,
        };
      });
    },
    [],
  );

  const startPlayback = useCallback(
    async (
      line: PlayLine,
      episode: EpisodeItem,
      alternatives: AlternativeTarget[],
      previousFailures: FailureRecord[],
      { useNative = false } = {},
    ) => {
      const video = videoRef.current;
      const cv = currentVideoRef.current;
      if (!video || !cv) return;

      stopPlayback();
      activeEpisodeRef.current = episode;
      lastSavedRef.current = 0;
      const resume = restoreTimeRef.current;
      restoreTimeRef.current = 0;
      const version = playbackVersionRef.current;
      const requestedAt = performance.now();
      const controller = new AbortController();
      playAbortRef.current = controller;

      const vodSource = cv.source as VodSource;
      const quarkEpisode = Boolean(vodSource.quarkLogin && episode.id && !episode.id.startsWith('baidu:'));
      const canTranscode = !document.querySelector('meta[name="tvbox-direct-play"]');
      const preferOriginal = canTranscode && quarkEpisode && mobileDevice;

      let started = false;
      let failed = false;
      let nativePlayback = false;
      let checkingNativeError = false;
      let stage = episode.id ? '分集解析' : '媒体加载';
      let isHls: boolean | undefined;

      setFeedback({
        text: previousFailures.length ? `正在换线，连接「${line.name}」…` : `正在连接「${line.name}」…`,
        error: false,
      });

      const fail = (text: string, { action, canSwitch = !started }: { action?: string; canSwitch?: boolean } = {}) => {
        if (failed || version !== playbackVersionRef.current) return;
        failed = true;
        clearTimeout(playbackTimerRef.current);
        const failures = [...previousFailures, { text: `「${line.name}」${stage}：${text}`, action }];
        if (canSwitch && alternatives.length) {
          const [next, ...remaining] = alternatives;
          cv.lineIndex = next.lineIndex;
          cv.episodeIndex = next.episodeIndex;
          setLineIndex(next.lineIndex);
          setEpisodeIndex(next.episodeIndex);
          providerQualityRef.current = 'auto';
          restoreTimeRef.current = resume;
          setEpisodeGroup(Math.floor(next.episodeIndex / 50));
          renderPlayerRef.current(remaining, failures);
          return;
        }
        stopPlayback();
        const loginLinks: Array<{ provider: 'quark' | 'baidu'; label: string }> = [];
        for (const [provider, label] of [['quark', '夸克'] as const, ['baidu', '百度网盘'] as const]) {
          if (failures.some(f => f.action === `${provider}-login`)) {
            loginLinks.push({ provider, label });
          }
        }
        setFeedback({
          text: failures.length === 1 ? failures[0].text : '以下线路播放失败',
          error: true,
          failures: failures.length > 1 ? failures : undefined,
          loginLinks,
          showRetry: true,
        });
      };

      function startPlaybackTimer() {
        clearTimeout(playbackTimerRef.current);
        playbackTimerRef.current = setTimeout(() => {
          fail(`${stage}超时，请重试或切换线路。`);
        }, 50_000);
      }

      startPlaybackTimer();

      let media: EpisodeItem = episode;

      function retryNative() {
        const canFallbackHls = Boolean(isHls && !useNative && video!.canPlayType('application/vnd.apple.mpegurl'));
        if (!canFallbackHls || started || failed || version !== playbackVersionRef.current) {
          return false;
        }
        restoreTimeRef.current = video!.currentTime || resume;
        void startPlayback(line, episode, alternatives, previousFailures, { useNative: true });
        return true;
      }

      function recover(status: number) {
        if (
          ![403, 404, 410, 412].includes(status) ||
          (live && !started) ||
          retryCountRef.current ||
          version !== playbackVersionRef.current
        ) {
          return false;
        }
        retryCountRef.current++;
        saveProgress(true);
        void openPlayerRef.current(true);
        return true;
      }

      try {
        if (episode.id) {
          const query: Record<string, string | undefined> = {
            ...cv.selection,
            episode: episode.id,
            quality: providerQualityRef.current,
          };
          if (preferOriginal) query.mobile = 'original';
          media = await sourceRequest<EpisodeItem>('play', query, { signal: controller.signal });
        }
        stage = '媒体加载';
        isHls = media.hls;
        if (isHls == null && media.url) {
          const response = await fetch(media.url, { method: 'HEAD', signal: controller.signal });
          if (!response.ok) {
            if (recover(response.status)) return;
            throw new Error(mediaHttpError(response.status));
          }
          isHls = /mpegurl/i.test(response.headers.get('Content-Type') ?? '');
        }
      } catch (error) {
        const apiError = error as ApiError;
        fail(error instanceof TypeError ? '无法连接媒体转发服务。' : apiError.message, { action: apiError.action });
        return;
      }

      if (version !== playbackVersionRef.current || !media.url) return;
      setCloudSubtitles(media.externalSubtitles ?? []);

      const mediaFailed = async () => {
        const code = video.error?.code;
        if (nativePlayback && (code === 2 || code === 4)) {
          if (checkingNativeError) return;
          checkingNativeError = true;
          try {
            const response = await fetch(media.url!, { method: 'HEAD', signal: controller.signal });
            if (!response.ok) {
              if (!recover(response.status)) fail(mediaHttpError(response.status));
              return;
            }
          } catch {
            fail('无法连接媒体转发服务。');
            return;
          }
        }
        if (version !== playbackVersionRef.current) return;
        if (code === 3 || code === 4) {
          stage = '浏览器解码';
          fail('浏览器无法播放该媒体格式或编码。');
        } else {
          fail('视频数据加载失败，请重试或切换线路。');
        }
      };

      const play = () => {
        if (version !== playbackVersionRef.current) return;
        video.play().catch(error => {
          if (version !== playbackVersionRef.current) return;
          if (error.name === 'NotAllowedError') {
            clearTimeout(playbackTimerRef.current);
            setFeedback({ text: '点击播放器上的播放按钮开始。', error: false });
            video.addEventListener(
              'play',
              () => {
                if (!started && version === playbackVersionRef.current) startPlaybackTimer();
              },
              { once: true, signal: controller.signal },
            );
          } else if (error.name !== 'AbortError') {
            void mediaFailed();
          }
        });
      };

      const metrics: Record<string, unknown> = {
        startedAt: requestedAt,
        firstFrameMs: null,
        stalls: 0,
        stalledMs: 0,
        bufferSeconds: 0,
        seeks: 0,
        lastSeekMs: null,
        lastSeekReadyMs: null,
        seekTarget: null,
      };
      let waitingAt: number | null = null;
      let seekingAt: number | null = null;
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      window.tvboxPlayback = metrics;

      const endWait = () => {
        clearTimeout(stallTimer);
        if (waitingAt !== null)
          metrics.stalledMs = (metrics.stalledMs as number) + Math.round(performance.now() - waitingAt);
        waitingAt = null;
      };
      controller.signal.addEventListener('abort', endWait, { once: true });

      video.addEventListener(
        'waiting',
        () => {
          if (video.paused || video.seeking || waitingAt !== null) return;
          if (!started) return;
          metrics.stalls = (metrics.stalls as number) + 1;
          waitingAt = performance.now();
          setFeedback({ text: '正在缓冲…', error: false });
          if (!live) {
            stallTimer = setTimeout(() => offerFasterLine(line, episode, alternatives, controller.signal), 4500);
          }
        },
        { signal: controller.signal },
      );

      for (const evt of ['pause', 'seeking', 'ended'] as const) {
        video.addEventListener(evt, endWait, { signal: controller.signal });
      }
      video.addEventListener(
        'seeking',
        () => {
          metrics.seeks = (metrics.seeks as number) + 1;
          metrics.seekTarget = Math.round(video.currentTime * 10) / 10;
          metrics.lastSeekMs = null;
          metrics.lastSeekReadyMs = null;
          seekingAt = performance.now();
        },
        { signal: controller.signal },
      );
      video.addEventListener(
        'seeked',
        () => {
          if (seekingAt !== null) metrics.lastSeekReadyMs = Math.round(performance.now() - seekingAt);
          if (video.paused) seekingAt = null;
        },
        { signal: controller.signal },
      );
      video.addEventListener(
        'timeupdate',
        () => {
          let buffered = 0;
          for (let i = 0; i < video.buffered.length; i++) {
            if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) {
              buffered = video.buffered.end(i) - video.currentTime;
            }
          }
          metrics.bufferSeconds = Math.round(buffered * 10) / 10;
          metrics.droppedFrames = video.getVideoPlaybackQuality?.().droppedVideoFrames;
          metrics.videoSeconds = video.currentTime;
        },
        { signal: controller.signal },
      );

      if (resume > 1 && !media.compatible) {
        video.addEventListener(
          'loadedmetadata',
          () => {
            if (Number.isFinite(video.duration) && resume < video.duration - 2) video.currentTime = resume;
          },
          { once: true, signal: controller.signal },
        );
      }

      const providerOptions: QualityOption[] =
        media.qualities ??
        (providerQualityRef.current === 'original'
          ? [
              { id: 'auto', name: '流畅预览优先' },
              { id: 'original', name: '原文件' },
            ]
          : []);
      if (providerOptions.length > 1) {
        setQualityMode('provider');
        setQualityOptions(providerOptions);
        setQualityValue(providerQualityRef.current);
      }

      video.onerror = () => void mediaFailed();
      video.onplaying = () => {
        if (seekingAt !== null) metrics.lastSeekMs = Math.round(performance.now() - seekingAt);
        seekingAt = null;
        started = true;
        metrics.firstFrameMs ??= Math.round(performance.now() - requestedAt);
        endWait();
        clearTimeout(playbackTimerRef.current);
        setFeedback({ text: '', error: false });
      };

      const nativeHls = Boolean(
        isHls && video.canPlayType('application/vnd.apple.mpegurl') && (useNative || !Hls.isSupported()),
      );

      if (media.compatible) {
        stage = '原画封装';
        if (preferOriginal) setFeedback({ text: '正在缓冲原画（保留原视频编码）…', error: false });
        syncSubtitles();
        playCompatibleMedia(
          video,
          { url: media.url, compatible: media.compatible },
          controller.signal,
          play,
          msg => fail(msg),
          resume,
        ).catch(error => {
          if (!controller.signal.aborted && !retryNative()) {
            fail(error instanceof Error ? error.message : String(error));
          }
        });
      } else if (!isHls || nativeHls) {
        nativePlayback = true;
        syncSubtitles();
        video.src = media.url;
        play();
      } else if (Hls.isSupported()) {
        const instance = new Hls(
          live
            ? alternatives.length
              ? {
                  manifestLoadPolicy: {
                    default: {
                      maxTimeToFirstByteMs: 8000,
                      maxLoadTimeMs: 10000,
                      timeoutRetry: null,
                      errorRetry: null,
                    },
                  },
                }
              : {}
            : {
                maxBufferLength: 45,
                maxMaxBufferLength: 60,
                maxBufferSize: 96 * 1024 ** 2,
                backBufferLength: 30,
                startLevel: -1,
              },
        );
        hlsRef.current = instance;
        syncSubtitles();

        for (const evt of [Hls.Events.SUBTITLE_TRACKS_UPDATED, Hls.Events.SUBTITLE_TRACK_SWITCH] as const) {
          instance.on(evt, () => {
            queueMicrotask(() => {
              if (!controller.signal.aborted) syncSubtitles();
            });
          });
        }

        instance.on(Hls.Events.MANIFEST_PARSED, () => {
          syncSubtitles();
          if (!providerOptions.length && instance.levels.length >= 2) {
            const opts: QualityOption[] = [
              { id: '-1', name: '自动' },
              ...instance.levels.map((level, index) => ({
                id: String(index),
                name: level.height ? `${level.height}p` : `${Math.round(level.bitrate / 1000)} kbps`,
              })),
            ];
            const savedQuality = readPreference<string>('tvbox-hls-quality', '');
            const matched = opts.find(o => o.name === savedQuality)?.id ?? '-1';
            instance.nextLevel = Number(matched);
            setQualityMode('hls');
            setQualityOptions(opts);
            setQualityValue(matched);
          }
          play();
        });

        instance.on(Hls.Events.FRAG_LOADED, (_, data) => {
          const stats =
            (data as { stats?: { loading?: { end: number; first: number }; loaded: number } }).stats ??
            data.frag?.stats;
          const elapsed = stats?.loading ? stats.loading.end - stats.loading.first : 0;
          if (elapsed > 0 && stats) metrics.segmentMbps = Math.round((stats.loaded * 8) / elapsed / 100) / 10;
        });

        instance.on(Hls.Events.ERROR, (_, info) => {
          const unsupportedVideo =
            info.details === Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR &&
            ['video', 'audiovideo'].includes(info.sourceBufferName ?? '');
          if (!info.fatal && !unsupportedVideo) return;
          queueMicrotask(() => {
            if (unsupportedVideo) {
              if (retryNative()) return;
              stage = '浏览器解码';
              fail('浏览器无法解码这条线路的视频。', { canSwitch: video.videoWidth === 0 });
              return;
            }
            if (/^(manifest|level|audioTrack|subtitleTrack)/.test(info.details)) stage = '播放清单';
            else if (info.details.startsWith('frag')) stage = '视频分片';
            else if (info.details.startsWith('key')) stage = '解密密钥';
            else if (info.details.startsWith('buffer')) stage = '浏览器解码';
            const status = info.response?.code;
            if (status && status >= 400) {
              if (!recover(status)) fail(mediaHttpError(status));
            } else if (/timeout/i.test(info.details)) fail('等待片源响应超时。');
            else if (/ParsingError/.test(info.details)) fail('片源返回的数据格式无法解析。');
            else if (stage === '浏览器解码') {
              if (!retryNative()) fail('浏览器无法处理这条线路的音视频数据。');
            } else void mediaFailed();
          });
        });

        instance.loadSource(media.url);
        instance.attachMedia(video);
      } else {
        fail('当前浏览器缺少 HLS 播放支持，请使用支持 HLS 的浏览器。');
      }
    },
    [live, mobileDevice, offerFasterLine, saveProgress, stopPlayback, syncSubtitles],
  );

  const renderPlayer = useCallback(
    (remaining?: AlternativeTarget[], previousFailures: FailureRecord[] = []) => {
      const cv = currentVideoRef.current;
      if (!cv) return;
      const line = cv.lines[cv.lineIndex];
      const episode = line?.episodes[cv.episodeIndex];
      setLines(cv.lines);
      setLineIndex(cv.lineIndex);
      setEpisodeIndex(cv.episodeIndex);
      if (!episode) {
        stopPlayback();
        setFeedback({ text: '当前没有可播放的分集。', error: true });
        return;
      }
      setSubtitleParts(
        [cv.source.name, cv.detail.subtitle, episode.name, formatSize(episode.size)].filter(Boolean) as string[],
      );
      const label = episodeLabel(episode.name);
      const alternatives =
        remaining ??
        cv.lines.flatMap((item, index) => {
          if (!label || index === cv.lineIndex) return [];
          const matches = item.episodes.flatMap((entry, i) => (episodeLabel(entry.name) === label ? [i] : []));
          return matches.length === 1 ? [{ lineIndex: index, episodeIndex: matches[0] }] : [];
        });
      void startPlayback(line, episode, alternatives, previousFailures);
    },
    [startPlayback, stopPlayback],
  );

  renderPlayerRef.current = renderPlayer;

  const openPlayer = useCallback(
    async (preserve = false) => {
      const video = videoRef.current;
      const old = currentVideoRef.current;
      const previous = readPreference<SavedProgress>(progressKey, {});
      const oldEpisode = old?.lines[old.lineIndex]?.episodes[old.episodeIndex];
      const time = preserve
        ? video?.currentTime ||
          (previous.episode === oldEpisode?.name && previous.line === old?.lines[old.lineIndex]?.name
            ? previous.time
            : 0) ||
          0
        : 0;

      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const { signal } = controller;
      stopPlayback();
      setFeedback({ text: '正在读取播放信息…', error: false });

      try {
        if (!mediaId || !sourceParam) throw new Error('请先从片库选择影片或频道。');
        const config = await getConfig(signal);
        const sources = live ? config.lives : config.sites;
        const source = sources.find(item => (sourceKeyParam ? item.key === sourceKeyParam : item.id === sourceParam));
        if (!source) throw new Error('找不到此片源。');

        const selection = { source: source.id, config: config.id };
        let detail: MediaDetail;
        try {
          detail = await sourceRequest<MediaDetail>(
            live ? 'live' : 'detail',
            { ...selection, id: mediaId },
            { signal },
          );
        } catch (error) {
          const apiErr = error as ApiError;
          if (apiErr.status !== 404 || apiErr.message !== '订阅已过期，请重新加载。') throw error;
          loadedConfigRef.current = null;
          const fresh = await getConfig(signal);
          const latest = (live ? fresh.lives : fresh.sites).find(item =>
            sourceKeyParam ? item.key === sourceKeyParam : item.id === source.id,
          );
          if (!latest) throw error;
          selection.source = latest.id;
          selection.config = fresh.id;
          detail = await sourceRequest<MediaDetail>(
            live ? 'live' : 'detail',
            { ...selection, id: mediaId },
            { signal },
          );
        }

        if (signal.aborted) return;
        const resolvedTitle = detail.title || source.name;
        setTitle(resolvedTitle);
        document.title = `${resolvedTitle} · 放映室`;
        setDescription(detail.description ?? '');
        setSubtitleParts([source.name]);

        const urlParams = new URLSearchParams(location.search);
        const requested =
          !old && urlParams.has('line') && urlParams.has('episode')
            ? {
                line: urlParams.get('line') ?? undefined,
                episode: urlParams.get('episode') ?? undefined,
                time: Math.max(0, Number(urlParams.get('time')) || 0),
              }
            : null;
        const saved: SavedProgress = live
          ? {}
          : preserve && old?.lines[old.lineIndex]?.episodes[old.episodeIndex]
            ? {
                line: old.lines[old.lineIndex].name,
                episode: old.lines[old.lineIndex].episodes[old.episodeIndex].name,
                time,
              }
            : (requested ?? readPreference<SavedProgress>(progressKey, {}));

        const playableLines = detail.lines.filter(l => l.episodes.length);
        let nextLineIndex = Math.max(
          0,
          playableLines.findIndex(l => l.name === saved.line),
        );
        let matched = playableLines[nextLineIndex]?.episodes.findIndex(ep => ep.name === saved.episode) ?? -1;
        if (matched < 0 && saved.episode) {
          for (let i = 0; i < playableLines.length; i++) {
            const idx = playableLines[i].episodes.findIndex(ep => ep.name === saved.episode);
            if (idx >= 0) {
              nextLineIndex = i;
              matched = idx;
              break;
            }
          }
        }
        const nextEpisodeIndex = Math.max(0, matched);
        restoreTimeRef.current = matched >= 0 ? (saved.time ?? 0) : 0;
        setEpisodeGroup(Math.floor(nextEpisodeIndex / 50));

        currentVideoRef.current = {
          selection,
          lines: playableLines,
          lineIndex: nextLineIndex,
          episodeIndex: nextEpisodeIndex,
          source,
          detail,
          config: loadedConfigRef.current!,
        };

        if (requested) {
          for (const key of ['line', 'episode', 'time']) urlParams.delete(key);
          history.replaceState(history.state, '', '/watch?' + urlParams);
        }

        if (!playableLines.length && detail.action === 'baidu-login') {
          setLines([]);
          setFeedback({
            text: '当前影片需要登录百度网盘后读取线路。',
            error: true,
            loginLinks: [{ provider: 'baidu', label: '百度网盘' }],
            showRefreshAfterBaidu: true,
          });
          return;
        }
        renderPlayer();
      } catch (error) {
        if (signal.aborted) return;
        setFeedback({
          text: error instanceof Error ? error.message : String(error),
          error: true,
          showRetry: true,
        });
      }
    },
    [getConfig, live, mediaId, progressKey, renderPlayer, sourceKeyParam, sourceParam, stopPlayback],
  );

  openPlayerRef.current = openPlayer;

  // Video & browser event wiring
  useEffect(() => {
    const video = videoRef.current;
    const screen = screenRef.current;
    if (!video || !screen) return;

    setPipSupported(Boolean(document.pictureInPictureEnabled && video.requestPictureInPicture));

    const syncCaptionLayout = () => {
      const visible = [...video.textTracks].some(
        track => track.mode === 'showing' && ['subtitles', 'captions'].includes(track.kind),
      );
      setCaptionsVisible(visible);
    };
    const onTrackListChange = () => syncSubtitlesRef.current();
    for (const evt of ['addtrack', 'removetrack', 'change'] as const) {
      video.textTracks.addEventListener(evt, syncCaptionLayout);
    }
    for (const evt of ['addtrack', 'removetrack'] as const) {
      video.textTracks.addEventListener(evt, onTrackListChange);
    }
    syncCaptionLayout();

    const syncPlayback = () => {
      const isPlaying = !video.paused && !video.ended;
      setPlaying(isPlaying);
      setPlayDisabled(
        Boolean(video.error) ||
          video.networkState === video.NETWORK_EMPTY ||
          video.networkState === video.NETWORK_NO_SOURCE,
      );
      setPipDisabled(video.readyState < video.HAVE_METADATA);
      showControls();
    };

    const syncPosition = () => {
      if (previewingSeekRef.current) return;
      const { duration, seekable } = video;
      const hasDuration = Number.isFinite(duration);
      const hasWindow = (live || !hasDuration) && seekable.length > 0;
      const start = hasWindow ? seekable.start(0) : 0;
      const end = hasWindow ? seekable.end(seekable.length - 1) : hasDuration ? duration : 0;
      setRangeMin(start);
      setRangeMax(end);
      setCanSeek(end > start && video.readyState >= video.HAVE_METADATA);
      setCurrentTime(video.currentTime);
      let bufEnd = 0;
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) {
          bufEnd = video.buffered.end(i);
          break;
        }
      }
      setBufferedEnd(bufEnd);
    };

    const onEmptied = () => {
      previewingSeekRef.current = false;
      syncPosition();
      showControls();
    };

    const syncVolume = () => {
      setMuted(video.muted);
      setVolume(video.muted ? 0 : Math.round(video.volume * 100));
    };

    const onRateChange = () => setPlaybackRate(String(video.playbackRate));
    const onPlayResumeAudio = () => {
      audioBoostRef.current?.context.resume().catch(() => {});
    };
    const onEnded = () => {
      const cv = currentVideoRef.current;
      if (video.ended && autoplayNextRef.current && cv) {
        const entries = cv.lines[cv.lineIndex]?.episodes ?? [];
        if (cv.episodeIndex + 1 < entries.length) {
          chooseEpisode(cv.lineIndex, cv.episodeIndex + 1);
        }
      }
    };
    const onTimeUpdateSave = () => {
      saveProgress();
      if (subtitleStyleRef.current.offset !== 0) {
        applyCueOffset(video.textTracks, cueOriginalTimesRef.current, subtitleStyleRef.current.offset);
      }
    };
    const onPauseSave = () => saveProgress(true);
    const onEnterPip = () => setPipActive(true);
    const onLeavePip = () => setPipActive(false);

    const onFullscreenChange = () => {
      setSystemFullscreen(document.fullscreenElement === screen);
      showControls();
    };
    const onPageHide = () => {
      saveProgress(true);
      detailAbortRef.current?.abort();
      stopPlayback();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void openPlayerRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (event.key === 'Escape') {
        if (subtitleMenuOpenRef.current) {
          setSubtitleMenuOpen(false);
          scheduleControlsHide();
          return;
        }
        if (!document.fullscreenElement) {
          setWebFullscreen(false);
          return;
        }
      }
      if (event.code === 'Space' || event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (video.paused || video.ended) video.play().catch(() => {});
        else video.pause();
      } else if (event.key === 'ArrowLeft' && !live) {
        event.preventDefault();
        if (video.readyState >= video.HAVE_METADATA) {
          video.currentTime = Math.max(0, video.currentTime - 15);
          showControls();
        }
      } else if (event.key === 'ArrowRight' && !live) {
        event.preventDefault();
        if (video.readyState >= video.HAVE_METADATA && Number.isFinite(video.duration)) {
          video.currentTime = Math.min(video.duration, video.currentTime + 30);
          showControls();
        }
      } else if (event.key.toLowerCase() === 'm') {
        video.muted = !video.muted;
        showControls();
      } else if (event.key.toLowerCase() === 'f') {
        event.preventDefault();
        if (document.fullscreenElement === screen) void document.exitFullscreen().catch(() => {});
        else void screen.requestFullscreen?.().catch(() => {});
      }
    };

    const playbackEvents = [
      'loadstart',
      'loadedmetadata',
      'emptied',
      'play',
      'playing',
      'pause',
      'ended',
      'error',
      'waiting',
      'seeking',
      'seeked',
    ] as const;
    for (const evt of playbackEvents) video.addEventListener(evt, syncPlayback);

    const posEvents = ['durationchange', 'loadedmetadata', 'progress', 'timeupdate', 'seeked'] as const;
    for (const evt of posEvents) video.addEventListener(evt, syncPosition);

    video.addEventListener('emptied', onEmptied);
    video.addEventListener('volumechange', syncVolume);
    video.addEventListener('ratechange', onRateChange);
    video.addEventListener('play', onPlayResumeAudio);
    video.addEventListener('ended', onEnded);
    video.addEventListener('timeupdate', onTimeUpdateSave);
    video.addEventListener('pause', onPauseSave);
    video.addEventListener('seeked', onPauseSave);
    video.addEventListener('enterpictureinpicture', onEnterPip);
    video.addEventListener('leavepictureinpicture', onLeavePip);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);

    syncPlayback();
    syncPosition();
    syncVolume();
    void openPlayerRef.current();

    return () => {
      clearTimeout(controlsTimerRef.current);
      for (const evt of ['addtrack', 'removetrack', 'change'] as const) {
        video.textTracks.removeEventListener(evt, syncCaptionLayout);
      }
      for (const evt of ['addtrack', 'removetrack'] as const) {
        video.textTracks.removeEventListener(evt, onTrackListChange);
      }
      for (const evt of playbackEvents) video.removeEventListener(evt, syncPlayback);
      for (const evt of posEvents) video.removeEventListener(evt, syncPosition);
      video.removeEventListener('emptied', onEmptied);
      video.removeEventListener('volumechange', syncVolume);
      video.removeEventListener('ratechange', onRateChange);
      video.removeEventListener('play', onPlayResumeAudio);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('timeupdate', onTimeUpdateSave);
      video.removeEventListener('pause', onPauseSave);
      video.removeEventListener('seeked', onPauseSave);
      video.removeEventListener('enterpictureinpicture', onEnterPip);
      video.removeEventListener('leavepictureinpicture', onLeavePip);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      onPageHide();
    };
  }, [chooseEpisode, live, saveProgress, scheduleControlsHide, showControls, stopPlayback]);

  useEffect(() => {
    if (!subtitleMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (subtitlePopoverRef.current?.contains(target) || subtitleButtonRef.current?.contains(target)) return;
      if (videoRef.current?.contains(target)) dismissedSubtitleMenuRef.current = true;
      setSubtitleMenuOpen(false);
      scheduleControlsHide();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [scheduleControlsHide, subtitleMenuOpen]);

  // Control handlers
  function togglePlayback() {
    const video = videoRef.current;
    if (!video || playDisabled) return;
    if (video.paused || video.ended) video.play().catch(() => {});
    else video.pause();
  }

  function handleVideoClick() {
    if (dismissedSubtitleMenuRef.current) {
      dismissedSubtitleMenuRef.current = false;
      showControls();
      return;
    }
    if (controlsHidden) showControls();
    else togglePlayback();
  }

  function seekBy(delta: number) {
    const video = videoRef.current;
    if (!video || live || rangeMax <= rangeMin || video.readyState < video.HAVE_METADATA) return;
    video.currentTime = Math.min(rangeMax, Math.max(rangeMin, video.currentTime + delta));
    showControls();
  }

  function handleSeekInput(val: number) {
    previewingSeekRef.current = true;
    setCurrentTime(val);
  }

  function handleSeekCommit(val: number) {
    const video = videoRef.current;
    if (previewingSeekRef.current && video && canSeek && video.readyState >= video.HAVE_METADATA) {
      video.currentTime = val;
    }
    previewingSeekRef.current = false;
    showControls();
  }

  function handleVolumeChange(val: number) {
    const video = videoRef.current;
    if (!video) return;
    video.volume = val / 100;
    video.muted = false;
  }

  function handleRateChange(val: string) {
    const video = videoRef.current;
    if (!video) return;
    setPlaybackRate(val);
    try {
      video.playbackRate = Number(val);
      video.defaultPlaybackRate = video.playbackRate;
    } catch {
      setPlaybackRate(String(video.playbackRate));
    }
  }

  function handleBoostChange(val: string) {
    const video = videoRef.current;
    if (!video) return;
    setVolumeBoost(val);
    const level = Number(val) || 1;
    if (level === 1 && !audioBoostRef.current) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioBoostRef.current) {
      // Lazy-attach Web Audio so normal 1x playback never touches AudioContext autoplay rules.
      const context = new AudioCtx();
      const gain = context.createGain();
      const limiter = context.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.ratio.value = 12;
      context.createMediaElementSource(video).connect(gain);
      gain.connect(limiter);
      limiter.connect(context.destination);
      audioBoostRef.current = { context, gain };
    }
    audioBoostRef.current.gain.gain.value = level;
    audioBoostRef.current.context.resume().catch(() => {});
  }

  function handleQualityChange(val: string) {
    setQualityValue(val);
    if (qualityMode === 'provider') {
      providerQualityRef.current = val;
      restoreTimeRef.current = videoRef.current?.currentTime ?? 0;
      saveProgress(true);
      renderPlayer();
    } else if (qualityMode === 'hls' && hlsRef.current) {
      hlsRef.current.nextLevel = Number(val);
      const selectedOpt = qualityOptions.find(o => o.id === val);
      writePreference('tvbox-hls-quality', selectedOpt?.name ?? '');
    }
  }

  function selectSubtitleTrack(id: string) {
    setSubtitleError(null);
    if (id === 'off') {
      ownTrackSelectedRef.current = false;
      subtitlePrefRef.current = '';
      writePreference('tvbox-subtitle', '');
    } else {
      const option = subtitleOptions.find(opt => opt.id === id);
      const video = videoRef.current;
      const hls = hlsRef.current;
      const isOwnLocalTrack = Boolean(
        video &&
        option?.kind === 'native' &&
        ownTrackRef.current &&
        [...video.textTracks].filter(track => visibleSubtitleTrack(track, hls))[option.index] ===
          ownTrackRef.current.track,
      );
      ownTrackSelectedRef.current = isOwnLocalTrack;
      if (option && !isOwnLocalTrack) {
        subtitlePrefRef.current = option.key;
        writePreference('tvbox-subtitle', option.key);
      }
    }
    setSelectedSubtitle(id);
    applySubtitleSelection(id);
  }

  async function selectCloudSubtitle(item: ExternalSubtitleItem) {
    setSubtitleError(null);
    const cached = cloudSubtitleCacheRef.current.get(item.id);
    if (cached) {
      try {
        addExternalSubtitle(cached.name, cached.text, item.id);
      } catch (error) {
        setSubtitleError(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const signal = playAbortRef.current?.signal;
    const turn = ++cloudSubtitleSerialRef.current;
    setLoadingCloudSubtitleId(item.id);
    try {
      const result = await sourceRequest<{ name: string; text: string }>('baidu/subtitle', { id: item.id }, { signal });
      if (signal?.aborted || turn !== cloudSubtitleSerialRef.current) return;
      cloudSubtitleCacheRef.current.set(item.id, result);
      addExternalSubtitle(result.name, result.text, item.id);
    } catch (error) {
      if (signal?.aborted || turn !== cloudSubtitleSerialRef.current) return;
      setSubtitleError(error instanceof Error ? error.message : String(error));
    } finally {
      if (turn === cloudSubtitleSerialRef.current) setLoadingCloudSubtitleId(null);
    }
  }

  async function handleLocalSubtitleFile(event: React.ChangeEvent<HTMLInputElement>) {
    const input = event.target.files?.[0];
    event.target.value = '';
    if (!input) return;
    const signal = playAbortRef.current?.signal;
    const turn = ++subtitleFileRevisionRef.current;
    try {
      if (input.size > 4 * 1024 * 1024) throw new Error('字幕文件超过 4 MB。');
      const text = await input.text();
      if (signal?.aborted || turn !== subtitleFileRevisionRef.current) return;
      addExternalSubtitle(input.name, text);
    } catch (error) {
      if (!signal?.aborted) setSubtitleError(error instanceof Error ? error.message : String(error));
    }
  }

  function handleSubtitleSizeChange(size: SubtitleSize) {
    setSubtitleSize(size);
    const style: SubtitleStylePreference = { offset: subtitleOffset, size };
    subtitleStyleRef.current = style;
    writePreference('tvbox-subtitle-style', style);
  }

  function handleSubtitleOffsetChange(nextOffset: number) {
    const clamped = clampSubtitleOffset(nextOffset);
    setSubtitleOffset(clamped);
    const style: SubtitleStylePreference = { offset: clamped, size: subtitleSize };
    subtitleStyleRef.current = style;
    writePreference('tvbox-subtitle-style', style);
    const video = videoRef.current;
    if (video) applyCueOffset(video.textTracks, cueOriginalTimesRef.current, clamped);
  }

  async function togglePip() {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch {
      // Browser can decline PiP.
    }
  }

  async function toggleWebFullscreen() {
    const screen = screenRef.current;
    if (document.fullscreenElement === screen) {
      try {
        await document.exitFullscreen();
      } catch {
        return;
      }
      setWebFullscreen(true);
    } else {
      setWebFullscreen(prev => !prev);
    }
    showControls();
  }

  async function toggleSystemFullscreen() {
    const screen = screenRef.current;
    const video = videoRef.current;
    if (!screen || !video) return;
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
    } catch {
      // Fallback for Safari.
    }
    if (video.webkitSupportsFullscreen && video.webkitEnterFullscreen) {
      try {
        video.webkitEnterFullscreen();
        return;
      } catch {
        // Use webpage fullscreen.
      }
    }
    setWebFullscreen(true);
  }

  async function handleSearchBaiduAlternative() {
    if (!bufferHelp?.episode || !playAbortRef.current) return;
    setBufferHelp(prev => (prev ? { ...prev, searchingBaidu: true } : prev));
    const alt = await findBaiduAlternative(bufferHelp.episode, playAbortRef.current.signal);
    if (playAbortRef.current.signal.aborted) return;
    if (!alt) {
      setBufferHelp(prev => (prev ? { ...prev, searchingBaidu: false, baiduNotFound: true } : prev));
      return;
    }
    const query = new URLSearchParams({
      id: alt.id,
      source: alt.item.id,
      line: alt.line,
      episode: alt.episode,
      time: String(Math.floor(videoRef.current?.currentTime ?? 0)),
    });
    if (alt.item.key) query.set('sourceKey', alt.item.key);
    location.assign('/watch?' + query);
  }

  const currentLine = lines[lineIndex];
  const entries = currentLine?.episodes ?? [];
  const groupCount = Math.ceil(entries.length / 50);
  const groupStart = episodeGroup * 50;
  const visibleEpisodes = entries.slice(groupStart, groupStart + 50);
  const hasPrevEpisode = episodeIndex > 0;
  const hasNextEpisode = episodeIndex + 1 < entries.length;

  const progressPct =
    rangeMax > rangeMin ? Math.min(100, Math.max(0, ((currentTime - rangeMin) / (rangeMax - rangeMin)) * 100)) : 0;
  const bufferedPct =
    rangeMax > rangeMin ? Math.min(100, Math.max(0, ((bufferedEnd - rangeMin) / (rangeMax - rangeMin)) * 100)) : 0;

  const timeLabel = live
    ? rangeMax - currentTime < 2
      ? '直播'
      : `距直播 ${formatTime(rangeMax - currentTime)}`
    : `${formatTime(currentTime)} / ${formatTime(rangeMax)}`;

  const activeSubtitleLabel =
    selectedSubtitle === 'off'
      ? ''
      : selectedSubtitle.startsWith('cloud:')
        ? (cloudSubtitles.find(item => `cloud:${item.id}` === selectedSubtitle)?.name ?? '字幕')
        : (subtitleOptions.find(opt => opt.id === selectedSubtitle)?.label ?? '字幕');

  return (
    <div className="cinema-backdrop min-h-dvh pb-12">
      <div className="mx-auto max-w-[1640px] px-4 pt-4 sm:px-6 lg:px-8">
        {/* Top Bar */}
        <header className="mb-4 flex flex-wrap items-center gap-3 sm:mb-5">
          <Button variant="outline" size="sm" asChild className="h-9 rounded-xl shrink-0">
            <a
              href="/"
              onClick={event => {
                if (fromLibrary && history.length > 1) {
                  event.preventDefault();
                  history.back();
                }
              }}
            >
              <ArrowLeft className="h-4 w-4" />
              返回片库
            </a>
          </Button>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-bold tracking-tight text-foreground sm:text-2xl">{title}</h1>
            {subtitleParts.length > 0 && (
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                {subtitleParts.map((part, idx) => (
                  <Badge key={idx} variant={idx === 0 ? 'default' : 'secondary'} className="font-normal">
                    {part}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </header>

        {/* Watch Stage */}
        <section
          aria-label="播放器"
          className={cn(
            'grid gap-4',
            webFullscreen
              ? 'watch-stage-webfs fixed inset-0 z-50 grid-cols-1 grid-rows-[minmax(0,1fr)] bg-black p-2 overflow-auto'
              : panelOpen
                ? 'grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px] xl:grid-cols-[minmax(0,1fr)_360px]'
                : 'grid-cols-1',
          )}
        >
          {/* Main Video Column */}
          <div className={cn('min-w-0 flex flex-col gap-3', webFullscreen && 'min-h-0')}>
            {/* Video Screen */}
            <div
              ref={screenRef}
              onPointerEnter={e => e.pointerType !== 'touch' && showControls()}
              onPointerMove={e => e.pointerType !== 'touch' && showControls()}
              onPointerDown={e => e.pointerType !== 'touch' && showControls()}
              onPointerLeave={scheduleControlsHide}
              className={cn(
                'watch-screen group relative flex w-full flex-col overflow-hidden rounded-2xl border border-white/10 bg-black shadow-2xl shadow-black/80',
                webFullscreen && 'flex-1 min-h-[160px] rounded-xl',
              )}
            >
              <video
                ref={videoRef}
                playsInline
                preload="metadata"
                onClick={handleVideoClick}
                className="block aspect-video max-h-[75dvh] min-h-0 w-full cursor-pointer object-contain"
              />

              {/* Subtle Top Status Pill (buffering / loading) */}
              {feedback.text && !feedback.error && (
                <div className="pointer-events-none absolute left-4 top-4 z-20 flex items-center gap-2 rounded-full border border-white/12 bg-black/75 px-3.5 py-1.5 text-xs font-medium text-zinc-100 backdrop-blur-md">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                  <span className="max-w-[70vw] truncate">{feedback.text}</span>
                </div>
              )}

              {/* Floating Controls Bar */}
              <div
                ref={controlsRef}
                role="group"
                aria-label="播放控制"
                onFocus={showControls}
                onBlur={scheduleControlsHide}
                onPointerUp={scheduleControlsHide}
                className={cn(
                  'z-10 flex flex-col gap-1.5 px-3 pb-2.5 pt-6 transition-opacity duration-200 sm:px-4',
                  captionsVisible
                    ? 'relative flex-none bg-[#101014] pt-2.5'
                    : 'absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/65 to-transparent',
                  controlsHidden && !captionsVisible && !subtitleMenuOpen && 'pointer-events-none opacity-0',
                )}
              >
                {subtitleMenuOpen && (
                  <div
                    ref={subtitlePopoverRef}
                    role="dialog"
                    aria-label="字幕设置"
                    className="absolute bottom-full right-3 z-30 mb-2 w-[min(20rem,calc(100vw-2rem))] max-h-[min(24rem,60dvh)] overflow-y-auto rounded-xl border border-white/14 bg-[#14141a]/95 p-3 text-xs text-popover-foreground shadow-xl shadow-black/70 backdrop-blur-xl"
                  >
                    <div className="mb-2 flex items-center justify-between">
                      <span className="font-semibold text-foreground">字幕轨道</span>
                      <button
                        type="button"
                        onClick={() => subtitleFileInputRef.current?.click()}
                        className="inline-flex items-center gap-1 rounded-md border border-white/12 bg-white/[0.05] px-2 py-1 text-[11px] font-medium text-zinc-200 transition-colors hover:bg-white/12 hover:text-white cursor-pointer"
                      >
                        <Upload className="h-3 w-3" />
                        外挂字幕
                      </button>
                    </div>

                    <div className="space-y-1">
                      <button
                        type="button"
                        aria-pressed={selectedSubtitle === 'off'}
                        onClick={() => selectSubtitleTrack('off')}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors cursor-pointer',
                          selectedSubtitle === 'off'
                            ? 'bg-primary/15 text-primary font-medium'
                            : 'text-zinc-300 hover:bg-white/10 hover:text-white',
                        )}
                      >
                        <Check
                          className={cn(
                            'h-3.5 w-3.5 shrink-0',
                            selectedSubtitle === 'off' ? 'opacity-100' : 'opacity-0',
                          )}
                        />
                        <span className="truncate">关闭字幕</span>
                      </button>

                      {subtitleOptions.map(opt => {
                        const active = selectedSubtitle === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => selectSubtitleTrack(opt.id)}
                            className={cn(
                              'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors cursor-pointer',
                              active
                                ? 'bg-primary/15 text-primary font-medium'
                                : 'text-zinc-300 hover:bg-white/10 hover:text-white',
                            )}
                          >
                            <Check className={cn('h-3.5 w-3.5 shrink-0', active ? 'opacity-100' : 'opacity-0')} />
                            <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                          </button>
                        );
                      })}

                      {cloudSubtitles.map(item => {
                        const optionId = `cloud:${item.id}`;
                        const active = selectedSubtitle === optionId;
                        const loading = loadingCloudSubtitleId === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            disabled={loading}
                            aria-pressed={active}
                            onClick={() => void selectCloudSubtitle(item)}
                            className={cn(
                              'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors cursor-pointer disabled:opacity-60',
                              active
                                ? 'bg-primary/15 text-primary font-medium'
                                : 'text-zinc-300 hover:bg-white/10 hover:text-white',
                            )}
                          >
                            {loading ? (
                              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                            ) : (
                              <Check className={cn('h-3.5 w-3.5 shrink-0', active ? 'opacity-100' : 'opacity-0')} />
                            )}
                            <span className="min-w-0 flex-1 truncate">{item.name}</span>
                            <span className="shrink-0 rounded bg-white/[0.07] px-1.5 py-0.5 text-[10px] text-zinc-400">
                              网盘
                            </span>
                          </button>
                        );
                      })}

                      {subtitleOptions.length === 0 && cloudSubtitles.length === 0 && (
                        <p className="px-2 py-1 text-[11px] text-muted-foreground">
                          暂无内置字幕，可点击右上角加载本地字幕
                        </p>
                      )}
                    </div>

                    {subtitleError && (
                      <p
                        role="alert"
                        className="mt-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-red-200"
                      >
                        {subtitleError}
                      </p>
                    )}

                    <div className="mt-3 space-y-2.5 border-t border-white/10 pt-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">字号</span>
                        <div className="flex items-center gap-1" role="group" aria-label="字幕字号">
                          {(
                            [
                              { value: 'small', label: '小' },
                              { value: 'medium', label: '中' },
                              { value: 'large', label: '大' },
                            ] as const
                          ).map(opt => (
                            <button
                              key={opt.value}
                              type="button"
                              aria-pressed={subtitleSize === opt.value}
                              onClick={() => handleSubtitleSizeChange(opt.value)}
                              className={cn(
                                'rounded-md border px-2 py-0.5 text-[11px] transition-colors cursor-pointer',
                                subtitleSize === opt.value
                                  ? 'border-primary/50 bg-primary/15 text-primary font-medium'
                                  : 'border-white/10 bg-white/[0.04] text-zinc-300 hover:bg-white/10',
                              )}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">时间偏移</span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            aria-label="字幕提前 0.5 秒"
                            onClick={() => handleSubtitleOffsetChange(Math.round((subtitleOffset - 0.5) * 100) / 100)}
                            className="rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-[11px] text-zinc-300 hover:bg-white/10 cursor-pointer"
                          >
                            -0.5s
                          </button>
                          <input
                            type="number"
                            aria-label="字幕时间偏移（秒）"
                            min={-30}
                            max={30}
                            step={0.25}
                            value={subtitleOffset}
                            onChange={e => handleSubtitleOffsetChange(Number(e.target.value))}
                            className="w-16 rounded-md border border-white/12 bg-black/40 px-1.5 py-0.5 text-center text-[11px] text-foreground tabular-nums focus:outline-none focus:ring-1 focus:ring-ring"
                          />
                          <button
                            type="button"
                            aria-label="字幕延后 0.5 秒"
                            onClick={() => handleSubtitleOffsetChange(Math.round((subtitleOffset + 0.5) * 100) / 100)}
                            className="rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-[11px] text-zinc-300 hover:bg-white/10 cursor-pointer"
                          >
                            +0.5s
                          </button>
                          {subtitleOffset !== 0 && (
                            <button
                              type="button"
                              aria-label="重置字幕偏移"
                              title="重置偏移"
                              onClick={() => handleSubtitleOffsetChange(0)}
                              className="rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white cursor-pointer"
                            >
                              <RotateCcw className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                <input
                  ref={subtitleFileInputRef}
                  type="file"
                  accept=".srt,.vtt,.ass,.ssa"
                  className="hidden"
                  onChange={e => void handleLocalSubtitleFile(e)}
                />
                {/* Timeline Row */}
                <div className="flex items-center gap-3">
                  <input
                    type="range"
                    aria-label="播放进度"
                    aria-valuetext={timeLabel}
                    min={rangeMin}
                    max={rangeMax}
                    step="any"
                    value={currentTime}
                    disabled={!canSeek}
                    onChange={e => handleSeekInput(e.target.valueAsNumber)}
                    onMouseUp={e => handleSeekCommit((e.target as HTMLInputElement).valueAsNumber)}
                    onTouchEnd={e => handleSeekCommit((e.target as HTMLInputElement).valueAsNumber)}
                    onKeyUp={e => handleSeekCommit((e.target as HTMLInputElement).valueAsNumber)}
                    onBlur={() => {
                      previewingSeekRef.current = false;
                      showControls();
                    }}
                    style={
                      {
                        '--range-progress': `${progressPct}%`,
                        '--range-buffered': `${bufferedPct}%`,
                      } as React.CSSProperties
                    }
                    className="player-range h-6 flex-1 min-w-0 touch-pan-y"
                  />
                  <span className="shrink-0 text-xs font-medium text-zinc-300 tabular-nums whitespace-nowrap">
                    {timeLabel}
                  </span>
                </div>

                {/* Action Buttons Row */}
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  {/* Left Playback Group */}
                  <div className="flex items-center gap-0.5 sm:gap-1">
                    <button
                      type="button"
                      disabled={playDisabled}
                      onClick={togglePlayback}
                      aria-label={playing ? '暂停' : '播放'}
                      title={playing ? '暂停 (Space)' : '播放 (Space)'}
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-white transition-colors hover:bg-white/15 disabled:opacity-40 cursor-pointer"
                    >
                      {playing ? <Pause className="h-5 w-5 fill-current" /> : <Play className="h-5 w-5 fill-current" />}
                    </button>

                    <button
                      type="button"
                      disabled={live || !canSeek}
                      onClick={() => seekBy(-15)}
                      aria-label="后退 15 秒"
                      title="后退 15 秒 (←)"
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-35 cursor-pointer"
                    >
                      <RotateCcw className="h-4 w-4" />
                    </button>

                    <button
                      type="button"
                      disabled={live || !canSeek}
                      onClick={() => seekBy(30)}
                      aria-label="快进 30 秒"
                      title="快进 30 秒 (→)"
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-35 cursor-pointer"
                    >
                      <RotateCw className="h-4 w-4" />
                    </button>

                    <button
                      type="button"
                      disabled={!hasNextEpisode}
                      onClick={() => chooseEpisode(lineIndex, episodeIndex + 1)}
                      aria-label="下一集"
                      title="下一集"
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-35 cursor-pointer"
                    >
                      <SkipForward className="h-4 w-4" />
                    </button>

                    <button
                      type="button"
                      aria-pressed={muted}
                      aria-label={muted ? '取消静音' : '静音'}
                      title={muted ? '取消静音 (M)' : '静音 (M)'}
                      onClick={() => {
                        if (videoRef.current) videoRef.current.muted = !videoRef.current.muted;
                      }}
                      className={cn(
                        'flex h-9 w-9 items-center justify-center rounded-lg transition-colors hover:bg-white/15 cursor-pointer',
                        muted ? 'text-primary' : 'text-zinc-200 hover:text-white',
                      )}
                    >
                      {muted || volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                    </button>

                    <input
                      type="range"
                      aria-label="音量"
                      min={0}
                      max={100}
                      value={volume}
                      onChange={e => handleVolumeChange(e.target.valueAsNumber)}
                      style={
                        {
                          '--range-progress': `${volume}%`,
                          '--range-buffered': `${volume}%`,
                        } as React.CSSProperties
                      }
                      className="player-range hidden w-16 sm:block"
                    />
                  </div>

                  {/* Right Settings & Fullscreen Group */}
                  <div className="ml-auto flex items-center gap-1 sm:gap-1.5">
                    {qualityMode !== 'none' && qualityOptions.length > 1 && (
                      <Select value={qualityValue} onValueChange={handleQualityChange}>
                        <SelectTrigger aria-label="清晰度" className="h-7 border-white/15 bg-black/50 px-2 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent container={screenRef.current}>
                          {qualityOptions.map(opt => (
                            <SelectItem key={opt.id} value={opt.id}>
                              {opt.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}

                    <Select value={playbackRate} onValueChange={handleRateChange}>
                      <SelectTrigger aria-label="播放速度" className="h-7 border-white/15 bg-black/50 px-2 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent container={screenRef.current}>
                        {RATES.map(r => (
                          <SelectItem key={r.value} value={r.value}>
                            {r.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    {supportsAudioBoost && (
                      <Select value={volumeBoost} onValueChange={handleBoostChange}>
                        <SelectTrigger aria-label="音量增益" className="h-7 border-white/15 bg-black/50 px-2 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent container={screenRef.current}>
                          {BOOSTS.map(b => (
                            <SelectItem key={b.value} value={b.value}>
                              {b.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}

                    <button
                      ref={subtitleButtonRef}
                      type="button"
                      aria-haspopup="dialog"
                      aria-expanded={subtitleMenuOpen}
                      aria-label="字幕"
                      title="字幕"
                      onClick={() => {
                        setSubtitleError(null);
                        setSubtitleMenuOpen(prev => !prev);
                        showControls();
                      }}
                      className={cn(
                        'flex h-7 max-w-[8.5rem] items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
                        selectedSubtitle !== 'off' || captionsVisible
                          ? 'border-primary/45 bg-primary/15 text-primary hover:bg-primary/20'
                          : 'border-white/15 bg-black/50 text-foreground hover:bg-white/[0.11]',
                      )}
                    >
                      <Captions className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{activeSubtitleLabel || '字幕'}</span>
                    </button>

                    {!webFullscreen && (
                      <button
                        type="button"
                        aria-expanded={panelOpen}
                        aria-label="选集面板"
                        title={panelOpen ? '收起选集面板' : '展开选集面板'}
                        onClick={() => setPanelOpen(prev => !prev)}
                        className={cn(
                          'flex h-9 w-9 items-center justify-center rounded-lg transition-colors hover:bg-white/15 cursor-pointer',
                          panelOpen ? 'text-primary bg-primary/15' : 'text-zinc-200 hover:text-white',
                        )}
                      >
                        <ListVideo className="h-4 w-4" />
                      </button>
                    )}

                    {pipSupported && (
                      <button
                        type="button"
                        disabled={pipDisabled}
                        aria-pressed={pipActive}
                        aria-label={pipActive ? '退出画中画' : '画中画'}
                        title={pipActive ? '退出画中画' : '画中画'}
                        onClick={() => void togglePip()}
                        className={cn(
                          'flex h-9 w-9 items-center justify-center rounded-lg transition-colors hover:bg-white/15 disabled:opacity-35 cursor-pointer',
                          pipActive ? 'text-primary bg-primary/15' : 'text-zinc-200 hover:text-white',
                        )}
                      >
                        <PictureInPicture2 className="h-4 w-4" />
                      </button>
                    )}

                    <button
                      type="button"
                      aria-pressed={webFullscreen}
                      aria-label={webFullscreen ? '退出网页全屏' : '网页全屏'}
                      title={webFullscreen ? '退出网页全屏 (Esc)' : '网页全屏'}
                      onClick={() => void toggleWebFullscreen()}
                      className={cn(
                        'flex h-9 w-9 items-center justify-center rounded-lg transition-colors hover:bg-white/15 cursor-pointer',
                        webFullscreen ? 'text-primary bg-primary/15' : 'text-zinc-200 hover:text-white',
                      )}
                    >
                      {webFullscreen ? <Shrink className="h-4 w-4" /> : <Expand className="h-4 w-4" />}
                    </button>

                    <button
                      type="button"
                      aria-pressed={systemFullscreen}
                      aria-label={systemFullscreen ? '退出系统全屏' : '系统全屏'}
                      title={systemFullscreen ? '退出系统全屏 (F)' : '系统全屏 (F)'}
                      onClick={() => void toggleSystemFullscreen()}
                      className={cn(
                        'flex h-9 w-9 items-center justify-center rounded-lg transition-colors hover:bg-white/15 cursor-pointer',
                        systemFullscreen ? 'text-primary bg-primary/15' : 'text-zinc-200 hover:text-white',
                      )}
                    >
                      {systemFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Error Alert Panel */}
            {feedback.error && (
              <div
                role="status"
                className="rounded-2xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-red-100"
              >
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                  <div className="min-w-0 flex-1 space-y-2.5">
                    <p className="font-medium leading-relaxed">{feedback.text}</p>
                    {feedback.failures && (
                      <ul className="list-disc space-y-1 pl-4 text-xs text-red-200/85">
                        {feedback.failures.map((f, idx) => (
                          <li key={idx}>{f.text}</li>
                        ))}
                      </ul>
                    )}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {feedback.loginLinks?.map(link => (
                        <Button key={link.provider} variant="outline" size="sm" asChild>
                          <a href={`/${link.provider}-login`} target="_blank" rel="noopener">
                            <Cloud className="h-3.5 w-3.5" />
                            {link.label}扫码登录
                          </a>
                        </Button>
                      ))}
                      {feedback.showRefreshAfterBaidu && (
                        <Button variant="default" size="sm" onClick={() => void openPlayer()}>
                          <RefreshCw className="h-3.5 w-3.5" />
                          已登录，刷新线路
                        </Button>
                      )}
                      {feedback.showRetry && (
                        <Button variant="outline" size="sm" onClick={() => void openPlayer(true)}>
                          <RefreshCw className="h-3.5 w-3.5" />
                          重试播放
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Slow Buffer Helper */}
            {bufferHelp && !webFullscreen && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-xs text-amber-100">
                <span className="flex items-center gap-2">
                  <Zap className="h-4 w-4 text-primary" />
                  这条线路缓冲较慢，可以尝试切换更快线路。
                </span>
                {bufferHelp.alternative ? (
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() =>
                      chooseEpisode(
                        bufferHelp.alternative!.lineIndex,
                        bufferHelp.alternative!.episodeIndex,
                        videoRef.current?.currentTime ?? 0,
                      )
                    }
                  >
                    切换到 {bufferHelp.alternative.name}
                  </Button>
                ) : (
                  bufferHelp.canSearchBaidu && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={bufferHelp.searchingBaidu || bufferHelp.baiduNotFound}
                      onClick={() => void handleSearchBaiduAlternative()}
                    >
                      {bufferHelp.searchingBaidu
                        ? '正在查找同集百度线路…'
                        : bufferHelp.baiduNotFound
                          ? '未找到同集百度线路'
                          : '查找同集的百度线路'}
                    </Button>
                  )
                )}
              </div>
            )}

            {/* Synopsis / Description */}
            {description && !webFullscreen && (
              <div className="rounded-2xl border border-white/[0.08] bg-card/65 p-5">
                <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Film className="h-4 w-4 text-primary" />
                  影片简介
                </h2>
                <p className="whitespace-pre-line text-sm leading-relaxed text-muted-foreground">{description}</p>
              </div>
            )}
          </div>

          {/* Episode & Line Sidebar */}
          {panelOpen && !webFullscreen && (
            <aside className="flex flex-col gap-5 self-start rounded-2xl border border-white/[0.09] bg-card/80 p-4 backdrop-blur-xl lg:max-h-[80dvh] lg:overflow-y-auto">
              {/* Lines Selector */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-foreground">播放线路</h2>
                  <span className="text-xs text-muted-foreground">{lines.length} 条</span>
                </div>
                <div role="group" aria-label="播放线路" className="flex flex-wrap gap-1.5">
                  {lines.map((line, index) => {
                    const active = index === lineIndex;
                    return (
                      <button
                        key={`${line.name}-${index}`}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          if (index === lineIndex) return;
                          const currentEp = currentLine?.episodes[episodeIndex];
                          const match = line.episodes.findIndex(
                            entry => episodeLabel(entry.name) === episodeLabel(currentEp?.name),
                          );
                          chooseEpisode(
                            index,
                            Math.max(0, match),
                            match >= 0 ? (videoRef.current?.currentTime ?? 0) : 0,
                          );
                        }}
                        className={cn(
                          'rounded-xl border px-3 py-1.5 text-xs font-medium transition-all cursor-pointer',
                          active
                            ? 'border-primary/45 bg-primary/18 text-primary shadow-sm'
                            : 'border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:border-white/20 hover:bg-white/[0.08] hover:text-zinc-100',
                        )}
                      >
                        {line.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Episodes Selector */}
              <div className="space-y-3 border-t border-white/[0.08] pt-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">
                    选集 <span className="ml-1 text-xs font-normal text-muted-foreground">({entries.length})</span>
                  </h2>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
                    <span>自动连播</span>
                    <Switch checked={autoplayNext} onCheckedChange={setAutoplayNext} />
                  </label>
                </div>

                {/* Prev / Next + Group */}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!hasPrevEpisode}
                    onClick={() => chooseEpisode(lineIndex, episodeIndex - 1)}
                    className="h-8 flex-1 rounded-lg text-xs"
                  >
                    <SkipBack className="h-3.5 w-3.5" />
                    上一集
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!hasNextEpisode}
                    onClick={() => chooseEpisode(lineIndex, episodeIndex + 1)}
                    className="h-8 flex-1 rounded-lg text-xs"
                  >
                    下一集
                    <SkipForward className="h-3.5 w-3.5" />
                  </Button>
                </div>

                {groupCount > 1 && (
                  <Select value={String(episodeGroup)} onValueChange={v => setEpisodeGroup(Number(v))}>
                    <SelectTrigger aria-label="集数分组" className="w-full h-8">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from({ length: groupCount }, (_, i) => (
                        <SelectItem key={i} value={String(i)}>
                          第 {i * 50 + 1} – {Math.min(entries.length, (i + 1) * 50)} 集
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}

                <div role="group" aria-label="选集" className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-2">
                  {visibleEpisodes.map((ep, i) => {
                    const actualIndex = groupStart + i;
                    const active = actualIndex === episodeIndex;
                    const size = formatSize(ep.size);
                    return (
                      <button
                        key={`${ep.name}-${actualIndex}`}
                        type="button"
                        aria-pressed={active}
                        onClick={() => chooseEpisode(lineIndex, actualIndex)}
                        className={cn(
                          'flex flex-col items-start justify-center rounded-xl border px-3 py-2 text-left transition-all cursor-pointer overflow-hidden',
                          active
                            ? 'border-primary/50 bg-primary/18 text-primary shadow-sm'
                            : 'border-white/[0.08] bg-white/[0.03] text-zinc-300 hover:border-white/20 hover:bg-white/[0.08] hover:text-white',
                        )}
                      >
                        <span className="w-full truncate text-xs font-medium">{ep.name}</span>
                        {size && (
                          <span className={cn('mt-0.5 text-[10px]', active ? 'text-primary/80' : 'text-zinc-500')}>
                            {size}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            </aside>
          )}
        </section>
      </div>
    </div>
  );
}
