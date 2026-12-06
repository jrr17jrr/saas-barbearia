// Cenário real de produção (2026-11-03): a migration 01 foi aplicada sozinha e as tabelas
// novas ficaram sem RLS e com INSERT para anon. Este teste reproduz esse estado
// intermediário e garante que a 02 fecha a brecha e remove dados forjados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, as, expectError } from './helpers/db.js';

test('upgrade a partir do estado real (01 aplicada sem RLS): admin forjado é removido e a brecha fecha', async () => {
  let forged, legit;
  const db = await createDb({
    afterFile: async (f, db) => {
      if (!f.startsWith('20261101000100')) return;
      // Simula o estado exposto: anon com escrita direta (default privileges do Supabase)
      await db.exec('grant all on public.platform_admins, public.professionals to anon, authenticated');
      forged = (await db.query(`insert into auth.users (email, email_confirmed_at) values ('atacante@example.com', now()) returning id`)).rows[0].id;
      legit = (await db.query(`insert into auth.users (email, email_confirmed_at) values ('visionariodev@gmail.com', now()) returning id`)).rows[0].id;
      await as(db, { role: 'anon' }, tx => tx.query('insert into public.platform_admins (user_id) values ($1)', [forged]));
      const n = await db.query('select count(*)::int c from public.platform_admins');
      assert.equal(n.rows[0].c, 1, 'estado intermediário reproduzido (escrita anônima possível)');
    },
  });

  const admins = (await db.query('select user_id from public.platform_admins')).rows.map(r => r.user_id);
  assert.deepEqual(admins, [legit], 'somente o admin DEV legítimo permanece');
  const r = await as(db, { role: 'authenticated', uid: forged }, tx => tx.query('select public.is_platform_admin() v'));
  assert.equal(r.rows[0].v, false);

  await expectError(as(db, { role: 'anon' }, tx => tx.query('insert into public.platform_admins (user_id) values ($1)', [forged])), /permission denied/);
  await expectError(as(db, { role: 'authenticated', uid: forged }, tx => tx.query('insert into public.platform_admins (user_id) values ($1)', [forged])), /permission denied/);
  await expectError(as(db, { role: 'anon' }, tx => tx.query(`select * from public.professionals`)), /permission denied/);
  for (const t of ['platform_admins', 'professionals', 'professional_services', 'professional_hours', 'special_days', 'booking_rate_events', 'audit_log']) {
    const rls = await db.query(`select relrowsecurity from pg_class where oid = $1::regclass`, [`public.${t}`]);
    assert.equal(rls.rows[0].relrowsecurity, true, `RLS ativa em ${t}`);
  }
  await db.close();
});

test('SQL de emergência é idempotente e compatível com as migrations seguintes', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../supabase/manual/00_emergencia_rls.sql', import.meta.url), 'utf8');
  let forged;
  const db = await createDb({
    afterFile: async (f, db) => {
      if (!f.startsWith('20261101000100')) return;
      await db.exec('grant all on public.platform_admins to anon, authenticated');
      forged = (await db.query(`insert into auth.users (email, email_confirmed_at) values ('x@example.com', now()) returning id`)).rows[0].id;
      await db.query('insert into public.platform_admins (user_id) values ($1)', [forged]);
      await db.exec(sql);
      await db.exec(sql); // duas vezes
      assert.equal((await db.query('select count(*)::int c from public.platform_admins')).rows[0].c, 0);
      await expectError(as(db, { role: 'anon' }, tx => tx.query('select * from public.platform_admins')), /permission denied/);
      // site público legado continua lendo a vitrine enquanto as RPCs não existem
      const shops = await as(db, { role: 'anon' }, tx => tx.query('select name, slug from public.barbershops'));
      assert.ok(shops.rows.length >= 1);
      await expectError(as(db, { role: 'anon' }, tx => tx.query('select admin_notes from public.barbershops')), /permission denied/);
    },
  });
  assert.equal((await db.query('select count(*)::int c from public.platform_admins')).rows[0].c, 0);
  await db.close();
});

// Cenário real de produção (2026-12): colunas legadas com tipos ENUM (barbershop_status,
// plan_code, member_role) + correções manuais no painel. Antes da 07: my_context/shop_context
// retornavam 404 (42883) e admin_list_barbershops 400 (42804) no PostgREST.
test('upgrade com enums legados: 07 converte para text e todas as RPCs voltam a funcionar', async () => {
  const VISION = '11b26428-f91f-4fc4-b910-31788c443ca1';
  let admin, owner;
  const rpc = (tx, sql, args = []) => tx.query(sql, args);
  const db = await createDb({
    afterFile: async (f, db) => {
      if (!f.startsWith('20261101000600')) return;
      admin = (await db.query(`insert into auth.users (email, email_confirmed_at) values ('visionariodev@gmail.com', now()) returning id`)).rows[0].id;
      owner = (await db.query(`insert into auth.users (email, email_confirmed_at) values ('dono.enum@example.com', now()) returning id`)).rows[0].id;
      await db.query(`insert into public.barbershop_members (barbershop_id, user_id, role) values ($1, $2, 'owner')`, [VISION, owner]);
      // Reproduz o banco real: enums + checks + default tipado + policy e índice citando o enum
      await db.exec(`
        create type public.barbershop_status as enum ('active','suspended','cancelled','demo');
        create type public.plan_code as enum ('chatbot','site','complete');
        create type public.member_role as enum ('owner','admin','manager','barber');
        alter table public.barbershops drop constraint barbershops_status_check, drop constraint barbershops_plan_check;
        alter table public.barbershops alter column status drop default, alter column plan drop default;
        alter table public.barbershops alter column status type public.barbershop_status using status::public.barbershop_status,
          alter column plan type public.plan_code using plan::public.plan_code;
        alter table public.barbershops alter column status set default 'active', alter column plan set default 'complete';
        alter table public.barbershop_members drop constraint barbershop_members_role_check;
        alter table public.barbershop_members alter column role drop default;
        alter table public.barbershop_members alter column role type public.member_role using role::public.member_role;
        alter table public.barbershop_members alter column role set default 'owner';
        alter table public.barbershop_members add constraint barbershop_members_role_check check (role in ('owner','manager','barber'));
        create index barbershops_active_idx on public.barbershops(id) where status = 'active';
        create policy members_owner_probe on public.barbershop_members for select to authenticated using (role = 'owner' and user_id = auth.uid());
        -- "correção" manual feita no painel: sobrecarga que depende do enum
        create function private.plan_has(p_plan public.plan_code, p_feature text) returns boolean language sql immutable as $$ select private.plan_has(p_plan::text, p_feature) $$;
      `);
      // Bug reproduzido (o que o PostgREST convertia em 400/404)
      await expectError(as(db, { role: 'authenticated', uid: admin }, tx => rpc(tx, 'select * from public.admin_list_barbershops()')), /structure of query|does not match|type/i);
      await expectError(as(db, { role: 'authenticated', uid: admin }, tx => rpc(tx, `select public.admin_create_barbershop(p_name => 'X Enum', p_plan => 'site')`)), /type|cannot be matched/i);
    },
  });

  // Tipos convertidos, valores e defaults preservados, checks canônicos presentes
  const cols = (await db.query(`select table_name, column_name, data_type, column_default from information_schema.columns
    where table_schema = 'public' and ((table_name = 'barbershops' and column_name in ('status','plan')) or (table_name = 'barbershop_members' and column_name = 'role'))
    order by 1, 2`)).rows;
  assert.ok(cols.every(c => c.data_type === 'text'), JSON.stringify(cols));
  assert.ok(cols.every(c => /^'[a-z]+'(::text)?$/.test(c.column_default)), JSON.stringify(cols));
  const vision = (await db.query('select status, plan from public.barbershops where id = $1', [VISION])).rows[0];
  assert.deepEqual(vision, { status: 'demo', plan: 'complete' });
  await expectError(db.query(`update public.barbershops set status = 'xpto' where id = $1`, [VISION]), /check constraint/);
  await expectError(db.query(`update public.barbershop_members set role = 'staff'`), /check constraint/);
  const types = (await db.query(`select typname from pg_type where typname in ('barbershop_status','plan_code','member_role')`)).rows;
  assert.deepEqual(types, [], 'enums obsoletos removidos');
  const idx = (await db.query(`select indexdef from pg_indexes where indexname = 'barbershops_active_idx'`)).rows[0];
  assert.match(idx.indexdef, /status = 'active'::text/);
  assert.equal((await db.query(`select count(*)::int c from pg_policies where policyname = 'members_owner_probe'`)).rows[0].c, 1);
  assert.equal((await db.query(`select count(*)::int c from pg_proc where proname = 'plan_has'`)).rows[0].c, 1, 'sobrecarga improvisada removida');
  // idempotente: rodar a 07 de novo (já em text) não muda nada nem falha
  const { readFileSync } = await import('node:fs');
  const m07 = readFileSync(new URL('../supabase/migrations/20261206000100_enum_to_text_compat.sql', import.meta.url), 'utf8');
  await db.exec(m07);
  await db.exec(m07);

  await as(db, { role: 'authenticated', uid: admin }, async tx => {
    const list = (await rpc(tx, 'select * from public.admin_list_barbershops()')).rows;
    assert.ok(list.find(s => s.id === VISION && s.status === 'demo' && s.plan === 'complete'));
    const ctx = (await rpc(tx, 'select public.my_context() v')).rows[0].v;
    assert.equal(ctx.is_platform_admin, true);
    const sc = (await rpc(tx, 'select public.shop_context($1) v', [VISION])).rows[0].v;
    assert.equal(sc.support_mode, true);
    assert.deepEqual(sc.features, { site: true, chatbot: true });
    const created = (await rpc(tx, `select * from public.admin_create_barbershop(p_name => 'Barbearia Enum', p_plan => 'site', p_status => 'active')`)).rows[0];
    assert.equal(created.plan, 'site');
    const upd = (await rpc(tx, `select * from public.admin_update_barbershop($1, '{"status":"suspended","plan":"chatbot"}'::jsonb)`, [created.id])).rows[0];
    assert.equal(upd.status, 'suspended');
    assert.ok(upd.suspended_at);
    const members = (await rpc(tx, 'select * from public.admin_shop_members($1)', [VISION])).rows;
    assert.ok(members.find(m => m.user_id === owner && m.role === 'owner'));
    await expectError(rpc(tx, 'select public.shop_context($1)', ['00000000-0000-0000-0000-000000000000']), /NOT_FOUND/);
  });
  await as(db, { role: 'authenticated', uid: owner }, async tx => {
    const ctx = (await rpc(tx, 'select public.my_context() v')).rows[0].v;
    assert.equal(ctx.shops[0].role, 'owner');
    assert.equal(ctx.shops[0].features.site, true);
    const sc = (await rpc(tx, 'select public.shop_context($1) v', [VISION])).rows[0].v;
    assert.equal(sc.role, 'owner');
    assert.equal(sc.support_mode, false);
    await rpc(tx, 'select public.shop_dashboard($1)', [VISION]);
  });
  const pub = await as(db, { role: 'anon' }, tx => rpc(tx, `select public.get_public_shop('barbearia-vision') v`));
  assert.equal(pub.rows[0].v.available, true, JSON.stringify(pub.rows[0].v));
  // anon continua sem acesso às RPCs do painel/admin
  await expectError(as(db, { role: 'anon' }, tx => rpc(tx, 'select public.my_context()')), /permission denied/);
  await expectError(as(db, { role: 'authenticated', uid: owner }, tx => rpc(tx, 'select * from public.admin_list_barbershops()')), /FORBIDDEN/);
  await db.close();
});

test('get_public_shop não expõe mensagens internas do Postgres ao visitante', async () => {
  const db = await createDb();
  await db.exec(`create or replace function private.public_shop(p_slug text, p_channel text) returns public.barbershops language plpgsql as $$ begin raise exception 'relation "segredo_interno" does not exist'; end $$;`);
  const r = await as(db, { role: 'anon' }, tx => tx.query(`select public.get_public_shop('barbearia-vision') v`));
  assert.deepEqual(r.rows[0].v, { available: false, reason: 'UNAVAILABLE' });
  await db.close();
});
