import { load } from 'cheerio';
import { baiduShareAddress, baiduShareEpisodes } from '../cloud/baidu-media.mjs';
import { quarkShareEpisodes } from '../cloud/quark-media.mjs';
import { httpUrl, isPublicUrl, readRemote } from '../http/upstream.mjs';

const origins = ['https://www.huanjuanwp.shop', 'https://www.hjzhencai.top'];
const userAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const catalogId = /^\d+$/;
const detailLink = /\/vod\/detail\/id\/(\d+)\.html(?:$|[?#])/;
const quarkOrigin = 'https://pan.quark.cn';
const shareId = /^[A-Za-z0-9_-]{1,128}$/;
let preferredOrigin = origins[0];

async function html(path, signal) {
  let failure;
  for (const origin of new Set([preferredOrigin, ...origins])) {
    try {
      const { bytes, url } = await readRemote(
        new URL(path, origin),
        { 'user-agent': userAgent, referer: origin + '/' },
        { timeout: 8_000, signal },
      );
      const $ = load(bytes.toString('utf8'));
      if (!$('.navbar-item, .module, .module-item, .module-info').length) {
        throw new Error('花卷返回了无法识别的页面。');
      }
      preferredOrigin = origin;
      return { $, url };
    } catch (error) {
      signal?.throwIfAborted();
      failure = error;
    }
  }
  throw failure;
}

function imageAddress(value, base) {
  try {
    const url = httpUrl(value, base);
    return isPublicUrl(url) ? url.href : '';
  } catch {
    return '';
  }
}

function cards($, url) {
  const items = new Map();
  for (const element of $('a[href*="/vod/detail/"]').toArray()) {
    const link = $(element);
    const id = detailLink.exec(link.attr('href') ?? '')?.[1];
    const card = link.closest('.module-item, .module-search-item, .module-card-item');
    const image = card.find('img').first();
    const title = link.attr('title') || image.attr('alt') || link.text().trim();
    if (!id || !title) continue;
    const prior = items.get(id);
    const src = image.attr('data-original') || image.attr('data-src') || image.attr('src');
    items.set(id, {
      id,
      title: prior?.title || title,
      image: prior?.image || (src ? imageAddress(src, url) : ''),
      subtitle: prior?.subtitle || card.find('.module-item-note, .video-serial').first().text().trim(),
    });
  }
  return [...items.values()];
}

export async function readHuajuanCatalog({ category, page, search }, signal) {
  let categories = [];
  if (!category && !search) {
    const { $ } = await html('/', signal);
    const names = new Map();
    for (const element of $('a[href*="/vod/type/id/"]').toArray()) {
      const link = $(element);
      const id = /\/vod\/type\/id\/(\d+)\.html/.exec(link.attr('href') ?? '')?.[1];
      if (id && link.text().trim()) names.set(id, link.text().trim());
    }
    categories = [...names].map(([id, name]) => ({ id, name }));
    category = categories[0]?.id;
  }
  if (!search && !catalogId.test(category ?? '')) throw new Error('花卷没有返回有效分类。');
  const path = search
    ? `/index.php/vod/search.html?${new URLSearchParams({ wd: search, page: String(page) })}`
    : `/index.php/vod/show/id/${category}/page/${page}.html`;
  const { $, url } = await html(path, signal);
  const term = search?.normalize('NFKC').toLowerCase();
  const items = cards($, url).filter(item => !term || item.title.normalize('NFKC').toLowerCase().includes(term));
  const more = $('a[href]')
    .toArray()
    .some(element => {
      const href = $(element).attr('href');
      return search
        ? href.includes('/vod/search') && Number(/[?&]page=(\d+)/.exec(href)?.[1]) > page
        : href.includes(`/vod/show/id/${category}/`) && Number(/\/page\/(\d+)/.exec(href)?.[1]) > page;
    });
  return { categories, items, more };
}

export function parseHuajuanShares(input) {
  const $ = typeof input === 'string' || Buffer.isBuffer(input) ? load(input.toString('utf8')) : input;
  const quark = new Map();
  const baidu = new Map();
  for (const element of $('a[href], [data-clipboard-text]').toArray()) {
    const value = $(element).attr('data-clipboard-text') || $(element).attr('href');
    if (!value || !/^https?:\/\//.test(value)) continue;
    if (value.startsWith(quarkOrigin + '/s/')) {
      let url;
      try {
        url = new URL(value);
      } catch {
        continue;
      }
      if (url.origin !== quarkOrigin) continue;
      const share = url.pathname.split('/')[2];
      if (shareId.test(share ?? '')) quark.set(share, url.searchParams.get('pwd') || quark.get(share) || '');
      continue;
    }
    const parsedBaidu = baiduShareAddress(value);
    if (parsedBaidu) {
      const prior = baidu.get(parsedBaidu.short);
      if (!prior || (!prior.password && parsedBaidu.password)) {
        baidu.set(parsedBaidu.short, { ...parsedBaidu, url: value.split('#')[0] });
      }
    }
  }
  return {
    quark: [...quark].map(([share, passcode]) => ({ share, passcode })),
    baidu: [...baidu.values()],
  };
}

export async function readHuajuanDetail(id, signal) {
  if (!catalogId.test(id)) throw new Error('无效的花卷影片编号。');
  const { $ } = await html(`/index.php/vod/detail/id/${id}.html`, signal);
  const title = $('h1').first().text().trim();
  if (!title) throw new Error('花卷没有返回影片详情。');
  const { quark, baidu } = parseHuajuanShares($);
  const lines = [];
  const failures = new Map();
  let action;

  for (const { share, passcode } of quark) {
    try {
      const episodes = await quarkShareEpisodes(share, passcode, signal);
      if (!episodes.length) {
        failures.set('夸克', '分享没有可播放的视频');
        continue;
      }
      const prior = lines.filter(line => line.kind === '夸克').length;
      lines.push({ name: prior ? `夸克原画 ${prior + 1}` : '夸克原画', kind: '夸克', episodes });
    } catch (error) {
      signal?.throwIfAborted();
      failures.set('夸克', error.message);
      action ??= error.action;
    }
  }

  for (const share of baidu) {
    try {
      const episodes = await baiduShareEpisodes(share.url, signal);
      if (!episodes.length) {
        failures.set('百度', '分享没有可播放的视频');
        continue;
      }
      const prior = lines.filter(line => line.kind === '百度').length;
      lines.push({ name: prior ? `百度网盘 ${prior + 1}` : '百度网盘', kind: '百度', episodes });
    } catch (error) {
      signal?.throwIfAborted();
      failures.set('百度', error.message);
      action ??= error.action;
    }
  }

  const synopsis = $('.module-info-introduction').first().text().trim();
  const notices = [...failures].map(([name, message]) => `${name}：${message}`);
  const description = lines.length
    ? [synopsis, ...notices].filter(Boolean).join('\n')
    : [synopsis, ...(notices.length ? notices : ['这个条目没有可播放的夸克或百度网盘分享。'])]
        .filter(Boolean)
        .join('\n');
  return {
    title,
    subtitle: $('.module-info-tag-link').slice(0, 3).text().trim(),
    description,
    action,
    lines: lines.map(({ name, episodes }) => ({ name, episodes })),
  };
}
