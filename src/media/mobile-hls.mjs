const segmentSeconds = 6;
const openingStarts = [0, 2, 4];
const openingSeconds = 8;
const maxConcurrentSegments = 3;
let runningSegments = 0;

export async function sendMobileHls(input, { duration, hdr }, token, req, res, params, signal) {
  const segment = params?.get('segment');
  const count = openingStarts.filter(start => start < duration).length +
    Math.ceil(Math.max(0, duration - openingSeconds) / segmentSeconds);
  function segmentBounds(index) {
    if (index < openingStarts.length) {
      const start = openingStarts[index];
      return { start, length: Math.min(openingStarts[index + 1] ?? openingSeconds, duration) - start };
    }
    const start = openingSeconds + (index - openingStarts.length) * segmentSeconds;
    return { start, length: Math.min(segmentSeconds, duration - start) };
  }
  if (segment === null || segment === undefined) {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXT-X-TARGETDURATION:' + segmentSeconds, '#EXT-X-MEDIA-SEQUENCE:0'];
    const resume = Number(params?.get('resume'));
    if (Number.isFinite(resume) && resume > 1 && resume < duration - 2) {
      lines.push('#EXT-X-START:TIME-OFFSET=' + resume.toFixed(3) + ',PRECISE=YES');
    }
    for (let i = 0; i < count; i++) {
      if (i) lines.push('#EXT-X-DISCONTINUITY');
      const { length } = segmentBounds(i);
      lines.push('#EXTINF:' + length.toFixed(3) + ',', '/media/' + token + '?segment=' + i);
    }
    lines.push('#EXT-X-ENDLIST');
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
    return res.end(req.method === 'HEAD' ? undefined : lines.join('\n') + '\n');
  }
  if (!/^\d{1,6}$/.test(segment) || Number(segment) >= count) return res.writeHead(404).end();
  if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end();
  const { start, length } = segmentBounds(Number(segment));
  await withMobileEncoder(res, async () => {
    const startedAt = performance.now();
    try {
      const { sendMobileSegment } = await import('./media-compat.mjs');
      await sendMobileSegment(input, start, length, hdr,
        AbortSignal.any([signal, AbortSignal.timeout(60_000)]), res);
    } finally {
      const elapsed = Math.round(performance.now() - startedAt);
      if (elapsed >= 3000) {
        const firstOutput = res.getHeader('Server-Timing') ?? 'no_output';
        console.log(`手机兼容分片 ${segment}（${start}s）· ${elapsed}ms · ${firstOutput} · ${res.writableFinished ? '完成' : '中断'}`);
      }
    }
  });
}

export async function withMobileEncoder(res, encode) {
  if (runningSegments >= maxConcurrentSegments) return res.writeHead(503, { 'Retry-After': '2' }).end();
  runningSegments++;
  try {
    await encode();
  } finally {
    runningSegments--;
  }
}
