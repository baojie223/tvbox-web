import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCueOffset, clampSubtitleOffset, parseSubtitleCues, subtitleTrackKey } from '../web/src/lib/subtitles.ts';

test('parseSubtitleCues parses SRT and WebVTT with BOM, cue settings, and multiline text', () => {
  const srt =
    '\uFEFF1\r\n00:00:01,500 --> 00:00:04,000\r\n第一行\r\n第二行\r\n\r\n2\r\n00:00:05,000 --> 00:00:04,000\r\ninvalid range\r\n';
  assert.deepEqual(parseSubtitleCues(srt, 'srt'), [{ start: 1.5, end: 4, text: '第一行\n第二行' }]);

  const vtt = 'WEBVTT\n\nNOTE comment\n\n00:01:02.250 --> 00:01:05.500 align:start position:10%\nHello world\n';
  assert.deepEqual(parseSubtitleCues(vtt, 'vtt'), [{ start: 62.25, end: 65.5, text: 'Hello world' }]);
});

test('parseSubtitleCues parses ASS/SSA dialogue lines and strips override tags', () => {
  const ass = [
    '[Script Info]',
    'Title: Demo',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:10.50,0:00:13.25,Default,,0,0,0,,{\\an8}你好\\N世界, 朋友',
  ].join('\n');
  assert.deepEqual(parseSubtitleCues(ass, 'ass'), [{ start: 10.5, end: 13.25, text: '你好\n世界, 朋友' }]);
});

test('applyCueOffset shifts cues relative to original timings and clamps offset', () => {
  assert.equal(clampSubtitleOffset(-50), -30);
  assert.equal(clampSubtitleOffset(50), 30);
  assert.equal(clampSubtitleOffset(Number.NaN), 0);
  assert.equal(subtitleTrackKey('zh-Hans', '简体中文'), '["zh-Hans","简体中文"]');

  const cue1 = { startTime: 1, endTime: 3 };
  const cue2 = { startTime: 10, endTime: 12 };
  const tracks = [{ cues: [cue1, cue2] }];
  const cache = new WeakMap();

  applyCueOffset(tracks, cache, -2);
  assert.deepEqual(cue1, { startTime: 0, endTime: 1 });
  assert.deepEqual(cue2, { startTime: 8, endTime: 10 });

  applyCueOffset(tracks, cache, 1.5);
  assert.deepEqual(cue1, { startTime: 2.5, endTime: 4.5 });
  assert.deepEqual(cue2, { startTime: 11.5, endTime: 13.5 });

  applyCueOffset(tracks, cache, 0);
  assert.deepEqual(cue1, { startTime: 1, endTime: 3 });
  assert.deepEqual(cue2, { startTime: 10, endTime: 12 });
});
