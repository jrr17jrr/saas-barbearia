// Testes do banco (migrations reais aplicadas em Postgres PGlite sobre o schema legado).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, as, createUser, expectError } from './helpers/db.js';

const VISION = '11b26428-f91f-4fc4-b910-31788c443ca1';
let db, adminId, ownerA, ownerB, outsider, shopA, shopB, svcA, svcA60, svcB, proA1, proA2, proB, day;

const iso = (d, hhmm) => `${d}T${hhmm}:00-03:00`; // America/Sao_Paulo (sem horário de verão)
const rpc = (tx, fn, args) => tx.query(`select * from public.${fn}(${Object.keys(args).map((k, i) => `${k} => $${i + 1}`).join(', ')})`, Object.values(args));

before(async () => {
  db = await createDb({ applyTwice: true });
  adminId = await createUser(db, 'visionariodev@gmail.com');
  ownerA = await createUser(db, 'dono.a@example.com');
  ownerB = await createUser(db, 'dono.b@example.com');
  outsider = await createUser(db, 'intruso@example.com');

  // Próxima terça-feira com pelo menos 2 dias de folga (data de teste estável)
  day = (await db.query(`select d::date::text as d from generate_series((now() at time zone 'America/Sao_Paulo')::date + 2,
    (now() at time zone 'America/Sao_Paulo')::date + 9, '1 day') d where extract(dow from d) = 2 limit 1`)).rows[0].d;

  await as(db, { role: 'authenticated', uid: adminId }, async tx => {
    shopA = (await rpc(tx, 'admin_create_barbershop', { p_name: 'Barbearia Alfa', p_owner_name: 'Ana', p_owner_email: 'dono.a@example.com', p_whatsapp: '(21) 99999-0001', p_plan: 'complete' })).rows[0];
    shopB = (await rpc(tx, 'admin_create_barbershop', { p_name: 'Barbearia Beta', p_owner_email: 'DONO.B@example.com', p_plan: 'site' })).rows[0];
  });
  // dados de cada tenant criados pelo próprio dono
  await as(db, { role: 'authenticated', uid: ownerA }, async tx => {
    svcA = (await tx.query(`insert into public.services (barbershop_id, name, price, duration_minutes) values ($1, 'Corte', 40, 30) returning *`, [shopA.id])).rows[0];
    svcA60 = (await tx.query(`insert into public.services (barbershop_id, name, price, duration_minutes) values ($1, 'Corte + Barba', 70, 60) returning *`, [shopA.id])).rows[0];
    proA1 = (await tx.query(`select * from public.professionals where barbershop_id = $1`, [shopA.id])).rows[0];
    proA2 = (await tx.query(`insert into public.professionals (barbershop_id, name, sort_order) values ($1, 'Bruno', 1) returning *`, [shopA.id])).rows[0];
  });
  await as(db, { role: 'authenticated', uid: ownerB }, async tx => {
    svcB = (await tx.query(`insert into public.services (barbershop_id, name, price, duration_minutes) values ($1, 'Corte B', 30, 30) returning *`, [shopB.id])).rows[0];
    proB = (await tx.query(`select * from public.professionals where barbershop_id = $1`, [shopB.id])).rows[0];
  });
});

// ------------------------------------------------------------------ Auth / admin
test('admin DEV é reconhecido somente pela tabela platform_admins', async () => {
  const r = await as(db, { role: 'authenticated', uid: adminId }, tx => tx.query('select public.is_platform_admin() v'));
  assert.equal(r.rows[0].v, true);
  const r2 = await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query('select public.is_platform_admin() v'));
  assert.equal(r2.rows[0].v, false);
});

test('e-mail do admin NÃO confirmado não vira admin', async () => {
  const db2 = await createDb();
  const id = await createUser(db2, 'visionariodev@gmail.com', { confirmed: false });
  assert.equal((await db2.query('select count(*)::int c from public.platform_admins')).rows[0].c, 0);
  await db2.query('update auth.users set email_confirmed_at = now() where id = $1', [id]);
  assert.equal((await db2.query('select count(*)::int c from public.platform_admins')).rows[0].c, 1);
});

test('usuário não consegue se promover a admin pelo perfil', async () => {
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query('update public.profiles set is_platform_admin = true where id = $1', [ownerA])), /permission denied/);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query('insert into public.platform_admins (user_id) values ($1)', [ownerA])), /permission denied/);
});

test('proprietário com conta confirmada é vinculado automaticamente na criação', async () => {
  const ctx = await as(db, { role: 'authenticated', uid: ownerB }, tx => tx.query('select public.my_context() c'));
  assert.equal(ctx.rows[0].c.shops.length, 1);
  assert.equal(ctx.rows[0].c.shops[0].slug, 'barbearia-beta');
  assert.equal(ctx.rows[0].c.shops[0].features.chatbot, false);
});

test('proprietário que cria conta depois é vinculado ao confirmar e-mail', async () => {
  const s = await as(db, { role: 'authenticated', uid: adminId }, tx =>
    rpc(tx, 'admin_create_barbershop', { p_name: 'Barbearia Gama', p_owner_email: 'gama@example.com' }));
  const uid = await createUser(db, 'gama@example.com', { confirmed: false });
  let ctx = await as(db, { role: 'authenticated', uid }, tx => tx.query('select public.my_context() c'));
  assert.equal(ctx.rows[0].c.shops.length, 0);
  await db.query('update auth.users set email_confirmed_at = now() where id = $1', [uid]);
  ctx = await as(db, { role: 'authenticated', uid }, tx => tx.query('select public.my_context() c'));
  assert.equal(ctx.rows[0].c.shops[0].id, s.rows[0].id);
});

test('onboarding cria settings, horários e profissional padrão', async () => {
  const r = await db.query(`select
    (select count(*)::int from public.barbershop_settings where barbershop_id = $1) s,
    (select count(*)::int from public.business_hours where barbershop_id = $1) h,
    (select count(*)::int from public.professionals where barbershop_id = $1) p`, [shopA.id]);
  assert.deepEqual(r.rows[0], { s: 1, h: 7, p: 2 });
  assert.equal(shopA.slug, 'barbearia-alfa');
  assert.equal(shopA.whatsapp, '5521999990001');
});

test('slug duplicado recebe sufixo único', async () => {
  const r = await as(db, { role: 'authenticated', uid: adminId }, tx => rpc(tx, 'admin_create_barbershop', { p_name: 'Barbearia Alfa' }));
  assert.equal(r.rows[0].slug, 'barbearia-alfa-2');
});

test('funções administrativas recusam usuário comum', async () => {
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'admin_list_barbershops', {})), /FORBIDDEN/);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'admin_update_barbershop', { p_id: shopA.id, p_patch: { plan: 'chatbot' } })), /FORBIDDEN/);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'admin_list_barbershops', {})), /permission denied/);
});

test('admin lista barbearias com métricas e pesquisa', async () => {
  const r = await as(db, { role: 'authenticated', uid: adminId }, tx => rpc(tx, 'admin_list_barbershops', { p_search: 'alfa' }));
  assert.ok(r.rows.length >= 1);
  assert.ok(r.rows.every(x => /alfa/i.test(x.name + x.slug)));
});

// ------------------------------------------------------------------ Planos / guard
test('dono NÃO altera o próprio plano/status/slug', async () => {
  for (const col of ["plan = 'complete'", "status = 'active'", "slug = 'novo-slug'"]) {
    await expectError(as(db, { role: 'authenticated', uid: ownerB }, tx =>
      tx.query(`update public.barbershops set ${col} where id = $1`, [shopB.id])), /permission denied|Somente o administrador/);
  }
  // mas altera dados do site
  await as(db, { role: 'authenticated', uid: ownerB }, tx =>
    tx.query(`update public.barbershops set description = 'Nova descrição', theme = 'gold' where id = $1`, [shopB.id]));
});

test('admin altera plano e status; suspensão registra data', async () => {
  const r = await as(db, { role: 'authenticated', uid: adminId }, tx =>
    rpc(tx, 'admin_update_barbershop', { p_id: shopB.id, p_patch: { status: 'suspended' } }));
  assert.equal(r.rows[0].status, 'suspended');
  assert.ok(r.rows[0].suspended_at);
  const pub = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop('barbearia-beta') j`));
  assert.equal(pub.rows[0].j.available, false);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-beta', p_service_id: svcB.id, p_starts_at: iso(day, '10:00'), p_name: 'João', p_whatsapp: '21988887777' })), /SHOP_UNAVAILABLE/);
  const r2 = await as(db, { role: 'authenticated', uid: adminId }, tx =>
    rpc(tx, 'admin_update_barbershop', { p_id: shopB.id, p_patch: { status: 'active' } }));
  assert.equal(r2.rows[0].suspended_at, null);
});

test('plano SITE não libera chatbot; plano CHATBOT não libera site', async () => {
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', {
    p_slug: 'barbearia-beta', p_service_id: svcB.id, p_date: day, p_channel: 'chatbot' })), /FEATURE_UNAVAILABLE/);
  const site = await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', { p_slug: 'barbearia-beta', p_service_id: svcB.id, p_date: day }));
  assert.ok(site.rows.length > 0);
  await as(db, { role: 'authenticated', uid: adminId }, tx => rpc(tx, 'admin_update_barbershop', { p_id: shopB.id, p_patch: { plan: 'chatbot' } }));
  const pub = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop('barbearia-beta', 'site') j`));
  assert.equal(pub.rows[0].j.reason, 'FEATURE_UNAVAILABLE');
  const bot = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop('barbearia-beta', 'chatbot') j`));
  assert.equal(bot.rows[0].j.available, true);
  await as(db, { role: 'authenticated', uid: adminId }, tx => rpc(tx, 'admin_update_barbershop', { p_id: shopB.id, p_patch: { plan: 'site' } }));
});

// ------------------------------------------------------------------ Multi-tenant
test('anon não lê nenhuma tabela diretamente', async () => {
  for (const t of ['barbershops', 'clients', 'appointments', 'services', 'professionals', 'business_hours', 'profiles']) {
    await expectError(as(db, { role: 'anon' }, tx => tx.query(`select * from public.${t} limit 1`)), /permission denied/);
  }
});

test('barbearia A não enxerga dados da B e vice-versa', async () => {
  await as(db, { role: 'authenticated', uid: ownerB }, tx =>
    tx.query(`insert into public.clients (barbershop_id, name, whatsapp) values ($1, 'Cliente B', '21911112222')`, [shopB.id]));
  for (const [uid, mine, other] of [[ownerA, shopA.id, shopB.id], [ownerB, shopB.id, shopA.id]]) {
    await as(db, { role: 'authenticated', uid }, async tx => {
      for (const t of ['clients', 'appointments', 'services', 'professionals', 'business_hours', 'barbershop_settings', 'blocked_times']) {
        const r = await tx.query(`select count(*)::int c from public.${t} where barbershop_id = $1`, [other]);
        assert.equal(r.rows[0].c, 0, `${t} vazou`);
      }
      const shops = await tx.query('select id from public.barbershops');
      assert.deepEqual(shops.rows.map(x => x.id), [mine]);
    });
    for (const fn of ['shop_dashboard', 'shop_finance', 'shop_clients']) {
      await expectError(as(db, { role: 'authenticated', uid }, tx => rpc(tx, fn, { p_shop_id: other })), /FORBIDDEN/);
    }
  }
});

test('não é possível inserir/mover dados para outra barbearia', async () => {
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query(`insert into public.services (barbershop_id, name, price, duration_minutes) values ($1, 'X', 1, 30)`, [shopB.id])), /row-level security/);
  const r = await as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query(`update public.services set barbershop_id = $1 where id = $2`, [shopB.id, svcA.id]).catch(e => e));
  assert.match(String(r.message), /row-level security|violates/);
  // profissional de A não pode receber serviço de B (FK composta)
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query(`insert into public.professional_services (professional_id, service_id, barbershop_id) values ($1, $2, $3)`, [proA1.id, svcB.id, shopA.id])), /foreign key/);
});

test('usuário sem vínculo não vê nada', async () => {
  const r = await as(db, { role: 'authenticated', uid: outsider }, tx => tx.query('select count(*)::int c from public.barbershops'));
  assert.equal(r.rows[0].c, 0);
  await as(db, { role: 'authenticated', uid: outsider }, async tx => {
    await expectError(rpc(tx, 'panel_create_appointment', { p_shop_id: shopA.id, p_service_id: svcA.id, p_starts_at: iso(day, '10:00'), p_client_name: 'X' }), /FORBIDDEN/);
  });
});

test('admin em modo suporte acessa a barbearia e o acesso é auditado', async () => {
  await as(db, { role: 'authenticated', uid: adminId }, async tx => {
    await rpc(tx, 'admin_start_support', { p_shop_id: shopA.id });
    const ctx = (await tx.query('select public.shop_context($1) c', [shopA.id])).rows[0].c;
    assert.equal(ctx.support_mode, true);
    const r = await tx.query('select count(*)::int c from public.services where barbershop_id = $1', [shopA.id]);
    assert.ok(r.rows[0].c >= 2);
    const a = await tx.query(`select count(*)::int c from public.audit_log where action = 'support.start'`);
    assert.equal(a.rows[0].c, 1);
  });
});

// ------------------------------------------------------------------ Disponibilidade
test('motor de disponibilidade respeita expediente, intervalo e duração', async () => {
  const r = await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', {
    p_slug: 'barbearia-alfa', p_service_id: svcA60.id, p_date: day, p_professional_id: proA1.id }));
  const times = r.rows.map(x => new Date(x.starts_at).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }));
  assert.equal(times[0], '09:00');
  assert.ok(times.includes('11:00'));
  assert.ok(!times.includes('11:15'), '11:15 + 60min invade o almoço 12:00-13:00');
  assert.ok(!times.includes('12:00') && !times.includes('12:30'));
  assert.ok(times.includes('13:00'));
  assert.equal(times.at(-1), '18:00', 'último início que termina às 19:00');
});

test('domingo (fechado) e datas passadas não têm horários', async () => {
  const sunday = (await db.query(`select d::date::text as d from generate_series(current_date + 1, current_date + 8, '1 day') d where extract(dow from d) = 0 limit 1`)).rows[0].d;
  const r = await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', { p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_date: sunday }));
  assert.equal(r.rows.length, 0);
  const past = await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', { p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_date: '2020-01-07' }));
  assert.equal(past.rows.length, 0);
});

test('dia especial fechado e horário individual do profissional', async () => {
  await as(db, { role: 'authenticated', uid: ownerA }, async tx => {
    await tx.query(`insert into public.professional_hours (professional_id, barbershop_id, weekday, is_working, opens_at, closes_at) values ($1, $2, 2, true, '14:00', '16:00')`, [proA2.id, shopA.id]);
  });
  const r = await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', { p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_date: day, p_professional_id: proA2.id }));
  const hours = r.rows.map(x => new Date(x.starts_at).getTime());
  assert.ok(hours.length > 0);
  assert.equal(new Date(Math.min(...hours)).toISOString(), new Date(iso(day, '14:00')).toISOString());
  assert.equal(new Date(Math.max(...hours)).toISOString(), new Date(iso(day, '15:30')).toISOString());

  await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`insert into public.special_days (barbershop_id, date, is_closed, note) values ($1, $2, true, 'Feriado')`, [shopA.id, day]));
  const closed = await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', { p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_date: day }));
  assert.equal(closed.rows.length, 0);
  await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`delete from public.special_days where barbershop_id = $1`, [shopA.id]));
  await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`delete from public.professional_hours where professional_id = $1`, [proA2.id]));
});

test('profissional que não realiza o serviço não é oferecido', async () => {
  await as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query(`insert into public.professional_services (professional_id, service_id, barbershop_id) values ($1, $2, $3)`, [proA2.id, svcA60.id, shopA.id]));
  const r = await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', { p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_date: day, p_professional_id: proA2.id }));
  assert.equal(r.rows.length, 0);
  await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`delete from public.professional_services where professional_id = $1`, [proA2.id]));
});

test('bloqueio geral e por profissional removem horários; desbloqueio devolve', async () => {
  const count = async pro => (await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', { p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_date: day, p_professional_id: pro }))).rows.length;
  const before1 = await count(proA1.id), before2 = await count(proA2.id);
  const b = await as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query(`insert into public.blocked_times (barbershop_id, professional_id, starts_at, ends_at, reason) values ($1, $2, $3, $4, 'Médico') returning id`, [shopA.id, proA1.id, iso(day, '15:00'), iso(day, '16:00')]));
  assert.ok(await count(proA1.id) < before1);
  assert.equal(await count(proA2.id), before2);
  const g = await as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query(`insert into public.blocked_times (barbershop_id, starts_at, ends_at, reason) values ($1, $2, $3, 'Geral') returning id`, [shopA.id, iso(day, '17:00'), iso(day, '18:00')]));
  assert.ok(await count(proA2.id) < before2);
  await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`delete from public.blocked_times where id = any($1)`, [[b.rows[0].id, g.rows[0].id]]));
  assert.equal(await count(proA1.id), before1);
});

// ------------------------------------------------------------------ Agendamento público
let publicAppt;
test('agendamento público cria cliente e agendamento com preço do banco', async () => {
  const r = await as(db, { role: 'anon', headers: { 'x-forwarded-for': '10.0.0.1' } }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '10:00'), p_name: '  João   Silva ', p_whatsapp: '(21) 98888-7777', p_professional_id: proA1.id }));
  publicAppt = r.rows[0].create_public_booking;
  assert.equal(Number(publicAppt.price), 40);
  assert.equal(publicAppt.professional_name, proA1.name);
  const a = await db.query('select * from public.appointments where id = $1', [publicAppt.id]);
  assert.equal(a.rows[0].source, 'site');
  assert.equal(a.rows[0].client_name, 'João Silva');
  assert.equal(a.rows[0].client_phone, '5521988887777');
});

test('horário reservado deixa de ser oferecido e não pode ser reservado de novo', async () => {
  const r = await as(db, { role: 'anon' }, tx => rpc(tx, 'get_available_slots', { p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_date: day, p_professional_id: proA1.id }));
  const set = new Set(r.rows.map(x => new Date(x.starts_at).toISOString()));
  assert.ok(!set.has(new Date(iso(day, '10:00')).toISOString()));
  assert.ok(!set.has(new Date(iso(day, '09:45')).toISOString()), '09:45 + 30min sobrepõe 10:00');
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '10:00'), p_name: 'Maria', p_whatsapp: '21977776666', p_professional_id: proA1.id })), /SLOT_UNAVAILABLE/);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA60.id, p_starts_at: iso(day, '09:30'), p_name: 'Maria', p_whatsapp: '21977776666', p_professional_id: proA1.id })), /SLOT_UNAVAILABLE/);
});

test('"sem preferência" escolhe outro profissional livre no mesmo horário', async () => {
  const r = await as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '10:00'), p_name: 'Pedro', p_whatsapp: '21966665555' }));
  assert.equal(r.rows[0].create_public_booking.professional_name, 'Bruno');
});

test('cliente existente (mesmo WhatsApp) é reaproveitado e não tem dados sobrescritos', async () => {
  await as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '14:00'), p_name: 'Nome Falso', p_whatsapp: '5521988887777', p_professional_id: proA1.id }));
  const c = await db.query(`select name from public.clients where barbershop_id = $1 and whatsapp = '5521988887777'`, [shopA.id]);
  assert.equal(c.rows.length, 1);
  assert.equal(c.rows[0].name, 'João Silva');
});

test('mesmo WhatsApp pode ser cliente de barbearias diferentes', async () => {
  await as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-beta', p_service_id: svcB.id, p_starts_at: iso(day, '10:00'), p_name: 'João Silva', p_whatsapp: '21988887777' }));
  const c = await db.query(`select count(*)::int c from public.clients where whatsapp = '5521988887777'`);
  assert.equal(c.rows[0].c, 2);
});

test('público não agenda serviço/profissional de outra barbearia', async () => {
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcB.id, p_starts_at: iso(day, '16:00'), p_name: 'Hacker', p_whatsapp: '21955554444' })), /SERVICE_NOT_FOUND/);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '16:00'), p_name: 'Hacker', p_whatsapp: '21955554444', p_professional_id: proB.id })), /SLOT_UNAVAILABLE|PROFESSIONAL_NOT_FOUND/);
});

test('validação de nome, telefone e horário fora da grade', async () => {
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '16:00'), p_name: 'A', p_whatsapp: '21955554444' })), /INVALID_NAME/);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '16:00'), p_name: '<script>', p_whatsapp: '21955554444' })), /INVALID_NAME/);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '16:00'), p_name: 'Carlos', p_whatsapp: '123' })), /INVALID_PHONE/);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '16:07'), p_name: 'Carlos', p_whatsapp: '21955554444' })), /SLOT_UNAVAILABLE/);
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '22:00'), p_name: 'Carlos', p_whatsapp: '21955554444' })), /SLOT_UNAVAILABLE/);
});

test('rate limit por telefone e limite de reservas ativas', async () => {
  const book = (t, phone) => as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, t), p_name: 'Spammer', p_whatsapp: phone }));
  await book('15:00', '21944443333'); await book('15:30', '21944443333'); await book('16:00', '21944443333');
  await expectError(book('16:30', '21944443333'), /TOO_MANY_ACTIVE|RATE_LIMIT/);
});

test('rate limit por IP', async () => {
  const ip = { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' };
  await db.query(`insert into public.booking_rate_events (bucket) select 'ip:203.0.113.9' from generate_series(1, 12)`);
  await expectError(as(db, { role: 'anon', headers: ip }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '17:00'), p_name: 'Bot', p_whatsapp: '21933332222' })), /RATE_LIMIT/);
});

test('concorrência: exclusion constraint impede sobreposição mesmo sem a função', async () => {
  const c = (await db.query(`select id from public.clients where barbershop_id = $1 limit 1`, [shopA.id])).rows[0].id;
  await expectError(db.query(`insert into public.appointments (barbershop_id, client_id, service_id, professional_id, starts_at, ends_at, price)
    values ($1, $2, $3, $4, $5, $6, 40)`, [shopA.id, c, svcA.id, proA1.id, iso(day, '10:15'), iso(day, '10:45')]), /appointments_no_overlap/);
});

test('concorrência: duas reservas simultâneas no mesmo horário → apenas uma vence', async () => {
  const attempt = (name, phone) => as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '18:30'), p_name: name, p_whatsapp: phone, p_professional_id: proA1.id }));
  const results = await Promise.allSettled([attempt('Cliente Um', '21922221111'), attempt('Cliente Dois', '21922220000')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /SLOT_UNAVAILABLE/);
});

// ------------------------------------------------------------------ Agenda (painel)
let panelAppt;
test('painel cria agendamento manual, remarca, conclui, falta e cancela', async () => {
  await as(db, { role: 'authenticated', uid: ownerA }, async tx => {
    panelAppt = (await rpc(tx, 'panel_create_appointment', { p_shop_id: shopA.id, p_service_id: svcA60.id, p_starts_at: iso(day, '11:00'), p_client_name: 'Walk-in', p_client_phone: '21911110000', p_professional_id: proA1.id })).rows[0];
    assert.equal(panelAppt.source, 'panel');
    assert.equal(Number(panelAppt.price), 70);
  });
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'reschedule_appointment', { p_appointment_id: panelAppt.id, p_starts_at: iso(day, '09:30') })), /SLOT_UNAVAILABLE/);
  await as(db, { role: 'authenticated', uid: ownerA }, async tx => {
    const moved = (await rpc(tx, 'reschedule_appointment', { p_appointment_id: panelAppt.id, p_starts_at: iso(day, '11:00'), p_professional_id: proA2.id })).rows[0];
    assert.equal(moved.professional_id, proA2.id);
    const done = (await rpc(tx, 'set_appointment_status', { p_appointment_id: panelAppt.id, p_status: 'completed' })).rows[0];
    assert.ok(done.completed_at);
  });
  await as(db, { role: 'authenticated', uid: ownerA }, async tx => {
    const ns = (await rpc(tx, 'set_appointment_status', { p_appointment_id: publicAppt.id, p_status: 'no_show' })).rows[0];
    assert.ok(ns.no_show_at);
  });
  await expectError(as(db, { role: 'authenticated', uid: ownerB }, tx => rpc(tx, 'set_appointment_status', { p_appointment_id: panelAppt.id, p_status: 'cancelled' })), /NOT_FOUND/);
});

test('cancelamento libera o horário para nova reserva', async () => {
  const a = await as(db, { role: 'authenticated', uid: ownerA }, tx =>
    rpc(tx, 'panel_create_appointment', { p_shop_id: shopA.id, p_service_id: svcA.id, p_starts_at: iso(day, '13:00'), p_client_name: 'Temp', p_professional_id: proA1.id }));
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'set_appointment_status', { p_appointment_id: a.rows[0].id, p_status: 'cancelled', p_reason: 'Cliente desistiu' }));
  const r = await as(db, { role: 'anon' }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '13:00'), p_name: 'Novo', p_whatsapp: '21900001111', p_professional_id: proA1.id }));
  assert.ok(r.rows[0].create_public_booking.id);
});

test('dono não altera preço/horário diretamente (somente via RPC validada)', async () => {
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`update public.appointments set price = 0 where id = $1`, [panelAppt.id])), /permission denied/);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`update public.appointments set starts_at = now() where id = $1`, [panelAppt.id])), /permission denied/);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`insert into public.appointments (barbershop_id, starts_at, ends_at, professional_id) values ($1, now(), now() + interval '1h', $2)`, [shopA.id, proA1.id])), /permission denied/);
});

test('serviço com histórico não pode ser excluído (apenas desativado)', async () => {
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query('delete from public.services where id = $1', [svcA60.id])), /foreign key|violates/);
  const s = await as(db, { role: 'authenticated', uid: ownerA }, async tx => {
    const n = (await tx.query(`insert into public.services (barbershop_id, name, price, duration_minutes) values ($1, 'Temporário', 10, 15) returning id`, [shopA.id])).rows[0].id;
    await tx.query('delete from public.services where id = $1', [n]);
    return (await tx.query('select count(*)::int c from public.services where id = $1', [n])).rows[0].c;
  });
  assert.equal(s, 0);
});

// ------------------------------------------------------------------ Financeiro / dashboard
test('financeiro: somente concluídos entram; ticket médio correto', async () => {
  // Concluído no passado para entrar no mês corrente com segurança
  const pastClient = (await db.query(`select id from public.clients where barbershop_id = $1 limit 1`, [shopA.id])).rows[0].id;
  const today = (await db.query(`select (now() at time zone 'America/Sao_Paulo')::date::text d`)).rows[0].d;
  await db.query(`insert into public.appointments (barbershop_id, client_id, service_id, professional_id, starts_at, ends_at, status, price, service_name, client_name)
    values ($1, $2, $3, $4, ($5::date + time '00:01') at time zone 'America/Sao_Paulo', ($5::date + time '00:31') at time zone 'America/Sao_Paulo', 'completed', 40, 'Corte', 'Hist 1'),
           ($1, $2, $3, $4, ($5::date + time '00:31') at time zone 'America/Sao_Paulo', ($5::date + time '01:01') at time zone 'America/Sao_Paulo', 'cancelled', 999, 'Corte', 'Hist 2')`,
    [shopA.id, pastClient, svcA.id, proA2.id, today]);
  const f = (await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`select public.shop_finance($1, $2::date, $3::date) j`, [shopA.id, today, day]))).rows[0].j;
  // concluídos no período: hoje 40 + panelAppt 70 (dia de teste) = 110; cancelado 999 e falta (publicAppt) não entram
  assert.equal(Number(f.period.revenue), 110);
  assert.equal(f.period.completed, 2);
  assert.equal(Number(f.period.avg_ticket), 55);
  assert.ok(f.period.cancelled >= 1);
  assert.equal(f.period.no_show, 1);
  assert.equal(Number(f.revenue_today), 40);
  const d = (await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`select public.shop_dashboard($1) j`, [shopA.id]))).rows[0].j;
  assert.equal(Number(d.revenue_today), 40);
  assert.ok(d.upcoming_count >= 1);
  assert.ok(d.clients_total >= 1);
});

test('clientes: estatísticas de atendimentos e total gasto', async () => {
  const r = await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'shop_clients', { p_shop_id: shopA.id, p_search: 'walk' }));
  assert.equal(r.rows.length, 1);
  assert.equal(Number(r.rows[0].visits_count), 1);
  assert.equal(Number(r.rows[0].total_spent), 70);
});

// ------------------------------------------------------------------ Notificações
test('novo agendamento público gera notificação idempotente; ação do próprio dono não notifica ele', async () => {
  const o = await db.query(`select kind, dedupe_key, exclude_user_id, url from public.notification_outbox where appointment_id = $1`, [publicAppt.id]);
  assert.equal(o.rows.filter(x => x.kind === 'new_booking').length, 1);
  assert.match(o.rows[0].url, /^\/agendamentos\/\?appointment=/);
  const p = await db.query(`select exclude_user_id from public.notification_outbox where appointment_id = $1 and kind = 'new_booking'`, [panelAppt.id]);
  assert.equal(p.rows[0].exclude_user_id, ownerA);
});

test('push: subscription salva, alvo respeita tenant/preferências e inválida é removida', async () => {
  const subId = await as(db, { role: 'authenticated', uid: ownerA }, async tx =>
    (await rpc(tx, 'save_push_subscription', { p_shop_id: shopA.id, p_endpoint: 'https://push.example/abc', p_p256dh: 'k', p_auth: 'a', p_user_agent: 'test' })).rows[0].save_push_subscription);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx =>
    rpc(tx, 'save_push_subscription', { p_shop_id: shopB.id, p_endpoint: 'https://push.example/x', p_p256dh: 'k', p_auth: 'a' })), /FORBIDDEN/);
  // re-registro do mesmo endpoint não duplica
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'save_push_subscription', { p_shop_id: shopA.id, p_endpoint: 'https://push.example/abc', p_p256dh: 'k2', p_auth: 'a2' }));
  assert.equal((await db.query(`select count(*)::int c from public.push_subscriptions where endpoint = 'https://push.example/abc'`)).rows[0].c, 1);

  const outbox = (await db.query(`select id from public.notification_outbox where appointment_id = $1 and kind = 'new_booking'`, [publicAppt.id])).rows[0].id;
  let t = await db.query('select * from public.dispatch_targets($1)', [outbox]);
  assert.equal(t.rows.length, 1);
  await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`update public.notification_preferences set new_booking = false where user_id = $1`, [ownerA]));
  t = await db.query('select * from public.dispatch_targets($1)', [outbox]);
  assert.equal(t.rows.length, 0);
  await db.query('select public.dispatch_record_delivery($1, $2, false, true)', [outbox, subId]);
  assert.equal((await db.query(`select count(*)::int c from public.push_subscriptions where id = $1`, [subId])).rows[0].c, 0);
});

test('push: outro usuário não lê subscriptions alheias; anon não chama funções de envio', async () => {
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'save_push_subscription', { p_shop_id: shopA.id, p_endpoint: 'https://push.example/def', p_p256dh: 'k', p_auth: 'a' }));
  const r = await as(db, { role: 'authenticated', uid: ownerB }, tx => tx.query('select count(*)::int c from public.push_subscriptions'));
  assert.equal(r.rows[0].c, 0);
  await expectError(as(db, { role: 'anon' }, tx => tx.query('select * from public.dispatch_claim(10)')), /permission denied/);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query('select * from public.dispatch_claim(10)')), /permission denied/);
});

test('notificação de teste só para o próprio usuário e com limite', async () => {
  await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`update public.notification_preferences set new_booking = true where user_id = $1`, [ownerA]));
  const id = await as(db, { role: 'authenticated', uid: ownerA }, async tx => (await rpc(tx, 'enqueue_test_notification', { p_shop_id: shopA.id })).rows[0].enqueue_test_notification);
  const t = await db.query('select * from public.dispatch_targets($1)', [id]);
  assert.equal(t.rows.length, 1);
  await expectError(as(db, { role: 'authenticated', uid: ownerB }, tx => rpc(tx, 'enqueue_test_notification', { p_shop_id: shopB.id })), /NO_DEVICE/);
  for (let i = 0; i < 4; i++) await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'enqueue_test_notification', { p_shop_id: shopA.id }));
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'enqueue_test_notification', { p_shop_id: shopA.id })), /RATE_LIMIT/);
});

test('cancelamento e remarcação geram notificações; lembrete é enviado uma única vez', async () => {
  const a = await as(db, { role: 'authenticated', uid: ownerA }, tx =>
    rpc(tx, 'panel_create_appointment', { p_shop_id: shopA.id, p_service_id: svcA.id, p_starts_at: iso(day, '16:30'), p_client_name: 'Lembrar', p_professional_id: proA2.id }));
  const id = a.rows[0].id;
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'reschedule_appointment', { p_appointment_id: id, p_starts_at: iso(day, '17:30') }));
  const kinds = (await db.query('select kind from public.notification_outbox where appointment_id = $1 order by id', [id])).rows.map(r => r.kind);
  assert.deepEqual(kinds, ['new_booking', 'reschedule']);
  // aproxima o atendimento para dentro da janela de lembrete
  await db.query(`update public.appointments set starts_at = now() + interval '20 minutes', ends_at = now() + interval '50 minutes' where id = $1`, [id]).catch(() => {});
  const n1 = (await db.query('select private.enqueue_due_reminders() n')).rows[0].n;
  const n2 = (await db.query('select private.enqueue_due_reminders() n')).rows[0].n;
  assert.ok(n1 >= 1);
  assert.equal(n2, 0);
  assert.equal((await db.query(`select count(*)::int c from public.notification_outbox where appointment_id = $1 and kind = 'reminder'`, [id])).rows[0].c, 1);
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'set_appointment_status', { p_appointment_id: id, p_status: 'cancelled' }));
  assert.equal((await db.query(`select count(*)::int c from public.notification_outbox where appointment_id = $1 and kind = 'cancellation'`, [id])).rows[0].c, 1);
});

test('dispatch_claim não entrega a mesma notificação duas vezes', async () => {
  const first = await db.query('select id from public.dispatch_claim(500)');
  const second = await db.query('select id from public.dispatch_claim(500)');
  assert.ok(first.rows.length > 0);
  assert.equal(second.rows.length, 0);
});

test('manutenção remove subscriptions com falhas repetidas', async () => {
  await db.query(`update public.push_subscriptions set failure_count = 5`);
  const r = (await db.query('select private.maintenance() j')).rows[0].j;
  assert.ok(r.subscriptions_removed >= 1);
});

test('dados legados preservados (Barbearia Vision continua com serviços e horários)', async () => {
  const r = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop('barbearia-vision') j`));
  assert.equal(r.rows[0].j.available, true);
  assert.equal(r.rows[0].j.services.length, 3);
  assert.equal(r.rows[0].j.professionals.length, 1);
  assert.equal(r.rows[0].j.shop.is_demo, true);
  assert.ok(!('owner_name' in r.rows[0].j.shop), 'não expõe dados privados');
  const h = await db.query(`select count(*)::int c from public.business_hours where barbershop_id = $1`, [VISION]);
  assert.equal(h.rows[0].c, 7);
});

// ------------------------------------------------------------------ Regressões (sessão 2026-11-03)
test('cargo legado "barber" é preservado; "staff" é recusado; só um check de cargo', async () => {
  const r = await db.query(`select role from public.barbershop_members where user_id = '00000000-0000-4000-8000-0000000000b1'`);
  assert.equal(r.rows[0].role, 'barber');
  const u = await createUser(db, 'staff.legado@example.com');
  await expectError(db.query(`insert into public.barbershop_members (barbershop_id, user_id, role) values ($1, $2, 'staff')`, [VISION, u]), /check constraint/);
  await db.query(`insert into public.barbershop_members (barbershop_id, user_id, role) values ($1, $2, 'barber')`, [VISION, u]);
  const defs = (await db.query(`select pg_get_constraintdef(oid) d from pg_constraint where conrelid = 'public.barbershop_members'::regclass and contype = 'c'`)).rows;
  assert.equal(defs.length, 1, 'apenas um check de cargo (legado removido)');
  assert.match(defs[0].d, /barber/);
  await db.query(`delete from public.barbershop_members where user_id = $1`, [u]);
});

test('admin_create_barbershop: padrões, inválidos recusados, demo marca is_demo', async () => {
  await as(db, { role: 'authenticated', uid: adminId }, async tx => {
    const a = (await tx.query(`select * from public.admin_create_barbershop(p_name => 'Padrao Ltda', p_plan => null, p_status => null)`)).rows[0];
    assert.equal(a.status, 'active'); assert.equal(a.plan, 'complete'); assert.equal(a.is_demo, false);
    const d = (await rpc(tx, 'admin_create_barbershop', { p_name: 'Demo Shop', p_status: 'demo' })).rows[0];
    assert.equal(d.is_demo, true);
  });
  await expectError(as(db, { role: 'authenticated', uid: adminId }, tx => rpc(tx, 'admin_create_barbershop', { p_name: 'X Plano', p_plan: 'gold' })), /INVALID_PLAN/);
  await expectError(as(db, { role: 'authenticated', uid: adminId }, tx => rpc(tx, 'admin_create_barbershop', { p_name: 'X Email', p_owner_email: 'sem-arroba' })), /INVALID_EMAIL/);
  await expectError(as(db, { role: 'authenticated', uid: adminId }, tx => tx.query(`select public.admin_update_barbershop($1, '{"status":"hacked"}'::jsonb)`, [shopB.id])), /INVALID_STATUS/);
});

test('barbearia suspensa: dono vê o contexto (aviso) mas nenhum dado; reativar devolve acesso', async () => {
  await as(db, { role: 'authenticated', uid: adminId }, tx => tx.query(`select public.admin_update_barbershop($1, '{"status":"suspended"}'::jsonb)`, [shopB.id]));
  const ctx = await as(db, { role: 'authenticated', uid: ownerB }, tx => rpc(tx, 'shop_context', { p_shop_id: shopB.id }));
  assert.equal(ctx.rows[0].shop_context.status, 'suspended');
  const svc = await as(db, { role: 'authenticated', uid: ownerB }, tx => tx.query('select count(*)::int c from public.services'));
  assert.equal(svc.rows[0].c, 0);
  await expectError(as(db, { role: 'authenticated', uid: ownerB }, tx => rpc(tx, 'shop_dashboard', { p_shop_id: shopB.id })), /FORBIDDEN/);
  const pub = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop($1) j`, [shopB.slug]));
  assert.equal(pub.rows[0].j.available, false);
  await as(db, { role: 'authenticated', uid: adminId }, tx => tx.query(`select public.admin_update_barbershop($1, '{"status":"active"}'::jsonb)`, [shopB.id]));
  const back = await as(db, { role: 'authenticated', uid: ownerB }, tx => tx.query('select count(*)::int c from public.services'));
  assert.ok(back.rows[0].c > 0);
});

test('push: retry não reenvia a quem já recebeu; esgotar tentativas → failed', async () => {
  const save = ep => as(db, { role: 'authenticated', uid: ownerA }, async tx =>
    (await rpc(tx, 'save_push_subscription', { p_shop_id: shopA.id, p_endpoint: ep, p_p256dh: 'k', p_auth: 'a' })).rows[0].save_push_subscription);
  const s1 = await save('https://push.example/r1');
  const s2 = await save('https://push.example/r2');
  const id = Number((await db.query(`insert into public.notification_outbox (barbershop_id, kind, dedupe_key, title, body, target_user_id)
    values ($1, 'test', 'retry-test', 'T', 'B', $2) returning id`, [shopA.id, ownerA])).rows[0].id);
  const claimIds = async () => (await db.query('select id from public.dispatch_claim(500)')).rows.map(r => Number(r.id));
  assert.ok((await claimIds()).includes(id));
  let targets = (await db.query('select subscription_id from public.dispatch_targets($1)', [id])).rows.map(r => r.subscription_id);
  assert.ok(targets.includes(s1) && targets.includes(s2));
  await db.query('select public.dispatch_record_delivery($1, $2, true, false)', [id, s1]);
  await db.query(`select public.dispatch_record_delivery($1, $2, false, false, 'HTTP 503')`, [id, s2]);
  assert.equal((await db.query(`select public.dispatch_complete($1, 'retry', 1, 'HTTP 503') s`, [id])).rows[0].s, 'pending');
  assert.ok(!(await claimIds()).includes(id), 'backoff respeitado');
  await db.query(`update public.notification_outbox set next_attempt_at = now() - interval '1 second' where id = $1`, [id]);
  assert.ok((await claimIds()).includes(id));
  targets = (await db.query('select subscription_id from public.dispatch_targets($1)', [id])).rows.map(r => r.subscription_id);
  assert.deepEqual(targets, [s2], 'somente o dispositivo que falhou recebe de novo');
  await db.query(`update public.notification_outbox set attempts = 5 where id = $1`, [id]);
  assert.equal((await db.query(`select public.dispatch_complete($1, 'retry', 0, 'x') s`, [id])).rows[0].s, 'failed');
  assert.equal((await db.query(`select failure_count from public.push_subscriptions where id = $1`, [s2])).rows[0].failure_count, 1);
});

test('lembrete de agendamento cancelado é descartado antes do envio; texto correto', async () => {
  const a = await as(db, { role: 'authenticated', uid: ownerA }, tx =>
    rpc(tx, 'panel_create_appointment', { p_shop_id: shopA.id, p_service_id: svcA.id, p_starts_at: iso(day, '18:00'), p_client_name: 'Velho Horario', p_professional_id: proA1.id }));
  const id = a.rows[0].id;
  await db.query(`update public.appointments set starts_at = now() + interval '15 minutes', ends_at = now() + interval '45 minutes' where id = $1`, [id]);
  await db.query('select private.enqueue_due_reminders()');
  const rem = (await db.query(`select id, title, body from public.notification_outbox where appointment_id = $1 and kind = 'reminder'`, [id])).rows[0];
  assert.equal(rem.title, 'Próximo atendimento');
  assert.match(rem.body, /^Velho está agendado para daqui a \d+ minutos/);
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'set_appointment_status', { p_appointment_id: id, p_status: 'cancelled' }));
  await db.query('select private.skip_stale_outbox()');
  assert.equal((await db.query(`select status from public.notification_outbox where id = $1`, [rem.id])).rows[0].status, 'skipped');
});

test('texto do push de novo agendamento: "Fulano agendou X para ..."', async () => {
  const o = (await db.query(`select title, body from public.notification_outbox where appointment_id = $1 and kind = 'new_booking'`, [publicAppt.id])).rows[0];
  assert.equal(o.title, 'Novo agendamento!');
  assert.match(o.body, /^\S+ agendou .+ para (hoje|amanhã|\d{2}\/\d{2}) às \d{2}:\d{2}\.$/);
});

test('fila e entregas: anon/dono não acessam; admin lê a fila para diagnóstico', async () => {
  await expectError(as(db, { role: 'anon' }, tx => tx.query('select * from public.notification_outbox')), /permission denied/);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query('select * from public.notification_deliveries')), /permission denied/);
  const own = await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query('select count(*)::int c from public.notification_outbox'));
  assert.equal(own.rows[0].c, 0);
  const adm = await as(db, { role: 'authenticated', uid: adminId }, tx => tx.query('select count(*)::int c from public.notification_outbox'));
  assert.ok(adm.rows[0].c > 0);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`select public.dispatch_record_delivery(1, gen_random_uuid(), true, false)`)), /permission denied/);
});

test('migration 10 (push via Vercel): dispatch_status/dispatch_configure só para service_role', async () => {
  for (const ctx of [{ role: 'anon' }, { role: 'authenticated', uid: ownerA }, { role: 'authenticated', uid: adminId }]) {
    await expectError(as(db, ctx, tx => tx.query('select public.dispatch_status()')), /permission denied/);
    await expectError(as(db, ctx, tx => tx.query(`select public.dispatch_configure('https://evil.example')`)), /permission denied/);
  }
  const s = (await db.query('select public.dispatch_status() s')).rows[0].s;
  assert.equal(s.app_url, 'https://saas-barbearia-swart.vercel.app');
  assert.equal(s.dispatch_target, 'https://saas-barbearia-swart.vercel.app/api/push/dispatch/');
  assert.equal(typeof s.pending_due, 'number');
  assert.ok(!JSON.stringify(s).includes('endpoint'));
  await expectError(db.query(`select public.dispatch_configure('http://inseguro.example')`), /INVALID_URL/);
  await expectError(db.query(`select public.dispatch_configure('https://x.example/caminho?a=1')`), /INVALID_URL/);
  assert.deepEqual((await db.query(`select public.dispatch_configure('https://saas-barbearia-swart.vercel.app') r`)).rows[0].r, { app_url: 'ok' });
  const wake = (await db.query(`select pg_get_functiondef('private.wake_dispatcher()'::regprocedure) d`)).rows[0].d;
  assert.match(wake, /\/api\/push\/dispatch\//);
  assert.doesNotMatch(wake, /functions\/v1/);
});

// ------------------------------------------------------------------ Central de notificações (migration 11)
const listN = (ctx, shop) => as(db, ctx, tx => tx.query('select public.shop_notifications_list($1) j', [shop])).then(r => r.rows[0].j);

test('central de notificações: agendamento público vira aviso não lido só na barbearia certa', async () => {
  const A = { role: 'authenticated', uid: ownerA };
  const l = await listN(A, shopA.id);
  const item = l.items.find(i => i.appointment_id === publicAppt.id && i.kind === 'new_booking');
  assert.ok(item, 'aviso do agendamento público existe');
  assert.equal(item.read, false);
  assert.match(item.body, /agendou/);
  assert.match(item.url, new RegExp(`/agendamentos/\\?appointment=${publicAppt.id}&date=\\d{4}-\\d{2}-\\d{2}`));
  assert.ok(l.unread >= 1);
  // outra barbearia / intruso / anônimo não leem
  await expectError(listN({ role: 'authenticated', uid: ownerB }, shopA.id), /FORBIDDEN/);
  await expectError(listN({ role: 'authenticated', uid: outsider }, shopA.id), /FORBIDDEN/);
  await expectError(as(db, { role: 'anon' }, tx => tx.query('select public.shop_notifications_list($1)', [shopA.id])), /permission denied/);
  const lB = await listN({ role: 'authenticated', uid: ownerB }, shopB.id);
  assert.ok(!lB.items.some(i => i.appointment_id === publicAppt.id));
  // leitura direta (Realtime) também isolada; escrita direta proibida
  const direct = await as(db, { role: 'authenticated', uid: ownerB }, tx => tx.query('select barbershop_id from public.shop_notifications'));
  assert.ok(direct.rows.every(r => r.barbershop_id === shopB.id));
  await expectError(as(db, A, tx => tx.query(`insert into public.shop_notifications (barbershop_id, kind, title, body) values ($1, 'new_booking', 'x', 'y')`, [shopA.id])), /permission denied/);
  await expectError(as(db, A, tx => tx.query(`delete from public.shop_notifications`)), /permission denied/);
  await expectError(as(db, A, tx => tx.query(`select * from public.shop_notification_reads`)), /permission denied/);
  // admin DEV (modo suporte) lê
  assert.ok((await listN({ role: 'authenticated', uid: adminId }, shopA.id)).items.length >= 1);
});

test('central de notificações: marcar como lida (uma / todas) é por usuário e não cruza barbearias', async () => {
  const A = { role: 'authenticated', uid: ownerA }, B = { role: 'authenticated', uid: ownerB };
  const before = await listN(A, shopA.id);
  const target = before.items.find(i => !i.read);
  // dono B tenta marcar um aviso da barbearia A passando a própria barbearia: nada muda
  const crossed = await as(db, B, tx => tx.query('select public.shop_notifications_mark_read($1, $2) n', [shopB.id, [target.id]]));
  assert.equal(crossed.rows[0].n, 0);
  await expectError(as(db, B, tx => tx.query('select public.shop_notifications_mark_read($1, $2)', [shopA.id, [target.id]])), /FORBIDDEN/);
  // individual
  await as(db, A, tx => tx.query('select public.shop_notifications_mark_read($1, $2)', [shopA.id, [target.id]]));
  const mid = await listN(A, shopA.id);
  assert.equal(mid.items.find(i => i.id === target.id).read, true);
  assert.equal(mid.unread, before.unread - 1);
  // a leitura de A não afeta o admin
  assert.equal((await listN({ role: 'authenticated', uid: adminId }, shopA.id)).items.find(i => i.id === target.id).read, false);
  // todas
  await as(db, A, tx => tx.query('select public.shop_notifications_mark_read($1)', [shopA.id]));
  const after = await listN(A, shopA.id);
  assert.equal(after.unread, 0);
  assert.ok(after.items.every(i => i.read));
});

test('central de notificações: cancelamento e remarcação registram aviso; quem fez a ação já vê como lido', async () => {
  const A = { role: 'authenticated', uid: ownerA };
  const r = await as(db, { role: 'anon', headers: { 'x-forwarded-for': '10.0.0.77' } }, tx => rpc(tx, 'create_public_booking', {
    p_slug: 'barbearia-alfa', p_service_id: svcA.id, p_starts_at: iso(day, '15:00'), p_name: 'Carla Central', p_whatsapp: '(21) 97777-1234', p_professional_id: proA2.id }));
  const id = r.rows[0].create_public_booking.id;
  await as(db, A, tx => rpc(tx, 'reschedule_appointment', { p_appointment_id: id, p_starts_at: iso(day, '15:30') }));
  await as(db, A, tx => tx.query(`update public.appointments set status = 'cancelled', cancel_reason = 'teste' where id = $1`, [id]));
  const l = await listN(A, shopA.id);
  const mine = l.items.filter(i => i.appointment_id === id);
  assert.deepEqual(mine.map(i => i.kind).sort(), ['cancellation', 'new_booking', 'reschedule']);
  assert.equal(mine.find(i => i.kind === 'new_booking').read, false, 'agendamento do cliente chega como não lido');
  assert.equal(mine.find(i => i.kind === 'reschedule').read, true, 'o dono remarcou: já lido para ele');
  assert.equal(mine.find(i => i.kind === 'cancellation').read, true);
  // lembretes e testes de push não poluem a central
  assert.equal((await db.query(`select count(*)::int c from public.shop_notifications where kind not in ('new_booking','cancellation','reschedule')`)).rows[0].c, 0);
});

// ------------------------------------------------------------------ Push: colunas legadas (migration 12)
test('push: banco legado com auth_key NOT NULL — salvar, vários aparelhos, desativar/reativar, teste, expirada, novo agendamento', async () => {
  const P = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';
  const A = 'tBHItJI5svbpez7KI4CCXg';
  const save = (ep, auth = A) => as(db, { role: 'authenticated', uid: ownerB }, async tx =>
    (await rpc(tx, 'save_push_subscription', { p_shop_id: shopB.id, p_endpoint: ep, p_p256dh: P, p_auth: auth, p_user_agent: 'iPhone' })).rows[0].save_push_subscription);
  // 1) ativar no iPhone: o erro de produção (auth_key nulo) não acontece mais e as colunas ficam espelhadas
  const iphone = await save('https://web.push.apple.com/iphone-1');
  let row = (await db.query('select p256dh, auth, auth_key from public.push_subscriptions where id = $1', [iphone])).rows[0];
  assert.deepEqual(row, { p256dh: P, auth: A, auth_key: A });
  // 2) segundo aparelho do mesmo usuário (Android)
  const android = await save('https://fcm.googleapis.com/fcm/send/android-1', 'b3RoZXItYXV0aC1rZXkxMg');
  // renovação da chave atualiza as duas colunas
  await save('https://web.push.apple.com/iphone-1', 'bm92YS1hdXRoLWtleS0xMg');
  row = (await db.query('select auth, auth_key from public.push_subscriptions where id = $1', [iphone])).rows[0];
  assert.deepEqual(row, { auth: 'bm92YS1hdXRoLWtleS0xMg', auth_key: 'bm92YS1hdXRoLWtleS0xMg' });
  // 3) teste: os dois aparelhos recebem
  const t = await as(db, { role: 'authenticated', uid: ownerB }, async tx => (await rpc(tx, 'enqueue_test_notification', { p_shop_id: shopB.id })).rows[0].enqueue_test_notification);
  const targets = (await db.query('select subscription_id, auth from public.dispatch_targets($1)', [t])).rows;
  assert.deepEqual(targets.map(x => x.subscription_id).sort(), [iphone, android].sort());
  assert.ok(targets.every(x => x.auth), 'envio recebe a chave auth');
  // 4) desativar neste aparelho e reativar
  await as(db, { role: 'authenticated', uid: ownerB }, tx => rpc(tx, 'delete_push_subscription', { p_endpoint: 'https://web.push.apple.com/iphone-1' }));
  assert.equal((await db.query(`select count(*)::int c from public.push_subscriptions where endpoint = 'https://web.push.apple.com/iphone-1'`)).rows[0].c, 0);
  const iphone2 = await save('https://web.push.apple.com/iphone-1');
  // 5) novo agendamento público na Barbearia B chega aos 2 aparelhos do dono B e a nenhum da A
  const r = await as(db, { role: 'anon', headers: { 'x-forwarded-for': '10.9.9.9' } }, tx => rpc(tx, 'create_public_booking', {
    p_slug: shopB.slug, p_service_id: svcB.id, p_starts_at: iso(day, '11:00'), p_name: 'Cliente Push', p_whatsapp: '(21) 97777-1234', p_professional_id: proB.id }));
  const outbox = (await db.query(`select id from public.notification_outbox where appointment_id = $1 and kind = 'new_booking'`, [r.rows[0].create_public_booking.id])).rows[0].id;
  const nb = (await db.query('select s.barbershop_id, s.user_id from public.dispatch_targets($1) t join public.push_subscriptions s on s.id = t.subscription_id', [outbox])).rows;
  assert.equal(nb.length, 2);
  assert.ok(nb.every(x => x.barbershop_id === shopB.id && x.user_id === ownerB), 'sem vazamento entre barbearias');
  // 6) subscription expirada (410) é removida; a outra continua
  await db.query('select public.dispatch_record_delivery($1, $2, false, true)', [outbox, android]);
  const left = (await db.query('select id from public.push_subscriptions where user_id = $1', [ownerB])).rows.map(x => x.id);
  assert.deepEqual(left, [iphone2]);
});

test('push: backfill de subscriptions antigas e coluna legada p256dh_key também é preenchida', async () => {
  const db2 = await createDb();
  await db2.query(`alter table public.push_subscriptions add column p256dh_key text`);
  const u = await createUser(db2, 'legado@example.com');
  const shop = (await db2.query(`select id from public.barbershops limit 1`)).rows[0].id;
  // linha antiga gravada só nas colunas legadas: auth fica preenchido pelo trigger e entra no envio
  await db2.query(`insert into public.push_subscriptions (barbershop_id, user_id, endpoint, p256dh_key, auth_key) values ($1, $2, 'https://push.example/old', 'PK', 'AK')`, [shop, u]);
  const row = (await db2.query(`select p256dh, auth, p256dh_key, auth_key from public.push_subscriptions where endpoint = 'https://push.example/old'`)).rows[0];
  assert.deepEqual(row, { p256dh: 'PK', auth: 'AK', p256dh_key: 'PK', auth_key: 'AK' });
  await expectError(db2.query(`insert into public.push_subscriptions (barbershop_id, user_id, endpoint, p256dh) values ($1, $2, 'https://push.example/sem-auth', 'PK')`, [shop, u]), /auth_key/);
});

test('push: migration 12 preenche subscriptions já existentes no banco real (sem apagar nenhuma)', async () => {
  let ids;
  const db3 = await createDb({
    afterFile: async (f, d) => {
      if (!f.startsWith('20261213000200')) return; // estado de produção antes da migration 12
      const u = (await d.query(`insert into auth.users (email, email_confirmed_at) values ('antigo@example.com', now()) returning id`)).rows[0].id;
      const shop = (await d.query(`select id from public.barbershops limit 1`)).rows[0].id;
      ids = (await d.query(`insert into public.push_subscriptions (barbershop_id, user_id, endpoint, p256dh, auth_key) values
        ($1, $2, 'https://push.example/legado', 'PK', 'AK-LEGADO') returning id`, [shop, u])).rows.map(r => r.id);
    },
  });
  const r = (await db3.query('select id, auth, auth_key from public.push_subscriptions')).rows;
  assert.deepEqual(r, [{ id: ids[0], auth: 'AK-LEGADO', auth_key: 'AK-LEGADO' }]);
  await db3.close();
});

// ------------------------------------------------------------------ Foto do assistente (chatbot)
test('foto do chatbot: só arquivo da própria pasta em shop-assets, sai no get_public_shop e é isolada por empresa', async () => {
  const base = 'https://idtvkslyyexwbqcgrozh.supabase.co/storage/v1/object/public/shop-assets';
  const mine = `${base}/${shopA.id}/chatbot-1765700000000-ab12cd.webp`;
  const setA = url => as(db, { role: 'authenticated', uid: ownerA }, tx =>
    tx.query('update public.barbershop_settings set chatbot_avatar_url = $2 where barbershop_id = $1', [shopA.id, url]));
  await setA(mine);
  const pub = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop($1, 'chatbot') j`, [shopA.slug]));
  assert.equal(pub.rows[0].j.chatbot.avatar_url, mine);
  assert.equal(pub.rows[0].j.shop.logo_url ?? null, null, 'foto do bot não vira logo do estabelecimento');
  // apontar para a pasta de outra empresa, outro bucket ou URL arbitrária é recusado
  for (const bad of [`${base}/${shopB.id}/chatbot-1.webp`, `https://evil.example/storage/v1/object/public/shop-assets/${shopA.id}/../x.png`,
    'javascript:alert(1)', `http://idtvkslyyexwbqcgrozh.supabase.co/storage/v1/object/public/shop-assets/${shopA.id}/a.png`])
    await expectError(setA(bad), /barbershop_settings_chatbot_avatar_check/);
  // dono B não altera a configuração da empresa A (RLS: 0 linhas)
  const r = await as(db, { role: 'authenticated', uid: ownerB }, tx =>
    tx.query('update public.barbershop_settings set chatbot_avatar_url = null where barbershop_id = $1', [shopA.id]));
  assert.equal(r.affectedRows ?? r.rowCount ?? 0, 0);
  // empresa B segue sem foto; remover a da A volta ao padrão
  const pubB = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop($1) j`, [shopB.slug]));
  assert.equal(pubB.rows[0].j.chatbot.avatar_url, null);
  await setA(null);
  const back = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop($1, 'chatbot') j`, [shopA.slug]));
  assert.equal(back.rows[0].j.chatbot.avatar_url, null);
});

// ------------------------------------------------------------------ Conclusão com pagamento / faturamento por período
const TZ = 'America/Sao_Paulo';
const spToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const addD = (k, n) => new Date(Date.parse(k + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const fin = (uid, from, to, method = null) => as(db, { role: 'authenticated', uid }, tx =>
  tx.query('select public.shop_finance($1, $2::date, $3::date, $4) j', [shopA.id, from, to, method])).then(r => r.rows[0].j);
const dashP = (uid, period, from = null, to = null, shop = shopA.id) => as(db, { role: 'authenticated', uid }, tx =>
  tx.query('select public.shop_dashboard_period($1, $2, $3::date, $4::date) j', [shop, period, from, to])).then(r => r.rows[0].j);
const complete = (uid, id, method, amount = null) => as(db, { role: 'authenticated', uid }, tx =>
  tx.query('select public.complete_appointment($1, $2, $3) j', [id, method, amount])).then(r => r.rows[0].j);

test('faturamento: agendar não fatura; concluir com Pix fatura o valor ajustado; repetir não duplica; cancelado e falta não somam', async () => {
  const d7 = addD(day, 7);
  const mk = hhmm => as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'panel_create_appointment', {
    p_shop_id: shopA.id, p_service_id: svcA.id, p_starts_at: iso(d7, hhmm), p_client_name: `Pag ${hhmm}`, p_professional_id: proA1.id })).then(r => r.rows[0]);
  const x = await mk('10:00');
  let f = await fin(ownerA, d7, d7);
  assert.equal(Number(f.period.revenue), 0, 'agendamento criado não é faturamento');
  assert.equal(Number(f.period.expected), 40, 'aparece só como previsto');
  let p = await dashP(ownerA, 'custom', d7, d7);
  assert.equal(p.appointments, 1);
  assert.equal(Number(p.revenue), 0);

  const done = await complete(ownerA, x.id, 'pix', 35);
  assert.equal(done.already_completed, false);
  assert.equal(done.status, 'completed');
  assert.equal(done.payment_method, 'pix');
  assert.equal(Number(done.paid_amount), 35);
  f = await fin(ownerA, d7, d7);
  assert.equal(Number(f.period.revenue), 35, 'valor ajustado na conclusão');
  assert.equal(Number(f.by_method.pix.revenue), 35);
  // segunda conclusão (duplo toque/reenvio) não altera nem duplica
  const again = await complete(ownerA, x.id, 'cash', 999);
  assert.equal(again.already_completed, true);
  assert.equal(again.payment_method, 'pix');
  f = await fin(ownerA, d7, d7);
  assert.equal(Number(f.period.revenue), 35);
  assert.equal(f.period.completed, 1);

  // cancelado e falta não somam; falta não pode ser "concluída" direto
  const y = await mk('11:00'), z = await mk('15:00');
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'set_appointment_status', { p_appointment_id: y.id, p_status: 'cancelled' }));
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'set_appointment_status', { p_appointment_id: z.id, p_status: 'no_show' }));
  await expectError(complete(ownerA, z.id, 'pix'), /INVALID_STATUS/);
  await expectError(complete(ownerA, y.id, 'pix'), /INVALID_STATUS/);
  f = await fin(ownerA, d7, d7);
  assert.equal(Number(f.period.revenue), 35);
  assert.equal(f.period.cancelled, 1);
  assert.equal(f.period.no_show, 1);

  // sem valor informado usa o preço do agendamento; filtros por forma de pagamento
  const w = await mk('16:00');
  await complete(ownerA, w.id, 'credit');
  f = await fin(ownerA, d7, d7);
  assert.equal(Number(f.period.revenue), 75);
  assert.equal(Number(f.total_all_methods), 75);
  assert.deepEqual(Object.fromEntries(Object.entries(f.by_method).map(([k, v]) => [k, Number(v.revenue)])), { pix: 35, cash: 0, debit: 0, credit: 40, other: 0, none: 0 });
  assert.equal(Number((await fin(ownerA, d7, d7, 'pix')).period.revenue), 35);
  const credit = await fin(ownerA, d7, d7, 'credit');
  assert.equal(Number(credit.period.revenue), 40);
  assert.deepEqual(credit.history.map(h => h.payment_method), ['credit']);
  assert.equal(Number((await fin(ownerA, d7, d7, 'debit')).period.revenue), 0);
  await expectError(fin(ownerA, d7, d7, 'bitcoin'), /INVALID_PAYMENT_METHOD/);
  await expectError(complete(ownerA, w.id, 'cheque'), /INVALID_PAYMENT_METHOD/);
  await expectError(complete(ownerA, w.id, 'pix', -1), /INVALID_AMOUNT/);

  // voltar para confirmado descarta o pagamento (receita sai); nova conclusão grava a nova forma
  await as(db, { role: 'authenticated', uid: ownerA }, tx => rpc(tx, 'set_appointment_status', { p_appointment_id: w.id, p_status: 'confirmed' }));
  const back = (await db.query('select payment_method, paid_amount from public.appointments where id = $1', [w.id])).rows[0];
  assert.deepEqual(back, { payment_method: null, paid_amount: null });
  assert.equal(Number((await fin(ownerA, d7, d7)).period.revenue), 35);
  await complete(ownerA, w.id, 'cash', 42.5);
  f = await fin(ownerA, d7, d7);
  assert.equal(Number(f.period.revenue), 77.5);
  assert.equal(Number(f.by_method.cash.revenue), 42.5);

  // Dashboard e Financeiro: mesmo período → mesmo faturamento
  p = await dashP(ownerA, 'custom', d7, d7);
  assert.equal(Number(p.revenue), Number(f.period.revenue));
  assert.equal(p.completed, 2);
  assert.equal(p.cancelled, 1);
  assert.equal(p.no_show, 1);
  assert.equal(p.top_service.name, 'Corte');
  assert.equal(p.top_professional.name, proA1.name);

  // pagamento só por RPC; outra empresa não conclui nem consulta
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query('update public.appointments set paid_amount = 1 where id = $1', [x.id])), /permission denied/);
  await expectError(as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query(`update public.appointments set payment_method = 'cash' where id = $1`, [x.id])), /permission denied/);
  const pending = await mk('17:00');
  await expectError(complete(ownerB, pending.id, 'pix'), /NOT_FOUND/);
  await expectError(complete(outsider, pending.id, 'pix'), /NOT_FOUND/);
  await expectError(as(db, { role: 'anon' }, tx => tx.query('select public.complete_appointment($1, $2)', [pending.id, 'pix'])), /permission denied/);
  await expectError(dashP(ownerB, 'today', null, null, shopA.id), /FORBIDDEN/);
  await expectError(as(db, { role: 'authenticated', uid: ownerB }, tx => tx.query('select public.shop_finance($1, null, null, $2)', [shopA.id, 'pix'])), /FORBIDDEN/);
  assert.equal((await db.query('select status from public.appointments where id = $1', [pending.id])).rows[0].status, 'confirmed');
  const b = await as(db, { role: 'authenticated', uid: ownerB }, tx => tx.query('select public.shop_finance($1, $2::date, $3::date) j', [shopB.id, d7, d7]));
  assert.equal(Number(b.rows[0].j.period.revenue), 0, 'receita da A não aparece na B');
});

test('períodos Hoje/Ontem/Semana/Mês/Personalizado e consistência Dashboard × Financeiro', async () => {
  const t = spToday();
  const wd = new Date(t + 'T12:00:00Z').getUTCDay();
  const monday = addD(t, wd === 0 ? -6 : 1 - wd);
  const first = t.slice(0, 8) + '01';
  const nextFirst = new Date(Date.UTC(+t.slice(0, 4), +t.slice(5, 7), 1)).toISOString().slice(0, 10);
  const expect = { today: [t, t], yesterday: [addD(t, -1), addD(t, -1)], week: [monday, addD(monday, 6)], month: [first, addD(nextFirst, -1)] };
  for (const [period, [from, to]] of Object.entries(expect)) {
    const p = await dashP(ownerA, period);
    assert.deepEqual([p.period, p.from, p.to], [period, from, to], period);
    const f = await fin(ownerA, from, to);
    assert.equal(Number(p.revenue), Number(f.period.revenue), `faturamento ${period}`);
  }
  // concluídos antigos (sem forma registrada) continuam receita, em "Não informado"
  const today = await fin(ownerA, t, t);
  assert.ok(Number(today.by_method.none.revenue) >= 40);
  const dash = (await as(db, { role: 'authenticated', uid: ownerA }, tx => tx.query('select public.shop_dashboard($1) j', [shopA.id]))).rows[0].j;
  assert.equal(Number(dash.revenue_today), Number((await dashP(ownerA, 'today')).revenue));
  assert.equal(Number(dash.revenue_month), Number((await dashP(ownerA, 'month')).revenue));
  assert.equal(Number(dash.revenue_week), Number((await dashP(ownerA, 'week')).revenue));
  const c = await dashP(ownerA, 'custom', t, addD(t, 2));
  assert.deepEqual([c.from, c.to], [t, addD(t, 2)]);
  await expectError(dashP(ownerA, 'custom', t, addD(t, -1)), /INVALID_RANGE/);
  await expectError(dashP(ownerA, 'custom'), /INVALID_RANGE/);
  await expectError(dashP(ownerA, 'decada'), /INVALID_PERIOD/);
});
