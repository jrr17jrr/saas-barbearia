// Verificação de produção SOMENTE LEITURA (não grava nada): `npm run smoke`
// Confere pela API pública se migrations, RLS e Edge Functions estão no ar.
import { readFileSync } from 'node:fs';

// Lê URL e chave publishable (pública) do próprio cliente do app — fonte única.
const client = readFileSync(new URL('../supabase-client.js', import.meta.url), 'utf8');
const URL_ = /SUPABASE_URL = "([^"]+)"/.exec(client)[1];
const KEY = /SUPABASE_PUBLISHABLE_KEY = "([^"]+)"/.exec(client)[1];

const APP = process.env.APP_URL || 'https://saas-barbearia-swart.vercel.app';
const H = { apikey: KEY, 'Content-Type': 'application/json' };
const results = [];
import { isValidP256PublicKey } from '../api/_lib/push.js';
const check = async (name, fn) => {
  try { const r = await fn(); results.push([r === true ? 'OK ' : 'FALHA', name, r === true ? '' : r]); }
  catch (e) { results.push(['FALHA', name, e.message]); }
};
const rest = (path, init = {}) => fetch(`${URL_}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
const body = async r => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };

await check('Migration 03: RPC get_public_shop existe', async () => {
  const r = await rest('rpc/get_public_shop', { method: 'POST', body: JSON.stringify({ p_slug: 'barbearia-vision' }) });
  const j = await body(r);
  return r.ok && typeof j === 'object' && 'available' in j ? true : `HTTP ${r.status} ${JSON.stringify(j).slice(0, 120)}`;
});
await check('Migration 07: site/chatbot públicos funcionando (sem erro de enum plan_code/barbershop_status)', async () => {
  for (const ch of ['site', 'chatbot']) {
    const j = await body(await rest('rpc/get_public_shop', { method: 'POST', body: JSON.stringify({ p_slug: 'barbearia-vision', p_channel: ch }) }));
    if (j?.available === true) continue;
    if (/plan_code|barbershop_status|member_role|does not exist/.test(JSON.stringify(j))) return `canal ${ch}: ${JSON.stringify(j).slice(0, 140)} → aplicar a migration 20261206000100`;
    if (j?.reason === 'UNAVAILABLE') return `canal ${ch}: erro interno (ver logs do Postgres)`;
  }
  return true;
});
await check('Migration 08: cargos/usuários (shop_members, svc_*) existem e recusam anon', async () => {
  for (const [fn, args] of [['shop_members', { p_shop_id: '00000000-0000-0000-0000-000000000000' }], ['svc_find_user', { p_email: 'x@example.com' }]]) {
    const r = await rest(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
    const j = await body(r);
    if (r.status === 404 || j?.code === 'PGRST202') return `${fn} inexistente → aplicar a migration 20261207000100_accounts_roles.sql`;
    if (r.ok) return `anon executou ${fn}!`;
  }
  return true;
});
await check('Migration 09: exclusão de barbearia (admin_delete_barbershop) existe e recusa anon', async () => {
  const r = await rest('rpc/admin_delete_barbershop', { method: 'POST', body: JSON.stringify({ p_id: '00000000-0000-0000-0000-000000000000', p_confirm_name: 'x' }) });
  const j = await body(r);
  if (r.status === 404 || j?.code === 'PGRST202') return 'inexistente → aplicar a migration 20261208000100_delete_barbershop.sql';
  return r.ok ? 'anon executou admin_delete_barbershop!' : true;
});
await check('Migration 05: tabela notification_outbox existe (anon sem acesso)', async () => {
  const j = await body(await rest('notification_outbox?select=id&limit=1'));
  return j?.code === 'PGRST205' ? 'tabela inexistente (migration 05 não aplicada)' : (Array.isArray(j) && j.length ? 'anon LÊ a fila!' : true);
});
for (const t of ['platform_admins', 'professionals', 'clients', 'appointments', 'push_subscriptions', 'audit_log', 'booking_rate_events', 'barbershop_members', 'profiles']) {
  await check(`RLS/grants: anon não lê ${t}`, async () => {
    const r = await rest(`${t}?select=*&limit=1`);
    const j = await body(r);
    if (r.status === 401 || r.status === 403 || j?.code === '42501') return true;
    return Array.isArray(j) && j.length === 0 ? `anon tem SELECT (0 linhas visíveis agora) — migration 02 pendente` : `anon recebeu ${JSON.stringify(j).slice(0, 80)}`;
  });
}
await check('Migration 02: anon NÃO lê owner_email/admin_notes de barbershops', async () => {
  const r = await rest('barbershops?select=owner_email,admin_notes&limit=1');
  return r.ok ? 'anon lê colunas privadas de barbershops' : true;
});
await check('Edge Function admin-users: sem login → 401', async () => {
  const r = await fetch(`${URL_}/functions/v1/admin-users`, { method: 'POST', headers: H, body: '{"action":"create_shop"}' });
  return r.status === 401 ? true : `HTTP ${r.status} (404 = função não publicada)`;
});
// Push no padrão VS Planner: envio pela Vercel (rotas /api/push/*), VAPID nas variáveis da Vercel.
await check('Fluxo antigo desativado: Edge Functions push e push-dispatch removidas do Supabase', async () => {
  const [a, b] = await Promise.all([fetch(`${URL_}/functions/v1/push`, { headers: H }), fetch(`${URL_}/functions/v1/push-dispatch`, { method: 'POST', headers: H, body: '{}' })]);
  return a.status === 404 && b.status === 404 ? true : `push → HTTP ${a.status}, push-dispatch → HTTP ${b.status} (apague: npx supabase functions delete push / push-dispatch)`;
});
await check('Vercel /api/push/dispatch/: sem segredo → 401', async () => {
  const r = await fetch(`${APP}/api/push/dispatch/`, { method: 'POST', body: '{}', redirect: 'manual' });
  return r.status === 401 ? true : `HTTP ${r.status} (404 = rotas /api da Vercel não publicadas)`;
});
await check('Vercel /api/push/test/: sem login → 401', async () => {
  const r = await fetch(`${APP}/api/push/test/`, { method: 'POST', body: '{"shop_id":"x"}', headers: { 'Content-Type': 'application/json' }, redirect: 'manual' });
  return r.status === 401 ? true : `HTTP ${r.status}`;
});
await check('Vercel: chave VAPID válida (ponto P-256 aceito pelo navegador) em /api/push/public-key/', async () => {
  const r = await fetch(`${APP}/api/push/public-key/`, { redirect: 'manual' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return j.error === 'vapid_invalid' ? 'VAPID_PRIVATE_KEY inválida na Vercel (gere um par novo)' : `HTTP ${r.status} ${j.error || ''}`;
  if (!isValidP256PublicKey(j.publicKey)) return 'chave pública entregue NÃO é um ponto P-256 válido (applicationServerKey seria recusada)';
  const h = await (await fetch(`${APP}/api/push/health/`, { redirect: 'manual' })).json().catch(() => ({}));
  const warn = (h.vapidProblems || []).filter(p => p !== 'public_key_invalid' && p !== 'public_key_mismatch');
  return warn.length ? `VAPID: ${warn.join(', ')}` : true;
});
await check('Supabase: migration 11 aplicada (central de notificações: shop_notifications_list recusa anon)', async () => {
  const r = await fetch(`${URL_}/rest/v1/rpc/shop_notifications_list`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_shop_id: '00000000-0000-4000-8000-000000000000' }) });
  const j = await r.json().catch(() => ({}));
  if (j.code === 'PGRST202') return 'migration 20261213000200_notification_center.sql pendente no Supabase';
  return r.ok ? 'shop_notifications_list executável por anon (grants errados)' : true;
});
await check('Supabase: migration 13 aplicada (foto do assistente: get_public_shop devolve chatbot.avatar_url)', async () => {
  const j = await body(await rest('rpc/get_public_shop', { method: 'POST', body: JSON.stringify({ p_slug: 'barbearia-vision', p_channel: 'chatbot' }) }));
  if (j?.available !== true) return `chatbot público indisponível (${j?.reason || 'sem resposta'})`;
  return 'avatar_url' in (j.chatbot || {}) ? true : 'migration 20261214000100_chatbot_avatar.sql pendente no Supabase';
});
await check('Supabase: migration 14 aplicada (conclusão com pagamento e dashboard por período; anon recusado)', async () => {
  for (const [fn, args] of [['complete_appointment', { p_appointment_id: '00000000-0000-4000-8000-000000000000', p_payment_method: 'pix' }],
    ['shop_dashboard_period', { p_shop_id: '00000000-0000-4000-8000-000000000000', p_period: 'today' }],
    ['shop_finance', { p_shop_id: '00000000-0000-4000-8000-000000000000', p_method: 'pix' }]]) {
    const r = await fetch(`${URL_}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 404 || j.code === 'PGRST202') return `${fn} inexistente → migration 20261215000100_payments_period.sql pendente no Supabase`;
    if (r.ok) return `${fn} executável por anon (grants errados)`;
  }
  return true;
});
let pushHealth = null;
const health = async () => (pushHealth ??= await (await fetch(`${APP}/api/push/health/`, { redirect: 'manual' })).json().catch(() => ({})));
await check('Vercel: SUPABASE_SERVICE_ROLE_KEY configurada (dispatcher lê fila e inscrições)', async () => {
  const h = await health();
  return h.serviceRole === true ? true : 'SUPABASE_SERVICE_ROLE_KEY não cadastrada nas variáveis de ambiente da Vercel (Production)';
});
await check('Supabase: migration 10 aplicada (pg_net acorda /api/push/dispatch/ da Vercel) + segredo no Vault', async () => {
  // Sem service role na Vercel ainda dá para saber se a migration existe: anon recebe 404 (não existe) ou permissão negada (existe).
  const probe = await fetch(`${URL_}/rest/v1/rpc/dispatch_status`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: '{}' });
  const pj = await probe.json().catch(() => ({}));
  if (pj.code === 'PGRST202') return 'migration 20261213000100_push_via_vercel.sql pendente no Supabase (dispatch_status não existe)';
  if (probe.ok) return 'dispatch_status executável por anon (grants errados)';
  const h = await health();
  if (!h.serviceRole) return 'migration aplicada; falta SUPABASE_SERVICE_ROLE_KEY na Vercel para conferir destino e segredo';
  if (!h.database?.ok) return h.database?.error === 'migration_10_pending' ? 'migration 20261213000100_push_via_vercel.sql pendente no Supabase' : `banco: ${h.database?.error}`;
  if (!h.database.targetsVercel) return `pg_net aponta para ${h.database.dispatchTarget}`;
  return h.database.secretPresent ? true : 'segredo barbersaas_dispatch_secret ausente no Vault';
});
await check('Cron: barbersaas-notifications e barbersaas-maintenance ativos, sem falhas na última hora', async () => {
  const h = await health();
  if (!h.database?.ok) return 'depende da verificação anterior';
  const jobs = Object.fromEntries((h.database.jobs || []).map(j => [j.name, j.active]));
  if (!jobs['barbersaas-notifications'] || !jobs['barbersaas-maintenance']) return `jobs: ${JSON.stringify(h.database.jobs)}`;
  return h.database.cronFailures1h ? `${h.database.cronFailures1h} execução(ões) com falha na última hora` : true;
});
await check('Fila: nada pendente há mais de 10 min e dispatcher respondendo 200', async () => {
  const h = await health();
  if (!h.database?.ok) return 'depende da verificação anterior';
  if ((h.database.oldestPendingMinutes ?? 0) > 10) return `${h.database.pendingDue} evento(s) pendente(s), o mais antigo há ${h.database.oldestPendingMinutes} min`;
  const last = (h.database.httpLast || [])[0];
  return last === undefined || last === 200 ? true : `última resposta do dispatcher: HTTP ${last} (401 = segredo; 503 = VAPID/service role; 404 = rota /api ausente)`;
});
await check('Auth: cadastro público desativado (contas só pelo DEV/proprietário)', async () => {
  const j = await (await fetch(`${URL_}/auth/v1/settings`, { headers: H })).json();
  return j.disable_signup === true ? true : 'Allow new users to sign up está LIGADO (Dashboard → Authentication → Sign In / Providers)';
});
await check('Vercel: versão publicada = commit local (sw.js)', async () => {
  const { execSync } = await import('node:child_process');
  let sha = ''; try { sha = execSync('git rev-parse --short=8 origin/main').toString().trim(); } catch { return true; }
  const v = (await (await fetch(`${APP}/sw.js`)).text()).match(/VERSION = "([^"]+)"/)?.[1] || '';
  return v.endsWith(sha) ? true : `publicado ${v}, origin/main ${sha} (deploy pendente ou em andamento)`;
});
await check('Vercel: site no ar e service worker sem cache', async () => {
  const [home, sw] = await Promise.all([fetch(APP), fetch(`${APP}/sw.js`)]);
  if (!home.ok) return `home HTTP ${home.status}`;
  if (!sw.ok) return `sw.js HTTP ${sw.status}`;
  return /no-cache|no-store/.test(sw.headers.get('cache-control') || '') ? true : 'sw.js com cache';
});
await check('Domínio vsagenda.sitevs.com.br: mesma versão publicada e admin-users aceita a origem (CORS)', async () => {
  const NEW = 'https://vsagenda.sitevs.com.br';
  const [a, b] = await Promise.all([APP, NEW].map(async h => /VERSION\s*=\s*["']([^"']+)/.exec(await (await fetch(`${h}/sw.js`)).text())?.[1]));
  if (!b) return `${NEW} não respondeu o sw.js`;
  if (a !== b) return `versões diferentes: ${APP} ${a} × ${NEW} ${b}`;
  const r = await fetch(`${URL_}/functions/v1/admin-users`, { method: 'OPTIONS', headers: { Origin: NEW, 'Access-Control-Request-Method': 'POST' } });
  const allow = r.headers.get('access-control-allow-origin');
  return allow === NEW ? true : `admin-users responde Allow-Origin ${allow} → no Supabase, em Edge Functions → Secrets, defina ALLOWED_ORIGINS incluindo ${NEW}`;
});
await check('Vercel: manifest PWA', async () => {
  const r = await fetch(`${APP}/manifest.webmanifest`);
  const j = await r.json();
  return j.display === 'standalone' && j.start_url && j.icons?.length ? true : 'manifest incompleto';
});

for (const [s, n, d] of results) console.log(`${s}  ${n}${d ? `  → ${d}` : ''}`);
const fails = results.filter(r => r[0] === 'FALHA').length;
console.log(`\n${results.length - fails}/${results.length} verificações OK`);
process.exitCode = fails ? 1 : 0;
