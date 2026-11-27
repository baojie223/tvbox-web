import { baiduShareEpisodes } from '../cloud/baidu-media.mjs';
import { load } from 'cheerio';
import { quarkShareEpisodes } from '../cloud/quark-media.mjs';
import { httpUrl, isPublicUrl, readRemote } from '../http/upstream.mjs';

const userAgent =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const detailPath = /\/vod\/detail\/id\/(\d+)\.html/;
const catalogId = /^\d+$/;
const shareId = /^[A-Za-z0-9_-]{1,128}$/;

const providers = [
  { name: '夸克', host: 'pan.quark.cn', label: '夸克原画' },
  { name: 'UC', host: 'drive.uc.cn', label: 'UC原画' },
  { name: '百度', host: 'pan.baidu.com', label: '百度原画' },
  { name: '115', host: '115.com', label: '115原画' },
  { name: '115', host: '115cdn.com', label: '115原画' },
  { name: '迅雷', host: 'pan.xunlei.com', label: '迅雷原画' },
  { name: '阿里', host: 'alipan.com', label: '阿里原画' },
  { name: '阿里', host: 'aliyundrive.com', label: '阿里原画' },
  { name: '移动', host: 'yun.139.com', label: '移动原画' },
];

function provider(url) {
  try {
    const host = new URL(url).hostname;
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

// The template occasionally answers with the whole document as a JSON string literal
// (`"<!DOCTYPE html >\r\n..."`) to defeat naive scrapers; unwrap it before parsing.
function unwrap(body) {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
  if (!text.trimStart().startsWith('"')) return text;
  try {
    const decoded = JSON.parse(text);
    return typeof decoded === 'string' ? decoded : text;
  } catch {
    return text;
  }
}

/**
 * Reader for the 苹果CMS/macCMS 网盘 template shared by the netdisk-4K sites.
 * Lists live at /index.php/vod/show/id/{cat}/page/{n}.html (72 per page),
 * details at /index.php/vod/detail/id/{id}.html with the share links inside #download-list.
 * Episode names never appear in the HTML: they must come from the netdisk API.
 */
export function macCmsSite({ label, origins, categories: fixedCategories = null }) {
  let preferredOrigin = origins[0];

  async function html(path, signal) {
    let failure;
    for (const origin of new Set([preferredOrigin, ...origins])) {
      try {
        const { bytes, url } = await readRemote(
          new URL(path, origin),
          {
            'user-agent': userAgent,
            referer: origin + '/',
            'accept-language': 'zh-CN,zh;q=0.9',
          },
          { timeout: 12_000, signal },
        );
        const $ = load(unwrap(bytes));
        preferredOrigin = origin;
        return { $, url, bytes };
      } catch (error) {
        signal?.throwIfAborted();
        failure = error;
      }
    }
    throw failure;
  }

  async function readCatalog({ category, page, search }, signal) {
    let categories = fixedCategories ?? [];
    if (!category && !search && !categories.length) {
      const { $ } = await html('/index.php/vod/show/id/1.html', signal);
      categories = categoriesFrom($);
      category = categories[0]?.id;
    }
    if (!search && !catalogId.test(category ?? '')) category = categories[0]?.id;
    if (!search && !catalogId.test(category ?? '')) throw new Error(`${label}没有返回有效分类。`);
    const path = search
      ? `/index.php/vod/search/page/${page}/wd/${encodeURIComponent(search)}.html`
      : `/index.php/vod/show/id/${category}/page/${page}.html`;
    const { bytes, url } = await html(path, signal);
    const { items, current, last } = parseCatalogue(bytes, url);
    return { categories, items, more: items.length > 0 && current < last };
  }

  async function readDetail(id, signal) {
    if (!catalogId.test(id)) throw new Error(`无效的${label}影片编号。`);
    const { bytes, url } = await html(`/index.php/vod/detail/id/${id}.html`, signal);
    const { title, subtitle, synopsis, shares } = parseDetailPage(bytes, url);
    if (!title) throw new Error(`${label}没有返回影片详情。`);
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
    const description = [synopsis, ...notices].filter(Boolean).join('\n');
    return {
      title,
      subtitle,
      description,
      action,
      lines: lines.map(({ name, episodes }) => ({ name, episodes })),
    };
  }

  return { readCatalog, readDetail };
}

function categoriesFrom($) {
  const names = new Map();
  for (const element of $('a.library-item, a[href*="/index.php/vod/show/id/"][title$="片库"]').toArray()) {
    const link = $(element);
    const id = /\/index\.php\/vod\/show\/id\/(\d+)\.html/.exec(link.attr('href') ?? '')?.[1];
    const name = (link.attr('title') || link.text()).trim().replace(/片库$/, '').trim();
    if (id && name && Number(id) <= 200) names.set(id, name);
  }
  return [...names].map(([id, name]) => ({ id, name }));
}

/** Catalogue page: item cards (deduped by film id) plus the page counter. */
export function parseCatalogue(body, base) {
  const $ = load(unwrap(body));
  const items = new Map();
  for (const element of $('a[href*="/vod/detail/"]').toArray()) {
    const link = $(element);
    const id = detailPath.exec(link.attr('href') ?? '')?.[1];
    if (!id || items.has(id)) continue;
    const card = link.closest('.module-item, .module-search-item, .module-card-item');
    if (!card.length) continue;
    const image = card.find('img').first();
    const title =
      card.find('.module-item-title, h3 a').first().attr('title') || link.attr('title') || image.attr('alt') || '';
    if (!title) continue;
    const src = image.attr('data-src') || image.attr('data-original') || image.attr('src');
    items.set(id, {
      id,
      title: title.replace(/^立刻播放/, '').trim(),
      image: src ? imageAddress(src, base) : '',
      subtitle: card.find('.module-item-text, .video-serial').first().text().trim(),
    });
  }
  const html = $.html();
  const current = Number(
    $('a.page-number.page-current').first().text().trim() ||
      /page-number page-current[^>]*>\s*(\d+)/.exec(html)?.[1] ||
      1,
  );
  const pages = $('a.page-number.page-next, a.page-number.display')
    .toArray()
    .map(element => {
      const link = $(element);
      return Number(/\/page\/(\d+)(?:\/|\.html|[?#]|$)/.exec(link.attr('href') ?? '')?.[1] ?? link.text().trim()) || 0;
    });
  const last = Math.max(current, ...pages);
  return { items: [...items.values()], current, last };
}

/** Detail page: title, meta line, synopsis and every netdisk share link on the page. */
export function parseDetailPage(body, base) {
  const $ = load(unwrap(body));
  const text = $.html();
  const title = $('h1.page-title, h1').first().text().trim();
  const year = /\/year\/(\d{4})\.html/.exec(text)?.[1] ?? '';
  const area = decodeUri(/\/area\/([^/]+)\/id\//.exec(text)?.[1] ?? '');
  const remarks = $('.video-info-items')
    .filter((_, element) => /备注/.test($(element).text()))
    .first()
    .find('.video-info-item')
    .first()
    .text()
    .trim();
  const synopsis = (
    $('p.sqjj_a').first().text() ||
    $('p.zkjj_a').first().text() ||
    $('.module-info-introduction').first().text()
  )
    .replace(/ /g, ' ')
    .replace(/\[(收起部分|展开全部)\]/g, '')
    .trim();
  const found = new Map();
  for (const element of $('#download-list [data-clipboard-text], #download-list a[href]').toArray()) {
    const value = $(element).attr('data-clipboard-text') || $(element).attr('href');
    if (!value || !/^https?:\/\//.test(value)) continue;
    let url;
    try {
      url = new URL(value, base);
    } catch {
      continue;
    }
    const kind = provider(url.href);
    if (!kind) continue;
    found.set(url.href.split('#')[0], { kind, url: url.href.split('#')[0] });
  }
  return {
    title,
    subtitle: [year, area, remarks].filter(Boolean).join(' · '),
    synopsis,
    shares: [...found.values()],
  };
}

function decodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
