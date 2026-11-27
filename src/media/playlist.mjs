import { httpUrl, isPublicUrl } from '../http/public-url.mjs';

export function rewritePlaylist(text, base, wrap) {
  function rewrite(value) {
    if (/^(?:data|skd):/i.test(value)) return value;
    try {
      const url = httpUrl(value, base);
      return isPublicUrl(url) ? wrap(url.href) : '/media/unavailable';
    } catch {
      return '/media/unavailable';
    }
  }
  return text
    .split(/\r?\n/)
    .map(line => {
      if (line.startsWith('#'))
        return line.replace(/([:,]URI=")([^"]+)(")/g, (_, before, value, after) => before + rewrite(value) + after);
      return line.trim() ? rewrite(line.trim()) : line;
    })
    .join('\n');
}
