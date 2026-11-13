import { byId, request, button, element, setStatus } from './ui.js';
const configDialog = byId('config-dialog');
const searchInput = byId('search');
const sourceSearchInput = byId('source-search');
const sourceFilter = byId('source-filter');
const library = document.querySelector('.library');
const pageSize = 48;
const state = {
  mode: 'vod', selected: { live: '', vod: '' }, config: null,
  category: '', page: 1, items: [], categories: [], more: false, searchTerm: '', sourceSearch: false,
};
let listRequest;
let searchRequest;

function sourceRequest(path, params, options) {
  const query = new URLSearchParams({ config: state.config.id, source: state.selected[state.mode], ...params });
  return request(`/api/${path}?${query}`, options);
}

function setSearchFeedback(text = '') {
  const feedback = byId('search-feedback');
  feedback.textContent = text;
  feedback.hidden = !text;
}

function available() {
  return (state.mode === 'live' ? state.config?.lives : state.config?.sites) ?? [];
}

function activeSource() {
  return available().find(item => item.id === state.selected[state.mode]);
}

function openConfig(showCompatibility = false) {
  if (!configDialog.open) configDialog.showModal();
  if (showCompatibility) {
    byId('compatibility').open = true;
    byId('compatibility-summary').focus();
  }
}

function renderSources() {
  const list = available();
  sourceFilter.hidden = list.length <= 10;
  const filter = sourceFilter.hidden ? '' : sourceFilter.value.trim().toLowerCase();
  const items = list.filter(item => item.name.toLowerCase().includes(filter));
  const sources = byId('sources');
  const scroll = sources.scrollTop;
  sources.replaceChildren(...items.map(item => button(item.name, () => {
    if (state.selected[state.mode] === item.id && !state.searchTerm) return;
    state.selected[state.mode] = item.id;
    resetLibrary();
  }, item.id === state.selected[state.mode])));
  sources.scrollTop = scroll;
}

function renderSidebar() {
  for (const node of document.querySelectorAll('[data-mode]')) {
    node.setAttribute('aria-pressed', node.dataset.mode === state.mode);
  }
  const live = state.mode === 'live';
  const source = activeSource();
  byId('source-label').textContent = live ? '直播清单' : '点播片源';
  renderSources();
  byId('hero-source').textContent = source?.name ?? '';
  byId('hero-source').hidden = !source;
  byId('heading').textContent = live ? '直播频道' : '点播片库';
  byId('baidu-login-link').hidden = !source?.baiduLogin;
  byId('quark-login-link').hidden = !source?.quarkLogin;
  byId('source-search-form').hidden = !source;
}

function renderCompatibility() {
  const unavailable = state.config.unavailable;
  const label = `${unavailable.length} 条线路需要 TVBox 客户端`;
  byId('source-status').textContent = label;
  byId('source-status').hidden = !unavailable.length;
  byId('compatibility').hidden = !unavailable.length;
  byId('compatibility-summary').textContent = label;
  byId('compatibility-list').replaceChildren(...unavailable.map(item => element('li', '', `${item.name} · ${item.reason}`)));
}

function message(text, action, handler) {
  const output = byId('library-message');
  output.hidden = !text;
  output.textContent = text;
  if (action) output.append(button(action, handler, undefined, 'outline'));
}

function clearLibrary() {
  state.items = [];
  state.categories = [];
  state.more = false;
  byId('result-count').textContent = '';
  byId('categories').hidden = true;
  byId('items').replaceChildren();
  byId('pagination').hidden = true;
}

function resetLibrary() {
  searchRequest?.abort();
  searchRequest = undefined;
  state.searchTerm = '';
  state.sourceSearch = false;
  sourceSearchInput.value = '';
  byId('stop-search').hidden = true;
  state.category = '';
  state.page = 1;
  setSearchFeedback();
  clearLibrary();
  renderSidebar();
  loadLibrary();
}

async function loadConfig(url, fromDialog) {
  const loadButton = byId('load-config');
  loadButton.disabled = true;
  setStatus('config-feedback', '正在读取订阅…');
  try {
    const config = await request('/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
    });
    state.config = config;
    state.subscription = url;
    sourceFilter.value = '';
    state.selected = { live: config.lives[0]?.id ?? '', vod: config.sites[0]?.id ?? '' };
    if (!available().length) state.mode = config.lives.length ? 'live' : 'vod';
    try { localStorage.setItem('tvbox-url', url); } catch { /* The subscription still works in this session. */ }
    setStatus('config-feedback', `已加载 ${config.lives.length} 个直播清单和 ${config.sites.length} 个网页点播源。`);
    renderCompatibility();
    const saved = !fromDialog && history.state?.library;
    if (saved?.subscription === url) {
      state.mode = saved.mode;
      for (const mode of ['live', 'vod']) {
        const sources = mode === 'live' ? config.lives : config.sites;
        if (sources.some(source => source.id === saved.selected[mode])) state.selected[mode] = saved.selected[mode];
      }
      state.category = saved.category;
      state.page = saved.page;
      renderSidebar();
      if (saved.searchTerm) {
        (saved.sourceSearch ? sourceSearchInput : searchInput).value = saved.searchTerm;
        await searchLibrary(saved.searchTerm, saved.sourceSearch ? activeSource() : undefined);
      } else await loadLibrary();
      window.scrollTo(0, saved.scroll);
    } else resetLibrary();
    if (fromDialog && (config.lives.length || config.sites.length)) configDialog.close();
  } catch (error) {
    setStatus('config-feedback', error.message, true);
    if (!state.config) {
      library.setAttribute('aria-busy', 'false');
      byId('hero-summary').textContent = '订阅连接失败';
      message(error.message, '订阅设置', () => openConfig());
    }
  } finally {
    loadButton.disabled = false;
  }
}

function changeCategory(id) {
  state.category = id;
  state.page = 1;
  if (state.mode === 'live') renderLibrary();
  else loadLibrary();
}

function renderLibrary() {
  const live = state.mode === 'live';
  const categories = byId('categories');
  byId('library-heading').textContent = live ? '全部频道' : '全部影片';
  const showCategories = state.categories.length > 1;
  categories.hidden = !showCategories;
  if (showCategories) {
    const options = activeSource()?.categoryRequired ? state.categories : [{ id: '', name: '全部' }, ...state.categories];
    categories.replaceChildren(...options.map(item => button(item.name, () => changeCategory(item.id), item.id === state.category)));
  }
  const matches = live && state.category ? state.items.filter(item => item.group === state.category) : state.items;
  const start = (state.page - 1) * pageSize;
  const visible = live ? matches.slice(start, start + pageSize) : matches;
  const more = live ? matches.length > start + pageSize : state.more;
  byId('hero-summary').textContent = live ? `${state.items.length} 个频道` : '按分类浏览，或搜索全部点播片源';
  byId('result-count').textContent = `${matches.length} ${live ? '个频道' : '条结果'}`;
  const grid = byId('items');
  grid.classList.toggle('vod', !live);
  grid.replaceChildren(...visible.map(item => makeCard(item, live)));
  message(visible.length ? '' : '当前分类暂无内容，可切换分类或片源。');
  byId('pagination').hidden = state.page === 1 && !more;
  byId('page-number').textContent = `第 ${state.page} 页`;
  byId('previous-page').disabled = state.page === 1;
  byId('next-page').disabled = !more;
}

function makeCard(item, live, result) {
  const source = result?.source ?? activeSource();
  const name = (live ? item.name : item.title) || '未命名';
  const card = element('a', 'card');
  card.href = watchUrl(item.id, live, source);
  card.addEventListener('click', event => {
    saveLibraryPosition();
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    location.assign(card.href + '&from=library');
  });
  const art = element('span', 'card-art');
  const fallback = element('span', 'monogram', live ? [...name].slice(0, 9).join('') : [...name].slice(0, 5).join(''));
  fallback.setAttribute('aria-hidden', 'true');
  art.append(fallback);
  const image = live ? item.logo : item.image;
  if (image) {
    const img = element('img');
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('load', () => { fallback.hidden = true; });
    img.addEventListener('error', () => img.remove());
    img.src = image;
    art.append(img);
  }
  const copy = element('span', 'card-copy');
  copy.append(element('span', 'card-title', name));
  const meta = live ? `${item.group}${item.lineCount > 1 ? ` · ${item.lineCount} 条线路` : ''}` : item.subtitle;
  if (meta) copy.append(element('span', 'card-meta', meta));
  if (result) {
    const qualifier = live ? '直播' : result.homepage || result.scope === 'home' ? '首页匹配' : result.scope === 'catalog' ? '分类匹配' : '';
    const label = [source.name, qualifier].filter(Boolean).join(' · ');
    const origin = element('span', 'card-source', label);
    origin.title = label;
    copy.append(origin);
  }
  card.append(art, copy);
  return card;
}

async function loadLibrary() {
  listRequest?.abort();
  const source = activeSource();
  if (!source) {
    const text = state.mode === 'live' ? '此订阅没有网页可用的直播清单。' : '此订阅的点播线路需要 TVBox 客户端。';
    byId('hero-summary').textContent = '暂无网页可用片源';
    message(state.config ? text : '请先加载 TVBox 订阅。', '订阅设置', () => openConfig());
    library.setAttribute('aria-busy', 'false');
    return;
  }
  const controller = new AbortController();
  listRequest = controller;
  library.setAttribute('aria-busy', 'true');
  byId('hero-summary').textContent = '正在连接片源…';
  byId('result-count').textContent = '';
  byId('items').replaceChildren();
  byId('pagination').hidden = true;
  message('正在加载…');
  try {
    if (state.mode === 'live') {
      const channels = await sourceRequest('channels', {}, { signal: controller.signal });
      if (controller.signal.aborted) return;
      state.items = channels;
      state.categories = [...new Set(state.items.map(item => item.group))].map(group => ({ id: group, name: group }));
    } else {
      const result = await sourceRequest('catalog', { category: state.category, page: state.page }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      state.items = result.items;
      if (result.categories.length) state.categories = result.categories;
      if (source.categoryRequired && !state.category) state.category = state.categories[0]?.id ?? '';
      state.more = result.more;
    }
    renderLibrary();
  } catch (error) {
    if (controller.signal.aborted) return;
    byId('hero-summary').textContent = '片源暂时无法加载';
    message(error.message, '重试', loadLibrary);
  } finally {
    if (listRequest === controller) library.setAttribute('aria-busy', 'false');
  }
}

async function searchLibrary(keyword, source) {
  searchRequest?.abort();
  listRequest?.abort();
  listRequest = undefined;
  const controller = new AbortController();
  const { signal } = controller;
  searchRequest = controller;
  state.searchTerm = keyword;
  state.sourceSearch = !!source;
  const live = state.mode === 'live';
  const params = new URLSearchParams({ config: state.config.id, q: keyword });
  if (source) {
    params.set('source', source.id);
    params.set('mode', state.mode);
  }
  clearLibrary();
  library.setAttribute('aria-busy', 'false');
  byId('library-heading').textContent = source ? `“${keyword}”的片源内搜索结果` : `“${keyword}”的搜索结果`;
  byId('source-search-form').hidden = !source;
  byId('hero-source').hidden = !source;
  byId('hero-summary').textContent = source ? `在「${source.name}」中搜索` : '搜索当前订阅的点播片源和直播清单';
  byId('stop-search').hidden = false;
  const grid = byId('items');
  grid.classList.toggle('vod', !source || !live);
  message(source ? `正在搜索「${source.name}」…` : '正在搜索片源…');

  let total = 0;
  let searched = 0;
  let failed = 0;
  let complete = false;
  const seen = new Set();
  function updateProgress() {
    const checked = source ? `已查 ${searched} ${live ? '份清单' : '页'}` : `已查 ${searched}/${total} 个片源`;
    const progress = `${seen.size} 条结果 · ${checked}`;
    byId('result-count').textContent = failed ? `${progress} · ${failed} 个请求失败` : progress;
  }
  function showEvent(event) {
    if (event.type === 'start') total = event.total;
    if (event.type === 'source' || event.type === 'page') {
      searched++;
      if (event.failed) failed++;
      if (event.scope === 'catalog') byId('hero-summary').textContent = `在「${source.name}」的分类目录中匹配`;
      const cards = event.items.flatMap(item => {
        const key = JSON.stringify([event.live, event.source.id, item.id]);
        if (seen.has(key)) return [];
        seen.add(key);
        return [makeCard(item, event.live, event)];
      });
      grid.append(...cards);
      if (seen.size) message('');
    }
    if (event.type === 'done') complete = true;
    updateProgress();
  }
  try {
    const response = await fetch(`/api/search?${params}`, { signal });
    if (!response.ok) {
      const body = await response.json();
      throw new Error(body.error || `搜索请求失败（HTTP ${response.status}）。`);
    }
    let pending = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      if (signal.aborted) break;
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) if (line) showEvent(JSON.parse(line));
    }
    signal.throwIfAborted();
    if (!complete) throw new Error('搜索连接提前中断，已保留返回的结果。');
    if (!total) message('当前订阅没有可用的媒体片源。');
    else if (!seen.size) message(failed ? '未找到匹配结果，部分搜索请求失败。' : '未找到匹配结果，可试试其他关键词。');
  } catch (error) {
    if (searchRequest !== controller) return;
    if (signal.aborted) message('已停止搜索，已保留返回的结果。');
    else message(error instanceof TypeError ? '搜索连接中断，已保留返回的结果。' : error.message, '重试', () => searchLibrary(keyword, source));
  } finally {
    if (searchRequest === controller) {
      searchRequest = undefined;
      byId('stop-search').hidden = true;
    }
  }
}

function watchUrl(id, live, source) {
  const knownSource = (live ? state.config.lives : state.config.sites).find(item => item.id === source.id);
  const query = new URLSearchParams({ id, mode: live ? 'live' : 'vod', source: source.id });
  if (knownSource?.key) query.set('sourceKey', knownSource.key);
  if (state.subscription !== state.defaultSubscription) query.set('subscription', state.subscription);
  return '/watch?' + query;
}

function saveLibraryPosition() {
  history.replaceState({ library: {
    subscription: state.subscription, mode: state.mode, selected: state.selected,
    category: state.category, page: state.page, searchTerm: state.searchTerm, sourceSearch: state.sourceSearch,
    scroll: window.scrollY,
  } }, '');
}

byId('open-config').addEventListener('click', () => openConfig());
sourceFilter.addEventListener('input', renderSources);
byId('source-status').addEventListener('click', () => openConfig(true));
byId('config-form').addEventListener('submit', event => {
  event.preventDefault();
  loadConfig(byId('config-url').value.trim(), true);
});
byId('search-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!state.config || !state.config.sites.length && !state.config.lives.length) {
    setSearchFeedback(state.config ? '当前订阅没有可用片源。' : '请先加载订阅，再搜索。');
    return;
  }
  setSearchFeedback();
  const keyword = searchInput.value.trim();
  if (keyword) searchLibrary(keyword);
  else resetLibrary();
});
byId('stop-search').addEventListener('click', () => searchRequest?.abort());
byId('source-search-form').addEventListener('submit', event => {
  event.preventDefault();
  const source = activeSource();
  if (!source) return;
  const keyword = sourceSearchInput.value.trim();
  if (keyword) searchLibrary(keyword, source);
  else resetLibrary();
});
sourceSearchInput.addEventListener('search', () => {
  if (!sourceSearchInput.value && state.sourceSearch) resetLibrary();
});
searchInput.addEventListener('input', () => setSearchFeedback());
searchInput.addEventListener('search', () => {
  if (!searchInput.value && state.searchTerm && !state.sourceSearch) resetLibrary();
});
for (const node of document.querySelectorAll('[data-mode]')) {
  node.addEventListener('click', () => {
    if (state.mode === node.dataset.mode && !state.searchTerm) return;
    state.mode = node.dataset.mode;
    resetLibrary();
  });
}
for (const [id, step] of [['previous-page', -1], ['next-page', 1]]) {
  byId(id).addEventListener('click', () => {
    state.page += step;
    if (state.mode === 'live') renderLibrary();
    else loadLibrary();
    library.scrollIntoView({ block: 'start' });
  });
}
for (const node of document.querySelectorAll('[data-close]')) {
  node.addEventListener('click', () => byId(node.dataset.close).close());
}

renderSidebar();
try {
  const { url } = await request('/api/default');
  state.defaultSubscription = url;
  let saved;
  try { saved = localStorage.getItem('tvbox-url'); } catch { /* Use the default subscription. */ }
  byId('config-url').value = saved || url;
  await loadConfig(saved || url, false);
} catch (error) {
  byId('hero-summary').textContent = '连接失败';
  message(error.message, '订阅设置', () => openConfig());
  library.setAttribute('aria-busy', 'false');
}

