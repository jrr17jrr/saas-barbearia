// Migration 08: cargos (owner/manager/barber), gestão de usuários e funções svc_* do backend.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, as, createUser, expectError } from './helpers/db.js';

let db, admin, owner, manager, barber, outsider, shop, other, svc, pro;
const rpc = (tx, fn, args) => tx.query(`select * from public.${fn}(${Object.keys(args).map((k, i) => `${k} => $${i + 1}`).join(', ')})`, Object.values(args));
const A = uid => ({ role: 'authenticated', uid });

before(async () => {
  db = await createDb({ applyTwice: true });
  admin = await createUser(db, 'visionariodev@gmail.com');
  owner = await createUser(db, 'dono@example.com');
  manager = await createUser(db, 'gerente@example.com');
  barber = await createUser(db, 'barbeiro@example.com');
  outsider = await createUser(db, 'fora@example.com');
  await as(db, A(admin), async tx => {
    shop = (await rpc(tx, 'admin_create_barbershop', { p_name: 'Barbearia Cargos', p_owner_email: 'dono@example.com' })).rows[0];
    other = (await rpc(tx, 'admin_create_barbershop', { p_name: 'Outra Barbearia', p_owner_email: 'fora@example.com' })).rows[0];
  });
  // o backend (service_role) vincula gerente e barbeiro
  await as(db, { role: 'service_role' }, async tx => {
    await rpc(tx, 'svc_add_member', { p_shop_id: shop.id, p_user_id: manager, p_role: 'manager', p_actor: owner });
    await rpc(tx, 'svc_add_member', { p_shop_id: shop.id, p_user_id: barber, p_role: 'barber', p_actor: owner });
  });
  await as(db, A(owner), async tx => {
    svc = (await tx.query(`insert into public.services (barbershop_id, name, price, duration_minutes) values ($1, 'Corte', 40, 30) returning *`, [shop.id])).rows[0];
    pro = (await tx.query(`select * from public.professionals where barbershop_id = $1 limit 1`, [shop.id])).rows[0];
  });
});

test('barbeiro lê serviços/profissionais mas não altera configuração', async () => {
  await as(db, A(barber), async tx => {
    assert.equal((await tx.query('select count(*)::int c from public.services where barbershop_id = $1', [shop.id])).rows[0].c, 1);
    assert.equal((await tx.query('select count(*)::int c from public.professionals where barbershop_id = $1', [shop.id])).rows[0].c, 1);
    const up = await tx.query('update public.services set price = 1 where id = $1', [svc.id]);
    assert.equal(up.affectedRows, 0);
    const up2 = await tx.query('update public.barbershops set name = $2 where id = $1', [shop.id, 'Hack']);
    assert.equal(up2.affectedRows, 0);
  });
  await expectError(as(db, A(barber), tx =>
    tx.query(`insert into public.services (barbershop_id, name, price, duration_minutes) values ($1, 'X', 1, 30)`, [shop.id])), /row-level security/);
  await expectError(as(db, A(barber), tx =>
    tx.query(`update public.business_hours set is_open = false where barbershop_id = $1 returning id`, [shop.id]).then(r => { if (!r.rows.length) throw new Error('row-level security: nada alterado'); })), /row-level security/);
});

test('barbeiro usa agenda, clientes e bloqueios', async () => {
  await as(db, A(barber), async tx => {
    await tx.query(`insert into public.clients (barbershop_id, name, whatsapp) values ($1, 'Cliente Barbeiro', '21988887777')`, [shop.id]);
    await tx.query(`insert into public.blocked_times (barbershop_id, starts_at, ends_at, reason) values ($1, now() + interval '3 days', now() + interval '3 days 1 hour', 'teste')`, [shop.id]);
    const d = (await tx.query('select public.shop_dashboard($1) d', [shop.id])).rows[0].d;
    assert.equal(d.finance_visible, false);
    assert.equal(d.revenue_today, null);
    assert.equal(d.revenue_month, null);
  });
  await expectError(as(db, A(barber), tx => tx.query('select public.shop_finance($1)', [shop.id])), /FORBIDDEN/);
});

test('gerente configura a barbearia e vê o financeiro, mas não gerencia usuários', async () => {
  await as(db, A(manager), async tx => {
    const up = await tx.query('update public.services set price = 45 where id = $1', [svc.id]);
    assert.equal(up.affectedRows, 1);
    const d = (await tx.query('select public.shop_dashboard($1) d', [shop.id])).rows[0].d;
    assert.equal(d.finance_visible, true);
    assert.equal(Number(d.revenue_today), 0);
    await tx.query('select public.shop_finance($1)', [shop.id]);
  });
  await expectError(as(db, A(manager), tx => tx.query('select * from public.shop_members($1)', [shop.id])), /FORBIDDEN/);
  await expectError(as(db, A(manager), tx => rpc(tx, 'shop_set_member_role', { p_shop_id: shop.id, p_user_id: barber, p_role: 'manager' })), /FORBIDDEN/);
});

test('proprietário lista usuários, altera cargo e não perde o último proprietário', async () => {
  await as(db, A(owner), async tx => {
    const list = (await tx.query('select * from public.shop_members($1)', [shop.id])).rows;
    assert.deepEqual(list.map(r => r.role), ['owner', 'manager', 'barber']);
    assert.equal(list[0].is_owner_account, true);
    assert.equal(list[0].blocked, false);
    await rpc(tx, 'shop_set_member_role', { p_shop_id: shop.id, p_user_id: barber, p_role: 'manager' });
    await rpc(tx, 'shop_set_member_role', { p_shop_id: shop.id, p_user_id: barber, p_role: 'barber' });
  });
  await expectError(as(db, A(owner), tx => rpc(tx, 'shop_set_member_role', { p_shop_id: shop.id, p_user_id: owner, p_role: 'barber' })), /LAST_OWNER/);
  await expectError(as(db, A(owner), tx => rpc(tx, 'shop_remove_member', { p_shop_id: shop.id, p_user_id: owner })), /LAST_OWNER/);
  await expectError(as(db, A(owner), tx => rpc(tx, 'shop_set_member_role', { p_shop_id: shop.id, p_user_id: barber, p_role: 'admin' })), /INVALID_ROLE/);
});

test('proprietário vincula usuário a profissional e remove o acesso sem apagar dados', async () => {
  await as(db, A(owner), async tx => {
    await rpc(tx, 'shop_link_professional', { p_shop_id: shop.id, p_user_id: barber, p_professional_id: pro.id });
    let list = (await tx.query('select * from public.shop_members($1)', [shop.id])).rows;
    assert.equal(list.find(r => r.user_id === barber).professional_id, pro.id);
    await rpc(tx, 'shop_remove_member', { p_shop_id: shop.id, p_user_id: barber });
    list = (await tx.query('select * from public.shop_members($1)', [shop.id])).rows;
    assert.equal(list.some(r => r.user_id === barber), false);
    assert.equal((await tx.query('select user_id from public.professionals where id = $1', [pro.id])).rows[0].user_id, null);
    assert.equal((await tx.query(`select count(*)::int c from public.clients where barbershop_id = $1 and name = 'Cliente Barbeiro'`, [shop.id])).rows[0].c, 1);
  });
  const ctx = await as(db, A(barber), tx => tx.query('select public.my_context() c'));
  assert.equal(ctx.rows[0].c.shops.length, 0);
  await as(db, { role: 'service_role' }, tx => rpc(tx, 'svc_add_member', { p_shop_id: shop.id, p_user_id: barber, p_role: 'barber', p_actor: owner }));
});

test('isolamento: dono de outra barbearia não gerencia usuários nem vê membros desta', async () => {
  await expectError(as(db, A(outsider), tx => tx.query('select * from public.shop_members($1)', [shop.id])), /FORBIDDEN/);
  await expectError(as(db, A(outsider), tx => rpc(tx, 'shop_remove_member', { p_shop_id: shop.id, p_user_id: barber })), /FORBIDDEN/);
  await expectError(as(db, A(outsider), tx => rpc(tx, 'shop_link_professional', { p_shop_id: shop.id, p_user_id: barber, p_professional_id: pro.id })), /FORBIDDEN/);
  await expectError(as(db, A(owner), tx => tx.query('select * from public.admin_shop_members($1)', [shop.id])), /FORBIDDEN/);
});

test('funções svc_* só executam como service_role', async () => {
  for (const role of ['anon', 'authenticated']) {
    const ctx = role === 'anon' ? { role } : A(admin);
    await expectError(as(db, ctx, tx => tx.query(`select * from public.svc_find_user('dono@example.com')`)), /permission denied/);
    await expectError(as(db, ctx, tx => rpc(tx, 'svc_add_member', { p_shop_id: other.id, p_user_id: barber, p_role: 'owner', p_actor: barber })), /permission denied/);
  }
  const r = await as(db, { role: 'service_role' }, tx => tx.query(`select * from public.svc_find_user(' DONO@example.com ')`));
  assert.equal(r.rows[0].id, owner);
  assert.equal(r.rows[0].confirmed, true);
  assert.equal(r.rows[0].is_platform_admin, false);
  const a = await as(db, { role: 'service_role' }, tx => tx.query(`select * from public.svc_user_info($1)`, [admin]));
  assert.equal(a.rows[0].is_platform_admin, true);
});

test('svc_add_member como owner define a conta do responsável de barbearia sem conta', async () => {
  const s = await as(db, A(admin), tx => rpc(tx, 'admin_create_barbershop', { p_name: 'Sem Conta', p_owner_email: 'novo.dono@example.com' }));
  const shopId = s.rows[0].id;
  let row = (await as(db, A(admin), tx => tx.query('select * from public.admin_list_barbershops($1)', ['Sem Conta']))).rows[0];
  assert.equal(row.owner_user_id, null);
  assert.equal(row.pending_account_exists, false);
  const uid = await createUser(db, 'outro.email@example.com');
  const res = await as(db, { role: 'service_role' }, tx => rpc(tx, 'svc_add_member', { p_shop_id: shopId, p_user_id: uid, p_role: 'owner', p_actor: admin }));
  assert.equal(res.rows[0].svc_add_member.already_member, false);
  row = (await as(db, A(admin), tx => tx.query('select * from public.admin_list_barbershops($1)', ['Sem Conta']))).rows[0];
  assert.equal(row.owner_user_id, uid);
  assert.equal(row.owner_email, 'outro.email@example.com');
  assert.equal(row.owner_account_email, 'outro.email@example.com');
  assert.equal(row.owner_confirmed, true);
  const m = (await as(db, A(uid), tx => tx.query('select public.shop_context($1) c', [shopId]))).rows[0].c;
  assert.equal(m.role, 'owner');
});

test('DEV vê conta pendente (convite antigo) e bloqueio do responsável', async () => {
  await as(db, A(admin), tx => rpc(tx, 'admin_create_barbershop', { p_name: 'Convite Antigo', p_owner_email: 'pendente@example.com' }));
  await createUser(db, 'pendente@example.com', { confirmed: false });
  let row = (await as(db, A(admin), tx => tx.query('select * from public.admin_list_barbershops($1)', ['Convite Antigo']))).rows[0];
  assert.equal(row.pending_account_exists, true);
  await db.query(`update auth.users set banned_until = now() + interval '100 years', last_sign_in_at = now() where id = $1`, [owner]);
  row = (await as(db, A(admin), tx => tx.query('select * from public.admin_list_barbershops($1)', ['Barbearia Cargos']))).rows[0];
  assert.equal(row.owner_blocked, true);
  assert.ok(row.owner_last_sign_in_at);
  const mem = (await as(db, A(admin), tx => tx.query('select * from public.admin_shop_members($1)', [shop.id]))).rows;
  assert.equal(mem.find(x => x.user_id === owner).blocked, true);
  await db.query(`update auth.users set banned_until = null where id = $1`, [owner]);
});

test('DEV remove o responsável: conta do responsável passa para outro proprietário', async () => {
  const s = await as(db, A(admin), tx => rpc(tx, 'admin_create_barbershop', { p_name: 'Troca Dono', p_owner_email: 'gerente@example.com' }));
  const shopId = s.rows[0].id;
  await as(db, { role: 'service_role' }, tx => rpc(tx, 'svc_add_member', { p_shop_id: shopId, p_user_id: barber, p_role: 'owner', p_actor: admin }));
  await as(db, A(admin), tx => rpc(tx, 'admin_remove_member', { p_shop_id: shopId, p_user_id: manager }));
  const row = (await as(db, A(admin), tx => tx.query('select * from public.admin_list_barbershops($1)', ['Troca Dono']))).rows[0];
  assert.equal(row.owner_user_id, barber);
});

test('barbearia suspensa: gerente perde a escrita de configuração', async () => {
  await as(db, A(admin), tx => rpc(tx, 'admin_update_barbershop', { p_id: shop.id, p_patch: { status: 'suspended' } }));
  const up = await as(db, A(manager), tx => tx.query('update public.services set price = 50 where id = $1', [svc.id]));
  assert.equal(up.affectedRows, 0);
  await as(db, A(admin), tx => rpc(tx, 'admin_update_barbershop', { p_id: shop.id, p_patch: { status: 'active' } }));
});

const nextTuesday = () => { const d = new Date(Date.now() + 2 * 86400000); while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
test('barbeiro conclui atendimento com pagamento, mas não vê valores no dashboard por período', async () => {
  const a = await as(db, A(barber), tx => rpc(tx, 'panel_create_appointment', {
    p_shop_id: shop.id, p_service_id: svc.id, p_starts_at: nextTuesday() + 'T10:00:00-03:00',
    p_client_name: 'Cliente Pix', p_professional_id: pro.id })).then(r => r.rows[0]);
  const done = (await as(db, A(barber), tx => tx.query('select public.complete_appointment($1, $2) j', [a.id, 'debit']))).rows[0].j;
  assert.equal(done.payment_method, 'debit');
  const p = (await as(db, A(barber), tx => tx.query(`select public.shop_dashboard_period($1, 'month') j`, [shop.id]))).rows[0].j;
  assert.equal(p.finance_visible, false);
  assert.equal(p.revenue, null);
  const m = (await as(db, A(manager), tx => tx.query(`select public.shop_dashboard_period($1, 'custom', $2::date, $2::date) j`, [shop.id, done.starts_at.slice(0, 10)]))).rows[0].j;
  assert.equal(m.finance_visible, true);
  await expectError(as(db, A(outsider), tx => tx.query('select public.complete_appointment($1, $2) j', [a.id, 'pix'])), /NOT_FOUND/);
});
