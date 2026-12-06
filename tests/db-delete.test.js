// Migration 09: exclusão definitiva de barbearia (somente admin DEV, atômica, auditada).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, as, createUser, expectError } from './helpers/db.js';

let db, admin, ownerTmp, shared, ownerKeep, tmp, keep;
const rpc = (tx, fn, args) => tx.query(`select * from public.${fn}(${Object.keys(args).map((k, i) => `${k} => $${i + 1}`).join(', ')})`, Object.values(args));
const A = uid => ({ role: 'authenticated', uid });
const TABLES = ['appointments', 'clients', 'services', 'professionals', 'professional_services', 'professional_hours', 'business_hours',
  'special_days', 'blocked_times', 'barbershop_settings', 'barbershop_members', 'push_subscriptions', 'notification_outbox', 'notification_preferences'];
const counts = async id => Object.fromEntries(await Promise.all(TABLES.map(async t =>
  [t, (await db.query(`select count(*)::int c from public.${t} where barbershop_id = $1`, [id])).rows[0].c])));

before(async () => {
  db = await createDb({ applyTwice: true });
  admin = await createUser(db, 'visionariodev@gmail.com');
  ownerTmp = await createUser(db, 'dono.temp@example.com');
  shared = await createUser(db, 'compartilhado@example.com');
  ownerKeep = await createUser(db, 'dono.fica@example.com');
  await as(db, A(admin), async tx => {
    tmp = (await rpc(tx, 'admin_create_barbershop', { p_name: 'Barbearia Temporária Teste', p_owner_email: 'dono.temp@example.com' })).rows[0];
    keep = (await rpc(tx, 'admin_create_barbershop', { p_name: 'Barbearia Que Fica', p_owner_email: 'dono.fica@example.com' })).rows[0];
  });
  await as(db, { role: 'service_role' }, async tx => {
    for (const s of [tmp, keep]) await rpc(tx, 'svc_add_member', { p_shop_id: s.id, p_user_id: shared, p_role: 'barber', p_actor: admin });
    await rpc(tx, 'svc_add_member', { p_shop_id: tmp.id, p_user_id: admin, p_role: 'manager', p_actor: admin });
  });
  // dados completos em cada barbearia (inseridos direto, como superusuário)
  for (const [s, uid] of [[tmp, ownerTmp], [keep, ownerKeep]]) {
    const q = (sql, args = []) => db.query(sql, args).then(r => r.rows[0]);
    const svc = await q(`insert into public.services (barbershop_id, name, price, duration_minutes) values ($1, 'Corte', 40, 30) returning id`, [s.id]);
    const pro = await q(`select id from public.professionals where barbershop_id = $1 limit 1`, [s.id]);
    await q(`insert into public.professional_services (barbershop_id, professional_id, service_id) values ($1, $2, $3)`, [s.id, pro.id, svc.id]);
    await q(`insert into public.professional_hours (barbershop_id, professional_id, weekday, is_working) values ($1, $2, 0, false)`, [s.id, pro.id]);
    await q(`insert into public.special_days (barbershop_id, date, is_closed) values ($1, current_date + 30, true)`, [s.id]);
    await q(`insert into public.blocked_times (barbershop_id, starts_at, ends_at) values ($1, now() + interval '5 days', now() + interval '5 days 1 hour')`, [s.id]);
    const cli = await q(`insert into public.clients (barbershop_id, name, whatsapp) values ($1, 'Cliente', '21977776666') returning id`, [s.id]);
    // insert gera notificação na fila (trigger) → notification_outbox também é coberto
    await q(`insert into public.appointments (barbershop_id, client_id, service_id, professional_id, starts_at, ends_at, status, price, client_name, service_name, duration_minutes, source)
      values ($1, $2, $3, $4, now() + interval '9 days', now() + interval '9 days 30 minutes', 'confirmed', 40, 'Cliente', 'Corte', 30, 'site')`, [s.id, cli.id, svc.id, pro.id]);
    await q(`insert into public.push_subscriptions (barbershop_id, user_id, endpoint, p256dh, auth) values ($1, $2, $3, 'k', 'a')`, [s.id, uid, 'https://push.example/' + s.id]);
    await q(`insert into public.notification_preferences (barbershop_id, user_id) values ($1, $2)`, [s.id, uid]);
  }
  await db.query(`insert into public.booking_rate_events (bucket) values ('phone:' || $1::text || ':5521977776666'), ('phone:' || $2::text || ':5521977776666')`, [tmp.id, keep.id]);
});

test('somente o admin DEV exclui; dono, anon e confirmação errada não apagam nada', async () => {
  await expectError(as(db, A(ownerTmp), tx => rpc(tx, 'admin_delete_barbershop', { p_id: tmp.id, p_confirm_name: tmp.name })), /FORBIDDEN/);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'admin_delete_barbershop', { p_id: tmp.id, p_confirm_name: tmp.name })), /permission denied/);
  await expectError(as(db, A(admin), tx => rpc(tx, 'admin_delete_barbershop', { p_id: tmp.id, p_confirm_name: 'Outra' })), /CONFIRMATION_MISMATCH/);
  await expectError(as(db, A(admin), tx => rpc(tx, 'admin_delete_barbershop', { p_id: tmp.id, p_confirm_name: '' })), /CONFIRMATION_MISMATCH/);
  const c = await counts(tmp.id);
  assert.deepEqual([c.appointments, c.clients, c.services, c.barbershop_members, c.push_subscriptions, c.notification_preferences, c.special_days, c.blocked_times], [1, 1, 1, 3, 1, 1, 1, 1]);
  assert.ok(c.notification_outbox >= 1, 'fila de notificações populada');
});

test('falha no meio desfaz tudo (sem exclusão parcial)', async () => {
  // simula uma tabela legada com FK RESTRICT que impede apagar a barbearia
  await db.exec(`create table public.legacy_ref (id serial primary key, barbershop_id uuid references public.barbershops(id) on delete restrict)`);
  await db.query(`insert into public.legacy_ref (barbershop_id) values ($1)`, [tmp.id]);
  const before = await counts(tmp.id);
  await expectError(as(db, A(admin), tx => rpc(tx, 'admin_delete_barbershop', { p_id: tmp.id, p_confirm_name: tmp.name })), /foreign key|violates/);
  assert.deepEqual(await counts(tmp.id), before);
  assert.equal((await db.query('select count(*)::int c from public.barbershops where id = $1', [tmp.id])).rows[0].c, 1);
  await db.exec(`drop table public.legacy_ref`);
});

test('exclui a barbearia temporária e todos os dados exclusivos; preserva a outra e os usuários compartilhados', async () => {
  const keepBefore = await counts(keep.id);
  const r = (await as(db, A(admin), tx => rpc(tx, 'admin_delete_barbershop', { p_id: tmp.id, p_confirm_name: '  barbearia temporária TESTE ' }))).rows[0].admin_delete_barbershop;
  assert.equal(r.deleted, true);
  assert.equal(r.counts.clients, 1);
  assert.deepEqual(r.orphan_user_ids, [ownerTmp], 'só o dono exclusivo fica órfão (compartilhado e admin preservados)');
  assert.equal((await db.query('select count(*)::int c from public.barbershops where id = $1', [tmp.id])).rows[0].c, 0);
  for (const [t, n] of Object.entries(await counts(tmp.id))) assert.equal(n, 0, `${t} apagado`);
  assert.equal((await db.query(`select count(*)::int c from public.booking_rate_events where bucket like 'phone:' || $1 || ':%'`, [tmp.id])).rows[0].c, 0);
  assert.deepEqual(await counts(keep.id), keepBefore, 'outra barbearia intacta');
  assert.equal((await db.query(`select count(*)::int c from public.booking_rate_events where bucket like 'phone:' || $1 || ':%'`, [keep.id])).rows[0].c, 1);
  // acessos revogados
  const ctxShared = (await as(db, A(shared), tx => tx.query('select public.my_context() c'))).rows[0].c;
  assert.deepEqual(ctxShared.shops.map(s => s.id), [keep.id]);
  const ctxOwner = (await as(db, A(ownerTmp), tx => tx.query('select public.my_context() c'))).rows[0].c;
  assert.equal(ctxOwner.shops.length, 0);
  // admin continua admin; contas não são apagadas pelo SQL
  assert.equal((await as(db, A(admin), tx => tx.query('select public.is_platform_admin() v'))).rows[0].v, true);
  assert.equal((await db.query('select count(*)::int c from auth.users where id = any($1)', [[admin, ownerTmp, shared]])).rows[0].c, 3);
  // auditoria
  const a = (await db.query(`select actor_id, barbershop_id, details from public.audit_log where action = 'barbershop.delete'`)).rows;
  assert.equal(a.length, 1);
  assert.equal(a[0].actor_id, admin);
  assert.equal(a[0].barbershop_id, null);
  assert.equal(a[0].details.deleted_shop_id, tmp.id);
  assert.equal(a[0].details.name, 'Barbearia Temporária Teste');
  assert.ok((await db.query(`select count(*)::int c from public.audit_log where details ->> 'slug' = $1 or action = 'barbershop.create'`, [tmp.slug])).rows[0].c >= 2, 'histórico anterior preservado');
  // listagem do DEV
  const list = (await as(db, A(admin), tx => tx.query('select id from public.admin_list_barbershops()'))).rows.map(x => x.id);
  assert.ok(!list.includes(tmp.id) && list.includes(keep.id));
});

test('excluir de novo → NOT_FOUND', async () => {
  await expectError(as(db, A(admin), tx => rpc(tx, 'admin_delete_barbershop', { p_id: tmp.id, p_confirm_name: tmp.name })), /NOT_FOUND/);
});
