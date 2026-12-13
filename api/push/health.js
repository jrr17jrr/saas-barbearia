// GET /api/push/health/ — saúde do push para o smoke test e o diagnóstico.
// Só booleanos e contagens globais da fila: nenhum segredo, endpoint ou dado de barbearia.
import * as lib from '../_lib/push.js';

export const deps = { lib, env: process.env };

export default async function handler(req, res) {
  const { lib, env } = deps;
  if (req.method !== 'GET') return lib.send(res, 405, { error: 'method_not_allowed' });
  const vc = lib.vapidConfig(env);
  const out = { vapid: vc.configured, vapidProblems: vc.problems, serviceRole: lib.serviceRoleConfigured(env), database: null };
  const db = lib.adminClient(env);
  if (db) {
    await lib.ensureDispatchConfigured(db, { env }).catch(() => undefined);
    const { data, error } = await db.rpc('dispatch_status');
    if (error) out.database = { ok: false, error: /dispatch_status|PGRST202|does not exist/i.test(error.message) ? 'migration_10_pending' : 'unavailable' };
    else {
      const s = data || {};
      out.database = {
        ok: true,
        dispatchTarget: s.dispatch_target ?? null,
        targetsVercel: typeof s.dispatch_target === 'string' && s.dispatch_target.endsWith('/api/push/dispatch/'),
        secretPresent: s.secret_present === true,
        pgCron: s.pg_cron === true,
        pgNet: s.pg_net === true,
        jobs: (s.jobs || []).map(j => ({ name: j.name, schedule: j.schedule, active: j.active })),
        cronFailures1h: s.cron_failures_1h ?? null,
        pendingDue: s.pending_due ?? null,
        oldestPendingMinutes: s.oldest_pending_minutes ?? null,
        httpLast: s.http_last ?? [],
      };
    }
  }
  out.ok = Boolean(out.vapid && out.serviceRole && out.database?.ok && out.database.targetsVercel && out.database.secretPresent);
  return lib.send(res, 200, out);
}
