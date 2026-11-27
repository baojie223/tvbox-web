import { createHash } from 'node:crypto';
import { hostedQuarkState, withQuarkState } from '../src/cloud/quark-auth.mjs';
import { AppError } from '../src/http/response.mjs';
import { readConfig } from '../src/sources/sources.mjs';
import { seal, unseal } from './crypto.mjs';

const configLifetime = 24 * 60 * 60_000;
const unsupported = new Set(['huban', 'kuaiying']);

export async function loadSubscription(db, viewer, id) {
  if (!id || !/^[a-zA-Z0-9_-]{43}$/.test(id)) return;
  const row = await db.prepare('SELECT body FROM tvbox_configs WHERE viewer = ? AND id = ? AND expires > ?')
    .bind(viewer, id, Date.now()).first();
  if (row) return JSON.parse(row.body);
}

export async function saveSubscription(db, viewer, url) {
  const id = createHash('sha256').update(url).digest('base64url');
  const now = Date.now();
  const cached = await db.prepare('SELECT body FROM tvbox_configs WHERE viewer = ? AND id = ? AND expires > ?')
    .bind(viewer, id, now + configLifetime - 120_000).first();
  if (cached) return { id, ...JSON.parse(cached.body) };
  const config = await readConfig(url);
  for (const site of config.sites) {
    if (!unsupported.has(site.kind)) continue;
    site.kind = '';
    site.reason = '目前需要百度网盘线路';
  }
  const body = JSON.stringify(config);
  if (new TextEncoder().encode(body).length > 1_000_000) throw new AppError(413, '订阅内容过大。');
  await db.batch([
    db.prepare('DELETE FROM tvbox_configs WHERE expires <= ?').bind(now),
    db.prepare('INSERT INTO tvbox_configs (viewer, id, body, expires) VALUES (?, ?, ?, ?) ON CONFLICT(viewer, id) DO UPDATE SET body = excluded.body, expires = excluded.expires')
      .bind(viewer, id, body, now + configLifetime),
  ]);
  return { id, ...config };
}

export async function useQuarkState(db, viewer, key, run) {
  const purpose = 'quark:' + viewer;
  const row = await db.prepare('SELECT value, revision FROM tvbox_quark WHERE viewer = ?').bind(viewer).first();
  const previous = row ? unseal(row.value, key, purpose) : {};
  return withQuarkState(previous, async () => {
    try {
      return await run();
    } finally {
      const state = hostedQuarkState();
      const challenge = state.challenge;
      const next = {
        account: state.account,
        challenge: challenge && { id: challenge.id, token: challenge.token, expires: challenge.expires },
      };
      if (JSON.stringify(next) !== JSON.stringify(previous)) {
        const value = seal(next, key, purpose);
        const revision = row?.revision ?? 0;
        const update = await db.prepare('INSERT INTO tvbox_quark (viewer, value, revision) VALUES (?, ?, 1) ON CONFLICT(viewer) DO UPDATE SET value = excluded.value, revision = tvbox_quark.revision + 1 WHERE tvbox_quark.revision = ?')
          .bind(viewer, value, revision).run();
        if (update.meta.changes !== 1) throw new AppError(409, '登录状态刚刚更新，请重试。');
      }
    }
  });
}
