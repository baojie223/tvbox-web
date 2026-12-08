import type { StorageLike } from './watch-history.ts';

export const SEARCH_HISTORY_STORAGE_KEY = 'tvbox-search-history';
export const MAX_SEARCH_HISTORY = 12;
const MAX_KEYWORD_LENGTH = 100;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function normalizeKeyword(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_KEYWORD_LENGTH).trim();
}

function dedupeKey(keyword: string): string {
  return keyword.normalize('NFKC').toLowerCase();
}

export function readSearchHistory(storage: StorageLike | null = defaultStorage()): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(SEARCH_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const items: string[] = [];
    for (const entry of parsed) {
      const keyword = normalizeKeyword(entry);
      if (!keyword) continue;
      const key = dedupeKey(keyword);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(keyword);
      if (items.length >= MAX_SEARCH_HISTORY) break;
    }
    return items;
  } catch {
    return [];
  }
}

function writeSearchHistory(items: string[], storage: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_SEARCH_HISTORY)));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

export function addSearchHistory(keyword: string, storage: StorageLike | null = defaultStorage()): string[] {
  const existing = readSearchHistory(storage);
  const normalized = normalizeKeyword(keyword);
  if (!normalized) return existing;
  const targetKey = dedupeKey(normalized);
  const next = [normalized, ...existing.filter(item => dedupeKey(item) !== targetKey)].slice(0, MAX_SEARCH_HISTORY);
  writeSearchHistory(next, storage);
  return next;
}

export function removeSearchHistoryItem(keyword: string, storage: StorageLike | null = defaultStorage()): string[] {
  const existing = readSearchHistory(storage);
  const targetKey = dedupeKey(normalizeKeyword(keyword));
  if (!targetKey) return existing;
  const next = existing.filter(item => dedupeKey(item) !== targetKey);
  writeSearchHistory(next, storage);
  return next;
}

export function clearSearchHistory(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(SEARCH_HISTORY_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export function filterSearchHistory(items: string[], query: string): string[] {
  const term = dedupeKey(normalizeKeyword(query));
  if (!term) return items;
  return items.filter(item => dedupeKey(item).includes(term));
}
