import { Hono } from 'hono';
import {
  baiduAccount,
  BaiduLoginError,
  clearBaiduAccount,
  createBaiduLogin,
  pollBaiduLogin,
  restoreBaiduAccount,
} from './baidu-auth.mjs';
import { baiduMediaUrl, readBaiduManifest, readBaiduSubtitle } from './baidu-media.mjs';
import {
  clearQuarkAccount,
  createQuarkLogin,
  pollQuarkLogin,
  quarkAccount,
  QuarkLoginError,
  restoreQuarkAccount,
} from './quark-auth.mjs';
import { AppError } from '../http/response.mjs';
import { parseJsonBody, pollBodySchema } from '../http/schemas.mjs';
import { readBody } from '../http/upstream.mjs';
import { playback, rewritePlaylist } from '../media/media.mjs';

export function restoreAccounts() {
  return Promise.all([restoreQuarkAccount(), restoreBaiduAccount()]);
}

export function cloudErrorAction(error) {
  return error instanceof QuarkLoginError || error instanceof BaiduLoginError ? error.action : undefined;
}

export function createCloudRoutes() {
  const routes = new Hono();

  routes.get('/baidu/status', c => c.json({ loggedIn: !!baiduAccount() }));

  routes.on(['GET', 'HEAD'], '/baidu/manifest', c => {
    const manifest = readBaiduManifest(c.req.query('id') ?? null);
    if (!manifest) return c.body(null, 410);
    const { text, base, headers, session, expires } = manifest;
    const headersOut = { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' };
    if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers: headersOut });
    const body = rewritePlaylist(text, base, url =>
      baiduMediaUrl(url) ? playback({ url, headers, baiduSession: session, expires }).url : '/media/unavailable',
    );
    return new Response(body, { status: 200, headers: headersOut });
  });

  routes.get('/baidu/subtitle', async c => {
    const { response, name } = await readBaiduSubtitle(c.req.query('id') ?? null, c.req.raw.signal);
    const bytes = await readBody(response, 4 * 1024 * 1024);
    return c.json({ name, text: bytes.toString('utf8') });
  });

  routes.post('/baidu/login', async c => c.json(await createBaiduLogin()));

  routes.post('/baidu/poll', async c => {
    const { id } = await parseJsonBody(c, pollBodySchema, 1024, '无效的扫码请求。');
    return c.json(await pollBaiduLogin(id));
  });

  routes.post('/baidu/logout', async c => {
    await clearBaiduAccount();
    return c.json({ loggedIn: false });
  });

  routes.all('/baidu/*', c => {
    if (c.req.method !== 'POST') throw new AppError(405, '此操作需要 POST 请求。');
    throw new AppError(404, '找不到百度操作。');
  });

  routes.get('/quark/status', c => c.json({ loggedIn: !!quarkAccount() }));

  routes.post('/quark/login', async c => c.json(await createQuarkLogin()));

  routes.post('/quark/poll', async c => {
    const { id } = await parseJsonBody(c, pollBodySchema, 1024, '无效的扫码请求。');
    return c.json(await pollQuarkLogin(id));
  });

  routes.post('/quark/logout', async c => {
    await clearQuarkAccount();
    return c.json({ loggedIn: false });
  });

  routes.all('/quark/*', c => {
    if (c.req.method !== 'POST') throw new AppError(405, '此操作需要 POST 请求。');
    throw new AppError(404, '找不到夸克操作。');
  });

  return routes;
}
