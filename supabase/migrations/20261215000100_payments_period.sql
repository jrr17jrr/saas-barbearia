-- =====================================================================
-- VS Agenda · 14 · Conclusão de atendimento com forma de pagamento,
-- dashboard por período e faturamento centralizado.
--
-- Regra de faturamento (inalterada e agora centralizada em private.shop_revenue):
--   * SOMENTE atendimentos com status 'completed' são receita;
--   * agendado/confirmado, cancelado e falta nunca somam;
--   * valor da receita = valor registrado na conclusão (paid_amount) ou,
--     para concluídos antigos sem esse registro, o preço do agendamento.
-- Não há tabela de lançamentos: a receita é o próprio atendimento concluído,
-- então concluir de novo não pode gerar receita duplicada.
--
-- Dados existentes: nenhum agendamento muda de status; colunas novas nascem
-- nulas (concluídos antigos aparecem como "Não informado").
-- Idempotente; depende das migrations 01–13.
-- =====================================================================

alter table public.appointments add column if not exists payment_method text;
alter table public.appointments add column if not exists paid_amount numeric(10,2);

alter table public.appointments drop constraint if exists appointments_payment_method_check;
alter table public.appointments add constraint appointments_payment_method_check
  check (payment_method is null or payment_method in ('pix', 'cash', 'debit', 'credit', 'other'));
alter table public.appointments drop constraint if exists appointments_paid_amount_check;
alter table public.appointments add constraint appointments_paid_amount_check
  check (paid_amount is null or (paid_amount >= 0 and paid_amount <= 100000));
-- pagamento só existe em atendimento concluído
alter table public.appointments drop constraint if exists appointments_payment_completed_check;
alter table public.appointments add constraint appointments_payment_completed_check
  check (status = 'completed' or (payment_method is null and paid_amount is null));

-- Ao sair de "concluído" (ex.: voltar para confirmado) o pagamento é descartado,
-- para a receita não continuar contando nem ficar "presa" numa nova conclusão.
create or replace function private.appointments_status_stamp()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    new.cancelled_at := case when new.status = 'cancelled' then coalesce(new.cancelled_at, now()) end;
    new.completed_at := case when new.status = 'completed' then coalesce(new.completed_at, now()) end;
    new.no_show_at   := case when new.status = 'no_show' then coalesce(new.no_show_at, now()) end;
    if new.status <> 'completed' then
      new.payment_method := null;
      new.paid_amount := null;
    end if;
  end if;
  return new;
end $$;

create index if not exists appointments_shop_status_starts_idx on public.appointments (barbershop_id, status, starts_at);

-- ---------------------------------------------------------------------
-- Períodos (mesma definição para Dashboard e Financeiro)
--   today | yesterday | week (segunda a domingo) | month (mês inteiro) | custom
-- ---------------------------------------------------------------------
create or replace function private.period_bounds(p_tz text, p_period text, p_from date default null, p_to date default null,
  out v_from date, out v_to date)
language plpgsql stable set search_path = '' as $$
declare v_today date := (now() at time zone p_tz)::date;
begin
  case coalesce(p_period, 'today')
    when 'today' then v_from := v_today; v_to := v_today;
    when 'yesterday' then v_from := v_today - 1; v_to := v_today - 1;
    when 'week' then v_from := date_trunc('week', v_today)::date; v_to := v_from + 6;
    when 'month' then v_from := date_trunc('month', v_today)::date; v_to := (date_trunc('month', v_today) + interval '1 month')::date - 1;
    when 'custom' then v_from := p_from; v_to := p_to;
    else raise exception 'INVALID_PERIOD' using errcode = '22023';
  end case;
  if v_from is null or v_to is null or v_to < v_from or v_to - v_from > 400 then
    raise exception 'INVALID_RANGE' using errcode = '22023';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- Faturamento realizado: ÚNICA regra usada por Dashboard e Financeiro
-- p_method: null (todas) | pix | cash | debit | credit | other | none (sem forma registrada)
-- ---------------------------------------------------------------------
create or replace function private.shop_revenue(p_shop uuid, p_f timestamptz, p_t timestamptz, p_method text default null)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'total', coalesce(sum(coalesce(a.paid_amount, a.price)), 0),
    'count', count(*),
    'by_method', jsonb_build_object(
      'pix',    jsonb_build_object('revenue', coalesce(sum(coalesce(a.paid_amount, a.price)) filter (where a.payment_method = 'pix'), 0),    'count', count(*) filter (where a.payment_method = 'pix')),
      'cash',   jsonb_build_object('revenue', coalesce(sum(coalesce(a.paid_amount, a.price)) filter (where a.payment_method = 'cash'), 0),   'count', count(*) filter (where a.payment_method = 'cash')),
      'debit',  jsonb_build_object('revenue', coalesce(sum(coalesce(a.paid_amount, a.price)) filter (where a.payment_method = 'debit'), 0),  'count', count(*) filter (where a.payment_method = 'debit')),
      'credit', jsonb_build_object('revenue', coalesce(sum(coalesce(a.paid_amount, a.price)) filter (where a.payment_method = 'credit'), 0), 'count', count(*) filter (where a.payment_method = 'credit')),
      'other',  jsonb_build_object('revenue', coalesce(sum(coalesce(a.paid_amount, a.price)) filter (where a.payment_method = 'other'), 0),  'count', count(*) filter (where a.payment_method = 'other')),
      'none',   jsonb_build_object('revenue', coalesce(sum(coalesce(a.paid_amount, a.price)) filter (where a.payment_method is null), 0),   'count', count(*) filter (where a.payment_method is null))))
  from public.appointments a
  where a.barbershop_id = p_shop and a.status = 'completed' and a.starts_at >= p_f and a.starts_at < p_t
    and (p_method is null or coalesce(a.payment_method, 'none') = p_method);
$$;

create or replace function private.check_payment_filter(p_method text)
returns void language plpgsql immutable set search_path = '' as $$
begin
  if p_method is not null and p_method not in ('pix', 'cash', 'debit', 'credit', 'other', 'none') then
    raise exception 'INVALID_PAYMENT_METHOD' using errcode = '22023';
  end if;
end $$;

revoke execute on function private.period_bounds(text, text, date, date) from public, anon, authenticated;
revoke execute on function private.shop_revenue(uuid, timestamptz, timestamptz, text) from public, anon, authenticated;
revoke execute on function private.check_payment_filter(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Concluir atendimento (idempotente)
--   * confirmado → concluído com valor e forma de pagamento;
--   * já concluído → nada muda (sem receita duplicada), devolve o registro atual;
--   * cancelado/falta → recusado (reativar antes, pelo "Gerenciar").
-- ---------------------------------------------------------------------
create or replace function public.complete_appointment(p_appointment_id uuid, p_payment_method text, p_amount numeric default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_a public.appointments;
begin
  if p_payment_method is null or p_payment_method not in ('pix', 'cash', 'debit', 'credit', 'other') then
    raise exception 'INVALID_PAYMENT_METHOD' using errcode = '22023'; end if;
  if p_amount is not null and (p_amount < 0 or p_amount > 100000) then
    raise exception 'INVALID_AMOUNT' using errcode = '22023'; end if;
  select * into v_a from public.appointments where id = p_appointment_id for update;
  if not found or not private.can_access_shop(v_a.barbershop_id) then
    raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  if v_a.status = 'completed' then
    return to_jsonb(v_a) || jsonb_build_object('already_completed', true);
  end if;
  if v_a.status <> 'confirmed' then
    raise exception 'INVALID_STATUS' using errcode = '22023'; end if;
  update public.appointments set status = 'completed', payment_method = p_payment_method,
    paid_amount = round(coalesce(p_amount, v_a.price), 2)
  where id = v_a.id returning * into v_a;
  insert into public.audit_log (actor_id, barbershop_id, action, details)
  values ((select auth.uid()), v_a.barbershop_id, 'appointment.complete',
    jsonb_build_object('appointment_id', v_a.id, 'payment_method', v_a.payment_method, 'amount', v_a.paid_amount));
  return to_jsonb(v_a) || jsonb_build_object('already_completed', false);
end $$;

-- ---------------------------------------------------------------------
-- Dashboard por período (cards)
-- ---------------------------------------------------------------------
create or replace function public.shop_dashboard_period(p_shop_id uuid, p_period text default 'today', p_from date default null, p_to date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_fin boolean := private.can_manage_shop(p_shop_id); v_tz text; v_from date; v_to date;
  v_f timestamptz; v_t timestamptz; v_pf timestamptz; v_rev jsonb;
begin
  if not private.can_access_shop(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select timezone into v_tz from public.barbershops where id = p_shop_id;
  select b.v_from, b.v_to into v_from, v_to from private.period_bounds(v_tz, p_period, p_from, p_to) b;
  v_f := v_from::timestamp at time zone v_tz; v_t := (v_to + 1)::timestamp at time zone v_tz;
  -- período anterior de mesmo tamanho (comparação do card de agendamentos)
  v_pf := (v_from - (v_to - v_from + 1))::timestamp at time zone v_tz;
  if v_fin then v_rev := private.shop_revenue(p_shop_id, v_f, v_t); end if;

  return jsonb_build_object(
    'period', coalesce(p_period, 'today'), 'from', v_from, 'to', v_to, 'finance_visible', v_fin,
    'appointments', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_f and starts_at < v_t and status <> 'cancelled'),
    'appointments_prev', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_pf and starts_at < v_f and status <> 'cancelled'),
    'confirmed', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_f and starts_at < v_t and status = 'confirmed'),
    'completed', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_f and starts_at < v_t and status = 'completed'),
    'cancelled', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_f and starts_at < v_t and status = 'cancelled'),
    'no_show', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_f and starts_at < v_t and status = 'no_show'),
    'revenue', case when v_fin then v_rev -> 'total' end,
    'revenue_count', case when v_fin then v_rev -> 'count' end,
    'clients_served', (select count(distinct client_id) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_f and starts_at < v_t and status in ('confirmed', 'completed')),
    'clients_total', (select count(*) from public.clients where barbershop_id = p_shop_id),
    'top_service', (select jsonb_build_object('name', coalesce(service_name, 'Serviço'), 'count', count(*)) from public.appointments
       where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_f and starts_at < v_t
       group by service_name order by count(*) desc, service_name limit 1),
    'top_professional', (select jsonb_build_object('name', p.name, 'count', count(*)) from public.appointments a
       join public.professionals p on p.id = a.professional_id
       where a.barbershop_id = p_shop_id and a.status = 'completed' and a.starts_at >= v_f and a.starts_at < v_t
       group by p.name order by count(*) desc, p.name limit 1)
  );
end $$;

-- ---------------------------------------------------------------------
-- Dashboard geral (listas e resumo financeiro): receita pela regra central
-- ---------------------------------------------------------------------
create or replace function public.shop_dashboard(p_shop_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_fin boolean := private.can_manage_shop(p_shop_id); v_tz text; v_today date; v_d0 timestamptz; v_d1 timestamptz;
  v_m0 timestamptz; v_m1 timestamptz; v_w0 timestamptz; v_w1 timestamptz;
begin
  if not private.can_access_shop(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select timezone into v_tz from public.barbershops where id = p_shop_id;
  v_today := (now() at time zone v_tz)::date;
  v_d0 := v_today::timestamp at time zone v_tz; v_d1 := (v_today + 1)::timestamp at time zone v_tz;
  select b.v_from::timestamp at time zone v_tz, (b.v_to + 1)::timestamp at time zone v_tz into v_w0, v_w1 from private.period_bounds(v_tz, 'week') b;
  select b.v_from::timestamp at time zone v_tz, (b.v_to + 1)::timestamp at time zone v_tz into v_m0, v_m1 from private.period_bounds(v_tz, 'month') b;

  return jsonb_build_object(
    'today', v_today, 'finance_visible', v_fin,
    'today_total', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_d0 and starts_at < v_d1 and status <> 'cancelled'),
    'today_confirmed', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_d0 and starts_at < v_d1 and status = 'confirmed'),
    'today_completed', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_d0 and starts_at < v_d1 and status = 'completed'),
    'yesterday_total', (select count(*) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_d0 - interval '1 day' and starts_at < v_d0 and status <> 'cancelled'),
    'upcoming_count', (select count(*) from public.appointments where barbershop_id = p_shop_id and status = 'confirmed' and starts_at >= now()),
    'clients_total', (select count(*) from public.clients where barbershop_id = p_shop_id),
    'clients_month', (select count(distinct client_id) from public.appointments where barbershop_id = p_shop_id and starts_at >= v_m0 and starts_at < v_m1 and status in ('confirmed','completed')),
    'revenue_today', case when v_fin then private.shop_revenue(p_shop_id, v_d0, v_d1) -> 'total' end,
    'revenue_week', case when v_fin then private.shop_revenue(p_shop_id, v_w0, v_w1) -> 'total' end,
    'revenue_month', case when v_fin then private.shop_revenue(p_shop_id, v_m0, v_m1) -> 'total' end,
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
-- Financeiro: período + filtro por forma de pagamento + divisão por forma
-- (a assinatura antiga de 3 parâmetros é substituída; chamadas com
--  p_shop_id/p_from/p_to continuam funcionando)
-- ---------------------------------------------------------------------
drop function if exists public.shop_finance(uuid, date, date);
create or replace function public.shop_finance(p_shop_id uuid, p_from date default null, p_to date default null, p_method text default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_tz text; v_today date; v_from date; v_to date; v_f timestamptz; v_t timestamptz;
  v_w0 timestamptz; v_w1 timestamptz; v_m0 timestamptz; v_m1 timestamptz; v_rev jsonb;
begin
  if not private.can_manage_shop(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  perform private.check_payment_filter(p_method);
  select timezone into v_tz from public.barbershops where id = p_shop_id;
  v_today := (now() at time zone v_tz)::date;
  v_from := coalesce(p_from, date_trunc('month', v_today)::date);
  v_to := coalesce(p_to, v_today);
  if v_to < v_from or v_to - v_from > 400 then raise exception 'INVALID_RANGE' using errcode = '22023'; end if;
  v_f := v_from::timestamp at time zone v_tz; v_t := (v_to + 1)::timestamp at time zone v_tz;
  select b.v_from::timestamp at time zone v_tz, (b.v_to + 1)::timestamp at time zone v_tz into v_w0, v_w1 from private.period_bounds(v_tz, 'week') b;
  select b.v_from::timestamp at time zone v_tz, (b.v_to + 1)::timestamp at time zone v_tz into v_m0, v_m1 from private.period_bounds(v_tz, 'month') b;
  v_rev := private.shop_revenue(p_shop_id, v_f, v_t);

  return jsonb_build_object(
    'from', v_from, 'to', v_to, 'method', p_method,
    'revenue_today', private.shop_revenue(p_shop_id, v_today::timestamp at time zone v_tz, (v_today + 1)::timestamp at time zone v_tz) -> 'total',
    'revenue_week', private.shop_revenue(p_shop_id, v_w0, v_w1) -> 'total',
    'revenue_month', private.shop_revenue(p_shop_id, v_m0, v_m1) -> 'total',
    'revenue_prev_month', private.shop_revenue(p_shop_id, (date_trunc('month', v_today) - interval '1 month')::timestamp at time zone v_tz, v_m0) -> 'total',
    -- divisão do período por forma de pagamento (sempre todas as formas)
    'total_all_methods', v_rev -> 'total',
    'by_method', v_rev -> 'by_method',
    'period', (select jsonb_build_object(
        'revenue', coalesce(sum(coalesce(paid_amount, price)) filter (where status = 'completed' and (p_method is null or coalesce(payment_method, 'none') = p_method)), 0),
        'completed', count(*) filter (where status = 'completed' and (p_method is null or coalesce(payment_method, 'none') = p_method)),
        'cancelled', count(*) filter (where status = 'cancelled'),
        'no_show', count(*) filter (where status = 'no_show'),
        'confirmed', count(*) filter (where status = 'confirmed'),
        'expected', coalesce(sum(price) filter (where status = 'confirmed'), 0),
        'avg_ticket', coalesce(round(avg(coalesce(paid_amount, price)) filter (where status = 'completed' and (p_method is null or coalesce(payment_method, 'none') = p_method)), 2), 0))
      from public.appointments where barbershop_id = p_shop_id and starts_at >= v_f and starts_at < v_t),
    'by_day', coalesce((select jsonb_agg(jsonb_build_object('date', d, 'revenue', r, 'count', c) order by d) from (
        select (starts_at at time zone v_tz)::date d, sum(coalesce(paid_amount, price)) r, count(*) c from public.appointments
        where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_f and starts_at < v_t
          and (p_method is null or coalesce(payment_method, 'none') = p_method) group by 1) x), '[]'::jsonb),
    'by_service', coalesce((select jsonb_agg(jsonb_build_object('name', n, 'revenue', r, 'count', c) order by r desc) from (
        select coalesce(service_name, 'Serviço') n, sum(coalesce(paid_amount, price)) r, count(*) c from public.appointments
        where barbershop_id = p_shop_id and status = 'completed' and starts_at >= v_f and starts_at < v_t
          and (p_method is null or coalesce(payment_method, 'none') = p_method) group by 1) x), '[]'::jsonb),
    'by_professional', coalesce((select jsonb_agg(jsonb_build_object('name', n, 'revenue', r, 'count', c) order by r desc) from (
        select p.name n, sum(coalesce(a.paid_amount, a.price)) r, count(*) c from public.appointments a join public.professionals p on p.id = a.professional_id
        where a.barbershop_id = p_shop_id and a.status = 'completed' and a.starts_at >= v_f and a.starts_at < v_t
          and (p_method is null or coalesce(a.payment_method, 'none') = p_method) group by 1) x), '[]'::jsonb),
    'history', coalesce((select jsonb_agg(x order by x.starts_at desc) from (
        select a.id, a.starts_at, a.client_name, a.service_name, a.price, a.status, a.payment_method,
          case when a.status = 'completed' then coalesce(a.paid_amount, a.price) end as amount, p.name as professional_name
        from public.appointments a left join public.professionals p on p.id = a.professional_id
        where a.barbershop_id = p_shop_id and a.starts_at >= v_f and a.starts_at < v_t
          and (case when p_method is null then a.status in ('completed','cancelled','no_show')
                    else a.status = 'completed' and coalesce(a.payment_method, 'none') = p_method end)
        order by a.starts_at desc limit 200) x), '[]'::jsonb),
    'monthly', coalesce((select jsonb_agg(jsonb_build_object('month', m, 'revenue', r, 'count', c) order by m) from (
        select to_char(date_trunc('month', starts_at at time zone v_tz), 'YYYY-MM') m, sum(coalesce(paid_amount, price)) r, count(*) c
        from public.appointments where barbershop_id = p_shop_id and status = 'completed'
          and starts_at >= (date_trunc('month', v_today) - interval '5 months')::timestamp at time zone v_tz
        group by 1) x), '[]'::jsonb)
  );
end $$;

-- ---------------------------------------------------------------------
-- Clientes: "total gasto" pelo mesmo valor da receita
-- ---------------------------------------------------------------------
create or replace function public.shop_clients(p_shop_id uuid, p_search text default null, p_limit int default 200)
returns table(id uuid, name text, whatsapp text, phone text, notes text, created_at timestamptz,
  visits_count bigint, total_spent numeric, first_visit_at timestamptz, last_visit_at timestamptz,
  next_appointment_at timestamptz, no_show_count bigint, favorite_service text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.can_access_shop(p_shop_id) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  return query
  select c.id, c.name, c.whatsapp, c.phone, c.notes, c.created_at,
    count(a.id) filter (where a.status = 'completed'),
    coalesce(sum(coalesce(a.paid_amount, a.price)) filter (where a.status = 'completed'), 0),
    min(a.starts_at) filter (where a.status = 'completed'),
    max(a.starts_at) filter (where a.status = 'completed'),
    min(a.starts_at) filter (where a.status = 'confirmed' and a.starts_at > now()),
    count(a.id) filter (where a.status = 'no_show'),
    (select a2.service_name from public.appointments a2 where a2.client_id = c.id and a2.status = 'completed'
      group by a2.service_name order by count(*) desc limit 1)
  from public.clients c
  left join public.appointments a on a.client_id = c.id
  where c.barbershop_id = p_shop_id
    and (p_search is null or p_search = '' or c.name ilike '%' || p_search || '%'
         or (regexp_replace(p_search, '\D', '', 'g') <> '' and c.whatsapp like '%' || regexp_replace(p_search, '\D', '', 'g') || '%'))
  group by c.id
  order by count(a.id) filter (where a.status = 'completed') desc, c.name
  limit least(greatest(coalesce(p_limit, 200), 1), 1000);
end $$;

revoke execute on function public.complete_appointment(uuid, text, numeric) from public, anon;
revoke execute on function public.shop_dashboard_period(uuid, text, date, date) from public, anon;
revoke execute on function public.shop_dashboard(uuid) from public, anon;
revoke execute on function public.shop_finance(uuid, date, date, text) from public, anon;
grant execute on function public.complete_appointment(uuid, text, numeric) to authenticated, service_role;
grant execute on function public.shop_dashboard_period(uuid, text, date, date) to authenticated, service_role;
grant execute on function public.shop_dashboard(uuid) to authenticated, service_role;
grant execute on function public.shop_finance(uuid, date, date, text) to authenticated, service_role;
grant execute on function public.shop_clients(uuid, text, int) to authenticated, service_role;

notify pgrst, 'reload schema';
