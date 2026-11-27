import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const viteBin = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const children = [
  spawn(process.execPath, ['server.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, TVBOX_OPEN: '0' },
  }),
  spawn(process.execPath, [viteBin], {
    stdio: 'inherit',
  }),
];

function shutdown(code = 0) {
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
for (const child of children) {
  child.on('exit', code => {
    if (code && code !== 0) shutdown(code);
  });
}
