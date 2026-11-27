import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDetail, parseList } from '../src/sources/jutou.mjs';

const listPage = `<html><body>
<ul class="erx-list">
  <li class="item">
    <div class="a"><a href="/ju/11852.html" class="main">【国剧】尚公主.超前全集</a><span class="tags"></span></div>
    <div class="i"><span class="erx-num-font time">2026-10-23</span></div>
  </li>
  <li class="item">
    <div class="a"><a href="/mv/595.html" class="main">【电影】突如其来.2026（一瞬间）</a><span class="tags"></span></div>
    <div class="i"><span class="erx-num-font time">2026-10-22</span></div>
  </li>
</ul>
<a class="page-item page-link" href="/ju_2/" title="下一页">下一页</a>
<a class="page-item page-link" href="javascript:;" title="当前页/总页数">1/143</a>
</body></html>`;

const detailPage = `<html><body>
<article class="a320erx erx-m-bot erx-article">
  <h1>【国剧】尚公主.超前全集</h1>
  <section class="erx-tct i"><span class="time">2026-10-23</span><span class="view">37605次浏览</span></section>
  <div class="dlipp-cont-bd">
    <a class="dlipp-dl-btn j-wbdlbtn-dlipp" href="https://pan.quark.cn/s/44249aacab50" target="_blank">
      <img src="/skin/images/kk.png" alt="夸克网盘"><span>夸克网盘</span></a>
    <a class="dlipp-dl-btn j-wbdlbtn-dlipp" href="https://pan.baidu.com/s/126DlbvGPel4Y_lEKFgFAuw?pwd=8888" target="_blank">
      <img src="/skin/images/bd.png" alt="百度网盘"><span>百度网盘</span></a>
  </div>
</article>
</body></html>`;

test('解析剧透列表页，并把分类前缀带进影片编号', () => {
  const page = parseList(listPage, 'http://1.star2.cn/ju/');
  assert.deepEqual(
    page.items.map(item => item.id),
    ['ju/11852', 'mv/595'],
  );
  assert.equal(page.items[0].title, '【国剧】尚公主.超前全集');
  assert.equal(page.items[0].subtitle, '2026-10-23');
  assert.equal(page.current, 1);
  assert.equal(page.last, 143);
});

test('解析剧透详情页的网盘按钮', () => {
  const detail = parseDetail(detailPage);
  assert.equal(detail.title, '【国剧】尚公主.超前全集');
  assert.deepEqual(
    detail.shares.map(share => [share.kind.name, share.label]),
    [
      ['夸克', '夸克网盘'],
      ['百度', '百度网盘'],
    ],
  );
  assert.equal(detail.shares[0].url, 'https://pan.quark.cn/s/44249aacab50');
});
