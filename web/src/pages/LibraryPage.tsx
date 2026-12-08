import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  Film,
  Loader2,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  Tv,
  X,
} from 'lucide-react';
import { BrandLogo } from '@/components/BrandLogo';
import { MediaCard } from '@/components/MediaCard';
import { SearchHistoryDropdown } from '@/components/SearchHistoryDropdown';
import { WatchHistorySection } from '@/components/WatchHistorySection';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { request, sourceRequest } from '@/lib/api';
import type {
  CategoryOption,
  LibrarySnapshot,
  LiveChannelItem,
  LiveSource,
  MediaMode,
  SearchCardResult,
  SearchEvent,
  SubscriptionConfig,
  VodCatalogItem,
  VodCatalogResponse,
  VodSource,
} from '@/lib/types';
import {
  addSearchHistory,
  clearSearchHistory,
  filterSearchHistory,
  readSearchHistory,
  removeSearchHistoryItem,
  SEARCH_HISTORY_STORAGE_KEY,
} from '@/lib/search-history';
import { cn } from '@/lib/utils';
import {
  clearWatchHistory,
  readWatchHistory,
  rememberMediaPoster,
  removeWatchHistoryItem,
  WATCH_HISTORY_STORAGE_KEY,
  type WatchHistoryItem,
} from '@/lib/watch-history';

const PAGE_SIZE = 48;

interface LibraryMessage {
  text: string;
  actionLabel?: string;
  onAction?: () => void;
}

export function LibraryPage() {
  const [config, setConfig] = useState<SubscriptionConfig | null>(null);
  const [mode, setMode] = useState<MediaMode>('vod');
  const [selected, setSelected] = useState<{ live: string; vod: string }>({ live: '', vod: '' });
  const [sourceFilter, setSourceFilter] = useState('');

  const [category, setCategory] = useState('');
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [items, setItems] = useState<Array<LiveChannelItem | VodCatalogItem>>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(true);
  const [heroSummary, setHeroSummary] = useState('正在加载片源…');
  const [libraryMessage, setLibraryMessage] = useState<LibraryMessage | null>({ text: '正在加载…' });

  const [globalQuery, setGlobalQuery] = useState('');
  const [sourceQuery, setSourceQuery] = useState('');
  const [searchFeedback, setSearchFeedback] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [sourceSearch, setSourceSearch] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<SearchCardResult[]>([]);
  const [searchProgress, setSearchProgress] = useState('');
  const [watchHistory, setWatchHistory] = useState<WatchHistoryItem[]>(() => readWatchHistory());
  const [searchHistory, setSearchHistory] = useState<string[]>(() => readSearchHistory());
  const [openHistoryBox, setOpenHistoryBox] = useState<'global' | 'source' | null>(null);
  const [historyActiveIndex, setHistoryActiveIndex] = useState(-1);

  const listAbortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const loadConfigRef = useRef<() => Promise<void>>(async () => {});
  const globalSearchInputRef = useRef<HTMLInputElement>(null);
  const librarySectionRef = useRef<HTMLElement>(null);

  // Keep latest values accessible inside async callbacks without stale closures.
  const stateRef = useRef({
    config,
    mode,
    selected,
    category,
    page,
    searchTerm,
    sourceSearch,
  });
  stateRef.current = {
    config,
    mode,
    selected,
    category,
    page,
    searchTerm,
    sourceSearch,
  };

  const availableSources = useMemo(
    () => (mode === 'live' ? (config?.lives ?? []) : (config?.sites ?? [])),
    [config, mode],
  );

  const activeSource = useMemo(
    () => availableSources.find(item => item.id === selected[mode]) ?? null,
    [availableSources, mode, selected],
  );

  const filteredSources = useMemo(() => {
    if (availableSources.length <= 10 || !sourceFilter.trim()) return availableSources;
    const term = sourceFilter.trim().toLowerCase();
    return availableSources.filter(item => item.name.toLowerCase().includes(term));
  }, [availableSources, sourceFilter]);

  const watchUrl = useCallback((id: string, isLive: boolean, source: LiveSource | VodSource) => {
    const snap = stateRef.current;
    const list = isLive ? (snap.config?.lives ?? []) : (snap.config?.sites ?? []);
    const known = list.find(item => item.id === source.id);
    const query = new URLSearchParams({ id, mode: isLive ? 'live' : 'vod', source: source.id });
    if (known?.key) query.set('sourceKey', known.key);
    return '/watch?' + query;
  }, []);

  const saveLibraryPosition = useCallback(() => {
    const snap = stateRef.current;
    const libraryState: LibrarySnapshot = {
      mode: snap.mode,
      selected: snap.selected,
      category: snap.category,
      page: snap.page,
      searchTerm: snap.searchTerm,
      sourceSearch: snap.sourceSearch,
      scroll: window.scrollY,
    };
    history.replaceState({ library: libraryState }, '');
  }, []);

  const handleOpenCard = useCallback(
    (
      event: React.MouseEvent<HTMLAnchorElement>,
      href: string,
      poster?: { sourceKeyOrId: string; mediaId: string; image?: string },
    ) => {
      if (poster?.image) rememberMediaPoster(poster.sourceKeyOrId, poster.mediaId, poster.image);
      saveLibraryPosition();
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      location.assign(href + '&from=library');
    },
    [saveLibraryPosition],
  );

  const handleRemoveHistory = useCallback((key: string) => {
    setWatchHistory(removeWatchHistoryItem(key));
  }, []);

  const handleClearHistory = useCallback(() => {
    clearWatchHistory();
    setWatchHistory([]);
  }, []);

  const handleRemoveSearchHistory = useCallback((keyword: string) => {
    setSearchHistory(removeSearchHistoryItem(keyword));
    setHistoryActiveIndex(-1);
  }, []);

  const handleClearSearchHistory = useCallback(() => {
    clearSearchHistory();
    setSearchHistory([]);
    setOpenHistoryBox(null);
    setHistoryActiveIndex(-1);
  }, []);

  const loadLibrary = useCallback(
    async (opts?: {
      configOverride?: SubscriptionConfig;
      modeOverride?: MediaMode;
      sourceIdOverride?: string;
      categoryOverride?: string;
      pageOverride?: number;
    }) => {
      listAbortRef.current?.abort();
      const snap = stateRef.current;
      const cfg = opts?.configOverride ?? snap.config;
      const currentMode = opts?.modeOverride ?? snap.mode;
      const currentSourceId = opts?.sourceIdOverride ?? snap.selected[currentMode];
      const currentCategory = opts?.categoryOverride ?? snap.category;
      const currentPage = opts?.pageOverride ?? snap.page;
      const list = currentMode === 'live' ? (cfg?.lives ?? []) : (cfg?.sites ?? []);
      const source = list.find(item => item.id === currentSourceId);

      if (!cfg || !source) {
        setLoadingLibrary(false);
        setItems([]);
        setCategories([]);
        setMore(false);
        setHeroSummary('暂无可用片源');
        setLibraryMessage({
          text: cfg
            ? currentMode === 'live'
              ? '暂时没有可用的直播清单。'
              : '暂时没有可用的点播片源。'
            : '片源尚未加载。',
          actionLabel: '重新加载',
          onAction: () => void loadConfigRef.current(),
        });
        return;
      }

      const controller = new AbortController();
      listAbortRef.current = controller;
      setLoadingLibrary(true);
      setHeroSummary('正在连接片源…');
      setLibraryMessage(null);
      setItems([]);
      setMore(false);

      try {
        if (currentMode === 'live') {
          const channels = await sourceRequest<LiveChannelItem[]>(
            'channels',
            { config: cfg.id, source: source.id },
            { signal: controller.signal },
          );
          if (controller.signal.aborted) return;
          const groups = [...new Set(channels.map(item => item.group))].map(group => ({ id: group, name: group }));
          setItems(channels);
          setCategories(groups);
          setHeroSummary(`${channels.length} 个直播频道在线可用`);
          setLibraryMessage(channels.length ? null : { text: '当前清单暂无频道，可切换其他直播清单。' });
        } else {
          const vodSource = source as VodSource;
          const result = await sourceRequest<VodCatalogResponse>(
            'catalog',
            { config: cfg.id, source: source.id, category: currentCategory, page: currentPage },
            { signal: controller.signal },
          );
          if (controller.signal.aborted) return;
          setItems(result.items);
          if (result.categories.length) {
            setCategories(result.categories);
            if (vodSource.categoryRequired && !currentCategory) {
              setCategory(result.categories[0]?.id ?? '');
            }
          }
          setMore(result.more);
          setHeroSummary('按分类浏览精选片库，或随时全站聚合搜索');
          setLibraryMessage(result.items.length ? null : { text: '当前分类暂无内容，可切换分类或片源。' });
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        const text = error instanceof Error ? error.message : String(error);
        setHeroSummary('片源暂时无法加载');
        setLibraryMessage({
          text,
          actionLabel: '重试',
          onAction: () => void loadLibrary(opts),
        });
      } finally {
        if (listAbortRef.current === controller) setLoadingLibrary(false);
      }
    },
    [],
  );

  const searchLibrary = useCallback(
    async (
      keyword: string,
      targetSource?: LiveSource | VodSource,
      opts?: { configOverride?: SubscriptionConfig; modeOverride?: MediaMode },
    ) => {
      searchAbortRef.current?.abort();
      listAbortRef.current?.abort();
      listAbortRef.current = null;

      const snap = stateRef.current;
      const cfg = opts?.configOverride ?? snap.config;
      const currentMode = opts?.modeOverride ?? snap.mode;
      if (!cfg) return;

      const controller = new AbortController();
      const { signal } = controller;
      searchAbortRef.current = controller;

      setSearchTerm(keyword);
      setSourceSearch(Boolean(targetSource));
      setSearching(true);
      setLoadingLibrary(false);
      setSearchResults([]);
      setSearchProgress('');
      setCategories([]);
      setMore(false);
      setHeroSummary(targetSource ? `在「${targetSource.name}」中精准搜索` : '正在全站聚合搜索点播片源与直播清单');
      setLibraryMessage({ text: targetSource ? `正在搜索「${targetSource.name}」…` : '正在搜索全部片源…' });

      const params = new URLSearchParams({ config: cfg.id, q: keyword });
      if (targetSource) {
        params.set('source', targetSource.id);
        params.set('mode', currentMode);
      }

      let total = 0;
      let searched = 0;
      let failed = 0;
      let complete = false;
      const seen = new Set<string>();
      const collected: SearchCardResult[] = [];
      const isLiveMode = currentMode === 'live';

      const updateProgress = () => {
        const checked = targetSource
          ? `已查 ${searched} ${isLiveMode ? '份清单' : '页'}`
          : `已查 ${searched}/${total} 个片源`;
        const progress = `${seen.size} 条结果 · ${checked}`;
        setSearchProgress(failed ? `${progress} · ${failed} 个请求失败` : progress);
      };

      const handleEvent = (event: SearchEvent) => {
        if (event.type === 'start') total = event.total ?? 0;
        if ((event.type === 'source' || event.type === 'page') && event.source) {
          searched++;
          if (event.failed) failed++;
          if (event.scope === 'catalog' && targetSource) {
            setHeroSummary(`在「${targetSource.name}」的分类目录中匹配`);
          }
          let added = false;
          for (const item of event.items ?? []) {
            const key = JSON.stringify([Boolean(event.live), event.source.id, item.id]);
            if (seen.has(key)) continue;
            seen.add(key);
            const qualifier = event.live
              ? '直播'
              : event.homepage || event.scope === 'home'
                ? '首页匹配'
                : event.scope === 'catalog'
                  ? '分类匹配'
                  : '';
            collected.push({
              key,
              live: Boolean(event.live),
              source: event.source,
              item,
              qualifier,
            });
            added = true;
          }
          if (added) {
            setSearchResults([...collected]);
            setLibraryMessage(null);
          }
        }
        if (event.type === 'done') complete = true;
        updateProgress();
      };

      try {
        const response = await fetch(`/api/search?${params}`, { signal });
        if (!response.ok) {
          const body = (await response.json()) as { error?: string };
          throw new Error(body.error || `搜索请求失败（HTTP ${response.status}）。`);
        }
        if (!response.body) throw new Error('搜索流不可用。');
        let pending = '';
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || signal.aborted) break;
          const lines = (pending + value).split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            if (line) handleEvent(JSON.parse(line) as SearchEvent);
          }
        }
        signal.throwIfAborted();
        if (!complete) throw new Error('搜索连接提前中断，已保留返回的结果。');
        if (!total) setLibraryMessage({ text: '当前没有可用的媒体片源。' });
        else if (!seen.size) {
          setLibraryMessage({
            text: failed ? '未找到匹配结果，部分搜索请求失败。' : '未找到匹配结果，可试试其他关键词。',
          });
        }
      } catch (error) {
        if (searchAbortRef.current !== controller) return;
        if (signal.aborted) {
          setLibraryMessage({ text: '已停止搜索，已保留返回的结果。' });
        } else {
          const text =
            error instanceof TypeError
              ? '搜索连接中断，已保留返回的结果。'
              : error instanceof Error
                ? error.message
                : String(error);
          setLibraryMessage({
            text,
            actionLabel: '重试',
            onAction: () => void searchLibrary(keyword, targetSource, opts),
          });
        }
      } finally {
        if (searchAbortRef.current === controller) {
          searchAbortRef.current = null;
          setSearching(false);
        }
      }
    },
    [],
  );

  const resetAndLoad = useCallback(
    (
      next: {
        configOverride?: SubscriptionConfig;
        modeOverride?: MediaMode;
        sourceIdOverride?: string;
      } = {},
    ) => {
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      setSearching(false);
      setSearchTerm('');
      setSourceSearch(false);
      setSearchResults([]);
      setSearchProgress('');
      setSourceQuery('');
      setSearchFeedback('');
      setCategory('');
      setCategories([]);
      setPage(1);
      void loadLibrary({
        ...next,
        categoryOverride: '',
        pageOverride: 1,
      });
    },
    [loadLibrary],
  );

  const loadConfig = useCallback(async () => {
    try {
      const nextConfig = await request<SubscriptionConfig>('/api/config');
      setConfig(nextConfig);
      setSourceFilter('');

      let nextMode: MediaMode = stateRef.current.mode;
      const nextSelected = {
        live: nextConfig.lives[0]?.id ?? '',
        vod: nextConfig.sites[0]?.id ?? '',
      };
      if (!(nextMode === 'live' ? nextConfig.lives.length : nextConfig.sites.length)) {
        nextMode = nextConfig.lives.length ? 'live' : 'vod';
      }

      const saved = (history.state as { library?: LibrarySnapshot } | null)?.library;
      if (saved) {
        nextMode = saved.mode;
        for (const m of ['live', 'vod'] as const) {
          const list = m === 'live' ? nextConfig.lives : nextConfig.sites;
          if (list.some(s => s.id === saved.selected[m])) nextSelected[m] = saved.selected[m];
        }
        setMode(nextMode);
        setSelected(nextSelected);
        setCategory(saved.category);
        setPage(saved.page);
        if (saved.searchTerm) {
          if (saved.sourceSearch) setSourceQuery(saved.searchTerm);
          else setGlobalQuery(saved.searchTerm);
          const targetList = nextMode === 'live' ? nextConfig.lives : nextConfig.sites;
          const target = saved.sourceSearch ? targetList.find(s => s.id === nextSelected[nextMode]) : undefined;
          await searchLibrary(saved.searchTerm, target, {
            configOverride: nextConfig,
            modeOverride: nextMode,
          });
        } else {
          await loadLibrary({
            configOverride: nextConfig,
            modeOverride: nextMode,
            sourceIdOverride: nextSelected[nextMode],
            categoryOverride: saved.category,
            pageOverride: saved.page,
          });
        }
        window.scrollTo(0, saved.scroll);
      } else {
        setMode(nextMode);
        setSelected(nextSelected);
        resetAndLoad({
          configOverride: nextConfig,
          modeOverride: nextMode,
          sourceIdOverride: nextSelected[nextMode],
        });
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!stateRef.current.config) {
        setLoadingLibrary(false);
        setHeroSummary('片源加载失败');
        setLibraryMessage({
          text,
          actionLabel: '重试',
          onAction: () => void loadConfigRef.current(),
        });
      }
    }
  }, [loadLibrary, resetAndLoad, searchLibrary]);

  loadConfigRef.current = loadConfig;

  // Initial boot
  useEffect(() => {
    document.title = '放映室 · TVBox 播放器';
    void loadConfig();
    return () => {
      listAbortRef.current?.abort();
      searchAbortRef.current?.abort();
    };
  }, [loadConfig]);

  // Keep watch & search history fresh on bfcache restore, tab focus, or cross-tab updates
  useEffect(() => {
    const refresh = () => {
      setWatchHistory(readWatchHistory());
      setSearchHistory(readSearchHistory());
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === WATCH_HISTORY_STORAGE_KEY) setWatchHistory(readWatchHistory());
      if (!event.key || event.key === SEARCH_HISTORY_STORAGE_KEY) setSearchHistory(readSearchHistory());
    };
    window.addEventListener('pageshow', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('pageshow', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Press `/` to focus global search
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      event.preventDefault();
      globalSearchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  function handleModeChange(nextMode: MediaMode) {
    if (mode === nextMode && !searchTerm) return;
    setMode(nextMode);
    resetAndLoad({ modeOverride: nextMode, sourceIdOverride: selected[nextMode] });
  }

  function handleSelectSource(id: string) {
    if (selected[mode] === id && !searchTerm) return;
    setSelected(prev => ({ ...prev, [mode]: id }));
    resetAndLoad({ sourceIdOverride: id });
  }

  function handleCategoryChange(id: string) {
    setCategory(id);
    setPage(1);
    if (mode === 'vod') {
      void loadLibrary({ categoryOverride: id, pageOverride: 1 });
    }
  }

  function handlePageStep(step: number) {
    const nextPage = Math.max(1, page + step);
    setPage(nextPage);
    if (mode === 'vod') {
      void loadLibrary({ pageOverride: nextPage });
    }
    librarySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const globalHistorySuggestions = useMemo(
    () => filterSearchHistory(searchHistory, globalQuery),
    [globalQuery, searchHistory],
  );

  const sourceHistorySuggestions = useMemo(
    () => filterSearchHistory(searchHistory, sourceQuery),
    [searchHistory, sourceQuery],
  );

  function runGlobalSearch(rawKeyword: string) {
    if (!config || (!config.sites.length && !config.lives.length)) {
      setSearchFeedback(config ? '当前没有可用片源。' : '请等待片源加载完成，再搜索。');
      return;
    }
    setSearchFeedback('');
    setOpenHistoryBox(null);
    setHistoryActiveIndex(-1);
    const keyword = rawKeyword.trim();
    if (keyword) {
      setGlobalQuery(keyword);
      setSearchHistory(addSearchHistory(keyword));
      void searchLibrary(keyword);
    } else {
      resetAndLoad();
    }
  }

  function runSourceSearch(rawKeyword: string) {
    if (!activeSource) return;
    setOpenHistoryBox(null);
    setHistoryActiveIndex(-1);
    const keyword = rawKeyword.trim();
    if (keyword) {
      setSourceQuery(keyword);
      setSearchHistory(addSearchHistory(keyword));
      void searchLibrary(keyword, activeSource);
    } else {
      resetAndLoad();
    }
  }

  function handleGlobalSearchSubmit(event: React.FormEvent) {
    event.preventDefault();
    runGlobalSearch(globalQuery);
  }

  function handleSourceSearchSubmit(event: React.FormEvent) {
    event.preventDefault();
    runSourceSearch(sourceQuery);
  }

  function handleSearchKeyDown(
    event: React.KeyboardEvent<HTMLInputElement>,
    box: 'global' | 'source',
    suggestions: string[],
    onRun: (keyword: string) => void,
  ) {
    if (event.key === 'Escape') {
      if (openHistoryBox === box) {
        event.preventDefault();
        setOpenHistoryBox(null);
        setHistoryActiveIndex(-1);
      }
      return;
    }
    if (!suggestions.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (openHistoryBox !== box) {
        setOpenHistoryBox(box);
        setHistoryActiveIndex(0);
      } else {
        setHistoryActiveIndex(prev => (prev + 1) % suggestions.length);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (openHistoryBox !== box) {
        setOpenHistoryBox(box);
        setHistoryActiveIndex(suggestions.length - 1);
      } else {
        setHistoryActiveIndex(prev => (prev <= 0 ? suggestions.length - 1 : prev - 1));
      }
    } else if (event.key === 'Enter' && openHistoryBox === box && historyActiveIndex >= 0) {
      const picked = suggestions[historyActiveIndex];
      if (picked) {
        event.preventDefault();
        onRun(picked);
      }
    }
  }

  const isLive = mode === 'live';
  const isSearchMode = Boolean(searchTerm);

  const visibleItems = useMemo(() => {
    if (isSearchMode) return [];
    const matches = isLive && category ? (items as LiveChannelItem[]).filter(item => item.group === category) : items;
    const start = (page - 1) * PAGE_SIZE;
    return isLive ? matches.slice(start, start + PAGE_SIZE) : matches;
  }, [category, isLive, isSearchMode, items, page]);

  const totalMatchesCount = useMemo(() => {
    if (isLive && category) return (items as LiveChannelItem[]).filter(item => item.group === category).length;
    return items.length;
  }, [category, isLive, items]);

  const hasMore = useMemo(() => {
    if (isSearchMode) return false;
    return isLive ? totalMatchesCount > page * PAGE_SIZE : more;
  }, [isLive, isSearchMode, more, page, totalMatchesCount]);

  const categoryOptions = useMemo(() => {
    if (categories.length <= 1) return [];
    const vodSource = activeSource as VodSource | null;
    return vodSource?.categoryRequired ? categories : [{ id: '', name: '全部' }, ...categories];
  }, [activeSource, categories]);

  const vodActiveSource = !isLive ? (activeSource as VodSource | null) : null;
  const gridIsVod = isSearchMode ? !sourceSearch || !isLive : !isLive;

  return (
    <div className="cinema-backdrop flex min-h-dvh flex-col">
      {/* Sticky Frosted Topbar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#09090b]/82 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[1720px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:h-16 lg:flex-nowrap lg:py-0">
          <BrandLogo className="shrink-0" />

          {/* Global Search */}
          <form
            role="search"
            aria-label="全片源搜索"
            onSubmit={handleGlobalSearchSubmit}
            onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setOpenHistoryBox(prev => (prev === 'global' ? null : prev));
                setHistoryActiveIndex(-1);
              }
            }}
            className="relative order-3 w-full lg:order-2 lg:max-w-lg lg:flex-1"
          >
            <div className="relative flex items-center">
              <Search className="pointer-events-none absolute left-3.5 h-4 w-4 text-muted-foreground" />
              <Input
                ref={globalSearchInputRef}
                type="search"
                value={globalQuery}
                onFocus={() => {
                  setOpenHistoryBox('global');
                  setHistoryActiveIndex(-1);
                }}
                onClick={() => {
                  if (openHistoryBox !== 'global') {
                    setOpenHistoryBox('global');
                    setHistoryActiveIndex(-1);
                  }
                }}
                onKeyDown={e => handleSearchKeyDown(e, 'global', globalHistorySuggestions, runGlobalSearch)}
                onChange={e => {
                  const val = e.target.value;
                  setGlobalQuery(val);
                  setSearchFeedback('');
                  setOpenHistoryBox('global');
                  setHistoryActiveIndex(-1);
                  if (!val && searchTerm && !sourceSearch) resetAndLoad();
                }}
                placeholder="搜索全部片源与直播频道…"
                maxLength={100}
                autoComplete="off"
                enterKeyHint="search"
                className="h-10 rounded-xl bg-white/[0.05] pl-10 pr-24 border-white/10 focus-visible:bg-white/[0.08]"
              />
              {globalQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setGlobalQuery('');
                    setSearchFeedback('');
                    setHistoryActiveIndex(-1);
                    if (searchTerm && !sourceSearch) resetAndLoad();
                    globalSearchInputRef.current?.focus();
                  }}
                  aria-label="清空搜索"
                  className="absolute right-[4.3rem] rounded-md p-1 text-muted-foreground hover:bg-white/10 hover:text-foreground cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                className="absolute right-1.5 h-7 rounded-lg px-3 text-xs font-medium bg-white/10 hover:bg-primary hover:text-primary-foreground"
              >
                搜索
              </Button>
            </div>
            {searchFeedback ? (
              <div
                role="status"
                className="absolute left-0 top-[calc(100%+6px)] z-40 rounded-xl border border-white/12 bg-popover/95 px-3 py-2 text-xs text-muted-foreground shadow-xl backdrop-blur-xl"
              >
                {searchFeedback}
              </div>
            ) : (
              openHistoryBox === 'global' && (
                <SearchHistoryDropdown
                  items={globalHistorySuggestions}
                  activeIndex={historyActiveIndex}
                  onSelect={runGlobalSearch}
                  onRemove={handleRemoveSearchHistory}
                  onClear={handleClearSearchHistory}
                  onHoverIndex={setHistoryActiveIndex}
                />
              )
            )}
          </form>
        </div>
      </header>

      {/* Main Layout */}
      <div className="mx-auto flex w-full max-w-[1720px] flex-1 flex-col lg:flex-row">
        {/* Sidebar */}
        <aside
          aria-label="片源导航"
          className="border-b border-white/[0.08] bg-[#0b0b0f]/75 px-4 py-3 lg:sticky lg:top-16 lg:flex lg:h-[calc(100dvh-4rem)] lg:w-64 lg:shrink-0 lg:flex-col lg:border-b-0 lg:border-r lg:px-4 lg:py-5"
        >
          {/* Mode Switcher */}
          <div
            role="group"
            aria-label="播放类型"
            className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.08] bg-white/[0.03] p-1"
          >
            <button
              type="button"
              aria-pressed={!isLive}
              onClick={() => handleModeChange('vod')}
              className={cn(
                'flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-all cursor-pointer',
                !isLive
                  ? 'bg-primary text-primary-foreground shadow-md shadow-primary/20'
                  : 'text-muted-foreground hover:text-foreground hover:bg-white/[0.05]',
              )}
            >
              <Film className="h-4 w-4" />
              <span>点播</span>
              {config && (
                <span className={cn('text-[11px] opacity-75', !isLive && 'font-semibold')}>{config.sites.length}</span>
              )}
            </button>
            <button
              type="button"
              aria-pressed={isLive}
              onClick={() => handleModeChange('live')}
              className={cn(
                'flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-all cursor-pointer',
                isLive
                  ? 'bg-primary text-primary-foreground shadow-md shadow-primary/20'
                  : 'text-muted-foreground hover:text-foreground hover:bg-white/[0.05]',
              )}
            >
              <Tv className="h-4 w-4" />
              <span>直播</span>
              {config && (
                <span className={cn('text-[11px] opacity-75', isLive && 'font-semibold')}>{config.lives.length}</span>
              )}
            </button>
          </div>

          {/* Sources Section */}
          <div className="mt-3 flex min-h-0 flex-1 flex-col lg:mt-5">
            <div className="mb-2 flex items-center justify-between px-1">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {isLive ? '直播清单' : '点播片源'}
              </h2>
              <span className="text-[11px] text-zinc-500">{availableSources.length} 个可用</span>
            </div>

            {availableSources.length > 10 && (
              <div className="relative mb-2.5">
                <SlidersHorizontal className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="search"
                  placeholder="筛选片源…"
                  aria-label="筛选片源"
                  value={sourceFilter}
                  onChange={e => setSourceFilter(e.target.value)}
                  className="h-8 rounded-lg pl-8 text-xs bg-white/[0.03]"
                />
              </div>
            )}

            <div className="flex gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto lg:pr-1">
              {filteredSources.map(item => {
                const isSelected = item.id === selected[mode] && !isSearchMode;
                const vod = !isLive ? (item as VodSource) : null;
                const hasCloud = Boolean(vod?.quarkLogin || vod?.baiduLogin);
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => handleSelectSource(item.id)}
                    className={cn(
                      'group flex shrink-0 items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-sm transition-all cursor-pointer lg:w-full',
                      isSelected
                        ? 'border-primary/35 bg-primary/14 font-semibold text-primary shadow-sm'
                        : 'border-transparent bg-transparent text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100',
                    )}
                  >
                    <span className="truncate">{item.name}</span>
                    {hasCloud && (
                      <Cloud
                        className={cn(
                          'h-3.5 w-3.5 shrink-0',
                          isSelected ? 'text-primary' : 'text-zinc-500 group-hover:text-zinc-300',
                        )}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </aside>

        {/* Main Content */}
        <main className="min-w-0 flex-1 px-4 py-5 sm:px-6 lg:px-8 lg:py-7">
          {/* Compact Atmospheric Hero Banner */}
          <section className="relative overflow-hidden rounded-2xl border border-white/[0.09] bg-gradient-to-br from-[#16151c] via-[#111116] to-[#17130e] px-5 py-6 sm:px-7 sm:py-7">
            <div className="pointer-events-none absolute -right-20 -top-20 h-64 w-64 rounded-full bg-primary/15 blur-3xl" />
            <div className="pointer-events-none absolute -bottom-24 right-1/4 h-48 w-48 rounded-full bg-orange-500/10 blur-3xl" />

            <div className="relative flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
              <div className="space-y-2.5">
                {activeSource && (!isSearchMode || sourceSearch) && (
                  <div className="inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/12 px-3 py-1 text-xs font-medium text-primary">
                    <span className="h-1.5 w-1.5 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]" />
                    <span>{activeSource.name}</span>
                  </div>
                )}
                {isSearchMode && !sourceSearch && (
                  <div className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/12 px-3 py-1 text-xs font-medium text-primary">
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>全站聚合搜索</span>
                  </div>
                )}
                <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
                  {isSearchMode ? `“${searchTerm}”` : isLive ? '直播频道' : '点播片库'}
                </h1>
                <p aria-live="polite" className="text-sm text-muted-foreground">
                  {heroSummary}
                </p>
              </div>

              {/* Contextual Cloud Login Links */}
              {!isSearchMode && (vodActiveSource?.quarkLogin || vodActiveSource?.baiduLogin) && (
                <div className="flex flex-wrap items-center gap-2">
                  {vodActiveSource.quarkLogin && (
                    <Button variant="outline" size="sm" asChild className="rounded-xl">
                      <a href="/quark-login" target="_blank" rel="noopener">
                        <Cloud className="h-4 w-4 text-sky-400" />
                        夸克扫码登录
                      </a>
                    </Button>
                  )}
                  {vodActiveSource.baiduLogin && (
                    <Button variant="outline" size="sm" asChild className="rounded-xl">
                      <a href="/baidu-login" target="_blank" rel="noopener">
                        <Cloud className="h-4 w-4 text-blue-400" />
                        百度网盘扫码登录
                      </a>
                    </Button>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* Watch History Section */}
          {!isSearchMode && watchHistory.length > 0 && (
            <WatchHistorySection
              items={watchHistory}
              onOpen={handleOpenCard}
              onRemove={handleRemoveHistory}
              onClear={handleClearHistory}
            />
          )}

          {/* Library Section */}
          <section ref={librarySectionRef} aria-busy={loadingLibrary} className="mt-6 space-y-4">
            {/* Toolbar: Heading + Count + Source Search */}
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-lg font-semibold tracking-tight text-foreground">
                  {isSearchMode ? (sourceSearch ? `片源内搜索结果` : `搜索结果`) : isLive ? '全部频道' : '全部影片'}
                </h2>
                {isSearchMode
                  ? searchProgress && (
                      <Badge variant="secondary" className="font-normal">
                        {searching && <Loader2 className="h-3 w-3 animate-spin text-primary" />}
                        {searchProgress}
                      </Badge>
                    )
                  : !loadingLibrary &&
                    totalMatchesCount > 0 && (
                      <Badge variant="secondary" className="font-normal">
                        {totalMatchesCount} {isLive ? '个频道' : '条结果'}
                      </Badge>
                    )}
                {searching && (
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => searchAbortRef.current?.abort()}
                    className="h-7 rounded-lg px-2.5 text-xs"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    停止搜索
                  </Button>
                )}
                {isSearchMode && !searching && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setGlobalQuery('');
                      setSourceQuery('');
                      resetAndLoad();
                    }}
                    className="h-7 rounded-lg px-2.5 text-xs"
                  >
                    <X className="h-3.5 w-3.5" />
                    返回列表
                  </Button>
                )}
              </div>

              {/* Source-scoped search */}
              {activeSource && (!isSearchMode || sourceSearch) && (
                <form
                  role="search"
                  aria-label="片源内搜索"
                  onSubmit={handleSourceSearchSubmit}
                  onBlur={event => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setOpenHistoryBox(prev => (prev === 'source' ? null : prev));
                      setHistoryActiveIndex(-1);
                    }
                  }}
                  className="relative flex w-full items-center sm:w-72"
                >
                  <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-muted-foreground" />
                  <Input
                    type="search"
                    value={sourceQuery}
                    onFocus={() => {
                      setOpenHistoryBox('source');
                      setHistoryActiveIndex(-1);
                    }}
                    onClick={() => {
                      if (openHistoryBox !== 'source') {
                        setOpenHistoryBox('source');
                        setHistoryActiveIndex(-1);
                      }
                    }}
                    onKeyDown={e => handleSearchKeyDown(e, 'source', sourceHistorySuggestions, runSourceSearch)}
                    onChange={e => {
                      const val = e.target.value;
                      setSourceQuery(val);
                      setOpenHistoryBox('source');
                      setHistoryActiveIndex(-1);
                      if (!val && sourceSearch) resetAndLoad();
                    }}
                    placeholder={`在「${activeSource.name}」内搜索…`}
                    maxLength={100}
                    autoComplete="off"
                    enterKeyHint="search"
                    className="h-9 rounded-xl pl-8 pr-16 text-xs bg-white/[0.04]"
                  />
                  <Button
                    type="submit"
                    variant="ghost"
                    size="sm"
                    className="absolute right-1 h-7 rounded-lg px-2.5 text-xs text-foreground hover:bg-white/10"
                  >
                    搜索
                  </Button>
                  {openHistoryBox === 'source' && (
                    <SearchHistoryDropdown
                      items={sourceHistorySuggestions}
                      activeIndex={historyActiveIndex}
                      onSelect={runSourceSearch}
                      onRemove={handleRemoveSearchHistory}
                      onClear={handleClearSearchHistory}
                      onHoverIndex={setHistoryActiveIndex}
                      compact
                    />
                  )}
                </form>
              )}
            </div>

            {/* Category Chips */}
            {!isSearchMode && categoryOptions.length > 0 && (
              <div role="group" aria-label="分类" className="flex flex-wrap items-center gap-1.5">
                {categoryOptions.map(cat => {
                  const selectedCat = cat.id === category;
                  return (
                    <button
                      key={cat.id || '__all__'}
                      type="button"
                      aria-pressed={selectedCat}
                      onClick={() => handleCategoryChange(cat.id)}
                      className={cn(
                        'rounded-full border px-3.5 py-1.5 text-xs font-medium transition-all cursor-pointer',
                        selectedCat
                          ? 'border-primary/45 bg-primary/18 text-primary shadow-sm'
                          : 'border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:border-white/20 hover:bg-white/[0.08] hover:text-zinc-100',
                      )}
                    >
                      {cat.name}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Status / Error Message Banner */}
            {libraryMessage && (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/[0.09] bg-card/70 px-5 py-4 text-sm text-muted-foreground"
              >
                <span>{libraryMessage.text}</span>
                {libraryMessage.actionLabel && libraryMessage.onAction && (
                  <Button variant="outline" size="sm" onClick={libraryMessage.onAction}>
                    {libraryMessage.actionLabel}
                  </Button>
                )}
              </div>
            )}

            {/* Loading Skeletons */}
            {loadingLibrary && (
              <div
                className={cn(
                  'grid gap-3 sm:gap-4',
                  isLive
                    ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4'
                    : 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6',
                )}
              >
                {Array.from({ length: isLive ? 8 : 12 }).map((_, i) => (
                  <div key={i} className="overflow-hidden rounded-xl border border-white/[0.06] bg-card/50">
                    <Skeleton className={cn('w-full rounded-none', isLive ? 'aspect-[16/9]' : 'aspect-[2/3]')} />
                    <div className="space-y-2 p-3">
                      <Skeleton className="h-4 w-4/5" />
                      <Skeleton className="h-3 w-1/2" />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Cards Grid */}
            {!loadingLibrary && (isSearchMode ? searchResults.length > 0 : visibleItems.length > 0) && (
              <div
                className={cn(
                  'grid gap-3 sm:gap-4',
                  gridIsVod
                    ? 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6'
                    : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4',
                )}
              >
                {isSearchMode
                  ? searchResults.map(entry => {
                      const label = [entry.source.name, entry.qualifier].filter(Boolean).join(' · ');
                      const href = watchUrl(entry.item.id, entry.live, entry.source);
                      const poster = entry.live
                        ? undefined
                        : {
                            sourceKeyOrId: entry.source.key || entry.source.id,
                            mediaId: entry.item.id,
                            image: (entry.item as VodCatalogItem).image,
                          };
                      return (
                        <MediaCard
                          key={entry.key}
                          item={entry.item}
                          live={entry.live}
                          href={href}
                          sourceLabel={label}
                          onOpen={(event, targetHref) => handleOpenCard(event, targetHref, poster)}
                        />
                      );
                    })
                  : activeSource &&
                    visibleItems.map(item => {
                      const href = watchUrl(item.id, isLive, activeSource);
                      const poster = isLive
                        ? undefined
                        : {
                            sourceKeyOrId: activeSource.key || activeSource.id,
                            mediaId: item.id,
                            image: (item as VodCatalogItem).image,
                          };
                      return (
                        <MediaCard
                          key={item.id}
                          item={item}
                          live={isLive}
                          href={href}
                          onOpen={(event, targetHref) => handleOpenCard(event, targetHref, poster)}
                        />
                      );
                    })}
              </div>
            )}

            {/* Pagination */}
            {!loadingLibrary && !isSearchMode && (page > 1 || hasMore) && (
              <div className="flex items-center justify-center gap-3 pt-4">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page === 1}
                  onClick={() => handlePageStep(-1)}
                  className="rounded-xl px-4"
                >
                  <ChevronLeft className="h-4 w-4" />
                  上一页
                </Button>
                <span className="rounded-xl border border-white/[0.08] bg-white/[0.03] px-4 py-1.5 text-xs font-medium text-muted-foreground tabular-nums">
                  第 {page} 页
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!hasMore}
                  onClick={() => handlePageStep(1)}
                  className="rounded-xl px-4"
                >
                  下一页
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            )}
          </section>
        </main>
      </div>
    </div>
  );
}
