-- =====================================================================
-- BarberSaaS · 10 · Envio de push pela aplicação (Vercel), padrão VS Planner
--
-- Antes: pg_cron/pg_net → Edge Function push-dispatch (VAPID nos Secrets do Supabase).
-- Agora:  pg_cron/pg_net → POST {app_url}/api/push/dispatch/ (Vercel Function), que assina
--         o Web Push com as chaves VAPID das variáveis de ambiente da Vercel.
--
-- Não muda: notification_outbox, push_subscriptions, preferências, deduplicação
-- (dedupe_key + notification_deliveries), retry/backoff, lembretes, Cron de manutenção,
-- isolamento por barbearia (dispatch_targets) e o segredo barbersaas_dispatch_secret do Vault,
-- que agora vai no header Authorization: Bearer para a rota da Vercel.
-- Idempotente: pode rodar mais de uma vez.
-- =====================================================================

insert into private.app_config (key, value) values ('app_url', 'https://saas-barbearia-swart.vercel.app')
on conflict (key) do nothing;

-- Acorda o envio na aplicação (pg_net assíncrono; nunca bloqueia a reserva).
-- A URL termina em barra: o projeto usa trailingSlash e o pg_net não segue redirecionamentos.
create or replace function private.wake_dispatcher()
returns void language plpgsql security definer set search_path = '' as $$
declare v_url text; v_secret text;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_net') then return; end if;
  select value into v_url from private.app_config where key = 'app_url';
  begin
    execute 'select decrypted_secret from vault.decrypted_secrets where name = $1 limit 1' into v_secret using 'barbersaas_dispatch_secret';
  exception when others then return;
  end;
  if v_url is null or v_secret is null then return; end if;
  execute 'select net.http_post(url := $1, headers := $2, body := $3, timeout_milliseconds := 30000)'
    using rtrim(v_url, '/') || '/api/push/dispatch/',
          jsonb_build_object('content-type', 'application/json', 'authorization', 'Bearer ' || v_secret,
                             'x-barbersaas-source', 'supabase'),
          '{"source":"db"}'::jsonb;
exception when others then
  raise warning 'wake_dispatcher falhou: %', sqlerrm;
end $$;

-- Auto-configuração chamada pelo servidor de PRODUÇÃO (service_role): grava a URL da
-- aplicação e garante os jobs do pg_cron ativos. Devolve o que mudou (sem segredos).
create or replace function public.dispatch_configure(p_url text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_old text; v_out jsonb := '{}'::jsonb; v_job bigint; v_active boolean;
begin
  if p_url is null or p_url !~ '^https://[A-Za-z0-9.-]+$' then
    raise exception 'INVALID_URL' using errcode = '22023'; end if;
  select value into v_old from private.app_config where key = 'app_url';
  if v_old is distinct from p_url then
    insert into private.app_config (key, value) values ('app_url', p_url)
    on conflict (key) do update set value = excluded.value;
    v_out := v_out || jsonb_build_object('app_url', 'updated');
  else
    v_out := v_out || jsonb_build_object('app_url', 'ok');
  end if;
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      execute 'select jobid, active from cron.job where jobname = $1' into v_job, v_active using 'barbersaas-notifications';
      if v_job is null then
        execute 'select cron.schedule($1, $2, $3)' using 'barbersaas-notifications', '* * * * *', 'select private.run_notification_cycle()';
        v_out := v_out || jsonb_build_object('cron_notifications', 'created');
      elsif not v_active then
        execute 'select cron.alter_job(job_id := $1, active := true)' using v_job;
        v_out := v_out || jsonb_build_object('cron_notifications', 'activated');
      else
        v_out := v_out || jsonb_build_object('cron_notifications', 'ok');
      end if;
      v_job := null;
      execute 'select jobid from cron.job where jobname = $1' into v_job using 'barbersaas-maintenance';
      if v_job is null then
        execute 'select cron.schedule($1, $2, $3)' using 'barbersaas-maintenance', '17 6 * * *', 'select private.maintenance()';
        v_out := v_out || jsonb_build_object('cron_maintenance', 'created');
      else
        v_out := v_out || jsonb_build_object('cron_maintenance', 'ok');
      end if;
    exception when others then
      v_out := v_out || jsonb_build_object('cron_error', left(sqlerrm, 200));
    end;
  end if;
  return v_out;
end $$;

-- Saúde do envio (service_role): configuração, jobs, fila e últimas respostas HTTP.
-- Somente booleanos, nomes e contagens: nenhum valor de segredo, endpoint ou dado de cliente.
create or replace function public.dispatch_status()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_url text; v jsonb; v_secret boolean := false; v_jobs jsonb := '[]'::jsonb; v_fail int; v_http jsonb := '[]'::jsonb;
begin
  select value into v_url from private.app_config where key = 'app_url';
  begin
    execute 'select exists (select 1 from vault.secrets where name = $1)' into v_secret using 'barbersaas_dispatch_secret';
  exception when others then v_secret := false;
  end;
  v := jsonb_build_object(
    'app_url', v_url,
    'dispatch_target', case when v_url is null then null else rtrim(v_url, '/') || '/api/push/dispatch/' end,
    'secret_present', coalesce(v_secret, false),
    'pg_cron', exists (select 1 from pg_extension where extname = 'pg_cron'),
    'pg_net', exists (select 1 from pg_extension where extname = 'pg_net'),
    'pending_due', (select count(*) from public.notification_outbox where status = 'pending' and next_attempt_at <= now()),
    'processing', (select count(*) from public.notification_outbox where status = 'processing'),
    'oldest_pending_minutes', (select floor(extract(epoch from now() - min(created_at)) / 60)::int
                                 from public.notification_outbox where status = 'pending' and next_attempt_at <= now()),
    'sent_24h', (select count(*) from public.notification_outbox where status = 'sent' and processed_at > now() - interval '24 hours'),
    'failed_24h', (select count(*) from public.notification_outbox where status = 'failed' and processed_at > now() - interval '24 hours'),
    'subscriptions', (select count(*) from public.push_subscriptions));
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      execute $q$select coalesce(jsonb_agg(jsonb_build_object('name', jobname, 'schedule', schedule, 'active', active) order by jobname), '[]'::jsonb)
                 from cron.job where jobname like 'barbersaas-%'$q$ into v_jobs;
      execute $q$select count(*) from cron.job_run_details d join cron.job j on j.jobid = d.jobid
                 where j.jobname like 'barbersaas-%' and d.status <> 'succeeded' and d.start_time > now() - interval '1 hour'$q$ into v_fail;
    exception when others then null;
    end;
  end if;
  if exists (select 1 from pg_extension where extname = 'pg_net') then
    begin
      execute $q$select coalesce(jsonb_agg(x.status_code order by x.created desc), '[]'::jsonb)
                 from (select status_code, created from net._http_response order by created desc limit 5) x$q$ into v_http;
    exception when others then null;
    end;
  end if;
  return v || jsonb_build_object('jobs', v_jobs, 'cron_failures_1h', v_fail, 'http_last', v_http);
end $$;

revoke all on function public.dispatch_configure(text) from public, anon, authenticated;
revoke all on function public.dispatch_status() from public, anon, authenticated;
grant execute on function public.dispatch_configure(text) to service_role;
grant execute on function public.dispatch_status() to service_role;

-- O segredo do Vault agora autentica o Cron/pg_net na rota da Vercel.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'supabase_vault') then
    perform vault.update_secret(id, new_description := 'BarberSaaS: autentica o Cron/pg_net na rota /api/push/dispatch/ da Vercel')
    from vault.secrets where name = 'barbersaas_dispatch_secret';
  end if;
exception when others then null;
end $$;

-- Acorda o envio uma vez: o que estava parado na fila (VAPID ausente na Edge Function) sai agora.
select private.wake_dispatcher();
