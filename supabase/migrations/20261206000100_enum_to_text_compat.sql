-- =====================================================================
-- BarberSaaS · 07 · Compatibilidade de tipos: enums legados -> text
--
-- Causa raiz dos erros em produção (2026-11/12):
--   O banco real tinha colunas criadas antes do repositório com tipos ENUM
--   (barbershops.status: barbershop_status, barbershops.plan: plan_code,
--    barbershop_members.role: member_role). Todo o schema canônico (01..06)
--   trata essas colunas como TEXT + CHECK. Resultado, em tempo de execução:
--     - private.plan_has(b.plan, ...)  -> 42883 "function does not exist"
--       (o PostgREST responde 404: my_context, shop_context, get_public_shop)
--     - returns table(status text ...) com coluna enum -> 42804 (HTTP 400:
--       admin_list_barbershops, admin_shop_members)
--     - insert/update com parâmetro text em coluna enum -> 42804
--       (admin_create_barbershop, admin_update_barbershop)
--
-- Correção definitiva: converter toda coluna ENUM das tabelas do BarberSaaS
-- para TEXT com CHECK equivalente (o mesmo estado de uma instalação nova),
-- recriar as RPCs que foram corrigidas manualmente no painel do Supabase e
-- remover sobrecargas improvisadas que dependiam dos enums.
--
-- Seguro e idempotente:
--   - não apaga nenhuma linha; valores são preservados (enum::text);
--   - em banco que já usa text (instalação nova / testes) não faz nada;
--   - policies, índices e constraints que citam os enums são recriados.
-- =====================================================================

do $$
declare
  v_tables text[] := array[
    'platform_admins','profiles','barbershops','barbershop_members','barbershop_settings',
    'services','professionals','professional_services','professional_hours','business_hours',
    'special_days','blocked_times','clients','appointments','booking_rate_events','audit_log',
    'push_subscriptions','notification_preferences','notification_outbox','notification_deliveries'];
  c record; r record;
  v_types text[] := '{}';
  v_def text; v_val text; v_labels text; v_strip text;
  v_saved_pol jsonb := '[]'::jsonb; v_saved_idx text[] := '{}'; v_saved_con jsonb := '[]'::jsonb;
  p jsonb; v_sql text; v_has_canonical boolean;
begin
  for c in
    select n.nspname as sch, cl.relname as tbl, a.attname as col, a.attnum, a.attrelid as rel,
           t.oid as typ, t.typname, tn.nspname as typsch, a.attnotnull
    from pg_attribute a
    join pg_class cl on cl.oid = a.attrelid
    join pg_namespace n on n.oid = cl.relnamespace
    join pg_type t on t.oid = a.atttypid
    join pg_namespace tn on tn.oid = t.typnamespace
    where n.nspname = 'public' and cl.relkind = 'r' and cl.relname = any(v_tables)
      and a.attnum > 0 and not a.attisdropped and t.typtype = 'e'
    order by cl.relname, a.attnum
  loop
    raise notice 'BarberSaaS 07: convertendo %.%.% de % para text', c.sch, c.tbl, c.col, c.typname;
    v_types := array_append(v_types, c.typsch || '.' || c.typname);
    -- remove "::tipo", "::public.tipo" e '::"tipo"' de definições salvas
    v_strip := '::(' || quote_ident(c.typsch) || '\.)?"?' || c.typname || '"?';

    -- Views dependentes não são recriadas automaticamente: aborta com mensagem clara.
    if exists (select 1 from pg_depend d join pg_rewrite rw on rw.oid = d.objid
               where d.classid = 'pg_rewrite'::regclass and d.refobjid = c.rel and d.refobjsubid = c.attnum
                 and rw.ev_class <> c.rel) then
      raise exception 'BarberSaaS 07: existe VIEW dependente de %.% — remova/recrie a view manualmente e rode de novo.', c.tbl, c.col;
    end if;

    -- 1) Policies que citam a coluna: salvar e remover
    v_saved_pol := '[]'::jsonb;
    for r in
      select distinct pol.polname, pp.permissive, pp.roles, pp.cmd, pp.qual, pp.with_check
      from pg_depend d join pg_policy pol on pol.oid = d.objid
      join pg_policies pp on pp.schemaname = c.sch and pp.tablename = c.tbl and pp.policyname = pol.polname
      where d.classid = 'pg_policy'::regclass and d.refobjid = c.rel and d.refobjsubid = c.attnum
    loop
      v_saved_pol := v_saved_pol || jsonb_build_object('name', r.polname, 'permissive', r.permissive,
        'roles', to_jsonb(r.roles), 'cmd', r.cmd, 'qual', r.qual, 'with_check', r.with_check);
      execute format('drop policy %I on %I.%I', r.polname, c.sch, c.tbl);
    end loop;

    -- 2) Índices que citam o tipo (ex.: predicado parcial com 'x'::enum): salvar e remover
    v_saved_idx := '{}';
    for r in
      select i.indexrelid::regclass::text as idx, pg_get_indexdef(i.indexrelid) as def
      from pg_index i
      where i.indrelid = c.rel
        and not exists (select 1 from pg_constraint k where k.conindid = i.indexrelid)
        and pg_get_indexdef(i.indexrelid) ~ v_strip
    loop
      v_saved_idx := array_append(v_saved_idx, regexp_replace(r.def, v_strip, '', 'g'));
      execute format('drop index %s', r.idx);
    end loop;

    -- 3) Constraints: CHECKs da coluna são descartados (o canônico é recriado abaixo);
    --    EXCLUDE/UNIQUE que citam o tipo são salvos e recriados sem o cast.
    v_saved_con := '[]'::jsonb;
    for r in
      select k.conname, k.contype, pg_get_constraintdef(k.oid) as def
      from pg_constraint k
      where k.conrelid = c.rel
        and ((k.contype = 'c' and c.attnum = any(k.conkey))
             or (k.contype in ('x', 'u') and pg_get_constraintdef(k.oid) ~ v_strip))
    loop
      if r.contype <> 'c' then
        v_saved_con := v_saved_con || jsonb_build_object('name', r.conname, 'def', regexp_replace(r.def, v_strip, '', 'g'));
      end if;
      execute format('alter table %I.%I drop constraint %I', c.sch, c.tbl, r.conname);
    end loop;

    -- 4) Default: lembrar o VALOR e recolocar como literal text
    select pg_get_expr(ad.adbin, ad.adrelid) into v_def
    from pg_attrdef ad where ad.adrelid = c.rel and ad.adnum = c.attnum;
    v_val := null;
    if v_def is not null then
      begin
        execute format('select (%s)::text', v_def) into v_val;
      exception when others then v_val := null;
      end;
      execute format('alter table %I.%I alter column %I drop default', c.sch, c.tbl, c.col);
    end if;

    -- 5) Conversão (valores preservados)
    execute format('alter table %I.%I alter column %I type text using %I::text', c.sch, c.tbl, c.col, c.col);
    if v_val is not null then
      execute format('alter table %I.%I alter column %I set default %L', c.sch, c.tbl, c.col, v_val);
    end if;

    -- 6) CHECK canônico (mesmo da instalação nova) ou, para colunas desconhecidas,
    --    um CHECK com os rótulos do enum (mantém a validação que existia).
    v_has_canonical := true;
    if c.tbl = 'barbershops' and c.col = 'status' then
      update public.barbershops set status = 'active' where status is null or status not in ('active','suspended','cancelled','demo');
      execute 'alter table public.barbershops add constraint barbershops_status_check check (status in (''active'',''suspended'',''cancelled'',''demo''))';
    elsif c.tbl = 'barbershops' and c.col = 'plan' then
      update public.barbershops set plan = 'complete' where plan is null or plan not in ('chatbot','site','complete');
      execute 'alter table public.barbershops add constraint barbershops_plan_check check (plan in (''chatbot'',''site'',''complete''))';
    elsif c.tbl = 'barbershop_members' and c.col = 'role' then
      update public.barbershop_members set role = case
          when role is null then 'owner'
          when lower(role) in ('owner','dono','proprietario') then 'owner'
          when lower(role) in ('manager','admin','gerente') then 'manager'
          else 'barber' end
        where role is null or role not in ('owner','manager','barber');
      execute 'alter table public.barbershop_members add constraint barbershop_members_role_check check (role in (''owner'',''manager'',''barber''))';
    elsif c.tbl = 'appointments' and c.col = 'status' then
      update public.appointments set status = 'confirmed' where status is null or status not in ('confirmed','completed','cancelled','no_show');
      execute 'alter table public.appointments add constraint appointments_status_check check (status in (''confirmed'',''completed'',''cancelled'',''no_show''))';
    elsif c.tbl = 'appointments' and c.col = 'source' then
      update public.appointments set source = 'panel' where source is null or source not in ('panel','site','chatbot');
      execute 'alter table public.appointments add constraint appointments_source_check check (source in (''panel'',''site'',''chatbot''))';
    else
      v_has_canonical := false;
      select string_agg(quote_literal(e.enumlabel), ',' order by e.enumsortorder) into v_labels
      from pg_enum e where e.enumtypid = c.typ;
      if v_labels is not null then
        execute format('alter table %I.%I add constraint %I check (%I in (%s))',
          c.sch, c.tbl, left(c.tbl || '_' || c.col || '_check', 63), c.col, v_labels);
      end if;
    end if;

    -- 7) Recria o que foi salvo
    foreach v_sql in array v_saved_idx loop execute v_sql; end loop;
    for p in select * from jsonb_array_elements(v_saved_con) loop
      execute format('alter table %I.%I add constraint %I %s', c.sch, c.tbl, p ->> 'name', p ->> 'def');
    end loop;
    for p in select * from jsonb_array_elements(v_saved_pol) loop
      execute format('create policy %I on %I.%I as %s for %s to %s %s %s',
        p ->> 'name', c.sch, c.tbl, p ->> 'permissive', p ->> 'cmd',
        (select string_agg(case when x = 'public' then 'public' else quote_ident(x) end, ', ')
           from jsonb_array_elements_text(p -> 'roles') x),
        case when p ->> 'qual' is not null then 'using (' || regexp_replace(p ->> 'qual', v_strip, '', 'g') || ')' else '' end,
        case when p ->> 'with_check' is not null then 'with check (' || regexp_replace(p ->> 'with_check', v_strip, '', 'g') || ')' else '' end);
    end loop;
  end loop;

  -- Sobrecargas/versões improvisadas que dependem dos enums (ex.: plan_has(plan_code, text)
  -- ou RPCs com "returns table(status barbershop_status ...)") ficam obsoletas: removidas.
  -- As versões canônicas (text) são recriadas logo abaixo neste arquivo.
  if array_length(v_types, 1) > 0 then
    for r in
      select distinct pr.oid::regprocedure::text as sig
      from pg_proc pr
      join pg_namespace n on n.oid = pr.pronamespace
      join pg_depend d on d.objid = pr.oid and d.classid = 'pg_proc'::regclass and d.refclassid = 'pg_type'::regclass
      join pg_type t on t.oid = d.refobjid
      join pg_namespace tn on tn.oid = t.typnamespace
      where n.nspname in ('public', 'private')
        and (tn.nspname || '.' || t.typname) = any(v_types)
    loop
      raise notice 'BarberSaaS 07: removendo função obsoleta dependente de enum: %', r.sig;
      execute format('drop function %s', r.sig);
    end loop;

    -- Remove os tipos se nada mais depender deles (inclusive corpo de funções).
    for r in select distinct x as t from unnest(v_types) x loop
      if not exists (select 1 from pg_proc pr join pg_namespace n on n.oid = pr.pronamespace
                     where n.nspname in ('public', 'private')
                       and pr.prosrc ilike '%' || split_part(r.t, '.', 2) || '%') then
        begin
          execute format('drop type %s', r.t);
          raise notice 'BarberSaaS 07: tipo % removido (sem uso)', r.t;
        exception when dependent_objects_still_exist then
          raise notice 'BarberSaaS 07: tipo % mantido (ainda há dependências fora do BarberSaaS)', r.t;
        end;
      else
        raise notice 'BarberSaaS 07: tipo % mantido (citado no corpo de alguma função)', r.t;
      end if;
    end loop;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- Recria as funções que dependem dessas colunas na forma canônica (text).
-- Inclui as que foram alteradas manualmente no painel (my_context e
-- admin_list_barbershops) para o banco voltar a bater com o repositório.
-- drop + create porque uma versão manual pode ter outro tipo de retorno.
-- ---------------------------------------------------------------------
create or replace function private.plan_has(p_plan text, p_feature text)
returns boolean language sql immutable set search_path = '' as $$
  select case p_feature
    when 'site' then p_plan in ('site', 'complete')
    when 'chatbot' then p_plan in ('chatbot', 'complete')
    else false end;
$$;

drop function if exists public.admin_list_barbershops(text);
create function public.admin_list_barbershops(p_search text default null)
returns table(
  id uuid, name text, slug text, status text, plan text, owner_name text, owner_email text,
  owner_user_id uuid, whatsapp text, address text, created_at timestamptz, last_access_at timestamptz,
  clients_count bigint, appointments_count bigint, upcoming_count bigint, members_count bigint)
language plpgsql stable security definer set search_path = '' as $$
declare v_q text := nullif(trim(coalesce(p_search, '')), ''); v_digits text;
begin
  perform private.require_admin();
  v_digits := regexp_replace(coalesce(v_q, ''), '\D', '', 'g');
  return query
  select b.id, b.name::text, b.slug::text, b.status::text, b.plan::text, b.owner_name::text,
    coalesce(b.owner_email, (select u.email::text from auth.users u where u.id = b.owner_user_id))::text,
    b.owner_user_id, b.whatsapp::text, b.address::text, b.created_at,
    (select max(pr.last_seen_at) from public.barbershop_members m join public.profiles pr on pr.id = m.user_id where m.barbershop_id = b.id),
    (select count(*) from public.clients c where c.barbershop_id = b.id),
    (select count(*) from public.appointments a where a.barbershop_id = b.id),
    (select count(*) from public.appointments a where a.barbershop_id = b.id and a.status = 'confirmed' and a.starts_at > now()),
    (select count(*) from public.barbershop_members m where m.barbershop_id = b.id)
  from public.barbershops b
  where v_q is null
     or b.name ilike '%' || v_q || '%' or b.slug ilike '%' || v_q || '%'
     or coalesce(b.owner_name, '') ilike '%' || v_q || '%'
     or coalesce(b.owner_email, '') ilike '%' || v_q || '%'
     or (v_digits <> '' and coalesce(b.whatsapp, '') like '%' || v_digits || '%')
  order by b.created_at desc;
end $$;

drop function if exists public.admin_shop_members(uuid);
create function public.admin_shop_members(p_shop_id uuid)
returns table(user_id uuid, email text, role text, last_seen_at timestamptz, confirmed boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_admin();
  return query select m.user_id, u.email::text, m.role::text, p.last_seen_at, u.email_confirmed_at is not null
  from public.barbershop_members m join auth.users u on u.id = m.user_id
  left join public.profiles p on p.id = m.user_id where m.barbershop_id = p_shop_id order by m.created_at;
end $$;

drop function if exists public.my_context();
create function public.my_context()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid());
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED' using errcode = '42501'; end if;
  return jsonb_build_object(
    'user_id', v_uid,
    'is_platform_admin', private.is_platform_admin(),
    'profile', (select jsonb_build_object('full_name', p.full_name, 'email', p.email) from public.profiles p where p.id = v_uid),
    'shops', coalesce((select jsonb_agg(jsonb_build_object(
        'id', b.id, 'name', b.name, 'slug', b.slug, 'status', b.status::text, 'plan', b.plan::text, 'role', m.role::text,
        'features', jsonb_build_object('site', private.plan_has(b.plan::text, 'site'), 'chatbot', private.plan_has(b.plan::text, 'chatbot')))
        order by m.created_at)
      from public.barbershop_members m join public.barbershops b on b.id = m.barbershop_id
      where m.user_id = v_uid), '[]'::jsonb));
end $$;

drop function if exists public.shop_context(uuid);
create function public.shop_context(p_shop_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v public.barbershops; v_role text;
begin
  if (select auth.uid()) is null then raise exception 'AUTH_REQUIRED' using errcode = '42501'; end if;
  -- Membro de barbearia suspensa/cancelada recebe o contexto (para o painel explicar
  -- a situação), mas NÃO acessa nenhum dado: as policies usam private.my_shop_ids().
  select m.role::text into v_role from public.barbershop_members m
  where m.barbershop_id = p_shop_id and m.user_id = (select auth.uid());
  if v_role is null and not private.is_platform_admin() then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select * into v from public.barbershops where id = p_shop_id;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  return jsonb_build_object('id', v.id, 'name', v.name, 'slug', v.slug, 'status', v.status::text, 'plan', v.plan::text,
    'timezone', v.timezone, 'role', coalesce(v_role, 'support'),
    'support_mode', v_role is null,
    'features', jsonb_build_object('site', private.plan_has(v.plan::text, 'site'), 'chatbot', private.plan_has(v.plan::text, 'chatbot')));
end $$;

-- Site/chatbot público: estava fora do ar em produção ("function private.plan_has(public.plan_code,
-- unknown) does not exist") e devolvia a mensagem interna do Postgres ao visitante anônimo.
create or replace function public.get_public_shop(p_slug text, p_channel text default 'site')
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v public.barbershops; v_set public.barbershop_settings; v_today date;
begin
  begin
    v := private.public_shop(p_slug, p_channel);
  exception when others then
    -- Visitante anônimo recebe só códigos conhecidos; detalhes internos ficam no log do Postgres.
    if sqlerrm in ('SHOP_NOT_FOUND', 'SHOP_UNAVAILABLE', 'FEATURE_UNAVAILABLE') then
      return jsonb_build_object('available', false, 'reason', sqlerrm);
    end if;
    raise log 'get_public_shop(%): % (%)', p_slug, sqlerrm, sqlstate;
    return jsonb_build_object('available', false, 'reason', 'UNAVAILABLE');
  end;
  select * into v_set from public.barbershop_settings where barbershop_id = v.id;
  v_today := (now() at time zone v.timezone)::date;
  return jsonb_build_object(
    'available', true,
    'shop', jsonb_build_object(
      'slug', v.slug, 'name', v.name, 'description', v.description, 'address', v.address,
      'whatsapp', case when v.whatsapp_enabled then v.whatsapp end,
      'instagram', case when v.instagram_enabled then v.instagram end,
      'facebook', case when v.facebook_enabled then v.facebook end,
      'tiktok', case when v.tiktok_enabled then v.tiktok end,
      'logo_url', v.logo_url, 'background_image_url', v.background_image_url,
      'review_link', v.review_link, 'maps_link', v.maps_link, 'google_rating', v.google_rating,
      'public_status_text', v.public_status_text, 'theme', v.theme,
      'primary_color', v.primary_color, 'background_color', v.background_color, 'card_color', v.card_color,
      'timezone', v.timezone, 'max_days_ahead', v.max_days_ahead, 'is_demo', v.status = 'demo',
      'features', jsonb_build_object(
        'site', private.plan_has(v.plan, 'site') and coalesce(v_set.site_enabled, true),
        'chatbot', private.plan_has(v.plan, 'chatbot') and coalesce(v_set.chatbot_enabled, true))),
    'chatbot', jsonb_build_object(
      'name', v_set.chatbot_name, 'greeting', v_set.chatbot_greeting,
      'sync_with_site', v_set.chatbot_sync_with_site, 'theme', v_set.chatbot_theme),
    'services', coalesce((select jsonb_agg(jsonb_build_object(
        'id', s.id, 'name', s.name, 'description', s.description, 'price', s.price,
        'duration_minutes', s.duration_minutes, 'image_url', s.image_url) order by s.sort_order, s.name)
      from public.services s where s.barbershop_id = v.id and s.active), '[]'::jsonb),
    'professionals', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'specialty', p.specialty, 'photo_url', p.photo_url,
        'service_ids', coalesce((select jsonb_agg(ps.service_id) from public.professional_services ps where ps.professional_id = p.id), '[]'::jsonb))
        order by p.sort_order, p.name)
      from public.professionals p where p.barbershop_id = v.id and p.active), '[]'::jsonb),
    'hours', coalesce((select jsonb_agg(jsonb_build_object(
        'weekday', h.weekday, 'is_open', h.is_open, 'opens_at', h.opens_at, 'closes_at', h.closes_at) order by h.weekday)
      from public.business_hours h where h.barbershop_id = v.id), '[]'::jsonb),
    'today', jsonb_build_object('date', v_today,
      'special', (select jsonb_build_object('is_closed', d.is_closed, 'opens_at', d.opens_at, 'closes_at', d.closes_at, 'note', d.note)
                  from public.special_days d where d.barbershop_id = v.id and d.date = v_today))
  );
end $$;

-- Grants (drop/create zera os privilégios dessas funções)
revoke execute on function public.admin_list_barbershops(text) from public, anon;
revoke execute on function public.admin_shop_members(uuid) from public, anon;
revoke execute on function public.my_context() from public, anon;
revoke execute on function public.shop_context(uuid) from public, anon;
grant execute on function public.admin_list_barbershops(text) to authenticated, service_role;
grant execute on function public.admin_shop_members(uuid) to authenticated, service_role;
grant execute on function public.my_context() to authenticated, service_role;
grant execute on function public.shop_context(uuid) to authenticated, service_role;
revoke execute on function private.plan_has(text, text) from public;
grant execute on function private.plan_has(text, text) to authenticated, anon, service_role;

-- PostgREST: recarrega o cache de schema (assinaturas novas/alteradas)
notify pgrst, 'reload schema';
