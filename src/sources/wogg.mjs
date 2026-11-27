import { load } from 'cheerio';
import { readQuarkLines } from '../cloud/quark-media.mjs';
import { httpUrl, isPublicUrl, readRemote } from '../http/upstream.mjs';

const origin = 'https://www.wogg.net';
const headers = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  referer: `${origin}/`,
};
const numericId = /^\d{1,12}$/;
const categoryPath = /^\/vodtype\/(\d+)\.html$/;
const detailPath = /^\/voddetail\/(\d+)\.html$/;

async function html(path, signal) {
  const { bytes, url } = await readRemote(new URL(path, origin), headers, { timeout: 15_000, signal });
  const $ = load(bytes.toString('utf8'));
  if (url.origin !== origin || !$('a[href*="/vodtype/"]').length) {
    throw new Error('玩偶返回了无法识别的页面。');
  }
  return $;
}

function poster(image) {
  const value = image.attr('data-src') || image.attr('data-original') || image.attr('src');
  if (!value) return '';
  try {
    const url = httpUrl(value, origin);
    return isPublicUrl(url) ? url.href : '';
  } catch {
    return '';
  }
}

export async function readWoggCatalog({ category, page, search }, signal) {
  const categories = new Map();
  if (!category && !search) {
    const $ = await html('/', signal);
    for (const item of $('a[href*="/vodtype/"]')) {
      const link = $(item);
      const id = categoryPath.exec(link.attr('href'))?.[1];
      const name = link.text().trim();
      if (id && name && !categories.has(id)) categories.set(id, { id, name });
    }
    category = categories.keys().next().value;
  }
  if (!search && !numericId.test(category ?? '')) throw new Error('玩偶没有返回有效分类。');
  const prefix = search
    ? `/vodsearch/${encodeURIComponent(search).replaceAll('-', '%2D')}----------`
    : `/vodshow/${category}--time------`;
  const path = `${prefix}${page}---.html`;
  const $ = await html(path, signal);
  const items = new Map();
  for (const element of $(search ? '.module-search-item' : '.module-item')) {
    const card = $(element);
    const link = card.find(search ? 'a.video-serial' : '.video-name a').first();
    const id = detailPath.exec(link.attr('href') ?? '')?.[1];
    const title = (link.attr('title') || link.text()).trim();
    if (id && title)
      items.set(id, {
        id,
        title,
        image: poster(card.find('.module-item-pic img').first()),
        subtitle: card
          .find(search ? '.video-tag-icon' : '.module-item-text')
          .first()
          .text()
          .trim(),
      });
  }
  const nextPath = `${prefix}${page + 1}---.html`;
  const more = $('a[href]')
    .toArray()
    .some(element => {
      const href = $(element).attr('href');
      return href === nextPath || href === `/index.php${nextPath}`;
    });
  return { categories: [...categories.values()], items: [...items.values()], more };
}

export async function readWoggDetail(id, signal) {
  if (!numericId.test(id)) throw new Error('无效的玩偶影片编号。');
  const $ = await html(`/voddetail/${id}.html`, signal);
  const title = $('.video-info-header > .page-title').first().text().trim();
  if (!title) throw new Error('玩偶没有返回影片详情。');
  const lines = await readQuarkLines($, signal, { continueOnError: true });
  const synopsis = $('.sqjj_a').first().text().replace('[展开部分]', '').trim();
  const description = lines.length ? synopsis : [synopsis, '此影片暂无可播放的夸克分享。'].filter(Boolean).join('\n');
  return { title, subtitle: $('.video-info-header a.tag-link').first().text().trim(), description, lines };
}
