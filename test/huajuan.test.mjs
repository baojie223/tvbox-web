import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBaiduVideoFile } from '../src/cloud/baidu-media.mjs';
import { isQuarkVideoFile } from '../src/cloud/quark-media.mjs';
import { parseHuajuanShares } from '../src/sources/huajuan.mjs';
import { builtInSites, isBaiduSource, isQuarkSource } from '../src/sources/sources.mjs';

const detailHtml = `<html><body>
<h1>新聊斋2026</h1>
<div class="module-row-info">
  <a href="https://pan.quark.cn/s/595d75c2fb03">https://pan.quark.cn/s/595d75c2fb03</a>
  <a href="javascript:;" data-clipboard-text="https://pan.quark.cn/s/595d75c2fb03">复制链接</a>
  <a href="https://pan.quark.cn/s/595d75c2fb03">前往下载</a>
  <a href="https://pan.baidu.com/s/1MQwX810dGtxbe6aYQqDN0Q">https://pan.baidu.com/s/1MQwX810dGtxbe6aYQqDN0Q</a>
  <a href="javascript:;" data-clipboard-text="https://pan.baidu.com/s/1MQwX810dGtxbe6aYQqDN0Q?pwd=t1by">复制链接</a>
  <a href="https://pan.baidu.com/s/1MQwX810dGtxbe6aYQqDN0Q?pwd=t1by">前往下载</a>
</div>
</body></html>`;

test('花卷详情页同时提取并去重夸克和百度网盘分享', () => {
  const shares = parseHuajuanShares(detailHtml);
  assert.deepEqual(shares.quark, [{ share: '595d75c2fb03', passcode: '' }]);
  assert.deepEqual(shares.baidu, [
    {
      short: '1MQwX810dGtxbe6aYQqDN0Q',
      password: 't1by',
      url: 'https://pan.baidu.com/s/1MQwX810dGtxbe6aYQqDN0Q?pwd=t1by',
    },
  ]);
});

test('内置花卷源同时启用夸克与百度能力', () => {
  const huajuan = builtInSites.find(site => site.id === 'huajuan');
  assert(huajuan);
  assert.equal(isQuarkSource(huajuan), true);
  assert.equal(isBaiduSource(huajuan), true);
});

test('夸克与百度文件识别支持伪装扩展名视频并排除普通小文件', () => {
  assert.equal(
    isQuarkVideoFile({
      file_name: 'E06.mp3',
      dir: false,
      size: 4_337_257_993,
      format_type: 'application/x-matroska',
      obj_category: 'video',
    }),
    true,
  );
  assert.equal(
    isQuarkVideoFile({
      file_name: 'E01.bin',
      dir: false,
      size: 250 * 1024 * 1024,
      format_type: 'application/octet-stream',
    }),
    true,
  );
  assert.equal(
    isQuarkVideoFile({
      file_name: 'theme.mp3',
      dir: false,
      size: 5 * 1024 * 1024,
      format_type: 'audio/mpeg',
      obj_category: 'audio',
    }),
    false,
  );
  assert.equal(
    isQuarkVideoFile({
      file_name: 'archive.zip',
      dir: false,
      size: 4_000_000_000,
      format_type: 'application/zip',
    }),
    false,
  );
  assert.equal(isBaiduVideoFile({ name: '01.mp3', dir: false, size: 4_084_944_252 }), true);
  assert.equal(isBaiduVideoFile({ name: 'ost.mp3', dir: false, size: 8 * 1024 * 1024 }), false);
  assert.equal(isBaiduVideoFile({ name: 'pack.rar', dir: false, size: 3_000_000_000 }), false);
});
