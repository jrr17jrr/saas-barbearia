// Rotas de push da Vercel (api/push/*) com Supabase e Web Push simulados.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as realLib from '../api/_lib/push.js';
import dispatch, { deps as dispatchDeps } from '../api/push/dispatch.js';
import testRoute, { deps as testDeps } from '../api/push/test.js';
import publicKey, { deps as keyDeps } from '../api/push/public-key.js';
import health, { deps as healthDeps } from '../api/push/health.js';

const SECRET = 'a'.repeat(64);
import webpushLib from 'web-push';
const PAIR = webpushLib.generateVAPIDKeys();
const PRIV = PAIR.privateKey;
const SVC = 'SERVICE-ROLE-NEVER-LEAKS';
const SHOP = '11111111-1111-4111-8111-111111111111';
const ENV = { VAPID_PUBLIC_KEY: PAIR.publicKey, VAPID_PRIVATE_KEY: PRIV, SUPABASE_SERVICE_ROLE_KEY: SVC };

let calls, sent, rpcImpl;
function fakeDb() {
  return {
    rpc: async (name, args) => { calls.push([name, args]); return rpcImpl(name, args); },
    auth: { getUser: async token => token === 'user-token' ? { data: { user: { id: 'u1' } }, error: null } : { data: null, error: { message: 'bad jwt' } } },
    from: () => {
      const q = { update: () => q, eq: () => q, select: () => q, maybeSingle: async () => ({ data: { id: 7, kind: 'test', title: 'T', body: 'B', url: '/configuracoes/', appointment_id: null, barbershop_id: SHOP }, error: null }) };
      return q;
    },
  };
}
const sender = () => async (sub) => {
  sent.push(sub.endpoint);
  if (sub.endpoint.includes('gone')) throw Object.assign(new Error('Gone'), { statusCode: 410, body: 'expired https://fcm.googleapis.com/x' });
  if (sub.endpoint.includes('down')) throw Object.assign(new Error('Unavailable'), { statusCode: 503 });
  return { statusCode: 201 };
};
const lib = (overrides = {}) => ({ ...realLib, adminClient: () => fakeDb(), userClient: () => fakeDb(), makeSender: sender, ...overrides });
function res() {
  return { statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; }, get json() { return JSON.parse(this.body); } };
}
const req = (method, { auth, url = '/api/push/dispatch/', body, headers = {} } = {}) =>
  ({ method, url, body, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });

const target = (id, endpoint) => ({ subscription_id: id, endpoint, p256dh: 'p', auth: 'a' });
beforeEach(() => {
  calls = []; sent = [];
  realLib.resetEnsureCache();
  rpcImpl = (name, args) => {
    if (name === 'dispatch_verify_secret') return { data: args.p_secret === SECRET, error: null };
    if (name === 'dispatch_targets') return { data: [target('s1', 'https://push/ok'), target('s2', 'https://push/gone'), target('s3', 'https://push/down')], error: null };
    if (name === 'dispatch_complete') return { data: args.p_status === 'retry' ? 'pending' : args.p_status, error: null };
    if (name === 'enqueue_test_notification') return { data: 7, error: null };
    return { data: null, error: null };
  };
  for (const d of [dispatchDeps, testDeps, keyDeps, healthDeps]) { d.lib = lib(); d.env = { ...ENV }; }
});

test('deliver: registra cada aparelho, remove inscrição expirada e agenda retry na falha temporária', async () => {
  const r = await realLib.deliver(fakeDb(), { id: 5, kind: 'new_booking', title: 'Novo', body: 'x', url: '/agendamentos/', appointment_id: 'ap1', barbershop_id: SHOP }, sender());
  assert.equal(r.sent, 1);
  const rec = calls.filter(c => c[0] === 'dispatch_record_delivery').map(c => c[1]);
  assert.deepEqual(rec.map(x => [x.p_subscription_id, x.p_ok, x.p_gone]), [['s1', true, false], ['s2', false, true], ['s3', false, false]]);
  assert.ok(!rec[1].p_error.includes('googleapis'), 'motivo não expõe o endpoint');
  const complete = calls.find(c => c[0] === 'dispatch_complete')[1];
  assert.equal(complete.p_status, 'retry');
  assert.equal(complete.p_sent, 1);
});

test('deliver: sem destinatário → skipped; todos aceitos → sent; payload com tag do agendamento', async () => {
  rpcImpl = (name, a) => name === 'dispatch_targets' ? { data: [], error: null } : { data: a?.p_status ?? null, error: null };
  let r = await realLib.deliver(fakeDb(), { id: 1, kind: 'reminder', appointment_id: null }, sender());
  assert.equal(r.status, 'skipped');
  let payload;
  rpcImpl = (name, a) => name === 'dispatch_targets' ? { data: [target('s1', 'https://push/ok')], error: null } : { data: a?.p_status ?? null, error: null };
  r = await realLib.deliver(fakeDb(), { id: 2, kind: 'cancellation', title: 'C', body: 'b', url: '/agendamentos/?appointment=ap9', appointment_id: 'ap9' },
    async (_s, p, opts) => { payload = JSON.parse(p); assert.equal(opts.urgency, 'high'); return { statusCode: 201 }; });
  assert.equal(r.status, 'sent');
  assert.equal(payload.tag, 'appt-ap9-cancellation');
  assert.equal(payload.url, '/agendamentos/?appointment=ap9');
});

test('processQueue: erro na entrega devolve o evento à fila (retry) e continua', async () => {
  let claims = 0;
  rpcImpl = (name, a) => {
    if (name === 'dispatch_claim') return { data: claims++ === 0 ? [{ id: 1 }, { id: 2 }] : [], error: null };
    if (name === 'dispatch_targets') return a.p_outbox_id === 1 ? { data: null, error: { message: 'boom' } } : { data: [target('s1', 'https://push/ok')], error: null };
    return { data: a?.p_status ?? null, error: null };
  };
  const r = await realLib.processQueue(fakeDb(), sender());
  assert.deepEqual(r, { processed: 1, sent: 1, failed: 1 });
  assert.ok(calls.some(c => c[0] === 'dispatch_complete' && c[1].p_outbox_id === 1 && c[1].p_status === 'retry'));
});

test('dispatch: sem token / token errado → 401, sem nada processado', async () => {
  for (const auth of [undefined, 'curto', 'b'.repeat(64)]) {
    const r = res(); await dispatch(req('POST', { auth }), r);
    assert.equal(r.statusCode, 401);
  }
  assert.ok(!calls.some(c => c[0] === 'dispatch_claim'));
});

test('dispatch: segredo do Vault autoriza; sem VAPID na Vercel → 503', async () => {
  dispatchDeps.env = { SUPABASE_SERVICE_ROLE_KEY: SVC };
  const r = res(); await dispatch(req('POST', { auth: SECRET, headers: { 'x-barbersaas-source': 'supabase' } }), r);
  assert.equal(r.statusCode, 503);
  assert.equal(r.json.error, 'vapid_not_configured');
});

test('dispatch: processa a fila com o segredo do Vault ou com o CRON_SECRET', async () => {
  let claims = 0;
  const base = rpcImpl;
  rpcImpl = (name, a) => name === 'dispatch_claim' ? { data: claims++ % 2 === 0 ? [{ id: 9, kind: 'new_booking' }] : [], error: null } : base(name, a);
  let r = res(); await dispatch(req('POST', { auth: SECRET, headers: { 'x-barbersaas-source': 'supabase' } }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json.source, 'supabase-cron');
  assert.equal(r.json.processed, 1);
  dispatchDeps.env = { ...ENV, CRON_SECRET: 'c'.repeat(40) };
  r = res(); await dispatch(req('POST', { auth: 'c'.repeat(40) }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json.source, 'manual');
  assert.ok(!r.body.includes(PRIV) && !r.body.includes(SVC));
});

test('dispatch: status=1 exige token e não expõe segredos', async () => {
  rpcImpl = (name, a) => name === 'dispatch_status' ? { data: { app_url: 'https://x', secret_present: true }, error: null } : name === 'dispatch_verify_secret' ? { data: a.p_secret === SECRET, error: null } : { data: null, error: null };
  let r = res(); await dispatch(req('GET', { url: '/api/push/dispatch/?status=1' }), r);
  assert.equal(r.statusCode, 401);
  r = res(); await dispatch(req('GET', { auth: SECRET, url: '/api/push/dispatch/?status=1' }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json.status.secret_present, true);
  assert.ok(!r.body.includes(SECRET) && !r.body.includes(PRIV));
});

test('teste de push: exige login válido e shop_id; erros do banco viram códigos', async () => {
  let r = res(); await testRoute(req('POST', { body: { shop_id: SHOP } }), r);
  assert.equal(r.statusCode, 401);
  r = res(); await testRoute(req('POST', { auth: 'outro', body: { shop_id: SHOP } }), r);
  assert.equal(r.statusCode, 401);
  r = res(); await testRoute(req('POST', { auth: 'user-token', body: { shop_id: 'x' } }), r);
  assert.equal(r.statusCode, 400);
  for (const [msg, status, code] of [['FORBIDDEN', 403, 'FORBIDDEN'], ['NO_DEVICE', 400, 'NO_DEVICE'], ['RATE_LIMIT', 400, 'RATE_LIMIT']]) {
    const base = rpcImpl;
    rpcImpl = (n, a) => n === 'enqueue_test_notification' ? { data: null, error: { message: msg } } : base(n, a);
    r = res(); await testRoute(req('POST', { auth: 'user-token', body: { shop_id: SHOP } }), r);
    assert.equal(r.statusCode, status); assert.equal(r.json.error, code);
    rpcImpl = base;
  }
});

test('teste de push: entrega só aos destinos que o banco devolve para o evento do usuário', async () => {
  const r = res(); await testRoute(req('POST', { auth: 'user-token', body: { shop_id: SHOP } }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json.devices, 3);
  assert.equal(r.json.sent, 1);
  assert.deepEqual(calls.find(c => c[0] === 'enqueue_test_notification')[1], { p_shop_id: SHOP });
  assert.deepEqual(calls.find(c => c[0] === 'dispatch_targets')[1], { p_outbox_id: 7 });
});

test('chave pública: 503 sem VAPID, 200 só com a chave pública', async () => {
  keyDeps.env = {};
  let r = res(); publicKey(req('GET'), r);
  assert.equal(r.statusCode, 503);
  keyDeps.env = { ...ENV };
  r = res(); publicKey(req('GET'), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json.publicKey, ENV.VAPID_PUBLIC_KEY);
  assert.ok(!r.body.includes(PRIV));
});

test('chave pública: VAPID_PUBLIC_KEY inválida/de outro par é corrigida pela derivada da privada', async () => {
  const other = webpushLib.generateVAPIDKeys().publicKey;
  for (const [bad, problem] of [['B'.repeat(87), 'public_key_invalid'], [other, 'public_key_mismatch']]) {
    keyDeps.env = { ...ENV, VAPID_PUBLIC_KEY: bad };
    const r = res(); publicKey(req('GET'), r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json.publicKey, PAIR.publicKey, 'entrega a chave que casa com a privada');
    assert.ok(realLib.isValidP256PublicKey(r.json.publicKey));
    assert.deepEqual(realLib.vapidConfig(keyDeps.env).problems, [problem]);
  }
  // valor colado com aspas, quebra de linha, "=" e base64 padrão
  const messy = `"${PAIR.privateKey.replace(/-/g, '+').replace(/_/g, '/')}=\n"`;
  const vc = realLib.vapidConfig({ VAPID_PRIVATE_KEY: messy, VAPID_PUBLIC_KEY: ` ${PAIR.publicKey}\n`, VAPID_SUBJECT: 'visionariodev@gmail.com' });
  assert.equal(vc.publicKey, PAIR.publicKey);
  assert.deepEqual(vc.problems, ['subject_invalid']);
  assert.equal(vc.subject, realLib.DEFAULT_VAPID_SUBJECT);
  // privada inválida → 503 claro, sem vazar nada
  keyDeps.env = { ...ENV, VAPID_PRIVATE_KEY: 'curta-demais' };
  const r = res(); publicKey(req('GET'), r);
  assert.equal(r.statusCode, 503);
  assert.equal(r.json.error, 'vapid_invalid');
});

test('health: só booleanos/contagens; detecta migration 10 pendente', async () => {
  rpcImpl = name => name === 'dispatch_status'
    ? { data: { dispatch_target: 'https://saas.example/api/push/dispatch/', secret_present: true, pg_cron: true, pg_net: true, jobs: [{ name: 'barbersaas-notifications', schedule: '* * * * *', active: true, command: 'x' }], pending_due: 0, http_last: [200] }, error: null }
    : { data: null, error: null };
  let r = res(); await health(req('GET'), r);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.database.targetsVercel, true);
  assert.ok(!r.body.includes(PRIV) && !r.body.includes(SVC) && !r.body.includes('command'));
  rpcImpl = () => ({ data: null, error: { message: 'Could not find the function public.dispatch_status' } });
  r = res(); await health(req('GET'), r);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.database.error, 'migration_10_pending');
  healthDeps.env = {};
  r = res(); await health(req('GET'), r);
  assert.deepEqual([r.json.vapid, r.json.serviceRole, r.json.ok], [false, false, false]);
});

test('auto-configuração só em produção, com a URL de produção da Vercel', async () => {
  const db = fakeDb();
  assert.equal((await realLib.ensureDispatchConfigured(db, { env: { VERCEL_ENV: 'preview', VERCEL_PROJECT_PRODUCTION_URL: 'x.vercel.app' } })).ok, false);
  assert.ok(!calls.some(c => c[0] === 'dispatch_configure'));
  await realLib.ensureDispatchConfigured(db, { env: { VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'saas-barbearia-swart.vercel.app' } });
  assert.deepEqual(calls.find(c => c[0] === 'dispatch_configure')[1], { p_url: 'https://saas-barbearia-swart.vercel.app' });
});

test('web-push real: chaves VAPID da Vercel geram requisição assinada e criptografada', async () => {
  const { default: webpush } = await import('web-push');
  const { createECDH, randomBytes } = await import('node:crypto');
  const vapid = webpush.generateVAPIDKeys();
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: ecdh.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
  const d = webpush.generateRequestDetails(sub, realLib.payloadFor({ id: 1, kind: 'test', title: 'T', body: 'B', url: '/' }),
    { vapidDetails: { subject: realLib.DEFAULT_VAPID_SUBJECT, publicKey: vapid.publicKey, privateKey: vapid.privateKey }, TTL: 60, urgency: 'high' });
  assert.match(d.headers.Authorization, /^vapid t=.+, k=/);
  assert.equal(d.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(d.headers.Urgency, 'high');
});

test('marca VS Agenda em todos os tipos de push (texto antigo do banco é corrigido no envio)', () => {
  const p = o => JSON.parse(realLib.payloadFor({ id: 1, url: '/', ...o }));
  assert.equal(p({ kind: 'test', title: 'BarberSaaS', body: 'As notificações estão funcionando neste aparelho.' }).title, 'VS Agenda');
  assert.equal(p({ kind: 'test', title: 'Barber SaaS', body: 'x' }).title, 'VS Agenda');
  assert.equal(p({ kind: 'reminder', title: '', body: 'x' }).title, 'VS Agenda');
  const nb = p({ kind: 'new_booking', title: 'Novo agendamento!', body: 'João agendou Corte para amanhã às 10:00.', appointment_id: 'a1' });
  assert.equal(nb.title, 'Novo agendamento!');
  assert.equal(nb.body, 'João agendou Corte para amanhã às 10:00.');
  for (const kind of ['new_booking', 'cancellation', 'reschedule', 'reminder', 'test']) {
    assert.doesNotMatch(JSON.stringify(p({ kind, title: 'BarberSaaS aviso', body: 'do Barber-SaaS' })), /barber[\s-]?saas/i);
  }
});
