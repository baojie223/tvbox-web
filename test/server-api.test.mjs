import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../server.mjs';
import { builtInSites } from '../src/sources/sources.mjs';

test('Hono API validates request inputs with Zod and serves core endpoints', async () => {
  const app = createApp();

  const defaultRes = await app.request('/api/default');
  assert.equal(defaultRes.status, 200);
  assert.equal(defaultRes.headers.get('x-content-type-options'), 'nosniff');
  const defaultBody = await defaultRes.json();
  assert.equal(defaultBody.url, 'http://www.饭太硬.cc/tv');
  assert.deepEqual(
    builtInSites.map(site => site.kind),
    ['huajuan', 'wogg', 'labi', 'shandian', 'huban', 'kuaiying', 'yidong', 'jutou'],
  );

  const badConfig = await app.request('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 123 }),
  });
  assert.equal(badConfig.status, 400);
  assert.deepEqual(await badConfig.json(), { error: '请输入 TVBox 配置地址。' });

  const expired = await app.request('/api/search?config=missing&q=test');
  assert.equal(expired.status, 404);
  assert.deepEqual(await expired.json(), { error: '订阅已过期，请重新加载。' });

  const badPoll = await app.request('/api/quark/poll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 42 }),
  });
  assert.equal(badPoll.status, 400);
  assert.deepEqual(await badPoll.json(), { error: '无效的扫码请求。' });

  const badBaiduPoll = await app.request('/api/baidu/poll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(badBaiduPoll.status, 400);
  assert.deepEqual(await badBaiduPoll.json(), { error: '无效的扫码请求。' });

  const missingManifest = await app.request('/api/baidu/manifest?id=unknown');
  assert.equal(missingManifest.status, 410);

  const methodNotAllowed = await app.request('/api/default', { method: 'DELETE' });
  assert.equal(methodNotAllowed.status, 405);

  const unknownApi = await app.request('/api/does-not-exist');
  assert.equal(unknownApi.status, 404);
});
