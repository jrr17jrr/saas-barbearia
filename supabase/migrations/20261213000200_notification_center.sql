-- =====================================================================
-- BarberSaaS · 11 · Central de notificações no painel (sino 🔔)
--
--  * Independente do push: os avisos ficam no banco e aparecem no painel mesmo
--    para quem não permitiu notificações no celular.
--  * Alimentada pela notification_outbox (mesmos textos do push): novo agendamento,
--    cancelamento e remarcação. Lembretes e testes de push NÃO entram.
--  * Leitura por usuário (shop_notification_reads). Quem fez a ação (ex.: o dono
--    cancelou pelo painel) já recebe o aviso como lido.
--  * Isolamento: só membros da barbearia (ou o admin DEV) leem; escrita apenas
--    por trigger/RPC SECURITY DEFINER que filtram pela barbearia.
--  * Realtime: a tabela entra na publicação supabase_realtime (respeita RLS).
-- Idempotente; depende das migrations 01–10.
-- =====================================================================

create table if not exists public.shop_notifications (
  id bigint generated always as identity primary key,
  barbershop_id uuid not null references public.barbershops(id) on delete cascade,
  appointment_id uuid references public.appointments(id) on delete set null,
  kind text not null check (kind in ('new_booking', 'cancellation', 'reschedule')),
  title text not null,
  body text not null,
  url text not null default '/agendamentos/',
  outbox_id bigint unique,
  actor_user_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists shop_notifications_shop_created_idx on public.shop_notifications(barbershop_id, created_at desc);
create index if not exists shop_notifications_appointment_idx on public.shop_notifications(appointment_id);

create table if not exists public.shop_notification_reads (
  notification_id bigint not null references public.shop_notifications(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (notification_id, user_id)
);
create index if not exists shop_notification_reads_user_idx on public.shop_notification_reads(user_id);

-- ---------------------------------------------------------------------
-- RLS / grants
-- ---------------------------------------------------------------------
alter table public.shop_notifications enable row level security;
alter table public.shop_notification_reads enable row level security;
revoke all on public.shop_notifications from public, anon, authenticated;
revoke all on public.shop_notification_reads from public, anon, authenticated;
grant all on public.shop_notifications to service_role;
grant all on public.shop_notification_reads to service_role;
-- leitura direta só para o Realtime (o painel lista pela RPC abaixo)
grant select on public.shop_notifications to authenticated;
drop policy if exists shop_notifications_member_select on public.shop_notifications;
create policy shop_notifications_member_select on public.shop_notifications for select to authenticated
  using (barbershop_id in (select private.my_shop_ids()) or (select private.is_platform_admin()));

-- ---------------------------------------------------------------------
-- Alimentação a partir da fila de notificações
-- ---------------------------------------------------------------------
create or replace function private.outbox_to_shop_notification()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_id bigint;
begin
  if new.kind not in ('new_booking', 'cancellation', 'reschedule') then return null; end if;
  insert into public.shop_notifications (barbershop_id, appointment_id, kind, title, body, url, outbox_id, actor_user_id, created_at)
  values (new.barbershop_id, new.appointment_id, new.kind, new.title, new.body, new.url, new.id, new.exclude_user_id, new.created_at)
  on conflict (outbox_id) do nothing
  returning id into v_id;
  -- quem executou a ação já sabe dela
  if v_id is not null and new.exclude_user_id is not null then
    insert into public.shop_notification_reads (notification_id, user_id) values (v_id, new.exclude_user_id)
    on conflict do nothing;
  end if;
  -- retenção: 90 dias por barbearia
  delete from public.shop_notifications
  where barbershop_id = new.barbershop_id and created_at < now() - interval '90 days';
  return null;
end $$;
revoke all on function private.outbox_to_shop_notification() from public, anon, authenticated;

drop trigger if exists notification_outbox_to_center on public.notification_outbox;
create trigger notification_outbox_to_center after insert on public.notification_outbox
  for each row execute function private.outbox_to_shop_notification();

-- Avisos recentes que já estavam na fila (ex.: agendamentos feitos antes desta migration)
insert into public.shop_notifications (barbershop_id, appointment_id, kind, title, body, url, outbox_id, actor_user_id, created_at)
select o.barbershop_id, o.appointment_id, o.kind, o.title, o.body, o.url, o.id, o.exclude_user_id, o.created_at
from public.notification_outbox o
where o.kind in ('new_booking', 'cancellation', 'reschedule') and o.created_at > now() - interval '30 days'
on conflict (outbox_id) do nothing;
insert into public.shop_notification_reads (notification_id, user_id)
select n.id, n.actor_user_id from public.shop_notifications n
where n.actor_user_id is not null and exists (select 1 from auth.users u where u.id = n.actor_user_id)
on conflict do nothing;

-- ---------------------------------------------------------------------
-- RPCs do painel
-- ---------------------------------------------------------------------
create or replace function public.shop_notifications_list(p_shop_id uuid, p_limit int default 30)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_items jsonb; v_unread int;
begin
  if v_uid is null or not private.can_access_shop(p_shop_id) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select count(*) into v_unread from public.shop_notifications n
  where n.barbershop_id = p_shop_id
    and not exists (select 1 from public.shop_notification_reads r where r.notification_id = n.id and r.user_id = v_uid);
  select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc, x.id desc), '[]'::jsonb) into v_items from (
    select n.id, n.kind, n.title, n.body, n.url, n.appointment_id, n.created_at,
      exists (select 1 from public.shop_notification_reads r where r.notification_id = n.id and r.user_id = v_uid) as read
    from public.shop_notifications n
    where n.barbershop_id = p_shop_id
    order by n.created_at desc, n.id desc
    limit least(greatest(coalesce(p_limit, 30), 1), 100)
  ) x;
  return jsonb_build_object('unread', v_unread, 'items', v_items);
end $$;

-- p_ids nulo = marcar todas da barbearia como lidas
create or replace function public.shop_notifications_mark_read(p_shop_id uuid, p_ids bigint[] default null)
returns int language plpgsql volatile security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid()); v_count int;
begin
  if v_uid is null or not private.can_access_shop(p_shop_id) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  insert into public.shop_notification_reads (notification_id, user_id)
  select n.id, v_uid from public.shop_notifications n
  where n.barbershop_id = p_shop_id and (p_ids is null or n.id = any(p_ids))
  on conflict do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

revoke all on function public.shop_notifications_list(uuid, int) from public, anon;
revoke all on function public.shop_notifications_mark_read(uuid, bigint[]) from public, anon;
grant execute on function public.shop_notifications_list(uuid, int) to authenticated, service_role;
grant execute on function public.shop_notifications_mark_read(uuid, bigint[]) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- Realtime (sino atualiza sem recarregar)
-- ---------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                     and schemaname = 'public' and tablename = 'shop_notifications') then
    alter publication supabase_realtime add table public.shop_notifications;
  end if;
end $$;
