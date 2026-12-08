import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildHistoryWatchUrl,
  clearWatchHistory,
  formatRelativeWatchedAt,
  MAX_WATCH_HISTORY,
  readWatchHistory,
  rememberMediaPoster,
  removeWatchHistoryItem,
  upsertWatchHistory,
  WATCH_HISTORY_STORAGE_KEY,
  watchProgressPercent,
  watchProgressStorageKey,
} from '../web/src/lib/watch-history.ts';

function memoryStorage() {
  const map = new Map();
  return {
    map,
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

test('upsertWatchHistory deduplicates, orders by updatedAt, preserves poster, and caps size', () => {
  const storage = memoryStorage();
  rememberMediaPoster('huajuan', '101', 'https://example.com/poster-101.jpg', storage);

  const first = upsertWatchHistory(
    {
      mediaId: '101',
      sourceId: 'huajuan',
      sourceKey: 'huajuan',
      sourceName: '花卷┃4K',
      title: '庆余年',
      line: '夸克原画',
      episode: '第 1 集',
      time: 120.4,
      duration: 2700,
      updatedAt: 1000,
    },
    storage,
  );
  assert.equal(first.length, 1);
  assert.equal(first[0].image, 'https://example.com/poster-101.jpg');

  upsertWatchHistory(
    {
      mediaId: '202',
      sourceId: 'wogg',
      sourceKey: 'wogg',
      sourceName: '玩偶┃4K',
      title: '三体',
      image: 'https://example.com/poster-202.jpg',
      line: '夸克原画',
      episode: '第 3 集',
      time: 540,
      duration: 3000,
      updatedAt: 2000,
    },
    storage,
  );

  // Updating 101 without passing image keeps its previously saved poster and moves it to the top.
  const updated = upsertWatchHistory(
    {
      mediaId: '101',
      sourceId: 'huajuan',
      sourceKey: 'huajuan',
      sourceName: '花卷┃4K',
      title: '庆余年',
      line: '夸克原画',
      episode: '第 2 集',
      time: 830,
      duration: 2700,
      updatedAt: 3000,
    },
    storage,
  );

  assert.equal(updated.length, 2);
  assert.equal(updated[0].mediaId, '101');
  assert.equal(updated[0].episode, '第 2 集');
  assert.equal(updated[0].time, 830);
  assert.equal(updated[0].image, 'https://example.com/poster-101.jpg');
  assert.equal(updated[1].mediaId, '202');

  for (let i = 0; i < MAX_WATCH_HISTORY + 5; i++) {
    upsertWatchHistory(
      {
        mediaId: `extra-${i}`,
        sourceId: 'labi',
        sourceKey: 'labi',
        sourceName: '蜡笔┃4K',
        title: `剧集 ${i}`,
        line: '百度网盘',
        episode: '第 1 集',
        time: 60,
        updatedAt: 10_000 + i,
      },
      storage,
    );
  }
  const capped = readWatchHistory(storage);
  assert.equal(capped.length, MAX_WATCH_HISTORY);
  assert.equal(capped[0].mediaId, `extra-${MAX_WATCH_HISTORY + 4}`);
});

test('buildHistoryWatchUrl encodes resume line, episode, time, and sourceKey', () => {
  const url = buildHistoryWatchUrl({
    key: '["huajuan","101"]',
    mediaId: '101',
    sourceId: 'huajuan',
    sourceKey: 'huajuan',
    sourceName: '花卷┃4K',
    title: '庆余年',
    line: '夸克原画',
    episode: '第 12 集',
    time: 745.8,
    duration: 2700,
    updatedAt: 1000,
  });

  const parsed = new URL(url, 'http://127.0.0.1:4380');
  assert.equal(parsed.pathname, '/watch');
  assert.equal(parsed.searchParams.get('id'), '101');
  assert.equal(parsed.searchParams.get('mode'), 'vod');
  assert.equal(parsed.searchParams.get('source'), 'huajuan');
  assert.equal(parsed.searchParams.get('sourceKey'), 'huajuan');
  assert.equal(parsed.searchParams.get('line'), '夸克原画');
  assert.equal(parsed.searchParams.get('episode'), '第 12 集');
  assert.equal(parsed.searchParams.get('time'), '745');
});

test('removeWatchHistoryItem and clearWatchHistory also clean matching progress keys', () => {
  const storage = memoryStorage();
  const [item1] = upsertWatchHistory(
    {
      mediaId: '101',
      sourceId: 'huajuan',
      sourceKey: 'huajuan',
      sourceName: '花卷┃4K',
      title: '剧一',
      line: '夸克原画',
      episode: '第 1 集',
      time: 90,
      updatedAt: 1000,
    },
    storage,
  );
  upsertWatchHistory(
    {
      mediaId: '202',
      sourceId: 'wogg',
      sourceKey: 'wogg',
      sourceName: '玩偶┃4K',
      title: '剧二',
      line: '夸克原画',
      episode: '第 2 集',
      time: 180,
      updatedAt: 2000,
    },
    storage,
  );

  const progress1 = watchProgressStorageKey('huajuan', '101');
  const progress2 = watchProgressStorageKey('wogg', '202');
  storage.setItem(progress1, JSON.stringify({ time: 90, line: '夸克原画', episode: '第 1 集' }));
  storage.setItem(progress2, JSON.stringify({ time: 180, line: '夸克原画', episode: '第 2 集' }));

  const remaining = removeWatchHistoryItem(item1.key, storage);
  assert.equal(remaining.length, 1);
  assert.equal(storage.getItem(progress1), null);
  assert.notEqual(storage.getItem(progress2), null);

  clearWatchHistory(storage);
  assert.deepEqual(readWatchHistory(storage), []);
  assert.equal(storage.getItem(progress2), null);
});

test('readWatchHistory tolerates corrupted JSON and formats progress/relative timestamps', () => {
  const storage = memoryStorage();
  storage.setItem(WATCH_HISTORY_STORAGE_KEY, '{broken json');
  assert.deepEqual(readWatchHistory(storage), []);

  assert.equal(watchProgressPercent({ time: 600, duration: 2400 }), 25);
  assert.equal(watchProgressPercent({ time: 300, duration: undefined }), null);

  const now = new Date('2026-12-08T12:00:00+08:00').getTime();
  assert.equal(formatRelativeWatchedAt(now - 20_000, now), '刚刚');
  assert.equal(formatRelativeWatchedAt(now - 15 * 60_000, now), '15 分钟前');
  assert.equal(formatRelativeWatchedAt(now - 3 * 3600_000, now), '3 小时前');
  assert.equal(formatRelativeWatchedAt(now - 26 * 3600_000, now), '昨天');
  assert.equal(formatRelativeWatchedAt(now - 4 * 24 * 3600_000, now), '4 天前');
});
