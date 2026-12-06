// admin-users: contas de acesso criadas/alteradas SOMENTE no backend (Admin API do Auth).
// Senhas nunca são gravadas em tabelas nem registradas em log; o Supabase Auth guarda só o hash.
//
// Administrador DEV (platform_admins):
//   { action: 'create_shop', name, slug?, owner_name?, email, password?, whatsapp?, address?, plan, status }
//       cria a barbearia e a conta do responsável (e-mail já confirmado) e faz o vínculo.
//   { action: 'set_owner_account', shop_id, email, password? }
//       com conta vinculada: altera e-mail de login e/ou redefine a senha (sem senha = mantém a atual);
//       sem conta: cria a conta (senha obrigatória) ou vincula a conta existente com esse e-mail.
//   { action: 'set_blocked', shop_id, user_id, blocked }      bloqueia/desbloqueia o login
//   { action: 'delete_orphan_users', user_ids }              após excluir barbearia: apaga contas sem nenhum vínculo
//   { action: 'send_reset', email }                          e-mail de recuperação de senha
//   { action: 'invite_owner', shop_id }                      (legado) convite por e-mail
// Proprietário da barbearia (ou DEV):
//   { action: 'member_create', shop_id, email, password?, full_name?, role, professional_id? }
//       cria a conta de um funcionário (gerente/barbeiro) ou vincula uma conta existente.
import { json, log, serviceClient, userFromRequest } from '../_shared/common.ts';

const APP_URL = Deno.env.get('APP_URL') ?? 'https://saas-barbearia-swart.vercel.app';
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const BAN_FOREVER = '876000h'; // ~100 anos

type Admin = ReturnType<typeof serviceClient>;
type Found = { id: string; email: string; confirmed: boolean; blocked: boolean; is_platform_admin: boolean } | null;

class Fail extends Error {
  code: string; status: number;
  constructor(code: string, status = 400) { super(code); this.code = code; this.status = status; }
}

const cleanEmail = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
function checkPassword(p: unknown): string | null {
  if (p === undefined || p === null || p === '') return null;
  if (typeof p !== 'string' || p.length < 8) throw new Fail('weak_password');
  if (p.length > 72) throw new Fail('password_too_long');
  return p;
}
function authError(e: { message?: string; status?: number } | null, fallback: string): Fail {
  const m = e?.message ?? '';
  if (/already|registered|exists/i.test(m)) return new Fail('email_in_use', 409);
  if (/password/i.test(m) && /weak|short|least|characters|pwned/i.test(m)) return new Fail('weak_password');
  if (/email/i.test(m) && /invalid/i.test(m)) return new Fail('invalid_email');
  return new Fail(fallback, 500);
}

async function findUser(admin: Admin, email: string): Promise<Found> {
  const { data, error } = await admin.rpc('svc_find_user', { p_email: email });
  if (error) throw new Fail('lookup_failed', 500);
  return (data?.[0] as Found) ?? null;
}
async function userInfo(admin: Admin, id: string): Promise<Found> {
  const { data, error } = await admin.rpc('svc_user_info', { p_user_id: id });
  if (error) throw new Fail('lookup_failed', 500);
  return (data?.[0] as Found) ?? null;
}
async function addMember(admin: Admin, shopId: string, userId: string, role: string, actor: string, professionalId: string | null = null) {
  const { data, error } = await admin.rpc('svc_add_member', {
    p_shop_id: shopId, p_user_id: userId, p_role: role, p_actor: actor, p_professional_id: professionalId,
  });
  if (error) throw new Fail(error.message?.includes('NOT_FOUND') ? 'not_found' : 'link_failed', 500);
  return data as { already_member: boolean; role: string };
}
async function audit(admin: Admin, actor: string, shopId: string | null, action: string, details: Record<string, unknown> = {}) {
  await admin.rpc('svc_audit', { p_actor: actor, p_shop_id: shopId, p_action: action, p_details: details });
}

/**
 * Garante que existe uma conta com `email` e a vincula à barbearia com `role`.
 * - e-mail novo: cria a conta já confirmada com a senha informada (obrigatória);
 * - conta nunca ativada (convite antigo sem senha): define a senha e confirma;
 * - conta ativa: só vincula. A senha de uma conta existente NUNCA é trocada aqui.
 */
async function ensureAccount(admin: Admin, opts: { email: string; password: string | null; fullName?: string | null; shopId: string; role: string; actor: string; professionalId?: string | null }) {
  const found = await findUser(admin, opts.email);
  if (found?.is_platform_admin) throw new Fail('protected_account', 403);
  let userId: string, mode: 'created' | 'activated' | 'linked';
  if (!found) {
    if (!opts.password) throw new Fail('password_required');
    const { data, error } = await admin.auth.admin.createUser({
      email: opts.email, password: opts.password, email_confirm: true,
      user_metadata: opts.fullName ? { full_name: opts.fullName } : {},
    });
    if (error || !data.user) throw authError(error, 'create_failed');
    userId = data.user.id; mode = 'created';
  } else if (!found.confirmed) {
    if (!opts.password) throw new Fail('password_required');
    const { error } = await admin.auth.admin.updateUserById(found.id, { password: opts.password, email_confirm: true });
    if (error) throw authError(error, 'update_failed');
    userId = found.id; mode = 'activated';
  } else {
    if (opts.password) throw new Fail('existing_account_password');
    userId = found.id; mode = 'linked';
  }
  const link = await addMember(admin, opts.shopId, userId, opts.role, opts.actor, opts.professionalId ?? null);
  return { user_id: userId, mode, already_member: link.already_member, role: link.role };
}

async function loadShop(admin: Admin, id: unknown) {
  if (typeof id !== 'string' || !id) throw new Fail('bad_request');
  const { data, error } = await admin.from('barbershops').select('id, name, slug, status, owner_email, owner_user_id').eq('id', id).maybeSingle();
  if (error) throw new Fail('lookup_failed', 500);
  if (!data) throw new Fail('not_found', 404);
  return data;
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return json(req, { ok: true });
  if (req.method !== 'POST') return json(req, { error: 'method_not_allowed' }, 405);
  const user = await userFromRequest(req);
  if (!user) return json(req, { error: 'unauthorized' }, 401);

  let body: Record<string, any> = {};
  try { body = await req.json(); } catch { /* vazio */ }
  const admin = serviceClient();
  const action = String(body.action ?? '');

  try {
    const { data: isAdmin, error: adminErr } = await user.client.rpc('is_platform_admin');
    if (adminErr) throw new Fail('lookup_failed', 500);

    // ------------------------------------------------ proprietário (ou DEV)
    if (action === 'member_create') {
      const { data: ctx, error } = await user.client.rpc('shop_context', { p_shop_id: body.shop_id });
      if (error || !ctx) throw new Fail('forbidden', 403);
      const allowed = isAdmin === true || (ctx.role === 'owner' && ['active', 'demo'].includes(ctx.status));
      if (!allowed) throw new Fail('forbidden', 403);
      const email = cleanEmail(body.email);
      if (!EMAIL_RE.test(email)) throw new Fail('invalid_email');
      const role = String(body.role ?? '');
      if (!['owner', 'manager', 'barber'].includes(role)) throw new Fail('invalid_role');
      const r = await ensureAccount(admin, {
        email, password: checkPassword(body.password), fullName: typeof body.full_name === 'string' ? body.full_name.trim().slice(0, 80) : null,
        shopId: ctx.id, role, actor: user.userId, professionalId: typeof body.professional_id === 'string' && body.professional_id ? body.professional_id : null,
      });
      log('member_create', { shop: ctx.id, by: user.userId, mode: r.mode, role });
      return json(req, { ok: true, ...r });
    }

    if (isAdmin !== true) throw new Fail('forbidden', 403);

    // ------------------------------------------------ DEV
    if (action === 'create_shop') {
      const email = cleanEmail(body.email);
      if (!EMAIL_RE.test(email)) throw new Fail('invalid_email');
      const password = checkPassword(body.password);
      // valida a conta ANTES de criar a barbearia (evita barbearia órfã por erro previsível)
      const found = await findUser(admin, email);
      if (found?.is_platform_admin) throw new Fail('protected_account', 403);
      if ((!found || !found.confirmed) && !password) throw new Fail('password_required');
      if (found?.confirmed && password) throw new Fail('existing_account_password');

      const { data: shop, error } = await user.client.rpc('admin_create_barbershop', {
        p_name: body.name, p_slug: body.slug || null, p_owner_name: body.owner_name || null, p_owner_email: email,
        p_whatsapp: body.whatsapp || null, p_address: body.address || null, p_plan: body.plan || 'complete', p_status: body.status || 'active',
      });
      if (error || !shop) {
        const code = /INVALID_[A-Z]+|SLUG_TAKEN/.exec(error?.message ?? '')?.[0]?.toLowerCase() ?? 'create_failed';
        throw new Fail(code, code === 'create_failed' ? 500 : 400);
      }
      try {
        const r = await ensureAccount(admin, { email, password, fullName: body.owner_name || null, shopId: shop.id, role: 'owner', actor: user.userId });
        log('create_shop', { shop: shop.id, by: user.userId, mode: r.mode });
        return json(req, { ok: true, shop: { id: shop.id, slug: shop.slug, name: shop.name }, account: r });
      } catch (e) {
        // A barbearia foi criada; a conta não. O DEV conclui pelo "Editar" (nada é apagado).
        const code = e instanceof Fail ? e.code : 'create_failed';
        log('create_shop.account_failed', { shop: shop.id, code });
        return json(req, { ok: true, shop: { id: shop.id, slug: shop.slug, name: shop.name }, account_error: code });
      }
    }

    if (action === 'set_owner_account') {
      const shop = await loadShop(admin, body.shop_id);
      const email = cleanEmail(body.email);
      if (!EMAIL_RE.test(email)) throw new Fail('invalid_email');
      const password = checkPassword(body.password);

      if (shop.owner_user_id) {
        const current = await userInfo(admin, shop.owner_user_id);
        if (!current) throw new Fail('not_found', 404);
        if (current.is_platform_admin) throw new Fail('protected_account', 403);
        const changes: Record<string, unknown> = {};
        if (current.email.toLowerCase() !== email) {
          const other = await findUser(admin, email);
          if (other && other.id !== current.id) throw new Fail('email_in_use', 409);
          changes.email = email; changes.email_confirm = true;
        }
        if (password) changes.password = password;
        if (Object.keys(changes).length) {
          const { error } = await admin.auth.admin.updateUserById(current.id, changes);
          if (error) throw authError(error, 'update_failed');
        }
        if (changes.email) {
          // o login é o mesmo para todas as barbearias desta conta
          await admin.from('barbershops').update({ owner_email: email }).eq('owner_user_id', current.id);
        }
        await audit(admin, user.userId, shop.id, 'owner.account_update', { email_changed: !!changes.email, password_reset: !!password });
        log('set_owner_account.update', { shop: shop.id, by: user.userId, email_changed: !!changes.email, password_reset: !!password });
        return json(req, { ok: true, mode: 'updated', email_changed: !!changes.email, password_reset: !!password });
      }

      // sem conta vinculada: e-mail do responsável passa a ser este e a conta é criada/vinculada
      if (shop.owner_email !== email) {
        const { error } = await admin.from('barbershops').update({ owner_email: email }).eq('id', shop.id);
        if (error) throw new Fail('update_failed', 500);
      }
      const r = await ensureAccount(admin, { email, password, shopId: shop.id, role: 'owner', actor: user.userId });
      log('set_owner_account.link', { shop: shop.id, by: user.userId, mode: r.mode });
      return json(req, { ok: true, ...r });
    }

    if (action === 'set_blocked') {
      const shop = await loadShop(admin, body.shop_id);
      if (typeof body.user_id !== 'string') throw new Fail('bad_request');
      const { data: member } = await admin.from('barbershop_members').select('user_id').eq('barbershop_id', shop.id).eq('user_id', body.user_id).maybeSingle();
      if (!member) throw new Fail('not_found', 404);
      const target = await userInfo(admin, body.user_id);
      if (!target) throw new Fail('not_found', 404);
      if (target.is_platform_admin || target.id === user.userId) throw new Fail('protected_account', 403);
      const blocked = body.blocked === true;
      const { error } = await admin.auth.admin.updateUserById(target.id, { ban_duration: blocked ? BAN_FOREVER : 'none' });
      if (error) throw authError(error, 'update_failed');
      await audit(admin, user.userId, shop.id, blocked ? 'user.block' : 'user.unblock', { user_id: target.id });
      log('set_blocked', { shop: shop.id, by: user.userId, user: target.id, blocked });
      return json(req, { ok: true, blocked });
    }

    if (action === 'delete_orphan_users') {
      // Após admin_delete_barbershop: remove contas que ficaram SEM nenhuma barbearia.
      // Revalida tudo aqui (não confia na lista do navegador): admin DEV, o próprio usuário e
      // contas com qualquer outro vínculo são sempre preservados.
      const ids: string[] = Array.isArray(body.user_ids) ? body.user_ids.filter((x: unknown) => typeof x === 'string').slice(0, 50) : [];
      const deleted: string[] = [], kept: { id: string; reason: string }[] = [];
      for (const id of ids) {
        const info = await userInfo(admin, id);
        if (!info) { kept.push({ id, reason: 'not_found' }); continue; }
        if (info.is_platform_admin || id === user.userId) { kept.push({ id, reason: 'protected_account' }); continue; }
        const { count, error: cErr } = await admin.from('barbershop_members').select('user_id', { count: 'exact', head: true }).eq('user_id', id);
        if (cErr) { kept.push({ id, reason: 'lookup_failed' }); continue; }
        if ((count ?? 0) > 0) { kept.push({ id, reason: 'has_other_shops' }); continue; }
        const { error } = await admin.auth.admin.deleteUser(id);
        if (error) { kept.push({ id, reason: 'delete_failed' }); continue; }
        deleted.push(id);
      }
      await audit(admin, user.userId, null, 'users.delete_orphans', { deleted, kept });
      log('delete_orphan_users', { by: user.userId, deleted: deleted.length, kept: kept.length });
      return json(req, { ok: true, deleted, kept });
    }

    if (action === 'send_reset') {
      const email = cleanEmail(body.email);
      if (!EMAIL_RE.test(email)) throw new Fail('invalid_email');
      const { error } = await admin.auth.resetPasswordForEmail(email, { redirectTo: `${APP_URL}/redefinir-senha/` });
      if (error) throw new Fail(/rate|limit|seconds/i.test(error.message) ? 'rate_limited' : 'reset_failed', /rate|limit|seconds/i.test(error.message) ? 429 : 500);
      log('send_reset', { by: user.userId });
      return json(req, { ok: true });
    }

    if (action === 'invite_owner') {
      const shop = await loadShop(admin, body.shop_id);
      if (!shop.owner_email) throw new Fail('owner_email_missing');
      const redirectTo = `${APP_URL}/redefinir-senha/`;
      const { error: invErr } = await admin.auth.admin.inviteUserByEmail(shop.owner_email, { redirectTo, data: { invited_for: shop.name } });
      if (invErr) {
        if (/already|registered|exists/i.test(invErr.message)) {
          const { error: rErr } = await admin.auth.resetPasswordForEmail(shop.owner_email, { redirectTo });
          if (rErr) throw new Fail('reset_failed', 500);
          return json(req, { ok: true, mode: 'reset' });
        }
        throw new Fail('invite_failed', 500);
      }
      await audit(admin, user.userId, shop.id, 'owner.invite', { email: shop.owner_email });
      return json(req, { ok: true, mode: 'invite' });
    }

    throw new Fail('bad_request');
  } catch (e) {
    if (e instanceof Fail) return json(req, { error: e.code }, e.status);
    log('admin_users.unexpected', { action, error: String((e as Error)?.message ?? e) });
    return json(req, { error: 'internal_error' }, 500);
  }
});
