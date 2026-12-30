import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { readBody, upstream } from '../http/upstream.mjs';
import { mediaByteRange } from './media-layout.mjs';

const blockSize = 512 * 1024;
const blocks = new Map();
const maxBlocks = 128;

function readBlock(key, url, options, start, end, total) {
  const cached = blocks.get(key);
  if (cached?.expires > Date.now()) {
    // Keep frequently reused headers and seek indexes in the bounded LRU cache.
    blocks.delete(key);
    blocks.set(key, cached);
    return cached.pending;
  }
  if (blocks.size >= maxBlocks) blocks.delete(blocks.keys().next().value);
  const entry = { expires: Date.now() + 90_000 };
  entry.pending = (async () => {
    const { response } = await upstream(url, {
      ...options,
      signal: AbortSignal.timeout(18_000),
      headers: { ...options.headers, range: `bytes=${start}-${end}` },
    });
    try {
      if (response.statusCode !== 206 || response.headers['content-range'] !== `bytes ${start}-${end}/${total}`) {
        const error = new Error('夸克原画范围请求失败。');
        error.status = [403, 404, 410, 412].includes(response.statusCode) ? response.statusCode : 502;
        throw error;
      }
      const bytes = await readBody(response, blockSize);
      if (bytes.length !== end - start + 1) throw new Error('夸克原画范围响应不完整。');
      return bytes;
    } finally {
      response.destroy();
    }
  })().catch(error => {
    if (blocks.get(key) === entry) blocks.delete(key);
    throw error;
  });
  blocks.set(key, entry);
  return entry.pending;
}

export async function sendMobileInput(token, url, options, layout, req, res) {
  const range = mediaByteRange(layout, req.headers.range);
  if (!range) return res.writeHead(416, { 'Content-Range': `bytes */${layout.length}` }).end();
  const total = layout.fileLength ?? layout.length + layout.offset;
  const headers = { 'Content-Type': layout.type, 'Content-Length': range.length, 'Accept-Ranges': 'bytes' };
  if (range.contentRange) headers['Content-Range'] = range.contentRange;
  const status = range.contentRange ? 206 : 200;
  if (req.method === 'HEAD') return res.writeHead(status, headers).end();

  const first = Math.floor(range.start / blockSize) * blockSize;
  const sourceKey = createHash('sha256').update(token).digest('hex');
  const read = start =>
    readBlock(sourceKey + ':' + start, url, options, start, Math.min(start + blockSize, total) - 1, total);
  // Wait for the first block before committing the response so upstream errors retain their status.
  const initial = await read(first);
  options.signal.throwIfAborted();
  res.writeHead(status, headers);
  const source = Readable.from(
    (async function* () {
      const pending = new Map([[first, Promise.resolve(initial)]]);
      let next = first + blockSize;
      for (let start = first; start <= range.end; start += blockSize) {
        options.signal.throwIfAborted();
        while (next <= range.end && next <= start + 2 * blockSize) {
          const block = read(next);
          block.catch(() => {});
          pending.set(next, block);
          next += blockSize;
        }
        const bytes = await pending.get(start);
        pending.delete(start);
        yield bytes.subarray(Math.max(0, range.start - start), Math.min(bytes.length, range.end - start + 1));
      }
    })(),
  );
  await pipeline(source, res, { signal: options.signal });
}
