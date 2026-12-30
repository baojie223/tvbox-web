import { readBaiduEpisode } from '../cloud/baidu-media.mjs';
import { load } from 'cheerio';
import { parse } from 'jsonc-parser';
import { readHuajuanCatalog, readHuajuanDetail } from './huajuan.mjs';
import { macCmsSite } from './maccms.mjs';
import { readJutouCatalog, readJutouDetail } from './jutou.mjs';
import { readQuarkEpisode } from '../cloud/quark-media.mjs';
import { httpUrl, isPublicUrl, readRemote } from '../http/upstream.mjs';
import { readWoggCatalog, readWoggDetail } from './wogg.mjs';
import { readYidongCatalog, readYidongDetail } from './yidong.mjs';

export const defaultConfig = 'http://www.饭太硬.cc/tv';
export const builtInSites = [
  { id: 'huajuan', key: 'huajuan', name: '花卷┃4K', kind: 'huajuan', api: '', searchable: true },
  { id: 'wogg', key: 'wogg', name: '玩偶┃4K', kind: 'wogg', api: '', searchable: true },
  { id: 'labi', key: 'labi', name: '蜡笔┃4K', kind: 'labi', api: '', searchable: true },
  { id: 'shandian', key: 'shandian', name: '闪电┃4K', kind: 'shandian', api: '', searchable: true },
  { id: 'huban', key: 'huban', name: '虎斑┃4K', kind: 'huban', api: '', searchable: true },
  { id: 'kuaiying', key: 'kuaiying', name: '快影┃4K', kind: 'kuaiying', api: '', searchable: true },
  { id: 'yidong', key: 'yidong', name: '逸动┃4K', kind: 'yidong', api: '', searchable: true },
  { id: 'jutou', key: 'jutou', name: '剧透┃4K', kind: 'jutou', api: '', searchable: true },
];

export function createBuiltInSites() {
  return builtInSites.map(site => ({ ...site }));
}

// The netdisk-4K sites share one macCMS template; only the origin and category table differ.
const netdiskSites = {
  labi: macCmsSite({
    label: '蜡笔4K',
    origins: ['http://www.mmpanpan.site'],
    categories: [
      { id: '1', name: '蜡笔电影' },
      { id: '2', name: '蜡笔剧集' },
      { id: '3', name: '蜡笔动漫' },
      { id: '4', name: '蜡笔综艺' },
      { id: '5', name: '蜡笔短剧' },
      { id: '24', name: '臻彩4K' },
      { id: '29', name: '蜡笔臻彩' },
    ],
  }),
  shandian: macCmsSite({
    label: '闪电4K',
    origins: ['http://shandian.blog'],
    categories: [
      { id: '1', name: '闪电电影' },
      { id: '2', name: '闪电剧集' },
      { id: '3', name: '闪电综艺' },
      { id: '4', name: '闪电动漫' },
      { id: '30', name: '闪电短剧' },
    ],
  }),
  huban: macCmsSite({
    label: '虎斑4K',
    origins: ['http://103.40.14.172:16968'],
    categories: [
      { id: '1', name: '小虎斑风' },
      { id: '2', name: '小虎斑花' },
      { id: '3', name: '小虎斑雪' },
      { id: '4', name: '小虎斑月' },
      { id: '5', name: '小虎斑精' },
      { id: '6', name: '小虎斑短' },
      { id: '30', name: '115' },
    ],
  }),
  kuaiying: macCmsSite({
    label: '快影4K',
    origins: ['http://103.40.14.172:12512', 'http://38.76.197.172:12521'],
    categories: [
      { id: '1', name: '梅' },
      { id: '2', name: '兰' },
      { id: '3', name: '竹' },
      { id: '4', name: '菊' },
      { id: '5', name: '精' },
      { id: '6', name: '短' },
    ],
  }),
  yidong: { readCatalog: readYidongCatalog, readDetail: readYidongDetail },
  jutou: { readCatalog: readJutouCatalog, readDetail: readJutouDetail },
};

const quarkKinds = new Set(['huajuan', 'wogg', 'labi', 'shandian', 'huban', 'kuaiying', 'jutou']);
const baiduKinds = new Set(['huajuan', 'labi', 'shandian', 'huban', 'kuaiying', 'jutou']);

export function isQuarkSource(site) {
  return quarkKinds.has(site.kind);
}

export function isBaiduSource(site) {
  return baiduKinds.has(site.kind);
}
const subscriptionHeaders = { 'user-agent': 'okhttp/4.12.0' };
// 哔哩哔哩和少儿、小学一类的内容不再展示：订阅里即使出现也直接剔除。
const hiddenSourcePattern = /(哔哩|bilibili|少儿|小学|儿歌|幼儿|儿童|初中|高中|课堂)/i;
function hiddenSource(name) {
  return hiddenSourcePattern.test(String(name ?? ''));
}

function address(value, base) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = httpUrl(value.trim(), base);
    return isPublicUrl(url) ? url.href : '';
  } catch {
    return '';
  }
}

function githubRaw(value) {
  return value.replace(/^https:\/\/ghproxy\.net\/(https:\/\/raw\.githubusercontent\.com\/)/, '$1');
}

function parseConfig(bytes) {
  // Some subscriptions append a Base64 JSONC document after a JPEG cover.
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const end = jpeg ? bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) : -1;
  let text = bytes
    .subarray(end < 0 ? 0 : end + 2)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trim();
  const encoded = /^[\w-]{0,64}\*\*\s*([\w+/=\s-]+)$/.exec(text);
  if (encoded)
    text = Buffer.from(encoded[1], 'base64')
      .toString('utf8')
      .replace(/^\uFEFF/, '');
  const errors = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !data || (!Array.isArray(data.sites) && !Array.isArray(data.lives))) {
    throw new Error('地址没有返回可读取的 TVBox 配置。请检查订阅地址。');
  }
  return data;
}

function siteKind(site, url) {
  if (Number(site.type) === 0 && url) return 'xml';
  if (Number(site.type) === 1 && url) return 'json';
  return '';
}

const guovinLive = {
  id: 'iptv',
  key: '央卫直播',
  name: '央卫直播',
  url: 'https://gcore.jsdelivr.net/gh/Guovin/iptv-api@gd/output/ipv4/result.m3u',
  urls: [
    'https://gcore.jsdelivr.net/gh/Guovin/iptv-api@gd/output/ipv4/result.m3u',
    'https://ghproxy.net/https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/ipv4/result.m3u',
  ],
  headers: { 'user-agent': 'okhttp/4.12.0' },
};
const removedLiveNames = new Set(['综合', 'Kimentanm']);

export async function readConfig(input = defaultConfig) {
  const { bytes, url } = await readRemote(httpUrl(input), subscriptionHeaders);
  const raw = parseConfig(bytes);
  const subscription = httpUrl(input).href;
  const isDefault = subscription === new URL(defaultConfig).href;
  const lives = (raw.lives ?? [])
    .filter(Boolean)
    .filter(entry => !hiddenSource(entry.name) && !(isDefault && removedLiveNames.has(String(entry.name || ''))))
    .map((entry, index) => {
      return {
        id: String(index),
        key: String(entry.name || ''),
        name: String(entry.name || `直播源 ${index + 1}`),
        url: address(entry.url, url),
        headers: {
          ...playbackHeaders(entry.header),
          ...playbackHeaders({ 'user-agent': entry.ua, referer: entry.referer, origin: entry.origin }),
        },
      };
    });
  if (isDefault) {
    return { lives: [{ ...guovinLive }, ...lives], sites: createBuiltInSites() };
  }
  const sites = (raw.sites ?? [])
    .filter(Boolean)
    .map((entry, index) => {
      const api = address(entry.api, url);
      let kind = '';
      try {
        kind = siteKind(entry, api);
      } catch {
        /* A malformed rule only affects this site. */
      }
      return {
        id: String(index),
        key: String(entry.key || ''),
        name: String(entry.name || `点播源 ${index + 1}`),
        kind,
        api,
        searchable: Number(entry.searchable ?? 1) !== 0,
        reason: '需要 TVBox 扩展运行时',
      };
    })
    .filter(item => !hiddenSource(item.name));
  return { lives, sites };
}

function playbackHeaders(values = {}) {
  const headers = {};
  for (const [name, value] of Object.entries(values ?? {})) {
    const key = name.toLowerCase().replace(/^referrer$/, 'referer');
    if (
      ['user-agent', 'referer', 'origin'].includes(key) &&
      typeof value === 'string' &&
      /^[\x20-\x7e]{1,1024}$/.test(value)
    ) {
      headers[key] = value;
    }
  }
  return headers;
}

function parseChannels(text, base, defaults = {}) {
  const channels = new Map();
  const entries = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let group = '未分组';
  let info;
  let headers = {};
  for (const entry of entries) {
    const line = entry.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const match = /^#EXTINF:((?:[^",]|"[^"]*")*),(.*)$/.exec(line);
      if (!match) continue;
      const attrs = Object.fromEntries(
        [...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key.toLowerCase(), value]),
      );
      info = {
        name: match[2].trim() || attrs['tvg-name'],
        logo: address(attrs['tvg-logo'], base),
        group: attrs['group-title'] || '未分组',
      };
      headers = {};
    } else if (line.startsWith('#EXTVLCOPT:http-')) {
      const match = /^#EXTVLCOPT:http-([^=]+)=(.+)$/.exec(line);
      if (match) Object.assign(headers, playbackHeaders({ [match[1]]: match[2] }));
    } else if (line.startsWith('#EXTHTTP:')) {
      try {
        Object.assign(headers, playbackHeaders(JSON.parse(line.slice(9))));
      } catch {
        /* Optional stream headers. */
      }
    } else if (!line.startsWith('#')) {
      const comma = line.indexOf(',');
      const value = comma >= 0 && !info ? line.slice(comma + 1).trim() : line;
      if (!info && value === '#genre#' && comma >= 0) {
        group = line.slice(0, comma).trim();
        continue;
      }
      if (!info && comma < 0) continue;
      const item = info ?? { name: line.slice(0, comma).trim(), logo: '', group };
      const [rawUrl, options] = value.split('$', 1)[0].split('|', 2);
      if (options) Object.assign(headers, playbackHeaders(Object.fromEntries(new URLSearchParams(options))));
      const url = address(rawUrl, base);
      if (url && item.name && !/更新时间/.test(item.group) && !/\/feiyang666999\/testvideo\//i.test(url)) {
        const key = JSON.stringify([item.group, item.name]);
        if (!channels.has(key)) channels.set(key, { ...item, id: String(channels.size), lines: [] });
        const channel = channels.get(key);
        const mediaHeaders = Object.keys(headers).length ? headers : defaults;
        if (
          !channel.lines.some(line => line.url === url && JSON.stringify(line.headers) === JSON.stringify(mediaHeaders))
        ) {
          channel.lines.push({ url, headers: mediaHeaders });
        }
      }
      info = undefined;
      headers = {};
    }
  }
  return [...channels.values()];
}

export async function readChannels(live) {
  const candidates = [];
  for (const candidate of live.urls ?? [live.url]) {
    if (!candidate) continue;
    candidates.push(candidate);
    const original = githubRaw(candidate);
    if (original !== candidate) candidates.push(original);
  }
  let failure;
  for (const candidate of candidates) {
    try {
      const { bytes, url } = await readRemote(candidate, live.headers);
      const channels = parseChannels(bytes.toString('utf8'), url, live.headers);
      if (channels.length) return channels;
      failure = new Error('此清单没有可播放的 HTTP 频道。');
    } catch (error) {
      failure = error;
    }
  }
  throw failure ?? new Error('此清单没有可播放的 HTTP 频道。');
}

async function collection(site, params) {
  const url = httpUrl(site.api);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  const { bytes } = await readRemote(url);
  if (site.kind === 'json') return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const $ = load(bytes.toString('utf8'), { xml: true });
  const list = $('list video')
    .toArray()
    .map(video => {
      const fields = Object.fromEntries(
        ['id', 'name', 'pic', 'note', 'des', 'year', 'type', 'actor'].map(field => [
          `vod_${field === 'note' ? 'remarks' : field}`,
          $(video).children(field).text(),
        ]),
      );
      const lines = $(video).find('dl dd').toArray();
      return {
        ...fields,
        vod_content: fields.vod_des,
        vod_play_from: lines.map(line => $(line).attr('flag')).join('$$$'),
        vod_play_url: lines.map(line => $(line).text()).join('$$$'),
      };
    });
  return {
    list,
    pagecount: $('list').attr('pagecount'),
    class: $('class ty')
      .toArray()
      .map(item => ({ type_id: $(item).attr('id'), type_name: $(item).text() })),
  };
}

export async function readCatalog(site, query, signal) {
  if (site.kind === 'huajuan') return readHuajuanCatalog(query, signal);
  if (site.kind === 'wogg') return readWoggCatalog(query, signal);
  if (netdiskSites[site.kind]) return netdiskSites[site.kind].readCatalog(query, signal);
  const params = { ac: 'list', pg: query.page, t: query.search ? '' : query.category, wd: query.search };
  const result = await collection(site, params);
  let entries = result.list ?? [];
  if (entries.length && !entries.some(entry => entry.vod_pic)) {
    const detail = await collection(site, {
      ac: site.kind === 'xml' ? 'videolist' : 'detail',
      ids: entries.map(entry => entry.vod_id).join(','),
    });
    if (detail.list?.length) entries = detail.list;
  }
  return {
    categories: (result.class ?? []).map(item => ({ id: String(item.type_id), name: item.type_name })),
    items: entries.map(item => ({
      id: String(item.vod_id),
      title: item.vod_name,
      image: address(item.vod_pic, site.api),
      subtitle: item.vod_remarks,
    })),
    more: query.page < Number(result.pagecount),
  };
}

export async function readDetail(site, id, signal) {
  if (site.kind === 'huajuan') return readHuajuanDetail(id, signal);
  if (site.kind === 'wogg') return readWoggDetail(id, signal);
  if (netdiskSites[site.kind]) return netdiskSites[site.kind].readDetail(id, signal);
  const data = await collection(site, { ac: site.kind === 'xml' ? 'videolist' : 'detail', ids: id });
  const item = data.list?.[0];
  if (!item) throw new Error('片源没有返回这部影片。');
  const names = String(item.vod_play_from ?? '').split('$$$');
  const lines = String(item.vod_play_url ?? '')
    .split('$$$')
    .map((line, lineIndex) => ({
      name: names[lineIndex] || `线路 ${lineIndex + 1}`,
      episodes: line.split('#').flatMap((episode, index) => {
        const split = episode.indexOf('$');
        const value = split >= 0 ? episode.slice(split + 1) : episode;
        const url = address(value);
        if (!url || !/\.(m3u8|mp4|m4v|webm|ogv|mp3|m4a|aac|ts)$/i.test(new URL(url).pathname)) return [];
        return [{ name: split >= 0 ? episode.slice(0, split) : `第 ${index + 1} 集`, url, headers: {} }];
      }),
    }))
    .filter(line => line.episodes.length);
  const description = load(String(item.vod_content ?? ''))
    .text()
    .trim();
  return {
    title: item.vod_name,
    description,
    subtitle: [item.vod_year, item.type_name || item.vod_type].filter(Boolean).join(' · '),
    lines,
  };
}

export async function readEpisode(site, id, signal, quality) {
  if (isBaiduSource(site) && id.startsWith('baidu:')) return readBaiduEpisode(id, signal, quality);
  if (isQuarkSource(site)) return readQuarkEpisode(id, signal);
  throw new Error('这条线路没有单独的分集播放接口。');
}
