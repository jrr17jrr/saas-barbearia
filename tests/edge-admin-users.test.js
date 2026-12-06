// Lógica da Edge Function admin-users (contas criadas no backend), com Supabase simulado.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./helpers/edge-loader.mjs', import.meta.url);
const { state } = await import('./helpers/edge-common-mock.js');

let handler;
globalThis.Deno = { env: { get: () => undefined }, serve: fn => { handler = fn; } };

const ADMIN = 'admin-uid', OWNER = 'owner-uid';
let users, shops, members, calls;

function fakeAdmin() {
  const find = email => users.find(u => u.email === email.trim().toLowerCase());
  const info = u => u && [{ id: u.id, email: u.email, confirmed: u.confirmed, blocked: !!u.banned, is_platform_admin: !!u.admin }];
  const table = name => {
    const filters = [];
    const q = {
      select(_cols, opts) { q.countMode = !!opts?.count; return q; },
      then(resolve) { // await de consulta com { count, head }
        const rows = (name === 'barbershops' ? shops : members).filter(r => filters.every(([c, v]) => r[c] === v));
        resolve({ data: null, count: rows.length, error: null });
      },
      eq(col, val) { filters.push([col, val]); return q; },
      async maybeSingle() {
        const rows = (name === 'barbershops' ? shops : members).filter(r => filters.every(([c, v]) => r[c] === v));
        return { data: rows[0] ?? null, error: null };
      },
      update(patch) {
        return { eq: async (col, val) => { shops.filter(r => r[col] === val).forEach(r => Object.assign(r, patch)); calls.push(['update', name, patch, col, val]); return { error: null }; } };
      },
    };
    return q;
  };
  return {
    from: table,
    rpc: async (fn, a) => {
      calls.push(['rpc', fn, a]);
      if (fn === 'svc_find_user') return { data: info(find(a.p_email)) ?? [], error: null };
      if (fn === 'svc_user_info') return { data: info(users.find(u => u.id === a.p_user_id)) ?? [], error: null };
      if (fn === 'svc_add_member') {
        const ex = members.find(m => m.barbershop_id === a.p_shop_id && m.user_id === a.p_user_id);
        if (!ex) members.push({ barbershop_id: a.p_shop_id, user_id: a.p_user_id, role: a.p_role });
        if (a.p_role === 'owner') { const s = shops.find(x => x.id === a.p_shop_id); if (!s.owner_user_id) s.owner_user_id = a.p_user_id; }
        return { data: { already_member: !!ex, role: ex?.role ?? a.p_role }, error: null };
      }
      if (fn === 'svc_audit') return { data: null, error: null };
      return { data: null, error: { message: 'unknown ' + fn } };
    },
    auth: {
      admin: {
        async createUser({ email, password, email_confirm }) {
          calls.push(['createUser', email, !!password, email_confirm]);
          if (find(email)) return { data: {}, error: { message: 'A user with this email address has already been registered' } };
          const u = { id: 'u-' + email, email, confirmed: !!email_confirm, password };
          users.push(u);
          return { data: { user: { id: u.id } }, error: null };
        },
        async updateUserById(id, changes) {
          calls.push(['updateUserById', id, Object.keys(changes).sort()]);
          const u = users.find(x => x.id === id);
          if (changes.email) u.email = changes.email;
          if (changes.password) u.password = changes.password;
          if (changes.email_confirm) u.confirmed = true;
          if (changes.ban_duration) u.banned = changes.ban_duration !== 'none';
          return { data: { user: u }, error: null };
        },
        async inviteUserByEmail() { return { error: null }; },
        async deleteUser(id) { calls.push(['deleteUser', id]); users = users.filter(u => u.id !== id); return { error: null }; },
      },
      async resetPasswordForEmail(email) { calls.push(['reset', email]); return { error: null }; },
    },
  };
}

async function call(body, uid = ADMIN) {
  state.user = uid;
  const res = await handler(new Request('http://x/admin-users', { method: 'POST', body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
}

before(async () => {
  await import('../supabase/functions/admin-users/index.ts');
  assert.ok(handler, 'Deno.serve não foi chamado');
});

beforeEach(() => {
  users = [
    { id: ADMIN, email: 'visionariodev@gmail.com', confirmed: true, admin: true },
    { id: OWNER, email: 'dono@example.com', confirmed: true },
    { id: 'pending', email: 'convite@example.com', confirmed: false },
  ];
  shops = [
    { id: 'shop-1', name: 'Com Conta', slug: 'com-conta', status: 'active', owner_email: 'dono@example.com', owner_user_id: OWNER },
    { id: 'shop-2', name: 'Sem Conta', slug: 'sem-conta', status: 'active', owner_email: null, owner_user_id: null },
  ];
  members = [{ barbershop_id: 'shop-1', user_id: OWNER, role: 'owner' }];
  calls = [];
  state.logs = [];
  state.admin = fakeAdmin();
  state.userRpc = {
    is_platform_admin: async () => ({ data: state.user === ADMIN, error: null }),
    shop_context: async ({ p_shop_id }) => {
      const m = members.find(x => x.barbershop_id === p_shop_id && x.user_id === state.user);
      const s = shops.find(x => x.id === p_shop_id);
      if (!m && state.user !== ADMIN) return { data: null, error: { message: 'FORBIDDEN' } };
      return { data: { id: s.id, status: s.status, role: m?.role ?? 'support' }, error: null };
    },
    admin_create_barbershop: async a => {
      const s = { id: 'shop-new', name: a.p_name, slug: 'nova', status: a.p_status, owner_email: a.p_owner_email, owner_user_id: null };
      shops.push(s);
      return { data: s, error: null };
    },
  };
});

test('sem login → 401; usuário comum não executa ações do DEV', async () => {
  assert.equal((await call({ action: 'create_shop' }, null)).status, 401);
  const r = await call({ action: 'create_shop', email: 'x@example.com', password: '12345678', name: 'X' }, OWNER);
  assert.equal(r.status, 403);
  assert.equal(shops.length, 2);
});

test('create_shop cria barbearia + conta confirmada com a senha e vincula como owner', async () => {
  const r = await call({ action: 'create_shop', name: 'Nova', email: 'Novo@Example.com ', password: 'senhaSegura1', plan: 'site', status: 'demo' });
  assert.equal(r.status, 200);
  assert.equal(r.body.account.mode, 'created');
  const u = users.find(x => x.email === 'novo@example.com');
  assert.ok(u && u.confirmed);
  assert.deepEqual(members.find(m => m.user_id === u.id), { barbershop_id: 'shop-new', user_id: u.id, role: 'owner' });
  assert.ok(!JSON.stringify(state.logs).includes('senhaSegura1'), 'senha não pode ir para o log');
});

test('create_shop valida antes de criar: senha curta, sem senha, conta existente com senha', async () => {
  assert.equal((await call({ action: 'create_shop', name: 'N', email: 'a@example.com', password: '123' })).body.error, 'weak_password');
  assert.equal((await call({ action: 'create_shop', name: 'N', email: 'a@example.com' })).body.error, 'password_required');
  assert.equal((await call({ action: 'create_shop', name: 'N', email: 'dono@example.com', password: 'outrasenha1' })).body.error, 'existing_account_password');
  assert.equal((await call({ action: 'create_shop', name: 'N', email: 'visionariodev@gmail.com' })).body.error, 'protected_account');
  assert.equal(shops.length, 2, 'nenhuma barbearia criada');
});

test('create_shop com e-mail de conta existente vincula sem trocar a senha', async () => {
  const r = await call({ action: 'create_shop', name: 'Segunda', email: 'dono@example.com' });
  assert.equal(r.body.account.mode, 'linked');
  assert.ok(!calls.some(c => c[0] === 'updateUserById'));
  assert.ok(members.some(m => m.barbershop_id === 'shop-new' && m.user_id === OWNER));
});

test('set_owner_account: sem senha mantém a atual; troca e-mail e redefine senha quando pedido', async () => {
  let r = await call({ action: 'set_owner_account', shop_id: 'shop-1', email: 'dono@example.com' });
  assert.equal(r.body.mode, 'updated');
  assert.ok(!calls.some(c => c[0] === 'updateUserById'), 'nada muda quando não há alteração');
  r = await call({ action: 'set_owner_account', shop_id: 'shop-1', email: 'novo.login@example.com', password: 'novaSenha123' });
  assert.equal(r.body.email_changed, true);
  assert.equal(r.body.password_reset, true);
  assert.deepEqual(calls.find(c => c[0] === 'updateUserById')[2], ['email', 'email_confirm', 'password']);
  assert.equal(shops[0].owner_email, 'novo.login@example.com');
  assert.equal(users.find(u => u.id === OWNER).email, 'novo.login@example.com');
});

test('set_owner_account recusa e-mail de outra conta e conta do admin', async () => {
  assert.equal((await call({ action: 'set_owner_account', shop_id: 'shop-1', email: 'convite@example.com' })).body.error, 'email_in_use');
  shops[1].owner_user_id = ADMIN;
  assert.equal((await call({ action: 'set_owner_account', shop_id: 'shop-2', email: 'x@example.com', password: '12345678' })).body.error, 'protected_account');
});

test('barbearia existente sem conta: cria a conta; convite antigo é ativado com a senha', async () => {
  let r = await call({ action: 'set_owner_account', shop_id: 'shop-2', email: 'responsavel@example.com', password: 'senha12345' });
  assert.equal(r.body.mode, 'created');
  assert.equal(shops[1].owner_email, 'responsavel@example.com');
  assert.ok(shops[1].owner_user_id);
  shops[1].owner_user_id = null; shops[1].owner_email = 'convite@example.com';
  r = await call({ action: 'set_owner_account', shop_id: 'shop-2', email: 'convite@example.com', password: 'senha12345' });
  assert.equal(r.body.mode, 'activated');
  assert.equal(users.find(u => u.id === 'pending').confirmed, true);
});

test('set_blocked bloqueia/desbloqueia membro, nunca o admin', async () => {
  let r = await call({ action: 'set_blocked', shop_id: 'shop-1', user_id: OWNER, blocked: true });
  assert.equal(r.body.blocked, true);
  assert.equal(users.find(u => u.id === OWNER).banned, true);
  r = await call({ action: 'set_blocked', shop_id: 'shop-1', user_id: OWNER, blocked: false });
  assert.equal(users.find(u => u.id === OWNER).banned, false);
  members.push({ barbershop_id: 'shop-1', user_id: ADMIN, role: 'owner' });
  assert.equal((await call({ action: 'set_blocked', shop_id: 'shop-1', user_id: ADMIN, blocked: true })).status, 403);
  assert.equal((await call({ action: 'set_blocked', shop_id: 'shop-2', user_id: OWNER, blocked: true })).status, 404);
});

test('member_create: proprietário cria barbeiro; barbeiro/estranho não criam', async () => {
  const r = await call({ action: 'member_create', shop_id: 'shop-1', email: 'barbeiro@example.com', password: 'barbeiro123', role: 'barber', full_name: 'Zé' }, OWNER);
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'created');
  const b = users.find(u => u.email === 'barbeiro@example.com');
  assert.equal(members.find(m => m.user_id === b.id).role, 'barber');
  assert.equal((await call({ action: 'member_create', shop_id: 'shop-1', email: 'z@example.com', password: '12345678', role: 'barber' }, b.id)).status, 403);
  assert.equal((await call({ action: 'member_create', shop_id: 'shop-2', email: 'z@example.com', password: '12345678', role: 'barber' }, OWNER)).status, 403);
  assert.equal((await call({ action: 'member_create', shop_id: 'shop-1', email: 'z@example.com', password: '12345678', role: 'admin' }, OWNER)).body.error, 'invalid_role');
});

test('member_create em barbearia suspensa é recusado para o proprietário', async () => {
  shops[0].status = 'suspended';
  assert.equal((await call({ action: 'member_create', shop_id: 'shop-1', email: 'z@example.com', password: '12345678', role: 'barber' }, OWNER)).status, 403);
});

test('send_reset envia recuperação; ação desconhecida → 400', async () => {
  assert.equal((await call({ action: 'send_reset', email: 'dono@example.com' })).body.ok, true);
  assert.deepEqual(calls.find(c => c[0] === 'reset'), ['reset', 'dono@example.com']);
  assert.equal((await call({ action: 'nada' })).status, 400);
});

test('delete_orphan_users apaga só contas sem nenhum vínculo; admin e contas com outra barbearia ficam', async () => {
  users.push({ id: 'orphan', email: 'orfao@example.com', confirmed: true });
  const r = await call({ action: 'delete_orphan_users', user_ids: ['orphan', OWNER, ADMIN, 'nao-existe', 42] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.deleted, ['orphan']);
  assert.deepEqual(r.body.kept.map(k => [k.id, k.reason]), [[OWNER, 'has_other_shops'], [ADMIN, 'protected_account'], ['nao-existe', 'not_found']]);
  assert.ok(users.some(u => u.id === OWNER) && users.some(u => u.id === ADMIN));
  assert.ok(!users.some(u => u.id === 'orphan'));
  assert.equal((await call({ action: 'delete_orphan_users', user_ids: ['x'] }, OWNER)).status, 403, 'somente o admin DEV');
});
