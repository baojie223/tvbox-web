import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cloudErrorAction, handleCloudRequest, restoreAccounts } from './src/cloud/routes.mjs';
import { networkAccess } from './src/http/access.mjs';
import { AppError, json } from './src/http/response.mjs';
import { readBody } from './src/http/upstream.mjs';
import { playback, sendMedia } from './src/media/media.mjs';
import { inspectCompatibleMedia, inspectMobileMedia } from './src/media/media-compat.mjs';
import { mediaSearchSources, searchSubscription, searchWithinSource } from './src/sources/search.mjs';
import { defaultConfig, isBaiduSource, isQuarkSource, readCatalog, readChannels, readConfig, readDetail, readEpisode } from './src/sources/sources.mjs';

const files = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/watch', ['public/watch.html', 'text/html; charset=utf-8']],
  ['/watch.js', ['public/watch.js', 'text/javascript; charset=utf-8']],
  ['/watch.css', ['public/watch.css', 'text/css; charset=utf-8']],
  ['/watch-subtitles.js', ['public/watch-subtitles.js', 'text/javascript; charset=utf-8']],
  ['/ui.js', ['public/ui.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['public/app.js', 'text/javascript; charset=utf-8']],
  ['/compatible-playback.js', ['public/compatible-playback.js', 'text/javascript; charset=utf-8']],
  ['/embedded-subtitles.js', ['public/embedded-subtitles.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['public/styles.css', 'text/css; charset=utf-8']],
  ['/hls.js', ['node_modules/hls.js/dist/hls.min.js', 'text/javascript; charset=utf-8']],
  ['/quark-login', ['public/quark-login.html', 'text/html; charset=utf-8']],
  ['/baidu-login', ['public/baidu-login.html', 'text/html; charset=utf-8']],
  ['/cloud-login.js', ['public/cloud-login.js', 'text/javascript; charset=utf-8']],
]);
const configs = new Map();
const configIds = new Map();
const probeCache = new Map();
const port = Number(process.env.TVBOX_PORT || 4380);
const loopback = '127.0.0.1';
const access = networkAccess(process.env.TVBOX_LAN_IP, loopback, process.env.TVBOX_PUBLIC_ORIGIN);

async function channelsFor(config, liveId) {
  const live = config.lives.find(item => item.id === liveId && item.url);
  if (!live) throw new AppError(404, '找不到这条直播清单。');
  if (!live.cache || Date.now() > live.cache.expires) {
    live.cache = { expires: Date.now() + 5 * 60_000, pending: readChannels(live) };
    try { return await live.cache.pending; }
    catch (error) { delete live.cache; throw error; }
  }
  return live.cache.pending;
}

async function api(req, res, path, params) {
  if (path.startsWith('/api/baidu/') || path.startsWith('/api/quark/')) return handleCloudRequest(req, res, path, params);
  if (path === '/api/config' && req.method === 'POST') {
    const { url } = JSON.parse((await readBody(req, 8192)).toString('utf8'));
    if (typeof url !== 'string' || url.length > 4096) throw new AppError(400, '请输入 TVBox 配置地址。');
    const cached = configIds.get(url);
    let id = cached?.id;
    let config = cached?.until > Date.now() ? configs.get(id) : undefined;
    if (!config) {
      config = await readConfig(url);
      id = randomUUID();
      if (configs.size >= 24) configs.delete(configs.keys().next().value);
      if (configIds.size >= 24) configIds.delete(configIds.keys().next().value);
      configs.set(id, config);
      configIds.set(url, { id, until: Date.now() + 120_000 });
    }
    return json(res, {
      id,
      lives: config.lives.filter(item => item.url).map(({ id, name, key }) => ({ id, name, key })),
      sites: config.sites.filter(item => item.kind).map(site => ({
        id: site.id, key: site.key, name: site.name, searchable: site.searchable,
        categoryRequired: site.kind === 'yidong' || isQuarkSource(site),
        quarkLogin: isQuarkSource(site) || undefined,
        baiduLogin: isBaiduSource(site) || undefined,
      })),
      unavailable: [
        ...config.sites.filter(item => !item.kind).map(({ name, reason }) => ({ name, reason })),
        ...config.lives.filter(item => !item.url).map(({ name }) => ({ name, reason: '需要 TVBox 本机服务' })),
      ],
    });
  }
  if (req.method !== 'GET') throw new AppError(405, '此操作不支持该请求方式。');
  if (path === '/api/default') return json(res, { url: defaultConfig });
  const config = configs.get(params.get('config'));
  if (!config) throw new AppError(404, '订阅已过期，请重新加载。');
  if (path === '/api/search') {
    const keyword = (params.get('q') ?? '').trim().slice(0, 100);
    if (!keyword) throw new AppError(400, '请输入搜索词。');
    let target;
    if (params.has('source')) {
      const mode = params.get('mode');
      if (!['live', 'vod'].includes(mode)) throw new AppError(400, '请选择片源类型。');
      target = mediaSearchSources(config).find(({ source, live }) =>
        source.id === params.get('source') && live === (mode === 'live'));
      if (!target) throw new AppError(404, '找不到可搜索的片源。');
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const { signal } = controller;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
    const emit = async event => {
      if (signal.aborted) return;
      if (!res.write(JSON.stringify(event) + '\n')) {
        await once(res, 'drain', { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    };
    if (target) await searchWithinSource(config, { ...target, keyword, signal }, channelsFor, emit);
    else await searchSubscription(config, { keyword, signal }, channelsFor, emit);
    if (!signal.aborted) res.end();
    return;
  }
  if (path === '/api/channels') {
    const channels = await channelsFor(config, params.get('source'));
    return json(res, channels.map(({ id, name, logo, group, lines }) => ({ id, name, logo, group, lineCount: lines.length })));
  }
  if (path === '/api/live') {
    const channels = await channelsFor(config, params.get('source'));
    const channel = channels.find(item => item.id === params.get('id'));
    if (!channel) throw new AppError(404, '找不到此频道。');
    const lines = channel.lines.map((line, index) => ({ name: `线路 ${index + 1}`, episodes: [{ name: '直播', ...playback(line) }] }));
    return json(res, { title: channel.name, subtitle: channel.group, lines });
  }
  const site = config.sites.find(item => item.id === params.get('source') && item.kind);
  if (!site) throw new AppError(404, '找不到这条点播线路。');
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  if (path === '/api/catalog') {
    const query = {
      category: (params.get('category') ?? '').slice(0, 128),
      search: (params.get('search') ?? '').trim().slice(0, 100),
      page: Math.max(1, Math.min(1000, Math.trunc(Number(params.get('page'))) || 1)),
    };
    return json(res, await readCatalog(site, query, controller.signal));
  }
  if (path === '/api/detail') {
    const id = params.get('id') ?? '';
    if (!id || id.length > 8192) throw new AppError(400, '片源返回了无效的影片编号。');
    const detail = await readDetail(site, id, controller.signal);
    const lines = detail.lines.map(({ name, episodes }) => ({
      name,
      episodes: episodes.map(item => item.id ? { name: item.name, id: item.id } : { name: item.name, ...playback(item) }),
    }));
    return json(res, { ...detail, lines });
  }
  if (path === '/api/play') {
    const id = params.get('episode') ?? '';
    if (!id || id.length > 8192) throw new AppError(400, '片源返回了无效的分集编号。');
    const startedAt = performance.now();
    const episode = await readEpisode(site, id, controller.signal, params.get('quality'));
    const resolvedAt = performance.now();
    const quark = isQuarkSource(site) && !id.startsWith('baidu:');
    const mobile = quark && params.get('mobile') === '1';
    const preserveVideo = quark && params.get('mobile') === 'original';
    if (mobile || episode.layout?.type === 'video/x-matroska') {
      const origin = `http://${loopback}:${server.address().port}`;
      const key = JSON.stringify([site.kind, id, episode.quarkSession ?? episode.baiduSession ?? 'guest', mobile, preserveVideo]);
      const cached = probeCache.get(key);
      let value = cached?.value;
      if (!cached || cached.until <= Date.now()) {
        const inspect = mobile ? inspectMobileMedia : inspectCompatibleMedia;
        value = await inspect(origin + playback(episode).url, controller.signal, { preserveVideo });
        if (probeCache.size >= 128) probeCache.delete(probeCache.keys().next().value);
        probeCache.set(key, { value, until: Date.now() + 300000 });
      }
      if (mobile) episode.mobileMedia = value;
      else episode.compatible = value ?? undefined;
    }
    if (episode.baiduManifest) return json(res, {
      url: '/api/baidu/manifest?' + new URLSearchParams({ id: episode.baiduManifest }), hls: true,
      externalSubtitles: episode.externalSubtitles,
    });
    res.setHeader('Server-Timing', `resolve;dur=${Math.round(resolvedAt - startedAt)}, probe;dur=${Math.round(performance.now() - resolvedAt)}`);
    return json(res, playback(episode));
  }
  throw new AppError(404, '页面不存在。');
}

const server = createServer(async (req, res) => {
  const currentPort = server.address().port;
  const origin = access.origin(req, currentPort);
  if (!origin) return res.writeHead(403).end();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https: http: data:; media-src 'self' blob:; worker-src 'self' blob:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    const { pathname, searchParams } = new URL(req.url, origin);
    if (pathname.startsWith('/api/')) return await api(req, res, pathname, searchParams);
    if (pathname.startsWith('/media/') && ['GET', 'HEAD'].includes(req.method)) {
      return await sendMedia(pathname.slice(7), req, res, `http://${loopback}:${currentPort}`, searchParams);
    }
    if (req.method !== 'GET') return res.writeHead(405).end();
    const file = files.get(pathname);
    if (!file) return res.writeHead(404).end();
    const data = await readFile(new URL(file[0], import.meta.url));
    res.writeHead(200, { 'Content-Type': file[1] }).end(data);
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (req.url.startsWith('/media/')) return res.writeHead(502).end();
    const message = error instanceof SyntaxError ? '片源返回的数据格式有误。' : error.message;
    const action = cloudErrorAction(error);
    json(res, { error: message, action }, error.status ?? 502);
  }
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
  if (access.publicOrigin) console.log(`Tailscale Serve 地址 · ${access.publicOrigin}`);
  if (process.platform === 'win32' && process.env.TVBOX_OPEN === '1') {
    const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', windowsHide: true });
    browser.on('error', () => console.log(`请在浏览器中打开 ${url}`));
    browser.unref();
  }
});
