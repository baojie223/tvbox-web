import { cp, mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const publicFile = (name, type) => [name, ['public/' + name.slice(1), type + '; charset=utf-8']];
const files = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/watch', ['public/watch.html', 'text/html; charset=utf-8']],
  ['/quark-login', ['public/quark-login.html', 'text/html; charset=utf-8']],
  ['/hls.js', ['node_modules/hls.js/dist/hls.min.js', 'text/javascript; charset=utf-8']],
  ...['/styles.css', '/watch.css'].map(name => publicFile(name, 'text/css')),
  ...['/app.js', '/ui.js', '/watch.js', '/watch-subtitles.js', '/compatible-playback.js',
    '/embedded-subtitles.js', '/cloud-login.js'].map(name => publicFile(name, 'text/javascript')),
]);
const assets = Object.fromEntries(await Promise.all(Array.from(files, async ([path, [file, type]]) => {
  let content = await readFile(file, 'utf8');
  if (path === '/watch') content = content.replace('</head>', '  <meta name="tvbox-direct-play" content="true">\n</head>');
  return [path, [type, content]];
})));

await build({
  entryPoints: ['sites/server.mjs'],
  outfile: 'dist/server/index.js',
  bundle: true,
  platform: 'node',
  mainFields: ['module', 'main'],
  format: 'esm',
  target: 'es2022',
  plugins: [{
    name: 'sites-runtime',
    setup(plugin) {
      plugin.onResolve({ filter: /^tvbox-assets$/ }, () => ({ path: 'assets', namespace: 'tvbox' }));
      plugin.onResolve({ filter: /^qrcode$/ }, () => ({ path: resolve('sites/qrcode.mjs') }));
      plugin.onLoad({ filter: /^assets$/, namespace: 'tvbox' }, () => ({
        contents: 'export const assets = Object.assign(Object.create(null), ' + JSON.stringify(assets) + ');',
        loader: 'js',
      }));
      plugin.onResolve({ filter: /\/http\/upstream\.mjs$/ }, () => ({ path: resolve('sites/upstream.mjs') }));
      plugin.onResolve({ filter: /\/baidu-media\.mjs$/ }, () => ({ path: resolve('sites/baidu-unavailable.mjs') }));
      plugin.onResolve({ filter: /\/quark-store\.mjs$/ }, () => ({ path: resolve('sites/quark-store.mjs') }));
    },
  }],
  alias: { cheerio: 'cheerio/slim' },
});
await mkdir('dist/.openai', { recursive: true });
await cp('.openai/hosting.json', 'dist/.openai/hosting.json');
