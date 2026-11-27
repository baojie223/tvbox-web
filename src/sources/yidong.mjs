import { httpUrl, isPublicUrl } from '../http/upstream.mjs';

// 逸动4K is a Spring Boot JSON API behind a Vue SPA. Every call is a POST with a
// throw-away browser fingerprint; the catalogue answers {code:"000000"} and each
// item resolves to a 中国移动云盘 (139) share whose files already carry a signed HLS URL.
const apiBase = 'https://vidsite.cloudseekr.com/vidsite/vs/';
const shareEndpoint = 'https://share-kd-njs.yun.139.com/yun-share/richlifeApp/devapp/IOutLink/getOutLinkInfoV6';
const fprint = '4f3d2a1b9c8d7e6f5a4b3c2d1e0f9a8b';
const userAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const pageSize = 20;
const columns = [
  { id: '1', name: '电影' },
  { id: '2', name: '电视剧' },
  { id: '3', name: '动漫' },
];

const detailCache = new Map();
const treeCache = new Map();
const cacheTtl = 10 * 60_000;

function remember(cache, key, value) {
  if (cache.size > 200) cache.clear();
  cache.set(key, { value, at: Date.now() });
  return value;
}

function recall(cache, key) {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < cacheTtl ? hit.value : undefined;
}

async function post(url, body, signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': userAgent },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`逸动接口返回 HTTP ${response.status}。`);
  return response.json().catch(() => ({}));
}

async function call(path, body, signal) {
  const result = await post(new URL(path, apiBase), { ...body, fprint }, signal);
  if (result.code !== '000000') throw new Error(`逸动接口失败（${result.code ?? '无代码'} ${result.message ?? ''}）。`);
  return result.data;
}

function picture(item) {
  const value = item.appCoverUrl || item.pcCoverUrl || '';
  try {
    const url = httpUrl(value);
    return isPublicUrl(url) ? url.href : '';
  } catch {
    return '';
  }
}

function describe(cateNameList) {
  return Array.isArray(cateNameList) ? cateNameList.filter(Boolean).join('/') : '';
}

export async function readYidongCatalog({ category, page, search }, signal) {
  const categories = search ? [] : columns;
  const columnId = search ? 0 : Number(category || columns[0].id);
  if (!search && !columns.some(column => Number(column.id) === columnId)) throw new Error('逸动没有返回有效分类。');
  const data = await call(
    'qryPageColumnVideo',
    {
      columnId,
      cateIdList: [0, 0, 0],
      pageIndex: page,
      pageSize,
      ...(search ? { searchKey: search } : {}),
    },
    signal,
  );
  const list = Array.isArray(data?.list) ? data.list : [];
  return {
    categories,
    items: list.map(item => ({
      id: String(item.id),
      title: item.title ?? '',
      image: picture(item),
      subtitle: '',
    })),
    more: list.length >= pageSize && data?.hasNextPage !== false,
  };
}

function linkId(value) {
  const match = /\/w\/i\/([A-Za-z0-9_-]+)/.exec(String(value ?? ''));
  return match?.[1] ?? '';
}

async function folder(linkId, parentId, signal) {
  const files = [];
  const folders = [];
  const seenPages = new Set();
  for (let start = 1; start <= 20_000; start += 200) {
    const result = await post(
      shareEndpoint,
      {
        getOutLinkInfoReq: {
          account: '',
          linkID: linkId,
          passwd: '',
          caSrt: 0,
          coSrt: 0,
          srtDr: 1,
          bNum: start,
          pCaID: parentId,
          eNum: start + 199,
        },
      },
      signal,
    );
    if (result.resultCode !== '0') throw new Error(`移动云盘解析失败（${result.resultCode} ${result.desc ?? ''}）。`);
    const data = result.data ?? {};
    const page = Array.isArray(data.coLst) ? data.coLst : [];
    const dirs = Array.isArray(data.caLst) ? data.caLst : [];
    const fingerprint = JSON.stringify([page.map(file => file.coID ?? file.coName), dirs.map(dir => dir.caID)]);
    if (seenPages.has(fingerprint)) break;
    seenPages.add(fingerprint);
    for (const file of page) {
      if (!file.presentURL) continue;
      try {
        const url = httpUrl(file.presentURL);
        if (url.protocol !== 'https:' || !isPublicUrl(url)) continue;
        files.push({
          name: file.coName ?? '',
          size: Number(file.coSize) || 0,
          url: url.href,
          share: data.lkName ?? '',
        });
      } catch {
        /* ignore malformed entries */
      }
    }
    folders.push(...dirs);
    if (page.length + dirs.length < 200) break;
  }
  return { files, folders };
}

async function episodes(linkIdValue, signal) {
  const cached = recall(treeCache, linkIdValue);
  if (cached) return cached;
  const files = [];
  const visited = new Set(['root']);
  const pending = ['root'];
  for (let i = 0; i < pending.length; i++) {
    const { files: entries, folders } = await folder(linkIdValue, pending[i], signal);
    files.push(...entries);
    for (const { caID } of folders) {
      if (typeof caID !== 'string' || !caID || visited.has(caID)) continue;
      if (pending.length >= 200) throw new Error('移动云盘分享的子目录过多。');
      visited.add(caID);
      pending.push(caID);
    }
  }
  files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  const size = bytes => `[${(bytes / 1024 ** 3).toFixed(1)}GB]`;
  const unique = new Map();
  for (const file of files) {
    if (!file.url || unique.has(file.url)) continue;
    const name = file.size ? `${size(file.size)}${file.name}${file.share ? `【${file.share}】` : ''}` : file.name;
    unique.set(file.url, { name, url: file.url, headers: {}, hls: true });
  }
  const list = [...unique.values()];
  return remember(treeCache, linkIdValue, list);
}

export async function readYidongDetail(id, signal) {
  if (!/^\d+$/.test(id)) throw new Error('无效的逸动影片编号。');
  const cached = recall(detailCache, id);
  const data = cached ?? (await call('qryVideoDetail', { videoId: Number(id) }, signal));
  if (!data) throw new Error('逸动没有返回这部影片。');
  if (!cached) remember(detailCache, id, data);
  const share = linkId(data.resUrl);
  const list = share ? await episodes(share, signal) : [];
  return {
    title: data.title ?? '',
    subtitle: describe(data.cateNameList),
    description: data.remark ?? '',
    lines: list.length ? [{ name: '移动原画', episodes: list }] : [],
  };
}
