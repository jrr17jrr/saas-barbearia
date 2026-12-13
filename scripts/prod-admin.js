#!/usr/bin/env node
// Verificação ADMINISTRATIVA da produção pelo Supabase CLI (exige `npx supabase login`).
// Somente leitura, exceto com as opções abaixo.
//
//   npm run prod:admin                         # SQL de verificação, advisors, Auth
//   npm run prod:admin -- --apply-push-migration   # aplica a migration 10 (push via Vercel)
//   npm run prod:admin -- --remove-legacy-push     # apaga as Edge Functions push e push-dispatch (fluxo antigo)
//
// O push agora sai da Vercel (rotas /api/push/*): as chaves VAPID ficam nas variáveis de
// ambiente da Vercel, não nos Secrets do Supabase. Nunca imprime valor de segredo.
import { spawnSync } from 'node:child_process';

const REF = process.env.SUPABASE_PROJECT_REF || 'idtvkslyyexwbqcgrozh';
const args = new Set(process.argv.slice(2));
let fails = 0;

function sb(cmd, { quiet = false } = {}) {
  const r = spawnSync(`npx -y supabase ${cmd}`, { shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout || '').trim(), err = (r.stderr || '').replace(/^npm notice.*$/gm, '').trim();
  if (!quiet && r.status !== 0) console.log(`   (supabase ${cmd.split(' ')[0]} saiu com ${r.status}) ${err.slice(0, 400)}`);
  return { ok: r.status === 0, out, err };
}
const section = t => console.log(`\n== ${t}`);
const mark = (ok, msg) => { if (!ok) fails++; console.log(`${ok ? 'OK   ' : 'FALHA'}  ${msg}`); };
/** Procura o primeiro array de objetos dentro de um JSON qualquer. */
function rowsOf(text) {
  let j; try { j = JSON.parse(text); } catch {
    const lines = text.split('\n').filter(l => l.trim().startsWith('{'));
    try { j = lines.map(l => JSON.parse(l)); } catch { return null; }
  }
  const stack = [j];
  while (stack.length) {
    const v = stack.shift();
    if (Array.isArray(v) && v.length && typeof v[0] === 'object' && v[0] && !Array.isArray(v[0])) return v;
    if (v && typeof v === 'object') stack.push(...Object.values(v));
  }
  return Array.isArray(j) ? j : [];
}

section('Login');
const who = sb('projects list --output-format json', { quiet: true });
if (!who.ok) {
  console.log('Sem login no Supabase CLI. Rode:  npx supabase login   e repita.');
  process.exit(2);
}
mark(who.out.includes(REF), `projeto ${REF} visível para a conta logada`);

const PUSH_MIGRATION = 'supabase/migrations/20261213000100_push_via_vercel.sql';
if (args.has('--apply-push-migration')) {
  section('Migration 10: push via Vercel');
  const m = sb(`db query --remote=${REF} -f ${PUSH_MIGRATION}`);
  mark(m.ok, `migration 10 aplicada ${m.ok ? '' : m.err.slice(0, 300)}`);
  if (m.ok) {
    const r = sb(`migration repair --status applied 20261213000100 --project-ref ${REF}`, { quiet: true });
    console.log(`   histórico de migrations: ${r.ok ? 'registrado' : 'não registrado (rode depois: npx supabase migration repair --status applied 20261213000100 --linked)'}`);
  }
}
const CENTER_MIGRATION = 'supabase/migrations/20261213000200_notification_center.sql';
if (args.has('--apply-center-migration')) {
  section('Migration 11: central de notificações');
  const m = sb(`db query --remote=${REF} -f ${CENTER_MIGRATION}`);
  mark(m.ok, `migration 11 aplicada ${m.ok ? '' : m.err.slice(0, 300)}`);
  if (m.ok) {
    const r = sb(`migration repair --status applied 20261213000200 --project-ref ${REF}`, { quiet: true });
    console.log(`   histórico de migrations: ${r.ok ? 'registrado' : 'não registrado (rode depois: npx supabase migration repair --status applied 20261213000200 --linked)'}`);
  }
}
const KEYS_MIGRATION = 'supabase/migrations/20261213000300_push_subscription_legacy_keys.sql';
if (args.has('--apply-push-keys-migration')) {
  section('Migration 12: chaves das subscriptions (auth_key legado)');
  const m = sb(`db query --remote=${REF} -f ${KEYS_MIGRATION}`);
  mark(m.ok, `migration 12 aplicada ${m.ok ? '' : m.err.slice(0, 300)}`);
  if (m.ok) {
    const r = sb(`migration repair --status applied 20261213000300 --project-ref ${REF}`, { quiet: true });
    console.log(`   histórico de migrations: ${r.ok ? 'registrado' : 'não registrado (rode depois: npx supabase migration repair --status applied 20261213000300 --linked)'}`);
  }
}
if (args.has('--remove-legacy-push')) {
  section('Fluxo antigo: Edge Functions push e push-dispatch');
  for (const fn of ['push', 'push-dispatch']) {
    const d = sb(`functions delete ${fn} --project-ref ${REF}`, { quiet: true });
    mark(d.ok || /not found|404/i.test(d.err), `Edge Function ${fn} removida`);
  }
}

section('SQL de verificação (supabase/manual/01_verificacao_producao.sql, read-only)');
const q = sb(`db query --remote=${REF} --read-only -f supabase/manual/01_verificacao_producao.sql --output-format json`);
const rows = q.ok ? rowsOf(q.out) : null;
if (!rows) mark(false, `não foi possível ler o resultado: ${(q.err || q.out).slice(0, 300)}`);
else for (const r of rows) mark(r.ok === true || r.ok === 't' || r.ok === 'true', `${r.item}${r.detalhe ? `  → ${r.detalhe}` : ''}`);

for (const type of ['security', 'performance']) {
  section(`Advisor: ${type}`);
  const a = sb(`db advisors --remote=${REF} --type ${type} --level info --output-format json`);
  const list = a.ok ? rowsOf(a.out) || [] : null;
  if (!list) { mark(false, `advisor ${type} não executou`); continue; }
  if (!list.length) console.log('   nenhum aviso');
  for (const i of list) {
    const lvl = String(i.level || i.severity || '').toUpperCase();
    console.log(`   [${lvl}] ${i.name || i.title || ''}: ${String(i.detail || i.description || '').replace(/\s+/g, ' ').slice(0, 220)}`);
    if (lvl === 'ERROR') fails++;
  }
}

section('Auth: sessão e cadastro (diferenças entre supabase/config.toml e a produção)');
const c = sb(`config diff --remote=${REF}`);
const keys = /enable_signup|timebox|inactivity_timeout|jwt_expiry|refresh_token|site_url/;
const diff = (c.out + '\n' + c.err).split('\n').filter(l => keys.test(l) && /^[+-]/.test(l.trim()));
if (!c.ok && !c.out) mark(false, `config diff não executou: ${c.err.slice(0, 200)}`);
else if (!diff.length) mark(true, 'sem cadastro público, sem time-box, sem inactivity timeout, JWT 3600 s (igual ao config.toml)');
else { mark(false, 'Auth diferente do supabase/config.toml (linhas do diff):'); diff.forEach(l => console.log('   ' + l.trim())); }

console.log(`\n${fails ? `${fails} item(ns) com FALHA` : 'Tudo OK'}`);
process.exitCode = fails ? 1 : 0;
