import { Buffer } from 'node:buffer';
import { resolve4, resolve6 } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { httpUrl, isPublicUrl, publicAddress } from '../src/http/public-url.mjs';

export { httpUrl, isPublicUrl };
const publicHosts = new Map();

async function validateHost(url) {
  if (!isPublicUrl(url)) throw new Error('该线路需要本机或内网服务。');
  const host = url.hostname.replace(/\.$/, '');
  if (isIP(host.replace(/^\[|\]$/g, '')) || publicHosts.get(host) > Date.now()) return;
  const answers = await Promise.allSettled([resolve4(host), resolve6(host)]);
  const addresses = answers.flatMap((answer, index) => answer.status === 'fulfilled'
    ? answer.value.map(address => [address, index ? 6 : 4]) : []);
  if (!addresses.length) throw new Error('无法解析片源域名。');
  if (addresses.some(([address, family]) => !publicAddress(address, family))) {
    throw new Error('该地址指向本机或内网。');
  }
  if (publicHosts.size >= 256) publicHosts.delete(publicHosts.keys().next().value);
  publicHosts.set(host, Date.now() + 30_000);
}

export async function fetchUpstream(value, { headers, method = 'GET', signal, allowRedirect } = {}) {
  let url = httpUrl(value);
  const outgoing = new Headers({ 'user-agent': 'TVBox-Web/1.0' });
  for (const [name, header] of new Headers(headers)) outgoing.set(name, header);
  for (let redirects = 0; ; redirects++) {
    await validateHost(url);
    const timeout = new AbortController();
    const deadline = setTimeout(() => timeout.abort(), 15_000);
    let response;
    try {
      response = await fetch(url, {
        method, headers: outgoing, redirect: 'manual', cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      });
    } finally {
      clearTimeout(deadline);
    }
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return { response, url };
    await response.body?.cancel();
    if (redirects >= 5) throw new Error('片源跳转次数过多。');
    const next = httpUrl(location, url);
    if (allowRedirect && !allowRedirect(next)) throw new Error('媒体服务返回了不受支持的跳转地址。');
    if (next.origin !== url.origin) {
      outgoing.delete('cookie');
      outgoing.delete('authorization');
    }
    url = next;
  }
}

export async function upstream(value, options) {
  const { response: webResponse, url } = await fetchUpstream(value, options);
  const response = webResponse.body ? Readable.fromWeb(webResponse.body) : Readable.from([]);
  response.statusCode = webResponse.status;
  response.headers = Object.fromEntries(webResponse.headers);
  return { response, url };
}

export async function readBody(source, maxBytes = 4 * 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of source ?? []) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('片源数据超过大小限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readRemote(value, headers, { timeout = 18_000, signal: parent } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  const { response, url } = await fetchUpstream(value, { headers, signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('片源返回 HTTP ' + response.status + '。');
  }
  return { bytes: await readBody(response.body), url };
}
