import { AppError } from '../src/http/response.mjs';
import { clearQuarkAccount, createQuarkLogin, pollQuarkLogin, quarkAccount, QuarkLoginError, withQuarkState } from '../src/cloud/quark-auth.mjs';
import { mediaSearchSources, searchSubscription, searchWithinSource } from '../src/sources/search.mjs';
import { defaultConfig, isQuarkSource, readCatalog, readChannels, readDetail, readEpisode } from '../src/sources/sources.mjs';
import { assets } from 'tvbox-assets';
import { signingKey } from './crypto.mjs';
import { mediaGrant, openMedia, serveMedia } from './media.mjs';
import { loadSubscription, saveSubscription, useQuarkState } from './state.mjs';
import { readBody } from './upstream.mjs';

const security = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' https: http: data:; media-src 'self' blob:; worker-src 'self' blob:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const json = (data, status = 200) => Response.json(data, { status, headers: security });
const channelSummary = ({ id, name, logo, group, lines }) => ({ id, name, logo, group, lineCount: lines.length });

async function channelsFor(config, id) {
  const live = config.lives.find(source => source.id === id && source.url);
  if (!live) throw new AppError(404, '找不到这条直播清单。');
  return readChannels(live);
}

async function search(config, params, request) {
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
  const channel = new TransformStream();
  const writer = channel.writable.getWriter();
  const abort = new AbortController();
  const signal = AbortSignal.any([request.signal, abort.signal, AbortSignal.timeout(50_000)]);
  const encoder = new TextEncoder();
  const emit = event => writer.write(encoder.encode(JSON.stringify(event) + '\n'));
  writer.closed.catch(() => abort.abort());
  const run = target
    ? searchWithinSource(config, { ...target, keyword, signal }, channelsFor, emit)
    : searchSubscription(config, { keyword, signal }, channelsFor, emit);
  run.then(() => writer.close(), error => writer.abort(error)).catch(() => {});
  return new Response(channel.readable, { headers: { ...security, 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
}

async function bodyJson(request, max) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AppError(415, '请使用 JSON 请求。');
  }
  return JSON.parse(await readBody(request.body, max));
}

async function quarkApi(request, path) {
  if (path === '/api/quark/status' && request.method === 'GET') return json({ loggedIn: !!quarkAccount() });
  if (request.method !== 'POST') throw new AppError(405, '此操作需要 POST 请求。');
  const { id } = await bodyJson(request, 1024);
  if (path === '/api/quark/login') return json(await createQuarkLogin());
  if (path === '/api/quark/logout') {
    await clearQuarkAccount();
    return json({ loggedIn: false });
  }
  if (path === '/api/quark/poll') {
    if (typeof id !== 'string') throw new AppError(400, '无效的扫码请求。');
    return json(await pollQuarkLogin(id));
  }
  throw new AppError(404, '找不到夸克操作。');
}

async function api(request, env, path, params, viewer, key) {
  if (path === '/api/default' && request.method === 'GET') return json({ url: defaultConfig });
  if (path.startsWith('/api/quark/')) {
    return useQuarkState(env.DB, viewer, key, () => quarkApi(request, path));
  }
  if (path === '/api/config' && request.method === 'POST') {
    const { url } = await bodyJson(request, 8192);
    if (typeof url !== 'string' || url.length > 4096) throw new AppError(400, '请输入 TVBox 配置地址。');
    const config = await saveSubscription(env.DB, viewer, url);
    return json({
      id: config.id,
      lives: config.lives.filter(item => item.url).map(({ id, name, key }) => ({ id, name, key })),
      sites: config.sites.filter(item => item.kind).map(site => ({
        id: site.id, key: site.key, name: site.name, searchable: site.searchable,
        categoryRequired: site.kind === 'yidong' || isQuarkSource(site),
        quarkLogin: isQuarkSource(site) || undefined,
      })),
      unavailable: [
        ...config.sites.filter(item => !item.kind).map(({ name, reason }) => ({ name, reason })),
        ...config.lives.filter(item => !item.url).map(({ name }) => ({ name, reason: '需要 TVBox 本机服务' })),
      ],
    });
  }
  if (request.method !== 'GET') throw new AppError(405, '此操作不支持该请求方式。');
  const config = await loadSubscription(env.DB, viewer, params.get('config'));
  if (!config) throw new AppError(404, '订阅已过期，请重新加载。');
  if (path === '/api/search') return search(config, params, request);
  if (path === '/api/channels') return json((await channelsFor(config, params.get('source'))).map(channelSummary));
  const playback = item => mediaGrant(item, viewer, key);
  if (path === '/api/live') {
    const channels = await channelsFor(config, params.get('source'));
    const channel = channels.find(item => item.id === params.get('id'));
    if (!channel) throw new AppError(404, '找不到此频道。');
    const lines = channel.lines.map((line, index) => ({
      name: '线路 ' + (index + 1), episodes: [{ name: '直播', ...playback(line) }],
    }));
    return json({ title: channel.name, subtitle: channel.group, lines });
  }
  const site = config.sites.find(item => item.id === params.get('source') && item.kind);
  if (!site) throw new AppError(404, '找不到这条点播线路。');
  if (path === '/api/catalog') {
    return json(await readCatalog(site, {
      category: (params.get('category') ?? '').slice(0, 128),
      search: (params.get('search') ?? '').trim().slice(0, 100),
      page: Math.max(1, Math.min(1000, Math.trunc(Number(params.get('page'))) || 1)),
    }, request.signal));
  }
  if (path === '/api/detail') {
    const id = params.get('id') ?? '';
    if (!id || id.length > 8192) throw new AppError(400, '片源返回了无效的影片编号。');
    const detail = await withQuarkState({}, () => readDetail(site, id, request.signal));
    const lines = detail.lines.map(({ name, episodes }) => ({
      name, episodes: episodes.map(item => item.id ? { name: item.name, id: item.id } : { name: item.name, ...playback(item) }),
    }));
    return json({ ...detail, lines });
  }
  if (path === '/api/play') {
    const id = params.get('episode') ?? '';
    if (!id || id.length > 8192) throw new AppError(400, '片源返回了无效的分集编号。');
    return useQuarkState(env.DB, viewer, key, async () => json(playback(await readEpisode(site, id, request.signal))));
  }
  throw new AppError(404, '页面不存在。');
}

export default {
  async fetch(request, env, ctx) {
    const { origin, pathname, searchParams } = new URL(request.url);
    const file = assets[pathname];
    if (file && ['GET', 'HEAD'].includes(request.method)) {
      return new Response(request.method === 'HEAD' ? null : file[1], { headers: { ...security, 'Content-Type': file[0] } });
    }
    if (!pathname.startsWith('/api/') && !pathname.startsWith('/media/')) return new Response(null, { status: 404 });
    const viewer = request.headers.get('oai-authenticated-user-id');
    if (!viewer) return json({ error: '请先登录这个私有站点。' }, 401);
    if (request.method === 'POST' && request.headers.get('origin') !== origin) return json({ error: '拒绝跨站请求。' }, 403);
    try {
      const key = signingKey(env);
      if (pathname.startsWith('/api/')) {
        const result = api(request, env, pathname, searchParams, viewer, key);
        // Keep a subscription refresh useful when the browser navigates away.
        if (pathname === '/api/config') ctx?.waitUntil(result.catch(() => {}));
        return await result;
      }
      if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
      const grant = openMedia(pathname.slice('/media/'.length), viewer, key);
      if (!grant) return new Response(null, { status: 404 });
      const play = () => serveMedia(request, grant, viewer, key);
      return await (grant.quarkSession ? useQuarkState(env.DB, viewer, key, play) : play());
    } catch (error) {
      if (pathname.startsWith('/media/')) return new Response(null, { status: 502 });
      const message = error instanceof SyntaxError ? '片源返回的数据格式有误。' : error.message;
      return json({ error: message, action: error instanceof QuarkLoginError ? error.action : undefined }, error.status ?? 502);
    }
  },
};
