import { baiduAccount, BaiduLoginError, clearBaiduAccount, createBaiduLogin, pollBaiduLogin, restoreBaiduAccount } from './baidu-auth.mjs';
import { baiduMediaUrl, readBaiduManifest, readBaiduSubtitle } from './baidu-media.mjs';
import { clearQuarkAccount, createQuarkLogin, pollQuarkLogin, quarkAccount, QuarkLoginError, restoreQuarkAccount } from './quark-auth.mjs';
import { AppError, json } from '../http/response.mjs';
import { readBody } from '../http/upstream.mjs';
import { playback, rewritePlaylist } from '../media/media.mjs';

export function restoreAccounts() {
  return Promise.all([restoreQuarkAccount(), restoreBaiduAccount()]);
}

export function cloudErrorAction(error) {
  return error instanceof QuarkLoginError || error instanceof BaiduLoginError ? error.action : undefined;
}

export async function handleCloudRequest(req, res, path, params) {
  if (path.startsWith('/api/baidu/')) {
    if (path === '/api/baidu/status' && req.method === 'GET') return json(res, { loggedIn: !!baiduAccount() });
    if (path === '/api/baidu/manifest' && ['GET', 'HEAD'].includes(req.method)) {
      const manifest = readBaiduManifest(params.get('id'));
      if (!manifest) return res.writeHead(410).end();
      const { text, base, headers, session, expires } = manifest;
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
      if (req.method === 'HEAD') return res.end();
      return res.end(rewritePlaylist(text, base, url => baiduMediaUrl(url)
        ? playback({ url, headers, baiduSession: session, expires }).url
        : '/media/unavailable'));
    }
    if (path === '/api/baidu/subtitle' && req.method === 'GET') {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const { response, name } = await readBaiduSubtitle(params.get('id'), controller.signal);
      const bytes = await readBody(response, 4 * 1024 * 1024);
      return json(res, { name, text: bytes.toString('utf8') });
    }
    if (req.method !== 'POST') throw new AppError(405, '此操作需要 POST 请求。');
    if (path === '/api/baidu/login') return json(res, await createBaiduLogin());
    if (path === '/api/baidu/poll') {
      const { id } = JSON.parse((await readBody(req, 1024)).toString('utf8'));
      if (typeof id !== 'string') throw new AppError(400, '无效的扫码请求。');
      return json(res, await pollBaiduLogin(id));
    }
    if (path === '/api/baidu/logout') {
      await clearBaiduAccount();
      return json(res, { loggedIn: false });
    }
    throw new AppError(404, '找不到百度操作。');
  }
  if (path.startsWith('/api/quark/')) {
    if (path === '/api/quark/status' && req.method === 'GET') return json(res, { loggedIn: !!quarkAccount() });
    if (req.method !== 'POST') throw new AppError(405, '此操作需要 POST 请求。');
    if (path === '/api/quark/login') return json(res, await createQuarkLogin());
    if (path === '/api/quark/poll') {
      const { id } = JSON.parse((await readBody(req, 1024)).toString('utf8'));
      if (typeof id !== 'string') throw new AppError(400, '无效的扫码请求。');
      return json(res, await pollQuarkLogin(id));
    }
    if (path === '/api/quark/logout') {
      await clearQuarkAccount();
      return json(res, { loggedIn: false });
    }
    throw new AppError(404, '找不到夸克操作。');
  }
}
