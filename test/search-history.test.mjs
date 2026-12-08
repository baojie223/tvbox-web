import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addSearchHistory,
  clearSearchHistory,
  filterSearchHistory,
  MAX_SEARCH_HISTORY,
  readSearchHistory,
  removeSearchHistoryItem,
  SEARCH_HISTORY_STORAGE_KEY,
} from '../web/src/lib/search-history.ts';

function memoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

test('addSearchHistory trims, deduplicates case-insensitively, keeps newest first, and caps length', () => {
  const storage = memoryStorage();
  assert.deepEqual(addSearchHistory('   ', storage), []);

  addSearchHistory(' 庆余年 ', storage);
  addSearchHistory('Three Body', storage);
  const moved = addSearchHistory('three body', storage);
  assert.deepEqual(moved, ['three body', '庆余年']);

  for (let i = 0; i < MAX_SEARCH_HISTORY + 5; i++) {
    addSearchHistory(`关键词 ${i}`, storage);
  }
  const capped = readSearchHistory(storage);
  assert.equal(capped.length, MAX_SEARCH_HISTORY);
  assert.equal(capped[0], `关键词 ${MAX_SEARCH_HISTORY + 4}`);
});

test('removeSearchHistoryItem, clearSearchHistory, and filterSearchHistory work as expected', () => {
  const storage = memoryStorage();
  addSearchHistory('庆余年', storage);
  addSearchHistory('庆余年第二季', storage);
  addSearchHistory('三体', storage);

  assert.deepEqual(filterSearchHistory(readSearchHistory(storage), '庆余年'), ['庆余年第二季', '庆余年']);
  assert.deepEqual(filterSearchHistory(readSearchHistory(storage), ''), ['三体', '庆余年第二季', '庆余年']);

  const afterRemove = removeSearchHistoryItem('庆余年', storage);
  assert.deepEqual(afterRemove, ['三体', '庆余年第二季']);

  clearSearchHistory(storage);
  assert.deepEqual(readSearchHistory(storage), []);
});

test('readSearchHistory tolerates corrupted JSON and invalid entries', () => {
  const storage = memoryStorage();
  storage.setItem(SEARCH_HISTORY_STORAGE_KEY, '{bad json');
  assert.deepEqual(readSearchHistory(storage), []);

  storage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(['  三体  ', 123, '', '三体', '流浪地球']));
  assert.deepEqual(readSearchHistory(storage), ['三体', '流浪地球']);
});
