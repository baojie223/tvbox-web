import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { stream } from 'hono/streaming';
import { cloudErrorAction, createCloudRoutes, restoreAccounts } from './src/cloud/routes.mjs';
import { networkAccess } from './src/http/access.mjs';
import { AppError } from './src/http/response.mjs';
import {
  catalogQuerySchema,
  configBodySchema,
  detailQuerySchema,
  parseJsonBody,
  parseQuery,
  playQuerySchema,
  searchModeSchema,
  searchQuerySchema,
} from './src/http/schemas.mjs';
import { playback, sendMedia } from './src/media/media.mjs';
import { inspectCompatibleMedia } from './src/media/media-compat.mjs';
import { mediaSearchSources, searchSubscription, searchWithinSource } from './src/sources/search.mjs';
import {
  createBuiltInSites,
  defaultConfig,
  isBaiduSource,
  isQuarkSource,
  readCatalog,
  readChannels,
  readConfig,
  readDetail,
  readEpisode,
} from './src/sources/sources.mjs';

const clientDir = fileURLToPath(new URL('dist/client', import.meta.url));
const spaRoutes = new Set(['/', '/watch', '/quark-login', '/baidu-login']);
const securityHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' https: http: data:; media-src 'self' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.json', 'application/json; charset=utf-8'],
  ['.woff2', 'font/woff2'],
]);

async function serveClient(pathname) {
  const relativePath = spaRoutes.has(pathname) ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(clientDir, relativePath);
  if (resolved !== clientDir && !resolved.startsWith(clientDir + path.sep)) {
    return new Response(null, { status: 403 });
  }
  try {
    const data = await readFile(resolved);
    const contentType = mimeTypes.get(path.extname(resolved).toLowerCase()) ?? 'application/octet-stream';
    const headers = { 'Content-Type': contentType };
    if (pathname.startsWith('/assets/')) {
      headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    }
    return new Response(data, { status: 200, headers });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (spaRoutes.has(pathname)) {
        return new Response('前端尚未构建，请先运行 pnpm run build 或使用 pnpm dev。', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      return new Response(null, { status: 404 });
    }
    throw error;
  }
}

export function createApp({ getInternalOrigin = () => 'http://127.0.0.1:4380' } = {}) {
  const configs = new Map();
  const configIds = new Map();
  const probeCache = new Map();

  async function channelsFor(config, liveId) {
    const live = config.lives.find(item => item.id === liveId && item.url);
    if (!live) throw new AppError(404, '找不到这条直播清单。');
    if (!live.cache || Date.now() > live.cache.expires) {
      live.cache = { expires: Date.now() + 5 * 60_000, pending: readChannels(live) };
      try {
        return await live.cache.pending;
      } catch (error) {
        delete live.cache;
        throw error;
      }
    }
    return live.cache.pending;
  }

  function requireConfig(c) {
    const config = configs.get(c.req.query('config'));
    if (!config) throw new AppError(404, '订阅已过期，请重新加载。');
    return config;
  }

  function requireSite(config, c) {
    const site = config.sites.find(item => item.id === c.req.query('source') && item.kind);
    if (!site) throw new AppError(404, '找不到这条点播线路。');
    return site;
  }

  function formatConfig(id, config) {
    return {
      id,
      lives: config.lives.filter(item => item.url).map(({ id: liveId, name, key }) => ({ id: liveId, name, key })),
      sites: config.sites
        .filter(item => item.kind)
        .map(site => ({
          id: site.id,
          key: site.key,
          name: site.name,
          searchable: site.searchable,
          categoryRequired: site.kind === 'yidong' || isQuarkSource(site),
          quarkLogin: isQuarkSource(site) || undefined,
          baiduLogin: isBaiduSource(site) || undefined,
        })),
      unavailable: [
        ...config.sites.filter(item => !item.kind).map(({ name, reason }) => ({ name, reason })),
        ...config.lives.filter(item => !item.url).map(({ name }) => ({ name, reason: '需要 TVBox 本机服务' })),
      ],
    };
  }

  async function loadConfig(url, { fallbackSites } = {}) {
    const cached = configIds.get(url);
    let id = cached?.id;
    let config = cached?.until > Date.now() ? configs.get(id) : undefined;
    if (!config) {
      let ttl = 120_000;
      try {
        config = await readConfig(url);
      } catch (error) {
        if (!fallbackSites) throw error;
        config = { lives: [], sites: fallbackSites() };
        ttl = 5_000;
      }
      id = randomUUID();
      if (configs.size >= 24) configs.delete(configs.keys().next().value);
      if (configIds.size >= 24) configIds.delete(configIds.keys().next().value);
      configs.set(id, config);
      configIds.set(url, { id, until: Date.now() + ttl });
    }
    return formatConfig(id, config);
  }

  const app = new Hono();

  app.use('*', async (c, next) => {
    await next();
    for (const [key, value] of Object.entries(securityHeaders)) {
      if (!c.res.headers.has(key)) c.res.headers.set(key, value);
    }
  });

  app.route('/api', createCloudRoutes());

  app.get('/api/config', async c => c.json(await loadConfig(defaultConfig, { fallbackSites: createBuiltInSites })));

  app.post('/api/config', async c => {
    const { url } = await parseJsonBody(c, configBodySchema, 8192, '请输入 TVBox 配置地址。');
    return c.json(await loadConfig(url));
  });

  app.get('/api/default', c => c.json({ url: defaultConfig }));

  app.get('/api/search', c => {
    const config = requireConfig(c);
    const { q: keyword, source, mode } = parseQuery(c, searchQuerySchema, '请输入搜索词。');
    let target;
    if (source !== undefined) {
      const parsedMode = searchModeSchema.safeParse(mode);
      if (!parsedMode.success) throw new AppError(400, '请选择片源类型。');
      target = mediaSearchSources(config).find(
        item => item.source.id === source && item.live === (parsedMode.data === 'live'),
      );
      if (!target) throw new AppError(404, '找不到可搜索的片源。');
    }
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    return stream(c, async s => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      s.onAbort(abort);
      c.req.raw.signal.addEventListener('abort', abort, { once: true });
      const { signal } = controller;
      const emit = async event => {
        if (signal.aborted) return;
        await s.write(JSON.stringify(event) + '\n');
      };
      if (target) await searchWithinSource(config, { ...target, keyword, signal }, channelsFor, emit);
      else await searchSubscription(config, { keyword, signal }, channelsFor, emit);
    });
  });

  app.get('/api/channels', async c => {
    const config = requireConfig(c);
    const channels = await channelsFor(config, c.req.query('source'));
    return c.json(
      channels.map(({ id, name, logo, group, lines }) => ({ id, name, logo, group, lineCount: lines.length })),
    );
  });

  app.get('/api/live', async c => {
    const config = requireConfig(c);
    const channels = await channelsFor(config, c.req.query('source'));
    const channel = channels.find(item => item.id === c.req.query('id'));
    if (!channel) throw new AppError(404, '找不到此频道。');
    const lines = channel.lines.map((line, index) => ({
      name: `线路 ${index + 1}`,
      episodes: [{ name: '直播', ...playback(line) }],
    }));
    return c.json({ title: channel.name, subtitle: channel.group, lines });
  });

  app.get('/api/catalog', async c => {
    const config = requireConfig(c);
    const site = requireSite(config, c);
    const query = parseQuery(c, catalogQuerySchema, '无效的分类查询参数。');
    return c.json(await readCatalog(site, query, c.req.raw.signal));
  });

  app.get('/api/detail', async c => {
    const config = requireConfig(c);
    const site = requireSite(config, c);
    const { id } = parseQuery(c, detailQuerySchema, '片源返回了无效的影片编号。');
    const detail = await readDetail(site, id, c.req.raw.signal);
    const lines = detail.lines.map(({ name, episodes }) => ({
      name,
      episodes: episodes.map(item => {
        const size = item.size ? { size: item.size } : {};
        return item.id ? { name: item.name, id: item.id, ...size } : { name: item.name, ...playback(item), ...size };
      }),
    }));
    return c.json({ ...detail, lines });
  });

  app.get('/api/play', async c => {
    const config = requireConfig(c);
    const site = requireSite(config, c);
    const { episode: id, quality, mobile: mobileParam } = parseQuery(c, playQuerySchema, '片源返回了无效的分集编号。');
    const startedAt = performance.now();
    const episode = await readEpisode(site, id, c.req.raw.signal, quality ?? null);
    const resolvedAt = performance.now();
    const quark = isQuarkSource(site) && !id.startsWith('baidu:');
    const preserveVideo = quark && mobileParam === 'original';
    if (episode.layout?.type === 'video/x-matroska' || episode.layout?.type === 'video/mp2t') {
      const origin = getInternalOrigin();
      const forceRemux = episode.layout.type === 'video/mp2t';
      const key = JSON.stringify([
        site.kind,
        id,
        episode.quarkSession ?? episode.baiduSession ?? 'guest',
        preserveVideo,
        forceRemux,
      ]);
      const cached = probeCache.get(key);
      let value = cached?.value;
      if (!cached || cached.until <= Date.now()) {
        value = await inspectCompatibleMedia(origin + playback(episode).url, c.req.raw.signal, {
          preserveVideo,
          forceRemux,
        });
        if (probeCache.size >= 128) probeCache.delete(probeCache.keys().next().value);
        probeCache.set(key, { value, until: Date.now() + 300_000 });
      }
      episode.compatible = value ?? undefined;
    }
    if (episode.baiduManifest) {
      return c.json({
        url: '/api/baidu/manifest?' + new URLSearchParams({ id: episode.baiduManifest }),
        hls: true,
        externalSubtitles: episode.externalSubtitles,
      });
    }
    c.header(
      'Server-Timing',
      `resolve;dur=${Math.round(resolvedAt - startedAt)}, probe;dur=${Math.round(performance.now() - resolvedAt)}`,
    );
    return c.json(playback(episode));
  });

  app.all('/api/*', c => {
    if (c.req.method !== 'GET') throw new AppError(405, '此操作不支持该请求方式。');
    throw new AppError(404, '页面不存在。');
  });

  app.get('*', c => serveClient(c.req.path));
  app.all('*', () => new Response(null, { status: 405 }));

  app.onError((error, c) => {
    const message = error instanceof SyntaxError ? '片源返回的数据格式有误。' : error.message;
    const action = cloudErrorAction(error);
    return c.json({ error: message, action }, error.status ?? 502);
  });

  return app;
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const port = Number(process.env.TVBOX_PORT || 4380);
  const loopback = '127.0.0.1';
  const access = networkAccess(process.env.TVBOX_LAN_IP, loopback);
  let server;
  const app = createApp({ getInternalOrigin: () => `http://${loopback}:${server.address().port}` });
  const handleApp = getRequestListener(app.fetch);

  server = createServer(async (req, res) => {
    const currentPort = server.address().port;
    const origin = access.origin(req, currentPort);
    if (!origin) return res.writeHead(403).end();
    const { pathname, searchParams } = new URL(req.url, origin);
    if (pathname.startsWith('/media/') && ['GET', 'HEAD'].includes(req.method)) {
      for (const [key, value] of Object.entries(securityHeaders)) res.setHeader(key, value);
      try {
        return await sendMedia(pathname.slice(7), req, res, `http://${loopback}:${currentPort}`, searchParams);
      } catch {
        if (res.destroyed) return;
        if (res.headersSent) return res.destroy();
        return res.writeHead(502).end();
      }
    }
    return handleApp(req, res);
  });

  server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用。请检查播放器是否已启动。` : error.message);
    process.exitCode = 1;
  });
  await restoreAccounts();
  server.listen(port, access.listenHost, () => {
    const url = `http://${loopback}:${server.address().port}`;
    console.log(`放映室已启动 · ${url}`);
    if (access.lanIp) console.log(`局域网地址 · http://${access.lanIp}:${server.address().port}`);
    if (process.platform === 'win32' && process.env.TVBOX_OPEN === '1') {
      const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
        stdio: 'ignore',
        windowsHide: true,
      });
      browser.on('error', () => console.log(`请在浏览器中打开 ${url}`));
      browser.unref();
    }
  });
}
