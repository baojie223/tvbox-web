import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const nonPublic = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 3],
]) nonPublic.addSubnet(address, bits);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicAddress(address, family) {
  return family === 4 ? !nonPublic.check(address) : globalV6.check(address, 'ipv6');
}

export function httpUrl(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请输入有效的 HTTP 或 HTTPS 地址。');
  }
  return url;
}

export function isPublicUrl(url) {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = isIP(host);
  return family ? publicAddress(host, family) : host.includes('.') && !host.endsWith('.localhost');
}

function publicLookup(host, options, callback) {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const allowed = addresses.filter(({ address, family }) => publicAddress(address, family));
    if (!allowed.length) return callback(new Error('该地址指向本机或内网。'));
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

export async function upstream(value, { headers = {}, signal, allowRedirect } = {}, redirects = 0) {
  const url = httpUrl(value);
  if (!isPublicUrl(url)) throw new Error('该线路需要本机或内网服务。');
  const transport = url.protocol === 'https:' ? https : http;
  const connect = () => new Promise((resolve, reject) => {
    const request = transport.get(url, {
      headers: { 'user-agent': 'TVBox-Web/1.0', ...headers },
      lookup: publicLookup,
      signal,
    }, resolve);
    request.setTimeout(15_000, () => request.destroy(new Error('片源响应超时。')));
    request.on('error', reject);
  });
  let response;
  try { response = await connect(); }
  catch (error) {
    if (signal?.aborted || !['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code)) throw error;
    response = await connect();
  }
  if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
    response.destroy();
    if (redirects >= 5) throw new Error('片源跳转次数过多。');
    const next = httpUrl(response.headers.location, url);
    if (allowRedirect && !allowRedirect(next)) throw new Error('媒体服务返回了不受支持的跳转地址。');
    const nextHeaders = next.origin === url.origin
      ? headers
      : Object.fromEntries(Object.entries(headers).filter(([key]) => !['cookie', 'authorization'].includes(key.toLowerCase())));
    return upstream(next, { headers: nextHeaders, signal, allowRedirect }, redirects + 1);
  }
  return { response, url };
}

export async function readBody(response, maxBytes = 4 * 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('片源数据超过大小限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readRemote(url, headers = {}, { timeout = 18_000, signal: parentSignal } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline]) : deadline;
  try {
    const { response, url: finalUrl } = await upstream(url, { headers, signal });
    if (response.statusCode >= 400) {
      response.destroy();
      throw new Error(`片源返回 HTTP ${response.statusCode}。`);
    }
    return { bytes: await readBody(response), url: finalUrl };
  } catch (error) {
    parentSignal?.throwIfAborted();
    if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') throw new Error('无法解析片源域名。');
    if (signal.aborted) throw new Error('连接片源超时。');
    throw error;
  }
}
