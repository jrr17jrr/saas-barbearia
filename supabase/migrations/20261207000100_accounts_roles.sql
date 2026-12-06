-- =====================================================================
-- BarberSaaS · 08 · Contas de acesso, cargos e gestão de usuários
--
--  * Cargos no banco (não só no front):
--      owner   → tudo na barbearia + gerencia usuários
--      manager → tudo na barbearia, exceto gerenciar usuários
--      barber  → agenda, agendamentos, clientes e bloqueios; SEM financeiro,
--                serviços, profissionais, horários, site/chatbot e dados da barbearia
--    O admin DEV (platform_admins) continua com acesso total (modo suporte).
--  * Gestão de usuários pelo proprietário (lista, cargo, remoção) e pelo DEV.
--  * Informações de conta para o painel DEV (conta vinculada, último acesso, bloqueio).
--  * Funções svc_* usadas SOMENTE pela Edge Function admin-users (service_role):
--    criação de contas e senhas acontece no backend com a Admin API do Auth.
-- Idempotente; depende das migrations 01–07.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Helpers de cargo (barbearia suspensa/cancelada não concede nada)
-- ---------------------------------------------------------------------
create or replace function private.shop_role(p_shop uuid)
returns text language sql stable security definer set search_path = '' as $$
  select m.role::text from public.barbershop_members m
  join public.barbershops b on b.id = m.barbershop_id
  where m.barbershop_id = p_shop and m.user_id = (select auth.uid())
    and b.status::text in ('active', 'demo');
$$;

create or replace function private.can_manage_shop(p_shop uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_platform_admin() or coalesce(private.shop_role(p_shop) in ('owner', 'manager'), false);
$$;

create or replace function private.is_shop_owner(p_shop uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_platform_admin() or coalesce(private.shop_role(p_shop) = 'owner', false);
$$;

-- Barbearias que o usuário atual pode CONFIGURAR (para policies com IN)
create or replace function private.my_managed_shop_ids()
returns setof uuid language sql stable security definer set search_path = '' as $$
  select m.barbershop_id from public.barbershop_members m
  join public.barbershops b on b.id = m.barbershop_id
  where m.user_id = (select auth.uid()) and m.role::text in ('owner', 'manager')
    and b.status::text in ('active', 'demo');
$$;

grant execute on function private.shop_role(uuid) to authenticated, service_role;
grant execute on function private.can_manage_shop(uuid) to authenticated, service_role;
grant execute on function private.is_shop_owner(uuid) to authenticated, service_role;
grant execute on function private.my_managed_shop_ids() to authenticated, service_role;

-- ---------------------------------------------------------------------
-- RLS: escrita de configuração só para owner/manager (leitura segue para
-- todos os membros, pois a agenda precisa de serviços/profissionais/horários)
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['barbershop_settings','services','professionals','professional_services',
    'professional_hours','business_hours','special_days']
  loop
    execute format('drop policy if exists %I on public.%I', t || '_tenant_insert', t);
    execute format('drop policy if exists %I on public.%I', t || '_tenant_update', t);
    execute format('drop policy if exists %I on public.%I', t || '_tenant_delete', t);
    execute format($f$create policy %1$s_tenant_insert on public.%1$I for insert to authenticated
      with check (barbershop_id in (select private.my_managed_shop_ids()) or private.is_platform_admin())$f$, t);
    execute format($f$create policy %1$s_tenant_update on public.%1$I for update to authenticated
      using (barbershop_id in (select private.my_managed_shop_ids()) or private.is_platform_admin())
      with check (barbershop_id in (select private.my_managed_shop_ids()) or private.is_platform_admin())$f$, t);
    execute format($f$create policy %1$s_tenant_delete on public.%1$I for delete to authenticated
      using (barbershop_id in (select private.my_managed_shop_ids()) or private.is_platform_admin())$f$, t);
  end loop;
end $$;

drop policy if exists barbershops_update on public.barbershops;
create policy barbershops_update on public.barbershops for update to authenticated
  using (id in (select private.my_managed_shop_ids()) or private.is_platform_admin())
  with check (id in (select private.my_managed_shop_ids()) or private.is_platform_admin());

-- Imagens da barbearia (logo/fotos): mesma regra
do $$
begin
  if exists (select 1 from information_schema.tables where table_schema = 'storage' and table_name = 'objects') then
    execute 'drop policy if exists "shop-assets insert by members" on storage.objects';
    execute 'drop policy if exists "shop-assets update by members" on storage.objects';
    execute 'drop policy if exists "shop-assets delete by members" on storage.objects';
    execute $p$create policy "shop-assets insert by members" on storage.objects for insert to authenticated
      with check (bucket_id = 'shop-assets' and private.can_manage_shop(((storage.foldername(name))[1])::uuid))$p$;
    execute $p$create policy "shop-assets update by members" on storage.objects for update to authenticated
      using (bucket_id = 'shop-assets' and private.can_manage_shop(((storage.foldername(name))[1])::uuid))$p$;
    execute $p$create policy "shop-assets delete by members" on storage.objects for delete to authenticated
      using (bucket_id = 'shop-assets' and private.can_manage_shop(((storage.foldername(name))[1])::uuid))$p$;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- Financeiro: somente owner/manager. Dashboard: barbeiro não vê valores.
-- ---------------------------------------------------------------------
create or replace function public.shop_finance(p_shop_id uuid, p_from date default null, p_to date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_tz text; v_today date; v_from date; v_to date; v_f timestamptz; v_t timestamptz;
begin
  if not private.can_manage_shop(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select timezone into v_tz from public.barbershops where id = p_shop_id;
  v_today := (now() at time zone v_tz)::date;
  v_from := coalesce(p_from, date_trunc('month', v_today)::date);
  v_to := coalesce(p_to, v_today);
  if v_to < v_from or v_to - v_from > 400 then raise exception 'INVALID_RANGE' using errcode = '22023'; end if;
  v_f := v_from::timestamp at time zone v_tz; v_t := (v_to + 1)::timestamp at time zone v_tz;

  return jsonb_build_object(
    'from', v_from, 'to', v_to,
    'revenue_today', (select coalesce(sum(price), 0) from public.appointments where barbershop_id = p_shop_id and status = 'completed'
       and starts_at >= v_today::timestamp at time zone v_tz and starts_at < (v_today + 1)::timestamp at time zone v_tz),
    'revenue_week', (select coalesce(sum(price), 0) from public.appointments where barbershop_id = p_shop_id and status = 'completed'
       and starts_at >= date_trunc('week', v_today)::timestamp at time zone v_tz and starts_at < (v_today + 1)::timestamp at time zone v_tz),
    'revenue_month', (select coalesce(sum(price), 0) from public.appointments where barbershop_id = p_shop_id and status = 'completed'
       and starts_at >= date_trunc('month', v_today)::timestamp at time zone v_tz and starts_at < (date_trunc('month', v_today) + interval '1 month')::timestamp at time zone v_tz),
    'revenue_prev_month', (select coalesce(sum(price), 0) from public.appointments where barbershop_id = p_shop_id and status = 'completed'
       and starts_at >= (date_trunc('month', v_today) - interval '1 month')::timestamp at time zone v_tz and starts_at < date_trunc('month', v_today)::timestamp at time zone v_tz),
    'period', (select jsonb_build_object(
        'revenue', coalesce(sum(price) filter (where status = 'completed'), 0),
        'completed', count(*) filter (where status = 'completed'),
        'cancelled', count(*) filter (where status = 'cancelled'),
        'no_show', count(*) filter (where status = 'no_show'),
        'confirmed', count(*) filter (where status = 'confirmed'),
        'expected', coalesce(sum(price) filter (where status = 'confirmed'), 0),
        'avg_ticket', coalesce(round(avg(price) filter (where status = 'completed'), 2), 0))
      from public.appointments where barbershop_id = p_shop_id and starts_at >= v_f and starts_at < v_t),
    'by_day', coalesce((select jsonb_agg(jsonb_build_object('date', d, 'revenue', r, 'count', c) order by d) from (
        select (starts_at at time zone v_tz)::date d, sum(price) r, count(*) c from public.appointments
        where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_f and starts_at < v_t group by 1) x), '[]'::jsonb),
    'by_service', coalesce((select jsonb_agg(jsonb_build_object('name', n, 'revenue', r, 'count', c) order by r desc) from (
        select coalesce(service_name, 'Serviço') n, sum(price) r, count(*) c from public.appointments
        where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_f and starts_at < v_t group by 1) x), '[]'::jsonb),
    'by_professional', coalesce((select jsonb_agg(jsonb_build_object('name', n, 'revenue', r, 'count', c) order by r desc) from (
        select p.name n, sum(a.price) r, count(*) c from public.appointments a join public.professionals p on p.id = a.professional_id
        where a.barbershop_id = p_shop_id and a.status = 'completed' and a.starts_at >= v_f and a.starts_at < v_t group by 1) x), '[]'::jsonb),
    'history', coalesce((select jsonb_agg(x order by x.starts_at desc) from (
        select a.id, a.starts_at, a.client_name, a.service_name, a.price, a.status, p.name as professional_name
        from public.appointments a left join public.professionals p on p.id = a.professional_id
        where a.barbershop_id = p_shop_id and a.starts_at >= v_f and a.starts_at < v_t and a.status in ('completed','cancelled','no_show')
        order by a.starts_at desc limit 200) x), '[]'::jsonb),
    'monthly', coalesce((select jsonb_agg(jsonb_build_object('month', m, 'revenue', r, 'count', c) order by m) from (
        select to_char(date_trunc('month', starts_at at time zone v_tz), 'YYYY-MM') m, sum(price) r, count(*) c
        from public.appointments where barbershop_id = p_shop_id and status = 'completed'
          and starts_at >= (date_trunc('month', v_today) - interval '5 months')::timestamp at time zone v_tz
        group by 1) x), '[]'::jsonb)
  );
end $$;

create or replace function public.shop_dashboard(p_shop_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_fin boolean := private.can_manage_shop(p_shop_id); v_tz text; v_today date; v_d0 timestamptz; v_d1 timestamptz; v_m0 timestamptz; v_m1 timestamptz;
begin
  if not private.can_access_shop(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select timezone into v_tz from public.barbershops where id = p_shop_id;
  v_today := (now() at time zone v_tz)::date;
  v_d0 := v_today::timestamp at time zone v_tz; v_d1 := (v_today + 1)::timestamp at time zone v_tz;
  v_m0 := date_trunc('month', v_today)::timestamp at time zone v_tz;
  v_m1 := (date_trunc('month', v_today) + interval '1 month')::timestamp at time zone v_tz;

  return jsonb_build_object(
    'today', v_today, 'finance_visible', v_fin,
    'today_total', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_d0 and starts_at < v_d1 and status <> 'cancelled'),
    'today_confirmed', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_d0 and starts_at < v_d1 and status = 'confirmed'),
    'today_completed', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_d0 and starts_at < v_d1 and status = 'completed'),
    'yesterday_total', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_d0 - interval '1 day' and starts_at < v_d0 and status <> 'cancelled'),
    'upcoming_count', (select count(*) from public.appointments where barbershop_id = p_shop_id and status = 'confirmed' and starts_at >= now()),
    'clients_total', (select count(*) from public.clients where barbershop_id = p_shop_id),
    'clients_month', (select count(distinct client_id) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_m0 and starts_at < v_m1 and status in ('confirmed','completed')),
    'revenue_today', case when v_fin then (select coalesce(sum(price), 0) from public.appointments where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_d0 and starts_at < v_d1) end,
    'revenue_week', case when v_fin then (select coalesce(sum(price), 0) from public.appointments where barbershop_id = p_shop_id and status = 'completed' and starts_at >= (date_trunc('week', v_today)::timestamp at time zone v_tz) and starts_at < v_d1) end,
    'revenue_month', case when v_fin then (select coalesce(sum(price), 0) from public.appointments where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_m0 and starts_at < v_m1) end,
    'expected_today', case when v_fin then (select coalesce(sum(price), 0) from public.appointments where barbershop_id = p_shop_id and status = 'confirmed' and starts_at >= v_d0 and starts_at < v_d1) end,
    'month_completed', (select count(*) from public.appointments where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_m0 and starts_at < v_m1),
    'month_cancelled', (select count(*) from public.appointments where barbershop_id = p_shop_id and status = 'cancelled' and starts_at >= v_m0 and starts_at < v_m1),
    'month_no_show', (select count(*) from public.appointments where barbershop_id = p_shop_id and status = 'no_show' and starts_at >= v_m0 and starts_at < v_m1),
    'top_service', (select jsonb_build_object('name', service_name, 'count', count(*)) from public.appointments
       where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_m0 and starts_at < v_m1
       group by service_name order by count(*) desc, service_name limit 1),
    'top_professional', (select jsonb_build_object('name', p.name, 'count', count(*)) from public.appointments a
       join public.professionals p on p.id = a.professional_id
       where a.barbershop_id = p_shop_id and a.status = 'completed' and a.starts_at >= v_m0 and a.starts_at < v_m1
       group by p.name order by count(*) desc, p.name limit 1),
    'today_list', coalesce((select jsonb_agg(x order by x.starts_at) from (
       select a.id, a.starts_at, a.ends_at, a.client_name, a.service_name, a.status, a.price, p.name as professional_name
       from public.appointments a left join public.professionals p on p.id = a.professional_id
       where a.barbershop_id = p_shop_id and a.starts_at >= v_d0 and a.starts_at < v_d1 order by a.starts_at limit 50) x), '[]'::jsonb),
    'next_list', coalesce((select jsonb_agg(x order by x.starts_at) from (
       select a.id, a.starts_at, a.client_name, a.service_name, p.name as professional_name
       from public.appointments a left join public.professionals p on p.id = a.professional_id
       where a.barbershop_id = p_shop_id and a.status = 'confirmed' and a.starts_at >= now() order by a.starts_at limit 6) x), '[]'::jsonb)
  );
end $$;

-- ---------------------------------------------------------------------
-- Usuários da barbearia
-- ---------------------------------------------------------------------
create or replace function private.members_of(p_shop_id uuid)
returns table(user_id uuid, email text, full_name text, role text, created_at timestamptz,
  last_seen_at timestamptz, last_sign_in_at timestamptz, confirmed boolean, blocked boolean,
  is_owner_account boolean, professional_id uuid, professional_name text)
language sql stable security definer set search_path = '' as $$
  select m.user_id, u.email::text, p.full_name, m.role::text, m.created_at, p.last_seen_at, u.last_sign_in_at,
    u.email_confirmed_at is not null, coalesce(u.banned_until > now(), false),
    coalesce(b.owner_user_id = m.user_id, false),
    pr.id, pr.name
  from public.barbershop_members m
  join auth.users u on u.id = m.user_id
  join public.barbershops b on b.id = m.barbershop_id
  left join public.profiles p on p.id = m.user_id
  left join lateral (select x.id, x.name from public.professionals x
                     where x.barbershop_id = m.barbershop_id and x.user_id = m.user_id
                     order by x.sort_order, x.created_at limit 1) pr on true
  where m.barbershop_id = p_shop_id
  order by case m.role::text when 'owner' then 0 when 'manager' then 1 else 2 end, m.created_at;
$$;

-- Proprietário (ou DEV) lista os usuários da barbearia
create or replace function public.shop_members(p_shop_id uuid)
returns table(user_id uuid, email text, full_name text, role text, created_at timestamptz,
  last_seen_at timestamptz, last_sign_in_at timestamptz, confirmed boolean, blocked boolean,
  is_owner_account boolean, professional_id uuid, professional_name text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_shop_owner(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  return query select * from private.members_of(p_shop_id);
end $$;

drop function if exists public.admin_shop_members(uuid);
create function public.admin_shop_members(p_shop_id uuid)
returns table(user_id uuid, email text, full_name text, role text, created_at timestamptz,
  last_seen_at timestamptz, last_sign_in_at timestamptz, confirmed boolean, blocked boolean,
  is_owner_account boolean, professional_id uuid, professional_name text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_admin();
  return query select * from private.members_of(p_shop_id);
end $$;

-- Remove o vínculo e tudo que dependia dele (sem apagar a conta nem dados da barbearia)
create or replace function private.detach_member(p_shop_id uuid, p_user_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  delete from public.barbershop_members where barbershop_id = p_shop_id and user_id = p_user_id;
  delete from public.push_subscriptions where barbershop_id = p_shop_id and user_id = p_user_id;
  update public.professionals set user_id = null where barbershop_id = p_shop_id and user_id = p_user_id;
  -- Se era a conta do responsável, passa para outro proprietário (ou fica sem conta vinculada)
  update public.barbershops b set owner_user_id = (
      select m.user_id from public.barbershop_members m
      where m.barbershop_id = p_shop_id and m.role::text = 'owner' order by m.created_at limit 1)
  where b.id = p_shop_id and b.owner_user_id = p_user_id;
end $$;

create or replace function private.owners_left(p_shop_id uuid, p_except uuid)
returns int language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.barbershop_members
  where barbershop_id = p_shop_id and role::text = 'owner' and user_id <> p_except;
$$;

create or replace function public.shop_set_member_role(p_shop_id uuid, p_user_id uuid, p_role text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare v_old text;
begin
  if not private.is_shop_owner(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  if p_role not in ('owner', 'manager', 'barber') then raise exception 'INVALID_ROLE' using errcode = '22023'; end if;
  select role::text into v_old from public.barbershop_members where barbershop_id = p_shop_id and user_id = p_user_id for update;
  if v_old is null then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  if v_old = 'owner' and p_role <> 'owner' and private.owners_left(p_shop_id, p_user_id) = 0 then
    raise exception 'LAST_OWNER' using errcode = 'P0001'; end if;
  update public.barbershop_members set role = p_role where barbershop_id = p_shop_id and user_id = p_user_id;
  insert into public.audit_log (actor_id, barbershop_id, action, details)
  values ((select auth.uid()), p_shop_id, 'member.role', jsonb_build_object('user_id', p_user_id, 'from', v_old, 'to', p_role));
end $$;

create or replace function public.shop_remove_member(p_shop_id uuid, p_user_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare v_role text;
begin
  if not private.is_shop_owner(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select role::text into v_role from public.barbershop_members where barbershop_id = p_shop_id and user_id = p_user_id for update;
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  if v_role = 'owner' and private.owners_left(p_shop_id, p_user_id) = 0 then
    raise exception 'LAST_OWNER' using errcode = 'P0001'; end if;
  perform private.detach_member(p_shop_id, p_user_id);
  insert into public.audit_log (actor_id, barbershop_id, action, details)
  values ((select auth.uid()), p_shop_id, 'member.remove', jsonb_build_object('user_id', p_user_id, 'role', v_role));
end $$;

-- DEV pode remover qualquer vínculo (inclusive o último proprietário, para trocar o responsável)
create or replace function public.admin_remove_member(p_shop_id uuid, p_user_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  perform private.require_admin();
  perform private.detach_member(p_shop_id, p_user_id);
  insert into public.audit_log (actor_id, barbershop_id, action, details)
  values ((select auth.uid()), p_shop_id, 'member.remove', jsonb_build_object('user_id', p_user_id));
end $$;

-- Vincula um usuário (já membro) a um profissional da agenda
create or replace function public.shop_link_professional(p_shop_id uuid, p_user_id uuid, p_professional_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if not private.is_shop_owner(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  if not exists (select 1 from public.barbershop_members where barbershop_id = p_shop_id and user_id = p_user_id) then
    raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  update public.professionals set user_id = null where barbershop_id = p_shop_id and user_id = p_user_id;
  if p_professional_id is not null then
    update public.professionals set user_id = p_user_id
    where id = p_professional_id and barbershop_id = p_shop_id;
    if not found then raise exception 'PROFESSIONAL_NOT_FOUND' using errcode = 'P0001'; end if;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- DEV: listagem com dados da conta do responsável
-- ---------------------------------------------------------------------
drop function if exists public.admin_list_barbershops(text);
create function public.admin_list_barbershops(p_search text default null)
returns table(
  id uuid, name text, slug text, status text, plan text, owner_name text, owner_email text,
  owner_user_id uuid, whatsapp text, address text, created_at timestamptz, last_access_at timestamptz,
  clients_count bigint, appointments_count bigint, upcoming_count bigint, members_count bigint,
  owner_account_email text, owner_confirmed boolean, owner_blocked boolean, owner_last_sign_in_at timestamptz,
  pending_account_exists boolean)
language plpgsql stable security definer set search_path = '' as $$
declare v_q text := nullif(trim(coalesce(p_search, '')), ''); v_digits text;
begin
  perform private.require_admin();
  v_digits := regexp_replace(coalesce(v_q, ''), '\D', '', 'g');
  return query
  select b.id, b.name::text, b.slug::text, b.status::text, b.plan::text, b.owner_name::text,
    coalesce(b.owner_email, ou.email::text)::text,
    b.owner_user_id, b.whatsapp::text, b.address::text, b.created_at,
    (select max(pr.last_seen_at) from public.barbershop_members m join public.profiles pr on pr.id = m.user_id where m.barbershop_id = b.id),
    (select count(*) from public.clients c where c.barbershop_id = b.id),
    (select count(*) from public.appointments a where a.barbershop_id = b.id),
    (select count(*) from public.appointments a where a.barbershop_id = b.id and a.status = 'confirmed' and a.starts_at > now()),
    (select count(*) from public.barbershop_members m where m.barbershop_id = b.id),
    ou.email::text, ou.email_confirmed_at is not null, coalesce(ou.banned_until > now(), false), ou.last_sign_in_at,
    -- existe conta (ex.: convite antigo não aceito) com o e-mail do responsável, ainda não vinculada
    b.owner_user_id is null and b.owner_email is not null
      and exists (select 1 from auth.users x where lower(x.email) = lower(b.owner_email))
  from public.barbershops b
  left join auth.users ou on ou.id = b.owner_user_id
  where v_q is null
     or b.name ilike '%' || v_q || '%' or b.slug ilike '%' || v_q || '%'
     or coalesce(b.owner_name, '') ilike '%' || v_q || '%'
     or coalesce(b.owner_email, '') ilike '%' || v_q || '%'
     or (v_digits <> '' and coalesce(b.whatsapp, '') like '%' || v_digits || '%')
  order by b.created_at desc;
end $$;

-- ---------------------------------------------------------------------
-- Somente service_role (Edge Function admin-users). Nunca expostas a anon/authenticated.
-- ---------------------------------------------------------------------
create or replace function public.svc_find_user(p_email text)
returns table(id uuid, email text, confirmed boolean, blocked boolean, is_platform_admin boolean)
language sql stable security definer set search_path = '' as $$
  select u.id, u.email::text, u.email_confirmed_at is not null, coalesce(u.banned_until > now(), false),
    exists (select 1 from public.platform_admins a where a.user_id = u.id)
  from auth.users u where lower(u.email) = lower(trim(p_email)) limit 1;
$$;

create or replace function public.svc_user_info(p_user_id uuid)
returns table(id uuid, email text, confirmed boolean, blocked boolean, is_platform_admin boolean)
language sql stable security definer set search_path = '' as $$
  select u.id, u.email::text, u.email_confirmed_at is not null, coalesce(u.banned_until > now(), false),
    exists (select 1 from public.platform_admins a where a.user_id = u.id)
  from auth.users u where u.id = p_user_id;
$$;

-- Vincula conta ↔ barbearia. role = 'owner' também define a conta do responsável.
create or replace function public.svc_add_member(p_shop_id uuid, p_user_id uuid, p_role text, p_actor uuid,
  p_professional_id uuid default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_email text; v_existing text;
begin
  if p_role not in ('owner', 'manager', 'barber') then raise exception 'INVALID_ROLE' using errcode = '22023'; end if;
  if not exists (select 1 from public.barbershops where id = p_shop_id) then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  select email::text into v_email from auth.users where id = p_user_id;
  if v_email is null then raise exception 'USER_NOT_FOUND' using errcode = 'P0002'; end if;
  select role::text into v_existing from public.barbershop_members where barbershop_id = p_shop_id and user_id = p_user_id;
  if v_existing is null then
    insert into public.barbershop_members (barbershop_id, user_id, role) values (p_shop_id, p_user_id, p_role);
  elsif p_role = 'owner' and v_existing <> 'owner' then
    update public.barbershop_members set role = 'owner' where barbershop_id = p_shop_id and user_id = p_user_id;
  end if;
  if p_role = 'owner' then
    update public.barbershops set owner_user_id = p_user_id, owner_email = lower(v_email)
    where id = p_shop_id and (owner_user_id is null or owner_user_id = p_user_id);
  end if;
  if p_professional_id is not null then
    update public.professionals set user_id = p_user_id
    where id = p_professional_id and barbershop_id = p_shop_id and (user_id is null or user_id = p_user_id);
  end if;
  insert into public.audit_log (actor_id, barbershop_id, action, details)
  values (p_actor, p_shop_id, 'member.add', jsonb_build_object('user_id', p_user_id, 'role', p_role, 'existing_role', v_existing));
  return jsonb_build_object('already_member', v_existing is not null, 'role', coalesce(v_existing, p_role));
end $$;

create or replace function public.svc_audit(p_actor uuid, p_shop_id uuid, p_action text, p_details jsonb default '{}'::jsonb)
returns void language sql volatile security definer set search_path = '' as $$
  insert into public.audit_log (actor_id, barbershop_id, action, details) values (p_actor, p_shop_id, p_action, p_details);
$$;

-- ---------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------
revoke execute on function private.members_of(uuid) from public, anon, authenticated;
revoke execute on function private.detach_member(uuid, uuid) from public, anon, authenticated;
revoke execute on function private.owners_left(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.shop_finance(uuid, date, date) from public, anon;
revoke execute on function public.shop_dashboard(uuid) from public, anon;
revoke execute on function public.shop_members(uuid) from public, anon;
revoke execute on function public.admin_shop_members(uuid) from public, anon;
revoke execute on function public.shop_set_member_role(uuid, uuid, text) from public, anon;
revoke execute on function public.shop_remove_member(uuid, uuid) from public, anon;
revoke execute on function public.admin_remove_member(uuid, uuid) from public, anon;
revoke execute on function public.shop_link_professional(uuid, uuid, uuid) from public, anon;
revoke execute on function public.admin_list_barbershops(text) from public, anon;
grant execute on function public.shop_finance(uuid, date, date) to authenticated, service_role;
grant execute on function public.shop_dashboard(uuid) to authenticated, service_role;
grant execute on function public.shop_members(uuid) to authenticated, service_role;
grant execute on function public.admin_shop_members(uuid) to authenticated, service_role;
grant execute on function public.shop_set_member_role(uuid, uuid, text) to authenticated, service_role;
grant execute on function public.shop_remove_member(uuid, uuid) to authenticated, service_role;
grant execute on function public.admin_remove_member(uuid, uuid) to authenticated, service_role;
grant execute on function public.shop_link_professional(uuid, uuid, uuid) to authenticated, service_role;
grant execute on function public.admin_list_barbershops(text) to authenticated, service_role;

revoke execute on function public.svc_find_user(text) from public, anon, authenticated;
revoke execute on function public.svc_user_info(uuid) from public, anon, authenticated;
revoke execute on function public.svc_add_member(uuid, uuid, text, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.svc_audit(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.svc_find_user(text) to service_role;
grant execute on function public.svc_user_info(uuid) to service_role;
grant execute on function public.svc_add_member(uuid, uuid, text, uuid, uuid) to service_role;
grant execute on function public.svc_audit(uuid, uuid, text, jsonb) to service_role;
grant execute on function private.members_of(uuid) to service_role;
grant execute on function private.detach_member(uuid, uuid) to service_role;
grant execute on function private.owners_left(uuid, uuid) to service_role;

notify pgrst, 'reload schema';
