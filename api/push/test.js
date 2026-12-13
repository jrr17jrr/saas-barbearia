// POST /api/push/test/ { shop_id } — notificação de teste para os aparelhos do PRÓPRIO usuário.
// Authorization: Bearer <access token do Supabase>. O evento é enfileirado COMO o usuário
// (enqueue_test_notification valida o acesso à barbearia, o aparelho e o limite de 5/10 min)
// e entregue na hora pelo mesmo caminho do dispatcher.
import * as lib from '../_lib/push.js';

export const deps = { lib, env: process.env };

export default async function handler(req, res) {
  const { lib, env } = deps;
  if (req.method !== 'POST') return lib.send(res, 405, { error: 'method_not_allowed' });
  const token = lib.bearer(req);
  if (!token) return lib.send(res, 401, { error: 'unauthorized' });
  const db = lib.adminClient(env);
  if (!db) return lib.send(res, 503, { error: 'service_role_not_configured' });
  const { data: auth, error: authError } = await db.auth.getUser(token);
  if (authError || !auth?.user) return lib.send(res, 401, { error: 'unauthorized' });

  const body = await lib.readJson(req);
  if (typeof body.shop_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.shop_id)) return lib.send(res, 400, { error: 'bad_request' });
  const vapid = lib.vapidConfig(env);
  if (!vapid.configured) return lib.send(res, 503, { error: 'vapid_not_configured' });

  const { data: outboxId, error } = await lib.userClient(token).rpc('enqueue_test_notification', { p_shop_id: body.shop_id });
  if (error) {
    const code = /NO_DEVICE|RATE_LIMIT|FORBIDDEN/.exec(error.message)?.[0] ?? 'enqueue_failed';
    return lib.send(res, code === 'FORBIDDEN' ? 403 : 400, { error: code });
  }
  // Aproveita o toque do usuário para garantir o agendamento automático (só em produção).
  await lib.ensureDispatchConfigured(db, { force: true, env }).catch(() => undefined);
  const { data: claimed } = await db.from('notification_outbox')
    .update({ status: 'processing', attempts: 1, claimed_at: new Date().toISOString() })
    .eq('id', outboxId).eq('status', 'pending').select('*').maybeSingle();
  if (!claimed) return lib.send(res, 200, { ok: true, queued: true }); // o dispatcher já pegou
  const r = await lib.deliver(db, claimed, lib.makeSender(vapid));
  console.info('push.test', JSON.stringify({ user: auth.user.id, shop: body.shop_id, sent: r.sent, devices: r.devices }));
  return lib.send(res, 200, {
    ok: r.sent > 0, sent: r.sent, devices: r.devices,
    results: r.results.map(x => ({ ok: x.ok, gone: x.gone, status: x.status })),
  });
}
