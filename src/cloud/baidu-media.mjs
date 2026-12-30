import { randomUUID } from 'node:crypto';
import { baiduAccount, baiduAgent, BaiduLoginError } from './baidu-auth.mjs';
import { inspectMediaLayout } from '../media/media-layout.mjs';
import { httpUrl, upstream } from '../http/upstream.mjs';

const origin = 'https://pan.baidu.com';
const shortPattern = /^1[A-Za-z0-9_-]{5,127}$/;
const video = /\.(?:mp4|m4v|webm|mkv|mov|ts|m2ts|iso)$/i;
const directVideo = /\.(?:mp4|m4v|webm|mkv|mov|ts)$/i;
const disguisedVideoExtension = /\.(?:mp3|flac|wav|aac|ogg|m4a|png|jpe?g|webp|gif|bmp|pdf|txt|dat|bin|exe|apk|docx?)$/i;
const minDisguisedVideoSize = 100 * 1024 * 1024;

export function isBaiduVideoFile(entry) {
  const name = String(entry?.name ?? '');
  if (!name || entry?.dir) return false;
  if (video.test(name)) return true;
  const size = Number(entry?.size);
  return Number.isFinite(size) && size >= minDisguisedVideoSize && disguisedVideoExtension.test(name);
}
const textSubtitle = /\.(?:srt|vtt|ass|ssa)$/i;
const cache = new Map();
const pending = new Map();
const webSessions = new Map();
const originalLinks = new Map();
const files = new Map();
const fileIds = new Map();
const manifests = new Map();
const manifestLifetime = 20 * 60_000;
const webCookies = new Set([
  'BAIDUID',
  'BAIDUID_BFESS',
  'BDUSS',
  'BDUSS_BFESS',
  'STOKEN',
  'STOKEN_BFESS',
  'PTOKEN',
  'PTOKEN_BFESS',
  'BDCLND',
  'PANWEB',
  'PANPSC',
  'SCRC',
  'csrfToken',
]);
const web = { app_id: '250528', channel: 'chunlei', web: '1', clienttype: '0' };

export function baiduMediaUrl(value) {
  try {
    const url = httpUrl(value);
    return (
      url.protocol === 'https:' &&
      !url.port &&
      ['baidu.com', 'baidupcs.com'].some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))
    );
  } catch {
    return false;
  }
}

export function baiduShareAddress(value) {
  try {
    const url = httpUrl(value);
    const short = /^\/s\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    const password = url.searchParams.get('pwd') ?? '';
    if (
      url.hostname !== 'pan.baidu.com' ||
      url.port ||
      !shortPattern.test(short ?? '') ||
      !/^[A-Za-z0-9]{0,16}$/.test(password)
    )
      return null;
    return { short, password };
  } catch {
    return null;
  }
}

async function call(path, query, { body, cookie, referer, signal, agent = baiduAgent } = {}) {
  const url = new URL(path, origin);
  url.search = new URLSearchParams(query);
  const headers = { 'user-agent': agent };
  if (referer) headers.referer = referer;
  if (cookie) headers.cookie = cookie;
  if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
  const timeout = AbortSignal.timeout(12000);
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? new URLSearchParams(body) : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'manual',
  });
  return { response, url };
}

async function json(response) {
  if (!response.ok) throw new Error('百度网盘返回 HTTP ' + response.status + '。');
  const result = await response.json().catch(() => null);
  if (!result || !Number.isFinite(Number(result.errno))) throw new Error('百度网盘返回了无法识别的数据。');
  return result;
}

function checked(data, operation) {
  const code = Number(data.errno);
  if (code === 0) return data.data;
  if (code === -6) throw new BaiduLoginError('百度网盘需要有效登录，请扫码后重试。');
  if (code === 118 || code === 9019) throw new Error('百度网盘未向当前分享提供原文件地址（' + code + '）。');
  if (code === -20) throw new Error('百度网盘触发了下载验证（-20），请稍候重试或切换其他线路。');
  if (code === -12 || code === -62) throw new Error('百度分享提取码错误或需要验证（' + code + '）。');
  if (code === 2 || code === 140) throw new Error('百度分享不可访问，请确认链接和提取码（' + code + '）。');
  throw new Error('百度网盘' + operation + '失败（' + code + '）。');
}

function fileRecord(entry) {
  if (
    typeof entry.path !== 'string' ||
    !entry.path.startsWith('/') ||
    entry.path.length > 4096 ||
    typeof entry.server_filename !== 'string'
  )
    return null;
  const fid = String(entry.fs_id);
  if (!/^\d{1,19}$/.test(fid) || (typeof entry.fs_id === 'number' && !Number.isSafeInteger(entry.fs_id))) return null;
  const size = Number(entry.size);
  return {
    path: entry.path,
    name: entry.server_filename,
    fid,
    dir: Number(entry.isdir) === 1,
    ...(Number.isFinite(size) && size > 0 ? { size } : {}),
  };
}

async function walk(share, signal) {
  const viewer = baiduAccount();
  const referer = origin + '/s/' + share.short;
  const query = { channel: 'weixin', version: '2.2.2', clienttype: '25', web: '1' };
  const queue = [''];
  const visited = new Set(queue);
  const discovered = new Map();
  let meta;
  let requests = 0;
  for (const dir of queue) {
    const seenPages = new Set();
    for (let page = 1; ; page++) {
      if (++requests > 150) throw new Error('百度分享目录过大，无法在一次请求内读取。');
      const { response } = await call('/share/wxlist', query, {
        signal,
        agent: 'netdisk',
        cookie: [viewer?.cookie, 'ndut_fmt='].filter(Boolean).join('; '),
        body: {
          shorturl: share.short,
          pwd: share.password,
          root: dir ? '0' : '1',
          ...(dir ? { dir } : {}),
          num: '100',
          page,
        },
      });
      const data = checked(await json(response), '读取目录');
      if (!Array.isArray(data?.list)) throw new Error('百度网盘未返回分享文件列表。');
      if (!meta) {
        const uk = String(data.uk),
          shareId = String(data.shareid);
        if (!/^\d{1,16}$/.test(uk) || !/^\d{1,16}$/.test(shareId)) throw new Error('百度没有返回可用的分享标识。');
        meta = { uk, shareId, seckey: typeof data.seckey === 'string' ? data.seckey : '' };
      }
      const entries = data.list.map(fileRecord).filter(Boolean);
      const key = JSON.stringify(entries.map(f => f.path));
      if (seenPages.has(key)) break;
      seenPages.add(key);
      for (const entry of entries) {
        if (entry.dir) {
          if (!visited.has(entry.path)) {
            visited.add(entry.path);
            queue.push(entry.path);
          }
        } else if (isBaiduVideoFile(entry) || textSubtitle.test(entry.name)) discovered.set(entry.path, entry);
      }
      if (!data.has_more || !data.list.length || data.has_more === '0') break;
    }
  }
  return { referer, meta, entries: [...discovered.values()] };
}

function register(share, file) {
  const key = JSON.stringify([share.short, share.password, file.path]);
  let id = fileIds.get(key);
  if (!id) {
    id = 'baidu:' + randomUUID();
    fileIds.set(key, id);
  }
  files.set(id, { share, file });
  while (files.size > 8192) {
    const [oldId, old] = files.entries().next().value;
    files.delete(oldId);
    fileIds.delete(JSON.stringify([old.share.short, old.share.password, old.file.path]));
  }
  return id;
}

async function listing(share, signal) {
  const key = JSON.stringify([baiduAccount()?.id, share.short, share.password]);
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (!pending.has(key)) {
    const active = walk(share, AbortSignal.timeout(35000))
      .then(value => {
        if (cache.size >= 48) cache.delete(cache.keys().next().value);
        cache.set(key, { value, until: Date.now() + 180000 });
        return value;
      })
      .finally(() => pending.delete(key));
    pending.set(key, active);
  }
  const value = await pending.get(key);
  signal?.throwIfAborted();
  return value;
}

export async function baiduShareEpisodes(value, signal) {
  const share = baiduShareAddress(value);
  if (!share) throw new Error('无法识别百度分享链接。');
  const { entries } = await listing(share, signal);
  return entries
    .filter(entry => isBaiduVideoFile(entry))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }))
    .map(entry => ({ name: entry.name, id: register(share, entry), ...(entry.size ? { size: entry.size } : {}) }));
}

function cookieHeader(jar) {
  return [...jar].map(([name, value]) => name + '=' + value).join('; ');
}

async function webRequest(path, params, context, body) {
  const { jar, referer, signal } = context;
  let url = new URL(path, origin);
  url.search = new URLSearchParams(params);
  const deadline = AbortSignal.timeout(15000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (let count = 0; count < 6; count++) {
    const headers = { 'user-agent': baiduAgent, referer, cookie: cookieHeader(jar) };
    if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
    const response = await fetch(url, {
      headers,
      method: body ? 'POST' : 'GET',
      body: body ? new URLSearchParams(body) : undefined,
      signal: requestSignal,
      redirect: 'manual',
    });
    for (const value of response.headers.getSetCookie()) {
      const pair = /^([A-Za-z_]+)=([\x21-\x3a\x3c-\x7e]{0,4096})(?:;|$)/.exec(value);
      if (!pair || !webCookies.has(pair[1])) continue;
      if (pair[2]) jar.set(pair[1], pair[2]);
      else jar.delete(pair[1]);
    }
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location || body) return { response, url };
    const next = new URL(location, url);
    if (url.pathname === '/share/streaming' && next.origin !== origin && next.hostname !== 'passport.baidu.com') {
      return { response, url };
    }
    await response.body?.cancel();
    const passport = next.origin === 'https://passport.baidu.com' && next.pathname === '/v3/login/api/auth/';
    if ((next.origin !== origin && !passport) || next.username || next.password)
      throw new BaiduLoginError('百度要求重新验证登录，请在扫码页重新登录。');
    url = next;
  }
  throw new BaiduLoginError('百度网盘登录授权未完成，请重新扫码。');
}

async function pageData(share, file, context) {
  const { response } = await webRequest(
    '/s/' + share.short,
    file ? { fid: file.fid, ...(share.password ? { pwd: share.password } : {}) } : {},
    context,
  );
  if (!response.ok) throw new Error('百度分享页返回 HTTP ' + response.status + '。');
  const page = await response.text();
  let locals;
  try {
    locals = JSON.parse(/locals\.mset\((\{[^\r\n]+\})\);/.exec(page)?.[1] ?? '{}');
  } catch {}
  const encoded = /decodeURIComponent\('([^']{0,4096}window\.jsToken[^']{1,4096})'\)/.exec(page)?.[1];
  let jsToken;
  try {
    if (encoded) jsToken = /\bfn\("([a-f0-9]{32,256})"\)/i.exec(decodeURIComponent(encoded))?.[1];
  } catch {}
  return { locals, jsToken };
}

async function authorize(share, file, signal) {
  const account = baiduAccount();
  if (!account) throw new BaiduLoginError('请先扫码登录百度网盘。');
  const { meta, referer, entries } = await listing(share, signal);
  const sessionKey = JSON.stringify([account.id, share.short, share.password]);
  const cached = webSessions.get(sessionKey);
  if (cached && cached.until > Date.now()) {
    return {
      account,
      meta,
      referer,
      entries,
      jar: new Map(cached.jar),
      signal,
      short: share.short,
      bdstoken: cached.bdstoken,
      jsToken: cached.jsToken,
      vip: cached.vip,
      sessionKey,
    };
  }
  const jar = new Map(
    account.cookie.split('; ').map(pair => {
      const index = pair.indexOf('=');
      return [pair.slice(0, index), pair.slice(index + 1)];
    }),
  );
  jar.delete('BDCLND');
  const context = { account, meta, referer, entries, jar, signal, short: share.short, sessionKey };

  // The share page completes Passport's exchange for the Netdisk web session.
  const initial = await pageData(share, null, context);
  if (share.password) {
    const { response } = await webRequest('/share/verify', { ...web, surl: share.short.slice(1) }, context, {
      pwd: share.password,
      vcode: '',
      vcode_str: '',
    });
    const result = await json(response);
    checked(result, '验证提取码');
    if (!jar.has('BDCLND') && typeof result.randsk === 'string' && result.randsk)
      jar.set('BDCLND', encodeURIComponent(result.randsk));
  }
  const { locals, jsToken } = await pageData(share, file, context);
  const bdstoken = locals?.bdstoken || initial.locals?.bdstoken;
  if (typeof bdstoken !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(bdstoken)) {
    throw new BaiduLoginError('百度网盘未返回网页会话，请重新扫码。');
  }
  const vip = Number(locals?.is_svip) ? '2' : Number(locals?.is_vip) ? '1' : '0';
  if (webSessions.size >= 48) webSessions.delete(webSessions.keys().next().value);
  webSessions.set(sessionKey, {
    jar: new Map(jar),
    bdstoken,
    jsToken,
    vip,
    until: Date.now() + 5 * 60_000,
  });
  return { ...context, bdstoken, jsToken, vip };
}

async function grant(context) {
  const { short, bdstoken, jsToken } = context;
  const { response } = await webRequest(
    '/share/tplconfig',
    { ...web, surl: short, fields: 'sign,timestamp', bdstoken, jsToken: jsToken ?? '' },
    context,
  );
  const tpl = checked(await json(response), '读取播放权限');
  if (typeof tpl?.sign !== 'string' || !/^\d+$/.test(String(tpl.timestamp)))
    throw new Error('百度没有返回可用的播放授权。');
  return tpl;
}

async function original(file, context, tpl) {
  const { meta, jar, referer, account, bdstoken, jsToken, short } = context;
  const linkKey = JSON.stringify([account.id, short, file.fid]);
  const cachedLink = originalLinks.get(linkKey);
  if (cachedLink && cachedLink.until > Date.now()) {
    return {
      url: cachedLink.url,
      headers: { 'user-agent': 'netdisk', referer },
      privateCookie: new URL(cachedLink.url).origin === origin ? cookieHeader(jar) : undefined,
      baiduSession: account.id,
      hls: false,
      linkKey,
    };
  }
  const { response } = await webRequest(
    '/api/sharedownload',
    {
      ...web,
      sign: tpl.sign,
      timestamp: tpl.timestamp,
      bdstoken,
      jsToken: jsToken ?? '',
    },
    context,
    {
      encrypt: '0',
      extra: JSON.stringify({ sekey: meta.seckey }),
      fid_list: '[' + file.fid + ']',
      primaryid: meta.shareId,
      product: 'share',
      type: 'nolimit',
      uk: meta.uk,
    },
  );
  const result = await json(response);
  if (Number(result.errno) === -6) webSessions.delete(context.sessionKey);
  checked(result, '获取原文件');
  const entry = Array.isArray(result.list?.[0]) ? result.list[0][0] : result.list?.[0];
  const link = typeof entry === 'string' ? entry : entry?.dlink;
  if (!baiduMediaUrl(link)) throw new Error('百度没有提供可播放的原文件地址。');
  if (originalLinks.size >= 128) originalLinks.delete(originalLinks.keys().next().value);
  originalLinks.set(linkKey, { url: link, until: Date.now() + 30 * 60_000 });
  return {
    url: link,
    headers: { 'user-agent': 'netdisk', referer },
    privateCookie: new URL(link).origin === origin ? cookieHeader(jar) : undefined,
    baiduSession: account.id,
    hls: false,
    linkKey,
  };
}

async function preview(file, context, tpl) {
  const { meta, referer, account, bdstoken, jsToken, vip } = context;
  if (!jsToken) throw new Error('百度分享页没有提供预览授权。');
  const { response, url } = await webRequest(
    '/share/streaming',
    {
      ...web,
      uk: meta.uk,
      shareid: meta.shareId,
      fid: file.fid,
      sign: tpl.sign,
      timestamp: tpl.timestamp,
      type: 'M3U8_AUTO_480',
      vip,
      bdstoken,
      jsToken,
    },
    context,
  );
  const headers = { 'user-agent': baiduAgent, referer };
  if (response.status >= 300 && response.status < 400) {
    const target = new URL(response.headers.get('location') || url, url);
    await response.body?.cancel();
    if (target.origin === origin || target.hostname === 'passport.baidu.com' || !baiduMediaUrl(target.href)) {
      throw new Error('百度没有提供可用的预览地址。');
    }
    return { url: target.href, headers, baiduSession: account.id, hls: true };
  }
  if (!response.ok) throw new Error('百度预览返回 HTTP ' + response.status + '。');
  const text = await response.text();
  if (!text.trimStart().startsWith('#EXTM3U')) {
    let code;
    try {
      code = Number(JSON.parse(text).errno);
    } catch {}
    if (code === -6) throw new BaiduLoginError('百度网盘登录已失效，请重新扫码。');
    throw new Error('百度没有提供可用的预览流' + (Number.isFinite(code) ? '（' + code + '）' : '') + '。');
  }
  if (text.length > 4 * 1024 * 1024) throw new Error('百度预览清单过大。');
  const id = randomUUID();
  for (const [key, manifest] of manifests) if (manifest.expires <= Date.now()) manifests.delete(key);
  if (manifests.size >= 32) manifests.delete(manifests.keys().next().value);
  manifests.set(id, { text, base: origin, headers, session: account.id, expires: Date.now() + manifestLifetime });
  return { baiduManifest: id, hls: true };
}

export function readBaiduManifest(id) {
  const manifest = manifests.get(id);
  if (!manifest || manifest.expires <= Date.now() || !baiduAccount(manifest.session)) return undefined;
  return manifest;
}

export async function readBaiduEpisode(id, signal, quality = 'auto') {
  const record = files.get(id);
  if (!record || !isBaiduVideoFile(record.file)) throw new Error('百度分集已过期，请刷新影片详情。');
  const { share, file } = record;
  const context = await authorize(share, file, signal);
  const tpl = await grant(context);
  let media;
  let previewError;
  const skipPreview = !directVideo.test(file.name);
  if (quality !== 'original' && !skipPreview) {
    try {
      media = await preview(file, context, tpl);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof BaiduLoginError) throw error;
      previewError = error;
    }
  }
  if (!media) {
    try {
      media = await original(file, context, tpl);
    } catch (error) {
      if (previewError && !(error instanceof BaiduLoginError))
        throw new Error(previewError.message + ' ' + error.message);
      throw error;
    }
    if (/\.mkv$/i.test(file.name) || skipPreview) {
      try {
        media.layout = await inspectMediaLayout(
          media.url,
          media.privateCookie ? { ...media.headers, cookie: media.privateCookie } : media.headers,
          signal,
          { allowRedirect: baiduMediaUrl, fileName: file.name },
        );
      } catch (error) {
        if (media.linkKey) originalLinks.delete(media.linkKey);
        throw error;
      }
    }
  }
  const base = file.path.replace(/\.[^.]+$/, '');
  media.externalSubtitles = context.entries
    .filter(
      entry =>
        textSubtitle.test(entry.name) &&
        (entry.path.replace(/\.[^.]+$/, '') === base || entry.path.startsWith(base + '.')),
    )
    .slice(0, 8)
    .map(entry => ({ id: register(share, entry), name: entry.name }));
  return media;
}

export async function readBaiduSubtitle(id, signal) {
  const record = files.get(id);
  if (!record || !textSubtitle.test(record.file.name)) throw new Error('百度字幕已过期。');
  const context = await authorize(record.share, record.file, signal);
  const media = await original(record.file, context, await grant(context));
  const { response } = await upstream(media.url, {
    headers: media.privateCookie ? { ...media.headers, cookie: media.privateCookie } : media.headers,
    signal,
    allowRedirect: baiduMediaUrl,
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error('百度字幕暂时无法读取。');
  }
  return { response, name: record.file.name };
}
