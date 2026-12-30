import {
  clearQuarkAccount,
  hostedQuarkState,
  quarkAccount,
  quarkDesktopAgent,
  QuarkLoginError,
} from './quark-auth.mjs';
import { httpUrl } from '../http/upstream.mjs';

const userAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const episodeCache = new Map();
const episodeRequests = new Map();
const quarkOrigin = 'https://pan.quark.cn';
const shareId = /^[A-Za-z0-9_-]{1,128}$/;
const videoFile = /\.(?:mp4|m4v|webm|mkv|mov|ts|m2ts|iso)$/i;
const disguisedVideoExtension = /\.(?:mp3|flac|wav|aac|ogg|m4a|png|jpe?g|webp|gif|bmp|pdf|txt|dat|bin|exe|apk|docx?)$/i;
const minDisguisedVideoSize = 100 * 1024 * 1024;

export function isQuarkVideoFile(file) {
  const name = String(file?.file_name ?? '');
  if (!name || file?.dir) return false;
  if (videoFile.test(name)) return true;
  const format = String(file?.format_type ?? '').toLowerCase();
  if (file?.obj_category === 'video' || format.startsWith('video/') || format === 'application/x-matroska') {
    return true;
  }
  const size = Number(file?.size);
  return Number.isFinite(size) && size >= minDisguisedVideoSize && disguisedVideoExtension.test(name);
}

class QuarkGuest {
  #cookies = new Map();

  constructor(id, passcode, signal) {
    this.id = id;
    this.passcode = passcode;
    this.signal = signal;
    this.files = new Map();
  }

  get cookie() {
    return [...this.#cookies.values()].join('; ');
  }

  copySession(guest) {
    this.token = guest.token;
    this.#cookies = new Map(guest.#cookies);
  }

  async call(path, params = {}, body, account) {
    const host = path === 'file/download' ? 'https://drive-pc.quark.cn' : 'https://drive.quark.cn';
    const url = new URL('/1/clouddrive/' + path, host);
    url.search = new URLSearchParams({ pr: 'ucpro', fr: 'pc', uc_param_str: '', ...params });
    const headers = {
      'user-agent': account ? quarkDesktopAgent : userAgent,
      referer: quarkOrigin + '/',
      origin: quarkOrigin,
      'content-type': 'application/json',
    };
    const cookie = [account?.cookie, this.cookie].filter(Boolean).join('; ');
    if (cookie) headers.cookie = cookie;
    const timeout = AbortSignal.timeout(10_000);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    const response = await fetch(url, {
      headers,
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal,
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(';').map(value => value.trim());
      const name = /^(__sdid|__pugs|__puus)=[\x21-\x7e]+$/.exec(pair)?.[1];
      if (name && attributes.some(value => /^domain=\.?quark\.cn$/i.test(value))) this.#cookies.set(name, pair);
    }
    const result = await response.json().catch(() => ({}));
    if (Number(result.code) === 23018) {
      if (account) throw new Error('夸克在登录后仍拒绝直接下载该文件大小（23018）。');
      throw new QuarkLoginError('夸克游客下载接口拒绝该文件大小（23018），请先扫码登录。');
    }
    if (response.status === 401 || Number(result.code) === 31001) {
      if (account) await clearQuarkAccount(account.id);
      throw new QuarkLoginError('夸克要求有效的登录会话，请扫码登录后重试。');
    }
    if (!response.ok || result.code !== 0)
      throw new Error(
        `夸克${path === 'file/download' ? '生成下载地址' : '读取分享'}失败（HTTP ${response.status}${Number.isInteger(result.code) ? `，代码 ${result.code}` : ''}）。`,
      );
    return result.data;
  }

  async init() {
    const data = await this.call(
      'share/sharepage/token',
      {},
      {
        pwd_id: this.id,
        passcode: this.passcode,
        support_visit_limit_private_share: true,
      },
    );
    if (!data?.stoken) throw new Error('夸克分享没有返回访客令牌。');
    this.token = data.stoken;
  }

  async *folder(folderId) {
    const seen = new Set();
    for (let page = 1; ; page++) {
      const data = await this.call('share/sharepage/detail', {
        pwd_id: this.id,
        stoken: this.token,
        pdir_fid: folderId,
        _page: page,
        _size: 50,
        _fetch_total: 1,
        _sort: 'file_type:asc,file_name:asc',
        ver: 2,
      });
      const items = data?.list ?? [];
      let fresh = 0;
      for (const item of items) {
        if (typeof item.fid !== 'string' || !shareId.test(item.fid) || seen.has(item.fid)) continue;
        seen.add(item.fid);
        fresh++;
        yield item;
      }
      if (items.length < 50 || !fresh) return;
    }
  }

  async episodes() {
    await this.init();
    const folders = new Set(['0']);
    const episodes = [];
    for (const folderId of folders) {
      for await (const file of this.folder(folderId)) {
        if (file.dir) folders.add(file.fid);
        else if (isQuarkVideoFile(file)) {
          this.files.set(folderId + '/' + file.fid, file);
          const size = Number(file.size);
          episodes.push({
            name: file.file_name,
            id: Buffer.from(JSON.stringify([this.id, this.passcode, folderId, file.fid])).toString('base64url'),
            ...(Number.isFinite(size) && size > 0 ? { size } : {}),
          });
        }
      }
    }
    return episodes.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  }
}

export async function readQuarkLines($, signal, { continueOnError = false } = {}) {
  const shares = new Map();
  for (const element of $('a[href^="https://pan.quark.cn/s/"], [data-clipboard-text]').toArray()) {
    const value = $(element).attr('data-clipboard-text') || $(element).attr('href');
    if (!value?.startsWith(quarkOrigin + '/s/')) continue;
    let url;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (url.origin !== quarkOrigin) continue;
    const share = url.pathname.split('/')[2];
    if (shareId.test(share ?? '')) shares.set(share, url.searchParams.get('pwd') || shares.get(share) || '');
  }
  const lines = [];
  let failure;
  for (const [share, passcode] of shares) {
    try {
      const episodes = await quarkShareEpisodes(share, passcode, signal);
      if (episodes.length)
        lines.push({ name: shares.size > 1 ? `夸克原画 ${lines.length + 1}` : '夸克原画', episodes });
    } catch (error) {
      signal?.throwIfAborted();
      if (!continueOnError) throw error;
      failure ??= error;
    }
  }
  if (!lines.length && failure) throw failure;
  return lines;
}

export async function readQuarkEpisode(id, signal) {
  const values = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'));
  if (!Array.isArray(values) || values.length !== 4 || values.some(value => typeof value !== 'string')) {
    throw new Error('无效的夸克分集编号。');
  }
  const [share, passcode, folderId, fid] = values;
  if (![share, folderId, fid].every(value => shareId.test(value)) || passcode.length > 32) {
    throw new Error('无效的夸克分集编号。');
  }
  const key = JSON.stringify([share, passcode]);
  const session = episodeCache.get(key);
  const cachedFile = session?.expires > Date.now() ? session.guest?.files.get(folderId + '/' + fid) : undefined;
  const guest = new QuarkGuest(share, passcode, signal);
  if (cachedFile) guest.copySession(session.guest);
  else await guest.init();
  const files = cachedFile ? [cachedFile] : guest.folder(folderId);
  for await (const file of files) {
    if (file.fid !== fid || !isQuarkVideoFile(file)) continue;
    const body = {
      fids: [fid],
      pwd_id: share,
      stoken: guest.token,
      share_fid_token: file.share_fid_token,
    };
    let account = quarkAccount();
    let result;
    try {
      result = await guest.call('file/download', {}, body, account);
    } catch (error) {
      signal?.throwIfAborted();
      if (cachedFile) {
        if (episodeCache.get(key) === session) session.guest = undefined;
        return readQuarkEpisode(id, signal);
      }
      if (!account) throw error;
      // A file that supports guest playback can still play if account resolution fails.
      result = await guest.call('file/download', {}, body).catch(() => {
        throw error;
      });
      account = undefined;
    }
    const raw = result?.[0]?.download_url;
    if (!raw) throw new Error('夸克没有返回原画下载地址。');
    const url = httpUrl(raw);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.quark.cn') || !(account || guest.cookie)) {
      throw new Error('夸克返回了无法使用的原画地址或会话。');
    }
    const headers = { 'user-agent': account ? quarkDesktopAgent : userAgent, referer: quarkOrigin + '/' };
    const { inspectMediaLayout } = await import('../media/media-layout.mjs');
    const layout = await inspectMediaLayout(url, { ...headers, cookie: guest.cookie }, signal, {
      fileName: file.file_name,
    });
    return {
      url: url.href,
      headers,
      layout,
      privateCookie: guest.cookie,
      quarkSession: account?.id,
      hls: false,
    };
  }
  throw new Error('夸克分享中找不到该视频文件。');
}

export async function quarkShareEpisodes(share, passcode, signal) {
  if (!shareId.test(share) || (passcode ?? '').length > 32) throw new Error('无效的夸克分享编号。');
  if (hostedQuarkState()) {
    const deadline = AbortSignal.timeout(30_000);
    return new QuarkGuest(share, passcode ?? '', signal ? AbortSignal.any([signal, deadline]) : deadline).episodes();
  }
  const key = JSON.stringify([share, passcode ?? '']);
  const hit = episodeCache.get(key);
  if (hit?.expires > Date.now()) return hit.value;
  if (!episodeRequests.has(key)) {
    const guest = new QuarkGuest(share, passcode ?? '', AbortSignal.timeout(30000));
    const pending = guest
      .episodes()
      .then(value => {
        if (episodeCache.size >= 64) episodeCache.delete(episodeCache.keys().next().value);
        episodeCache.set(key, { value, guest, expires: Date.now() + 120000 });
        return value;
      })
      .finally(() => episodeRequests.delete(key));
    episodeRequests.set(key, pending);
  }
  const value = await episodeRequests.get(key);
  signal?.throwIfAborted();
  return value;
}
