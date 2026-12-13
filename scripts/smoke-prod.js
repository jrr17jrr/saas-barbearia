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
await check('Edge Function push-dispatch: sem segredo → 401', async () => {
  const r = await fetch(`${URL_}/functions/v1/push-dispatch`, { method: 'POST', headers: H, body: '{}' });
  return r.status === 401 ? true : `HTTP ${r.status} (404 = função não publicada)`;
});
await check('Edge Function admin-users: sem login → 401', async () => {
  const r = await fetch(`${URL_}/functions/v1/admin-users`, { method: 'POST', headers: H, body: '{"action":"create_shop"}' });
  return r.status === 401 ? true : `HTTP ${r.status} (404 = função não publicada)`;
});
await check('Edge Function push: POST sem login → 401', async () => {
  const r = await fetch(`${URL_}/functions/v1/push`, { method: 'POST', headers: H, body: '{"action":"test"}' });
  return r.status === 401 ? true : `HTTP ${r.status} (404 = função não publicada)`;
});
await check('Push: secrets VAPID configurados (GET /push devolve a chave pública)', async () => {
  const r = await fetch(`${URL_}/functions/v1/push`, { headers: H });
  if (r.status === 401) return 'versão antiga da função push publicada: rode o deploy de push (docs/PENDENCIAS-PRODUCAO.md)';
  if (r.status === 503) return 'VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY não configurados nos Secrets';
  const j = await r.json().catch(() => ({}));
  return r.ok && typeof j.publicKey === 'string' && j.publicKey.length > 60 ? true : `HTTP ${r.status}`;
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
await check('Vercel: manifest PWA', async () => {
  const r = await fetch(`${APP}/manifest.webmanifest`);
  const j = await r.json();
  return j.display === 'standalone' && j.start_url && j.icons?.length ? true : 'manifest incompleto';
});

for (const [s, n, d] of results) console.log(`${s}  ${n}${d ? `  → ${d}` : ''}`);
const fails = results.filter(r => r[0] === 'FALHA').length;
console.log(`\n${results.length - fails}/${results.length} verificações OK`);
process.exitCode = fails ? 1 : 0;
