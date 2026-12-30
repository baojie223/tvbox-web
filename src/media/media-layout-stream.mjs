import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mediaByteRange } from './media-layout.mjs';
import { upstream } from '../http/upstream.mjs';

const chunkSize = 4 * 1024 * 1024;

export async function sendLayoutMedia(url, options, layout, req, res) {
  const range = mediaByteRange(layout, req.headers.range);
  if (!range) return res.writeHead(416, { 'Content-Range': `bytes */${layout.length}` }).end();
  const total = layout.fileLength ?? layout.length + layout.offset;
  const lastByte = start => Math.min(start + chunkSize - 1, range.end);

  async function part(start, end, signal = options.signal) {
    const { response } = await upstream(url, {
      ...options,
      signal,
      headers: { ...options.headers, range: `bytes=${start}-${end}` },
    });
    if (response.statusCode === 206 && response.headers['content-range'] === `bytes ${start}-${end}/${total}`) {
      return { response };
    }
    const status = [403, 404, 410, 412].includes(response.statusCode) ? response.statusCode : 502;
    response.destroy();
    return { status };
  }

  const head = req.method === 'HEAD';
  const first = await part(range.start, head ? range.start : lastByte(range.start));
  if (!first.response) return res.writeHead(first.status).end();
  let current = first.response;
  let prefetched;
  const nextRequest = new AbortController();
  try {
    res.setHeader('Content-Type', layout.type);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', range.length);
    if (range.contentRange) res.setHeader('Content-Range', range.contentRange);
    res.writeHead(range.contentRange ? 206 : 200);
    if (head) return res.end();
    const source = Readable.from(
      (async function* () {
        for (let start = range.start; start <= range.end; start += chunkSize) {
          if (!current) {
            const result = await prefetched;
            prefetched = undefined;
            if (result.error) throw result.error;
            if (!result.response) throw new Error(`原画分段请求失败（HTTP ${result.status}）。`);
            current = result.response;
          }
          const following = start + chunkSize;
          if (following <= range.end) {
            const signal = options.signal ? AbortSignal.any([options.signal, nextRequest.signal]) : nextRequest.signal;
            prefetched = part(following, lastByte(following), signal).catch(error => ({ error }));
          }
          yield* current;
          current = undefined;
        }
      })(),
    );
    await pipeline(source, res);
  } finally {
    nextRequest.abort();
    current?.destroy();
    if (prefetched) (await prefetched).response?.destroy();
  }
}
