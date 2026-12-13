// POST /api/push/dispatch/ — processa a notification_outbox e envia os Web Push.
// Acionado pelo Supabase (pg_cron a cada minuto + pg_net logo após cada evento), com
//   Authorization: Bearer <segredo barbersaas_dispatch_secret do Vault>.
// GET ?status=1 (mesmo token) → saúde do agendador e da fila, sem valores de segredos.
import * as lib from '../_lib/push.js';

export const deps = { lib, env: process.env };

export default async function handler(req, res) {
  const { lib, env } = deps;
  if (req.method !== 'POST' && req.method !== 'GET') return lib.send(res, 405, { error: 'method_not_allowed' });
  const db = lib.adminClient(env);
  const source = await lib.authorizeDispatch(db, req, env).catch(() => null);
  if (!source) return lib.send(res, 401, { error: 'unauthorized' });
  if (!db) return lib.send(res, 503, { error: 'service_role_not_configured' });

  const config = await lib.ensureDispatchConfigured(db, { env }).catch(e => ({ ok: false, error: String(e?.message || e) }));
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.searchParams.get('status') === '1') {
    const { data, error } = await db.rpc('dispatch_status');
    return lib.send(res, 200, { ok: !error, source, vapid: lib.vapidConfig(env).configured, config, status: error ? { error: error.message } : data });
  }
  if (req.method !== 'POST') return lib.send(res, 405, { error: 'method_not_allowed' });

  const vapid = lib.vapidConfig(env);
  if (!vapid.configured) {
    console.error('push.dispatch.not_configured');
    return lib.send(res, 503, { error: 'vapid_not_configured' });
  }
  const started = Date.now();
  try {
    const r = await lib.processQueue(db, lib.makeSender(vapid));
    console.info('push.dispatch', JSON.stringify({ source, ...r, ms: Date.now() - started }));
    return lib.send(res, 200, { ok: true, source, ...r, durationMs: Date.now() - started });
  } catch (e) {
    console.error('push.dispatch.failed', String(e?.message || e).slice(0, 300));
    return lib.send(res, 500, { error: 'dispatch_failed' });
  }
}
