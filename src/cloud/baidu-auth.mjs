import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loadQuarkSession, removeQuarkSession, saveQuarkSession } from './quark-store.mjs';

const passport = 'https://passport.baidu.com';
const pan = 'https://pan.baidu.com';
export const baiduAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36';
const cookieNames = new Set(['BAIDUID', 'BAIDUID_BFESS', 'BDUSS', 'BDUSS_BFESS', 'STOKEN', 'PTOKEN', 'BDCLND']);
let challenge;
let account;
let generation = 0;
let changes = Promise.resolve();

function sessionFile() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA)
    throw new Error('百度会话持久化需要 Windows 用户数据目录。');
  return join(process.env.LOCALAPPDATA, 'TVBoxWeb', 'baidu-session.dpapi');
}

export class BaiduLoginError extends Error {
  action = 'baidu-login';
}

export function baiduAccount(id) {
  return account && (id === undefined || id === account.id) ? account : undefined;
}

export async function restoreBaiduAccount() {
  if (process.platform !== 'win32') return;
  try {
    account = await loadQuarkSession(sessionFile(), 'Baidu');
  } catch {
    console.error('无法恢复百度网盘会话，请重新扫码。');
  }
}

export async function clearBaiduAccount() {
  generation++;
  challenge = undefined;
  account = undefined;
  changes = changes.catch(() => {}).then(() => process.platform === 'win32' && removeQuarkSession(sessionFile()));
  await changes;
}

function jarHeader(jar) {
  return [...jar].map(([name, value]) => name + '=' + value).join('; ');
}

async function call(url, jar, timeout = 12000) {
  if (url.origin !== passport) throw new Error('百度登录返回了无效地址。');
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(timeout),
    headers: {
      'user-agent': baiduAgent,
      referer: pan + '/',
      cookie: jarHeader(jar),
    },
  });
  for (const header of response.headers.getSetCookie()) {
    const match = /^([A-Z_]+)=([\x21-\x3a\x3c-\x7e]{1,4096})(?:;|$)/.exec(header);
    if (match && cookieNames.has(match[1])) jar.set(match[1], match[2]);
  }
  return response;
}

function url(path, params) {
  const u = new URL(path, passport);
  u.search = new URLSearchParams(params);
  return u;
}

async function jsonp(response) {
  if (!response.ok) throw new Error('百度扫码接口返回 HTTP ' + response.status + '。');
  const text = (await response.text()).trim();
  const payload = /^[\w$.]+\(([\s\S]*)\);?$/.exec(text)?.[1] ?? text;
  try {
    return JSON.parse(payload);
  } catch {
    throw new Error('百度扫码接口返回了无法识别的数据。');
  }
}

export async function createBaiduLogin() {
  const turn = ++generation;
  const gid = randomUUID().toUpperCase();
  const jar = new Map();
  const base = { lp: 'pc', qrloginfrom: 'pc', tpl: 'netdisk', gid };
  const now = Date.now();
  const data = await jsonp(
    await call(
      url('/v2/api/getqrcode', {
        ...base,
        apiver: 'v3',
        callback: 'tangram_guid_' + now,
        tt: now,
        _: now,
        logPage: 'traceId:pc_loginv5_' + now + ',logPage:loginv5',
      }),
      jar,
    ),
  );
  if (Number(data.errno) !== 0 || !/^[a-z0-9_-]{16,128}$/i.test(data.sign ?? '') || typeof data.imgurl !== 'string') {
    throw new Error('百度没有返回可用的登录二维码。');
  }
  const qrUrl = new URL(
    data.imgurl.startsWith('passport.baidu.com/') ? 'https://' + data.imgurl : data.imgurl,
    passport,
  );
  let image = await call(qrUrl, jar);
  if ([301, 302, 303, 307, 308].includes(image.status) && image.headers.has('location')) {
    const next = new URL(image.headers.get('location'), qrUrl);
    await image.body?.cancel();
    image = await call(next, jar);
  }
  const type = image.headers.get('content-type')?.split(';')[0];
  if (!image.ok || !['image/png', 'image/jpeg', 'image/gif'].includes(type))
    throw new Error('无法读取百度登录二维码。');
  const bytes = Buffer.from(await image.arrayBuffer());
  if (bytes.length > 256 * 1024 || turn !== generation) throw new Error('百度登录二维码已失效，请重试。');
  const id = randomUUID();
  challenge = { id, turn, gid, sign: data.sign, jar, expires: Date.now() + 180000 };
  return { id, qr: 'data:' + type + ';base64,' + bytes.toString('base64') };
}

async function poll(active) {
  let response;
  try {
    const now = Date.now();
    response = await call(
      url('/channel/unicast', {
        channel_id: active.sign,
        gid: active.gid,
        tpl: 'netdisk',
        _sdkFrom: '1',
        apiver: 'v3',
        callback: 'tangram_guid_' + now,
        tt: now,
        _: now,
      }),
      active.jar,
      35000,
    );
  } catch (error) {
    if (error.name === 'TimeoutError') return { state: 'waiting' };
    throw new Error('百度扫码状态连接失败，请重试。');
  }
  const status = await jsonp(response);
  if (active !== challenge || active.turn !== generation || active.expires < Date.now()) return { state: 'expired' };
  if (Number(status.errno) === 1) return { state: 'waiting' };
  if (Number(status.errno) !== 0 || !status.channel_v) return { state: 'expired' };
  let data;
  try {
    data = typeof status.channel_v === 'string' ? JSON.parse(status.channel_v) : status.channel_v;
  } catch {
    return { state: 'waiting' };
  }
  if (Number(data?.status) === 1) return { state: 'waiting' };
  if (Number(data?.status) !== 0 || typeof data.v !== 'string' || !/^[\x21-\x7e]{10,512}$/.test(data.v))
    return { state: 'expired' };
  const now = Date.now();
  const login = await call(
    url('/v3/login/main/qrbdusslogin', {
      bduss: data.v,
      gid: active.gid,
      tpl: 'netdisk',
      apiver: 'v3',
      loginVersion: 'v4',
      qrcode: '1',
      alg: 'v3',
      u: pan + '/disk/home',
      v: now,
      tt: now,
      time: Math.floor(now / 1000),
      traceid: '',
      callback: 'bd__cbs__' + now,
    }),
    active.jar,
  );
  await login.body?.cancel();
  if (!active.jar.has('BDUSS') && active.jar.has('BDUSS_BFESS')) active.jar.set('BDUSS', active.jar.get('BDUSS_BFESS'));
  if (!active.jar.has('BDUSS')) throw new Error('百度未确认登录，请使用百度网盘 App 重新扫码。');
  const confirmed = { id: randomUUID(), cookie: jarHeader(active.jar) };
  const saved = changes
    .catch(() => {})
    .then(async () => {
      if (active !== challenge || active.turn !== generation) return false;
      if (process.platform === 'win32') await saveQuarkSession(confirmed, sessionFile(), 'Baidu');
      if (active !== challenge || active.turn !== generation) return false;
      account = confirmed;
      challenge = undefined;
      return true;
    });
  changes = saved;
  return { state: (await saved) ? 'logged-in' : 'expired' };
}

export async function pollBaiduLogin(id) {
  const active = challenge;
  if (!active || active.id !== id || active.expires < Date.now()) return { state: 'expired' };
  if (!active.pending)
    active.pending = poll(active).finally(() => {
      active.pending = undefined;
    });
  return active.pending;
}
