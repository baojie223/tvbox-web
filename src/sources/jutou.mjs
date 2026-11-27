import { baiduShareEpisodes } from '../cloud/baidu-media.mjs';
import { load } from 'cheerio';
import { quarkShareEpisodes } from '../cloud/quark-media.mjs';
import { httpUrl, isPublicUrl, readRemote } from '../http/upstream.mjs';

// 剧透社 runs PbootCMS: 15 items per page, `/ju/` for page 1 and `/ju_2/` after that.
// The origin answers one request about every 1.1s before it stops replying, so every
// fetch goes through a serial gate instead of running in parallel.
const origins = ['http://1.star2.cn', 'http://www.star2.cn'];
const userAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const categories = [
  { id: 'xg', name: '今日更新' },
  { id: 'dj', name: '短剧' },
  { id: 'ju', name: '国剧' },
  { id: 'zy', name: '综艺' },
  { id: 'mv', name: '电影' },
  { id: 'rh', name: '韩日' },
  { id: 'ym', name: '英美' },
  { id: 'wj', name: '外剧' },
  { id: 'dm', name: '动漫' },
  { id: 'qt', name: '其他' },
];
const catIds = new Set(categories.map(item => item.id));
const itemHref = /^\/(xg|dj|ju|zy|mv|rh|ym|wj|dm|qt)\/(\d+)\.html$/;
const shareId = /^[A-Za-z0-9_-]{1,128}$/;
const gap = 1_200;

const providers = [
  { name: '夸克', host: 'pan.quark.cn', label: '夸克原画' },
  { name: '百度', host: 'pan.baidu.com', label: '百度原画' },
  { name: '迅雷', host: 'pan.xunlei.com', label: '迅雷原画' },
  { name: 'UC', host: 'drive.uc.cn', label: 'UC原画' },
  { name: '阿里', host: 'alipan.com', label: '阿里原画' },
];

let queue = Promise.resolve();
let lastAt = 0;
let preferred = origins[0];

function schedule(task) {
  const run = queue.then(async () => {
    const wait = lastAt + gap - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastAt = Date.now();
    return task();
  });
  queue = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function fetchPage(path, signal) {
  return schedule(async () => {
    let failure;
    for (const origin of new Set([preferred, ...origins])) {
      try {
        const { bytes, url } = await readRemote(
          new URL(path, origin),
          {
            'user-agent': userAgent,
            referer: `${origin}/`,
            'accept-language': 'zh-CN,zh;q=0.9',
          },
          { timeout: 12_000, signal },
        );
        preferred = origin;
        return { $: load(bytes.toString('utf8')), url };
      } catch (error) {
        signal?.throwIfAborted();
        failure = error;
      }
    }
    throw failure;
  });
}

function provider(value) {
  try {
    const host = new URL(value).hostname;
    return providers.find(item => host === item.host || host.endsWith('.' + item.host)) ?? null;
  } catch {
    return null;
  }
}

function imageAddress(value, base) {
  try {
    const url = httpUrl(value, base);
    return isPublicUrl(url) ? url.href : '';
  } catch {
    return '';
  }
}

/** List markup is shared by the category pages and `/search?keyword=`. */
export function parseList(body, base) {
  const $ = load(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
  const items = new Map();
  for (const element of $('ul.erx-list > li.item, li.item').toArray()) {
    const card = $(element);
    const link = card.find('a.main').first();
    const href = link.attr('href') ?? '';
    const match = itemHref.exec(href);
    if (!match) continue;
    const id = `${match[1]}/${match[2]}`;
    if (items.has(id)) continue;
    const title = link.text().replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const image = card.find('img').first();
    items.set(id, {
      id,
      title,
      image: imageAddress(image.attr('data-src') || image.attr('src') || '', base),
      subtitle: card.find('span.time').first().text().trim(),
    });
  }
  const counter = /(\d+)\s*\/\s*(\d+)/.exec($('a.page-item[title="当前页/总页数"]').first().text());
  return { items: [...items.values()], current: Number(counter?.[1] ?? 1), last: Number(counter?.[2] ?? 1) };
}

/** Detail page: the netdisk buttons live in `div.dlipp-cont-bd`, labelled by image alt / span text. */
export function parseDetail(body) {
  const $ = load(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
  const title = $('article.erx-article h1, h1').first().text().trim();
  const found = new Map();
  for (const element of $('a.dlipp-dl-btn[href], div.dlipp-cont-bd a[href]').toArray()) {
    const link = $(element);
    const value = link.attr('href') ?? '';
    if (!/^https?:\/\//.test(value)) continue;
    const kind = provider(value);
    if (!kind) continue;
    const label = link.find('img').attr('alt') || link.find('span').first().text() || link.text();
    found.set(value.split('#')[0], { kind, url: value.split('#')[0], label: label.trim() });
  }
  return { title, shares: [...found.values()] };
}

export async function readJutouCatalog({ category, page, search }, signal) {
  if (search) {
    const query = `/search?keyword=${encodeURIComponent(search)}${page > 1 ? `&page=${page}` : ''}`;
    const { $, url } = await fetchPage(query, signal);
    const parsed = parseList($.html(), url);
    return { categories: [], items: parsed.items, more: parsed.items.length >= 15 && parsed.current < parsed.last };
  }
  const id = catIds.has(category) ? category : categories[0].id;
  const path = page > 1 ? `/${id}_${page}/` : `/${id}/`;
  const { $, url } = await fetchPage(path, signal);
  const parsed = parseList($.html(), url);
  return { categories, items: parsed.items, more: parsed.current < parsed.last };
}

export async function readJutouDetail(id, signal) {
  if (!/^(xg|dj|ju|zy|mv|rh|ym|wj|dm|qt)\/\d{1,9}$/.test(id)) throw new Error('无效的剧透影片编号。');
  const { $ } = await fetchPage(`/${id}.html`, signal);
  const { title, shares } = parseDetail($.html());
  if (!title) throw new Error('剧透没有返回影片详情。');
  const lines = [];
  const skipped = new Set();
  const failures = new Map();
  let action;
  for (const share of shares) {
    const host = share.kind.host;
    const label = share.kind.name;
    if (!['pan.quark.cn', 'pan.baidu.com'].includes(host)) {
      skipped.add(label);
      continue;
    }
    try {
      let episodes;
      if (host === 'pan.baidu.com') episodes = await baiduShareEpisodes(share.url, signal);
      else {
        const url = new URL(share.url);
        const match = /\/s\/([A-Za-z0-9_-]+)/.exec(url.pathname);
        if (!match || !shareId.test(match[1])) continue;
        episodes = await quarkShareEpisodes(match[1], url.searchParams.get('pwd') ?? '', signal);
      }
      if (!episodes.length) {
        failures.set(label, '分享没有可播放的视频');
        continue;
      }
      const prior = lines.filter(line => line.kind === label).length;
      const name = host === 'pan.baidu.com' ? '百度网盘' : '夸克原画';
      lines.push({ name: prior ? name + ' ' + (prior + 1) : name, kind: label, episodes });
    } catch (error) {
      signal?.throwIfAborted();
      failures.set(label, error.message);
      action ??= error.action;
    }
  }
  const notices = [
    ...Array.from(failures, ([name, message]) => name + '：' + message),
    skipped.size ? '暂未接入：' + [...skipped].join('、') : '',
  ].filter(Boolean);
  const description = notices.join('\n');
  return { title, subtitle: '', description, action, lines: lines.map(({ name, episodes }) => ({ name, episodes })) };
}
