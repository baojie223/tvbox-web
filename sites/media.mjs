import { quarkAccount } from '../src/cloud/quark-auth.mjs';
import { mediaByteRange } from '../src/media/media-layout.mjs';
import { rewritePlaylist } from '../src/media/playlist.mjs';
import { seal, unseal } from './crypto.mjs';
import { fetchUpstream, httpUrl, readBody } from './upstream.mjs';

const mediaTypes = new Map([
  ['mp4', 'video/mp4'], ['m4v', 'video/mp4'], ['webm', 'video/webm'], ['ogv', 'video/ogg'],
  ['mkv', 'video/x-matroska'], ['mov', 'video/quicktime'], ['mp3', 'audio/mpeg'],
  ['m4a', 'audio/mp4'], ['aac', 'audio/aac'], ['ts', 'video/mp2t'], ['vtt', 'text/vtt'],
]);
const playlistType = 'application/vnd.apple.mpegurl';
const extension = url => httpUrl(url).pathname.split('.').at(-1).toLowerCase();
const quarkOrigin = url => url.protocol === 'https:' && url.hostname.endsWith('.quark.cn');
const textDecoder = new TextDecoder();

export function mediaGrant({ url, headers, hls, privateCookie, quarkSession, layout, expires }, viewer, key) {
  const suffix = extension(url);
  const payload = { url, headers, privateCookie, quarkSession, layout, expires: expires ?? Date.now() + 12 * 60 * 60_000 };
  return {
    url: '/media/' + seal(payload, key, 'media:' + viewer),
    hls: hls ?? (suffix === 'm3u8' ? true : mediaTypes.has(suffix) ? false : null),
  };
}

export function openMedia(token, viewer, key) {
  if (!/^[a-zA-Z0-9_-]{36,12000}$/.test(token)) return;
  try {
    const grant = unseal(token, key, 'media:' + viewer);
    if (grant.expires > Date.now()) return grant;
  } catch { /* Invalid or expired playback link. */ }
}

function errorStatus(status) {
  return [403, 404, 410, 412, 416].includes(status) ? status : 502;
}

function responseHeaders(response, type) {
  const headers = new Headers({ 'Content-Type': type, 'Cache-Control': 'private, no-store' });
  for (const name of ['Content-Range', 'Content-Length', 'Accept-Ranges']) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

async function layoutResponse(request, grant, options) {
  const { layout } = grant;
  const range = mediaByteRange(layout, request.headers.get('range'));
  if (!range) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + layout.length } });
  const head = request.method === 'HEAD';
  const end = head ? range.start : range.end;
  options.headers.set('range', 'bytes=' + range.start + '-' + end);
  const { response } = await fetchUpstream(grant.url, options);
  const expected = 'bytes ' + range.start + '-' + end + '/' + (layout.length + layout.offset);
  if (response.status !== 206 || response.headers.get('content-range') !== expected) {
    await response.body?.cancel();
    return new Response(null, { status: errorStatus(response.status) });
  }
  const headers = responseHeaders(response, layout.type);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Length', String(range.length));
  headers.delete('Content-Range');
  if (range.contentRange) headers.set('Content-Range', range.contentRange);
  if (head) await response.body?.cancel();
  return new Response(head ? null : response.body, { status: range.contentRange ? 206 : 200, headers });
}

async function peek(body) {
  const reader = body.getReader();
  const prefix = new Uint8Array(32);
  const pending = [];
  let length = 0;
  try {
    while (length < prefix.length) {
      const { done, value } = await reader.read();
      if (done) break;
      pending.push(value);
      const count = Math.min(value.byteLength, prefix.length - length);
      prefix.set(value.subarray(0, count), length);
      length += count;
    }
  } catch (error) {
    reader.releaseLock();
    throw error;
  }
  return {
    prefix,
    body: new ReadableStream({
      async pull(controller) {
        if (pending.length) return controller.enqueue(pending.shift());
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          return controller.close();
        }
        controller.enqueue(value);
      },
      cancel: reason => reader.cancel(reason).finally(() => reader.releaseLock()),
    }),
  };
}

export async function serveMedia(request, grant, viewer, key) {
  const target = httpUrl(grant.url);
  const cookie = grant.privateCookie;
  if ((cookie || grant.quarkSession) && !quarkOrigin(target)) return new Response(null, { status: 403 });
  if (grant.quarkSession && !quarkAccount(grant.quarkSession)) return new Response(null, { status: 403 });
  const headers = new Headers(grant.headers);
  if (cookie) headers.set('cookie', cookie);
  const range = request.headers.get('range');
  if (range && /^bytes=(?:\d+-\d*|-\d+)$/.test(range)) headers.set('range', range);
  const options = { headers, signal: request.signal, allowRedirect: cookie || grant.quarkSession ? quarkOrigin : undefined };
  if (grant.layout) return layoutResponse(request, grant, options);
  const { response, url } = await fetchUpstream(target, { ...options, method: request.method });
  if (!response.ok) {
    await response.body?.cancel();
    return new Response(null, { status: errorStatus(response.status), headers: responseHeaders(response, 'application/octet-stream') });
  }
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  const suffix = extension(url);
  const expectedPlaylist = suffix === 'm3u8' || type.includes('mpegurl');
  const mediaType = /^(?:audio|video)\//.test(type) ? type : mediaTypes.get(suffix);
  if (request.method === 'HEAD' || !response.body) {
    return new Response(null, { status: response.status, headers: responseHeaders(response, mediaType ?? (expectedPlaylist ? playlistType : 'application/octet-stream')) });
  }
  const { prefix, body } = await peek(response.body);
  if (response.status === 200 && textDecoder.decode(prefix).trimStart().startsWith('#EXTM3U')) {
    const text = (await readBody(body, 2 * 1024 * 1024)).toString('utf8').replace(/^\uFEFF/, '');
    const playlist = rewritePlaylist(text, url, next => mediaGrant({
      url: next, headers: grant.headers, expires: grant.expires,
    }, viewer, key).url);
    return new Response(playlist, { headers: { 'Content-Type': playlistType, 'Cache-Control': 'private, no-store' } });
  }
  if (expectedPlaylist || /html|json/.test(type)) {
    await body.cancel();
    return new Response(null, { status: 502 });
  }
  const detected = textDecoder.decode(prefix.subarray(4, 8)) === 'ftyp' ? 'video/mp4' : 'application/octet-stream';
  return new Response(body, { status: response.status, headers: responseHeaders(response, mediaType ?? detected) });
}
