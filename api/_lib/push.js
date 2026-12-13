// Web Push no servidor da aplicação (Vercel Functions), no mesmo padrão do VS Planner:
//   agendamento → notification_outbox (Supabase) → pg_cron/pg_net → POST /api/push/dispatch/
//   → Web Push com as chaves VAPID das variáveis de ambiente da VERCEL → PWA.
// O Supabase guarda a fila, as inscrições, o Cron e o segredo do Vault; quem assina e envia o
// push é esta aplicação. Nada aqui vai para o navegador (a pasta api/ fica fora do dist/).
import { createClient } from '@supabase/supabase-js';
import webpush from 'web-push';
import { timingSafeEqual, createECDH } from 'node:crypto';

// Valores públicos (os mesmos de supabase-client.js); podem ser sobrescritos por variáveis.
export const SUPABASE_URL = process.env.SUPABASE_URL || 'https://idtvkslyyexwbqcgrozh.supabase.co';
export const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_egcj7b6mw6w9Q-7obapuMw_yCWxizD1';
export const DEFAULT_VAPID_SUBJECT = 'mailto:visionariodev@gmail.com';

// Limpa o valor colado no painel da Vercel: aspas, espaços/quebras, "=" e base64 padrão.
const cleanKey = v => String(v || '').trim().replace(/^["']|["']$/g, '').replace(/\s+/g, '')
  .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

/** Ponto P-256 não comprimido (65 bytes, 0x04) que o navegador aceita como applicationServerKey. */
export function isValidP256PublicKey(key) {
  const raw = Buffer.from(cleanKey(key), 'base64url');
  if (raw.length !== 65 || raw[0] !== 4) return false;
  try { const e = createECDH('prime256v1'); e.generateKeys(); e.computeSecret(raw); return true; } catch { return false; }
}

/** Chave pública derivada da privada (32 bytes). null se a privada for inválida. */
export function publicKeyFromPrivate(privateKey) {
  const raw = Buffer.from(cleanKey(privateKey), 'base64url');
  if (raw.length !== 32) return null;
  try { const e = createECDH('prime256v1'); e.setPrivateKey(raw); return e.getPublicKey().toString('base64url'); } catch { return null; }
}

/**
 * Configuração VAPID das variáveis da Vercel. A chave pública entregue ao navegador é SEMPRE a
 * derivada da privada: assim o par nunca fica inconsistente, mesmo se VAPID_PUBLIC_KEY tiver
 * sido colada errada. `problems` lista só nomes de problema (nunca valores) para o diagnóstico.
 */
export function vapidConfig(env = process.env) {
  const privateKey = cleanKey(env.VAPID_PRIVATE_KEY);
  const envPublic = cleanKey(env.VAPID_PUBLIC_KEY);
  let subject = String(env.VAPID_SUBJECT || DEFAULT_VAPID_SUBJECT).trim().replace(/^["']|["']$/g, '') || DEFAULT_VAPID_SUBJECT;
  const derived = privateKey ? publicKeyFromPrivate(privateKey) : null;
  const problems = [];
  if (!privateKey) problems.push('private_key_missing');
  else if (!derived) problems.push('private_key_invalid');
  if (envPublic && !isValidP256PublicKey(envPublic)) problems.push('public_key_invalid');
  else if (envPublic && derived && envPublic !== derived) problems.push('public_key_mismatch');
  // web-push recusa subject fora do padrão: usa o padrão e avisa no diagnóstico
  if (!/^(mailto:\S+@\S+|https:\/\/\S+)$/.test(subject)) { problems.push('subject_invalid'); subject = DEFAULT_VAPID_SUBJECT; }
  const publicKey = derived || '';
  return { publicKey, privateKey, subject, configured: Boolean(derived), problems };
}

const serviceKey = (env = process.env) => env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '';
export const serviceRoleConfigured = (env = process.env) => Boolean(serviceKey(env));

/** Client com a service role: só existe no servidor e só é criado quando a variável existe. */
export function adminClient(env = process.env) {
  const key = serviceKey(env);
  if (!key) return null;
  return createClient(SUPABASE_URL, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

/** Client que age COMO o usuário do token (RLS e checagens das RPCs valem normalmente). */
export function userClient(token) {
  return createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

/** Envio real (web-push). Em testes, deliver() recebe um sender simulado. */
export function makeSender(vapid) {
  const vapidDetails = { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey };
  return (subscription, payload, options) => webpush.sendNotification(subscription, payload, { ...options, vapidDetails });
}

/** Motivo legível e seguro (sem endpoint, chaves ou tokens). */
export function describePushError(e) {
  const status = Number(e?.statusCode) || 0;
  const expired = status === 404 || status === 410;
  const hint = expired ? 'inscrição expirada ou removida no aparelho'
    : status === 403 ? 'chave VAPID recusada pelo serviço (confira as chaves na Vercel)'
    : status === 413 ? 'conteúdo grande demais'
    : status === 429 ? 'limite do serviço de push, nova tentativa depois'
    : status >= 500 ? 'serviço de push indisponível, nova tentativa depois'
    : status === 0 ? 'erro de rede ou de configuração' : 'recusado pelo serviço';
  const detail = String(e?.body || e?.message || '').replace(/https?:\/\/\S+/g, '[url]').replace(/\s+/g, ' ').slice(0, 160);
  return { status, expired, reason: `${status || 'rede'} · ${hint}${detail ? ` (${detail})` : ''}` };
}

// Nome do produto exibido nas notificações. Textos gravados no banco com a marca antiga
// (ex.: título da notificação de teste) são corrigidos aqui, no único ponto de envio.
export const APP_NAME = 'VS Agenda';
const LEGACY_BRAND = /barber[\s-]?saas/gi;
const brand = v => String(v ?? '').replace(LEGACY_BRAND, APP_NAME).trim();

export function payloadFor(o) {
  return JSON.stringify({
    title: brand(o.title) || APP_NAME, body: brand(o.body), url: o.url, kind: o.kind,
    tag: o.appointment_id ? `appt-${o.appointment_id}-${o.kind}` : `vsagenda-${o.id}`,
    appointment_id: o.appointment_id ?? null,
  });
}

/**
 * Entrega UM evento da outbox. Os destinatários vêm de dispatch_targets (banco): somente
 * inscrições da MESMA barbearia do evento, de usuários que ainda são membros dela, com a
 * preferência ligada e que ainda não receberam este evento (notification_deliveries).
 * Cada aparelho é registrado: entregue nunca recebe de novo; 404/410 remove a inscrição;
 * falha temporária devolve o evento à fila com backoff (dispatch_complete).
 */
export async function deliver(db, o, send) {
  const { data: targets, error } = await db.rpc('dispatch_targets', { p_outbox_id: o.id });
  if (error) throw new Error(`dispatch_targets: ${error.message}`);
  const list = targets ?? [];
  const payload = payloadFor(o);
  const options = { TTL: o.kind === 'reminder' ? 1800 : 86400, urgency: 'high' };
  const results = await Promise.all(list.map(async t => {
    try {
      const res = await send({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } }, payload, options);
      return { subscription_id: t.subscription_id, ok: true, gone: false, status: res?.statusCode };
    } catch (e) {
      const err = describePushError(e);
      return { subscription_id: t.subscription_id, ok: false, gone: err.expired, status: err.status, error: err.reason };
    }
  }));
  await Promise.all(results.map(r => db.rpc('dispatch_record_delivery', {
    p_outbox_id: o.id, p_subscription_id: r.subscription_id, p_ok: r.ok, p_gone: r.gone, p_error: r.error ?? null,
  })));
  const sent = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok && !r.gone);
  const status = failed.length ? 'retry' : list.length === 0 ? 'skipped' : sent > 0 ? 'sent' : 'skipped';
  const { data: finalStatus } = await db.rpc('dispatch_complete', {
    p_outbox_id: o.id, p_status: status, p_sent: sent, p_error: failed[0]?.error ?? null,
  });
  console.info('push.outbox', JSON.stringify({
    outbox: o.id, kind: o.kind, shop: o.barbershop_id, targets: list.length, sent,
    gone: results.filter(r => r.gone).length, failed: failed.length, status: finalStatus ?? status,
  }));
  return { sent, devices: list.length, status: finalStatus ?? status, results };
}

/** Processa a fila (lembretes devidos são gerados pelo próprio dispatch_claim). */
export async function processQueue(db, send, { rounds = 5, limit = 50 } = {}) {
  let processed = 0, sent = 0, failed = 0;
  for (let round = 0; round < rounds; round++) {
    const { data: batch, error } = await db.rpc('dispatch_claim', { p_limit: limit });
    if (error) throw new Error(`dispatch_claim: ${error.message}`);
    if (!batch?.length) break;
    for (const o of batch) {
      try {
        const r = await deliver(db, o, send);
        processed++; sent += r.sent;
      } catch (e) {
        failed++;
        console.error('push.deliver_error', JSON.stringify({ outbox: o.id, error: String(e?.message || e).slice(0, 200) }));
        await db.rpc('dispatch_complete', { p_outbox_id: o.id, p_status: 'retry', p_sent: 0, p_error: String(e?.message || e).slice(0, 300) });
      }
    }
  }
  return { processed, sent, failed };
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

export function bearer(req) {
  const h = String(req.headers?.authorization || '');
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

/**
 * Quem pode acionar o envio: o Cron/pg_net do Supabase (Bearer = segredo
 * barbersaas_dispatch_secret do Vault, conferido no banco sem ler o valor) ou,
 * opcionalmente, quem tiver o CRON_SECRET da Vercel (uso manual/diagnóstico).
 */
export async function authorizeDispatch(db, req, env = process.env) {
  const token = bearer(req);
  if (token.length < 32) return null;
  const source = req.headers?.['x-barbersaas-source'] === 'supabase' ? 'supabase-cron' : 'manual';
  if (env.CRON_SECRET && env.CRON_SECRET.length >= 32 && safeEqual(token, env.CRON_SECRET)) return source;
  if (!db) return null;
  const { data, error } = await db.rpc('dispatch_verify_secret', { p_secret: token });
  return !error && data === true ? source : null;
}

/** URL de produção (https://domínio) — só em produção; preview/local nunca reconfiguram o banco. */
export function productionAppUrl(env = process.env) {
  if (env.VERCEL_ENV !== 'production') return null;
  const host = String(env.VERCEL_PROJECT_PRODUCTION_URL || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return /^[A-Za-z0-9.-]+$/.test(host) ? `https://${host}` : null;
}

let lastEnsure = 0;
/**
 * Auto-configuração (como o VS Planner): o servidor de PRODUÇÃO grava a própria URL em
 * private.app_config e garante os jobs do pg_cron ativos. Idempotente; no máximo a cada 10 min.
 */
export async function ensureDispatchConfigured(db, { force = false, env = process.env } = {}) {
  const url = productionAppUrl(env);
  if (!db || !url) return { ok: false, skipped: 'fora da produção' };
  if (!force && Date.now() - lastEnsure < 10 * 60_000) return { ok: true, skipped: 'configurado há pouco' };
  const { data, error } = await db.rpc('dispatch_configure', { p_url: url });
  if (error) return { ok: false, error: /dispatch_configure|PGRST202|does not exist/i.test(error.message) ? 'migration 10 (push via Vercel) pendente no Supabase' : error.message };
  lastEnsure = Date.now();
  return { ok: true, changes: data };
}
export const resetEnsureCache = () => { lastEnsure = 0; };

export function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  const chunks = [];
  try { for await (const c of req) chunks.push(c); } catch { return {}; }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}
