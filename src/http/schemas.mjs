import { z } from 'zod';
import { AppError } from './response.mjs';

export const configBodySchema = z.object({
  url: z.string().max(4096),
});

export const pollBodySchema = z.object({
  id: z.string(),
});

export const searchQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .transform(value => value.slice(0, 100)),
  source: z.string().optional(),
  mode: z.string().optional(),
});

export const searchModeSchema = z.enum(['live', 'vod']);

export const catalogQuerySchema = z.object({
  category: z
    .string()
    .default('')
    .transform(value => value.slice(0, 128)),
  search: z
    .string()
    .default('')
    .transform(value => value.trim().slice(0, 100)),
  page: z.coerce
    .number()
    .catch(1)
    .transform(value => Math.max(1, Math.min(1000, Math.trunc(value) || 1))),
});

export const detailQuerySchema = z.object({
  id: z.string().min(1).max(8192),
});

export const playQuerySchema = z.object({
  episode: z.string().min(1).max(8192),
  quality: z.string().optional(),
  mobile: z.string().optional(),
});

export async function readTextLimit(request, maxBytes) {
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AppError(413, '请求数据超过大小限制。');
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new AppError(413, '请求数据超过大小限制。');
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function parseJsonBody(c, schema, maxBytes, invalidMessage) {
  const text = await readTextLimit(c.req.raw, maxBytes);
  const data = JSON.parse(text);
  const result = schema.safeParse(data);
  if (!result.success) throw new AppError(400, invalidMessage);
  return result.data;
}

export function parseQuery(c, schema, invalidMessage) {
  const result = schema.safeParse(c.req.query());
  if (!result.success) throw new AppError(400, invalidMessage);
  return result.data;
}
