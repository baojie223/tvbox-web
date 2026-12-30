import { readBody, upstream } from '../http/upstream.mjs';
import { inspectIsoMediaLayout } from './iso-layout.mjs';

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const ebmlSignature = Buffer.from('1a45dfa3', 'hex');
const ftypSignature = Buffer.from('ftyp', 'ascii');
const zeroPrefix = Buffer.alloc(12);
const maxPrefixScanBytes = 8192;
const mp4Brands = /^(?:isom|iso[2-6]|mp4[12]|m4v |m4a |avc1|hev1|hvc1|qt  |dash|msnv|3gp\d)$/i;

function scanPrefixedContainer(buffer, fileLength) {
  const ebmlOffset = buffer.indexOf(ebmlSignature);
  if (ebmlOffset > 0) {
    const windowText = buffer.subarray(ebmlOffset, Math.min(buffer.length, ebmlOffset + 64)).toString('ascii');
    if (windowText.includes('matroska') || windowText.includes('webm')) {
      return { offset: ebmlOffset, length: fileLength - ebmlOffset, fileLength, type: 'video/x-matroska' };
    }
  }
  for (
    let pos = buffer.indexOf(ftypSignature, 4);
    pos >= 4 && pos + 8 <= buffer.length;
    pos = buffer.indexOf(ftypSignature, pos + 1)
  ) {
    const boxSize = buffer.readUInt32BE(pos - 4);
    const brand = buffer.subarray(pos + 4, pos + 8).toString('ascii');
    if (boxSize >= 16 && boxSize <= 64 && mp4Brands.test(brand)) {
      const start = pos - 4;
      return { offset: start, length: fileLength - start, fileLength, type: 'video/mp4' };
    }
  }
  return null;
}

async function fetchRange(url, headers, signal, allowRedirect, start, end) {
  const { response } = await upstream(url, {
    allowRedirect,
    headers: { ...headers, range: `bytes=${start}-${end}` },
    signal,
  });
  try {
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`原画媒体服务器返回 HTTP ${response.statusCode}，请重试以重新取流。`);
    }
    const maxBytes = Math.max(end - start + 1, 204);
    const bytes = await readBody(response, maxBytes);
    return { statusCode: response.statusCode, headers: response.headers, bytes };
  } finally {
    response.destroy();
  }
}

export async function inspectMediaLayout(url, headers, signal, { allowRedirect, fileName = '' } = {}) {
  const timeout = AbortSignal.timeout(15_000);
  const activeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const first = await fetchRange(url, headers, activeSignal, allowRedirect, 0, 31);
  const prefix = first.bytes;
  const offset = prefix.length >= 8 && prefix.subarray(0, 8).equals(pngSignature) ? 8 : 0;
  const range = /^bytes 0-\d+\/(\d+)$/.exec(first.headers['content-range'] ?? '');
  const fileLength = Number(range?.[1]);
  const length = fileLength - offset;
  const supportsRanges = first.statusCode === 206 && Number.isSafeInteger(length) && length > 0;
  const isIsoName = /\.iso$/i.test(fileName);

  // Some Quark download URLs serve long ranges much more slowly than short ranges.
  // A verified MP4 range lets the existing proxy read the file in bounded chunks.
  if (prefix.length >= 8 && prefix.subarray(4, 8).toString('ascii') === 'ftyp') {
    return supportsRanges ? { offset: 0, length, type: 'video/mp4' } : undefined;
  }

  if (prefix.length >= offset + 4 && prefix.subarray(offset, offset + 4).equals(ebmlSignature)) {
    if (!supportsRanges) {
      throw new Error('媒体服务器未提供可用的字节范围，无法读取 Matroska 原画。');
    }
    return { offset, length, type: 'video/x-matroska' };
  }

  if (isIsoName || (prefix.length >= 12 && prefix.subarray(0, 12).equals(zeroPrefix))) {
    if (!supportsRanges) {
      if (isIsoName) throw new Error('媒体服务器未提供可用的字节范围，无法读取 ISO 镜像原画。');
      return undefined;
    }
    const readRange = async (start, end) => {
      const part = await fetchRange(url, headers, activeSignal, allowRedirect, start, end);
      if (part.statusCode !== 206) throw new Error('媒体服务器未提供可用的字节范围，无法读取 ISO 镜像原画。');
      return part.bytes;
    };
    const isoLayout = await inspectIsoMediaLayout(readRange, fileLength);
    if (isoLayout) return isoLayout;
    if (isIsoName) throw new Error('ISO 镜像中未找到可直接播放的视频文件。');
    return undefined;
  }

  if (/\.m2ts$/i.test(fileName) || (prefix.length >= 5 && (prefix[0] === 0x47 || prefix[4] === 0x47))) {
    if (!supportsRanges) {
      if (/\.m2ts$/i.test(fileName)) throw new Error('媒体服务器未提供可用的字节范围，无法读取 M2TS 原画。');
      return undefined;
    }
    const probe = await fetchRange(url, headers, activeSignal, allowRedirect, 0, Math.min(203, fileLength - 1));
    const head = probe.bytes;
    const isTs =
      (head.length >= 197 && head[4] === 0x47 && head[196] === 0x47) ||
      (head.length >= 189 && head[0] === 0x47 && head[188] === 0x47);
    if (isTs) return { offset: 0, length: fileLength, type: 'video/mp2t' };
  }

  if (supportsRanges && fileLength > 32) {
    const scanEnd = Math.min(maxPrefixScanBytes - 1, fileLength - 1);
    const scanned = await fetchRange(url, headers, activeSignal, allowRedirect, 0, scanEnd);
    const prefixed = scanPrefixedContainer(scanned.bytes, fileLength);
    if (prefixed) return prefixed;
  }

  return undefined;
}

export function mediaByteRange({ offset, length }, header) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  let start = 0;
  let end = length - 1;
  if (match) {
    if (match[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match[2]) {
      start = Math.max(0, length - Number(match[2]));
    } else {
      return null;
    }
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null;
  return {
    start: start + offset,
    end: end + offset,
    contentRange: match ? `bytes ${start}-${end}/${length}` : undefined,
    length: end - start + 1,
  };
}
