import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCatalogue, parseDetailPage } from '../src/sources/maccms.mjs';

const listPage = `<!DOCTYPE html><html><body>
<div class="module-items">
  <div class="module-item">
    <a href="/index.php/vod/detail/id/21215.html" title="圣咒：罪上之罪"><img data-src="https://fffgood.com/upload/vod/1.jpg" src="/static/load.png"></a>
    <div class="module-item-text">HD中字</div>
  </div>
  <div class="module-item">
    <a href="/index.php/vod/detail/id/21215.html" title="重复链接"><img data-src="https://fffgood.com/upload/vod/1.jpg"></a>
  </div>
</div>
<a class="page-number page-current" href="/page/1.html">1</a>
<a class="page-number page-next" title="尾页" href="/page/3.html">3</a>
</body></html>`;

// 站点偶尔把整篇文档当成 JSON 字符串返回（`"<!DOCTYPE html >\r\n…"`）来挡住普通爬虫。
const wrapped = JSON.stringify(listPage);

const detailPage = `<html><body>
<h1 class="page-title">圣咒：罪上之罪</h1>
<div class="video-info-items"><span>备注：</span><div class="video-info-item">HD中字</div></div>
<p class="sqjj_a">完整简介&#160;[收起部分]</p>
<div id="download-list">
  <div class="module-tab-content">
    <div class="module-row"><h4>夸克 1</h4><a class="module-row-text copy" data-clipboard-text="https://pan.quark.cn/s/e06c3d41645a?pwd=5xtg">夸克</a></div>
    <div class="module-row"><a href="https://115.com/s/abc123?password=zzzz">115</a></div>
    <div class="module-row"><a href="https://example.com/not-a-drive">别处</a></div>
  </div>
</div>
</body></html>`;

test('解析列表页并按影片编号去重', () => {
  const page = parseCatalogue(listPage, 'http://www.mmpanpan.site/index.php/vod/show/id/1/page/1.html');
  assert.deepEqual(page.items, [
    {
      id: '21215',
      title: '圣咒：罪上之罪',
      image: 'https://fffgood.com/upload/vod/1.jpg',
      subtitle: 'HD中字',
    },
  ]);
  assert.equal(page.current, 1);
  assert.equal(page.last, 3);
});

test('搜索页能读取 page/{页}/wd/{词} 的分页链接', () => {
  const page = listPage.replace('/page/3.html', '/index.php/vod/search/page/3/wd/query.html');
  assert.equal(parseCatalogue(page, 'http://example.com').last, 3);
});

test('能拆开被包成 JSON 字符串的页面', () => {
  const page = parseCatalogue(wrapped, 'http://example.com/index.php/vod/show/id/1/page/1.html');
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, '圣咒：罪上之罪');
});

test('解析详情页的分类、简介与网盘链接', () => {
  const detail = parseDetailPage(detailPage, 'http://www.mmpanpan.site/index.php/vod/detail/id/21215.html');
  assert.equal(detail.title, '圣咒：罪上之罪');
  assert.equal(detail.subtitle, 'HD中字');
  assert.equal(detail.synopsis, '完整简介');
  assert.deepEqual(
    detail.shares.map(share => share.kind.name),
    ['夸克', '115'],
  );
  assert.equal(detail.shares[0].url, 'https://pan.quark.cn/s/e06c3d41645a?pwd=5xtg');
});
