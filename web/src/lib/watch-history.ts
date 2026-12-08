export const WATCH_HISTORY_STORAGE_KEY = 'tvbox-watch-history';
export const POSTER_CACHE_STORAGE_KEY = 'tvbox-poster-cache';
export const MAX_WATCH_HISTORY = 30;
const MAX_POSTER_CACHE = 40;

export interface WatchHistoryItem {
  key: string;
  mediaId: string;
  sourceId: string;
  sourceKey?: string;
  sourceName: string;
  title: string;
  image?: string;
  line: string;
  episode: string;
  time: number;
  duration?: number;
  updatedAt: number;
}

export interface WatchHistoryUpdate {
  mediaId: string;
  sourceId: string;
  sourceKey?: string;
  sourceName: string;
  title: string;
  image?: string;
  line: string;
  episode: string;
  time: number;
  duration?: number;
  updatedAt?: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function watchHistoryKey(sourceKeyOrId: string, mediaId: string): string {
  return JSON.stringify([sourceKeyOrId, mediaId]);
}

export function watchProgressStorageKey(sourceKeyOrId: string, mediaId: string): string {
  return 'tvbox-progress:' + JSON.stringify([sourceKeyOrId, mediaId, false, 'default']);
}

function sanitizeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeHistoryItem(raw: unknown): WatchHistoryItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const mediaId = typeof item.mediaId === 'string' ? item.mediaId.trim() : '';
  const sourceId = typeof item.sourceId === 'string' ? item.sourceId.trim() : '';
  const sourceKey = typeof item.sourceKey === 'string' && item.sourceKey.trim() ? item.sourceKey.trim() : undefined;
  const sourceName = typeof item.sourceName === 'string' ? item.sourceName.trim() : '';
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  const line = typeof item.line === 'string' ? item.line : '';
  const episode = typeof item.episode === 'string' ? item.episode : '';
  const time = sanitizeNumber(item.time);
  const updatedAt = sanitizeNumber(item.updatedAt);

  if (!mediaId || (!sourceId && !sourceKey) || !title || !episode || time === undefined || updatedAt === undefined) {
    return null;
  }

  const duration = sanitizeNumber(item.duration);
  const image = typeof item.image === 'string' && item.image.trim() ? item.image.trim() : undefined;
  const effectiveSource = sourceKey || sourceId;

  return {
    key: watchHistoryKey(effectiveSource, mediaId),
    mediaId,
    sourceId: sourceId || effectiveSource,
    sourceKey,
    sourceName: sourceName || effectiveSource,
    title,
    image,
    line,
    episode,
    time,
    duration: duration && duration > 0 ? duration : undefined,
    updatedAt,
  };
}

export function readWatchHistory(storage: StorageLike | null = defaultStorage()): WatchHistoryItem[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(WATCH_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const items: WatchHistoryItem[] = [];
    for (const entry of parsed) {
      const normalized = normalizeHistoryItem(entry);
      if (!normalized || seen.has(normalized.key)) continue;
      seen.add(normalized.key);
      items.push(normalized);
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_WATCH_HISTORY);
  } catch {
    return [];
  }
}

function writeWatchHistory(items: WatchHistoryItem[], storage: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.setItem(WATCH_HISTORY_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_WATCH_HISTORY)));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

export function upsertWatchHistory(
  update: WatchHistoryUpdate,
  storage: StorageLike | null = defaultStorage(),
): WatchHistoryItem[] {
  const existing = readWatchHistory(storage);
  const effectiveSource = update.sourceKey?.trim() || update.sourceId.trim();
  const key = watchHistoryKey(effectiveSource, update.mediaId.trim());
  const previous = existing.find(item => item.key === key);
  const rememberedPoster =
    !update.image && !previous?.image ? getRememberedPoster(effectiveSource, update.mediaId, storage) : undefined;

  const nextItem = normalizeHistoryItem({
    ...update,
    image: update.image || previous?.image || rememberedPoster,
    updatedAt: update.updatedAt ?? Date.now(),
  });
  if (!nextItem) return existing;

  const next = [nextItem, ...existing.filter(item => item.key !== nextItem.key)]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_WATCH_HISTORY);
  writeWatchHistory(next, storage);
  return next;
}

export function removeWatchHistoryItem(
  key: string,
  storage: StorageLike | null = defaultStorage(),
): WatchHistoryItem[] {
  const existing = readWatchHistory(storage);
  const target = existing.find(item => item.key === key);
  const next = existing.filter(item => item.key !== key);
  writeWatchHistory(next, storage);
  if (target && storage) {
    try {
      storage.removeItem(watchProgressStorageKey(target.sourceKey || target.sourceId, target.mediaId));
    } catch {
      // Ignore storage failures.
    }
  }
  return next;
}

export function clearWatchHistory(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  const existing = readWatchHistory(storage);
  try {
    storage.removeItem(WATCH_HISTORY_STORAGE_KEY);
    for (const item of existing) {
      storage.removeItem(watchProgressStorageKey(item.sourceKey || item.sourceId, item.mediaId));
    }
  } catch {
    // Ignore storage failures.
  }
}

export function buildHistoryWatchUrl(item: WatchHistoryItem): string {
  const query = new URLSearchParams({
    id: item.mediaId,
    mode: 'vod',
    source: item.sourceId,
  });
  if (item.sourceKey) query.set('sourceKey', item.sourceKey);
  if (item.line) query.set('line', item.line);
  if (item.episode) query.set('episode', item.episode);
  if (item.time >= 1) query.set('time', String(Math.floor(item.time)));
  return '/watch?' + query;
}

export function watchProgressPercent(item: Pick<WatchHistoryItem, 'time' | 'duration'>): number | null {
  if (!item.duration || !Number.isFinite(item.duration) || item.duration <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((item.time / item.duration) * 100)));
}

export function formatRelativeWatchedAt(updatedAt: number, now = Date.now()): string {
  const diffMs = Math.max(0, now - updatedAt);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diffMs < minute) return '刚刚';
  if (diffMs < hour) return `${Math.floor(diffMs / minute)} 分钟前`;
  if (diffMs < day) return `${Math.floor(diffMs / hour)} 小时前`;
  const days = Math.floor(diffMs / day);
  if (days === 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  const date = new Date(updatedAt);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

interface PosterCacheEntry {
  image: string;
  at: number;
}

function readPosterCache(storage: StorageLike | null): Record<string, PosterCacheEntry> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(POSTER_CACHE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, PosterCacheEntry>) : {};
  } catch {
    return {};
  }
}

export function rememberMediaPoster(
  sourceKeyOrId: string,
  mediaId: string,
  image?: string,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage || !sourceKeyOrId || !mediaId || !image?.trim()) return;
  try {
    const cache = readPosterCache(storage);
    cache[watchHistoryKey(sourceKeyOrId, mediaId)] = { image: image.trim(), at: Date.now() };
    const entries = Object.entries(cache)
      .sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
      .slice(0, MAX_POSTER_CACHE);
    storage.setItem(POSTER_CACHE_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Ignore storage failures.
  }
}

export function getRememberedPoster(
  sourceKeyOrId: string,
  mediaId: string,
  storage: StorageLike | null = defaultStorage(),
): string | undefined {
  if (!storage || !sourceKeyOrId || !mediaId) return undefined;
  const cache = readPosterCache(storage);
  const entry = cache[watchHistoryKey(sourceKeyOrId, mediaId)];
  return typeof entry?.image === 'string' && entry.image.trim() ? entry.image.trim() : undefined;
}
