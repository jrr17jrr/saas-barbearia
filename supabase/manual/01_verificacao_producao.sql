-- =====================================================================
-- BarberSaaS: verificação do banco de produção (SOMENTE LEITURA)
-- Supabase Dashboard → SQL Editor → New query → colar → Run.
-- Não altera nada. Cada bloco devolve uma linha "item | ok | detalhe".
-- Esperado: todas as linhas com ok = true.
-- =====================================================================
with checks(item, ok, detalhe) as (
  -- Migrations 07–09: funções-chave existem
  select 'migration 07 (enum→text): colunas status/plan/role são text',
         not exists (select 1 from information_schema.columns
                     where table_schema = 'public' and column_name in ('status','plan','role')
                       and table_name in ('barbershops','barbershop_members') and data_type <> 'text'),
         (select string_agg(table_name || '.' || column_name || '=' || data_type, ', ')
            from information_schema.columns where table_schema = 'public'
             and column_name in ('status','plan','role') and table_name in ('barbershops','barbershop_members'))
  union all
  select 'migration 08: shop_members/svc_add_member', to_regprocedure('public.shop_members(uuid)') is not null
         and exists (select 1 from pg_proc where proname = 'svc_add_member'), null
  union all
  select 'migration 09: admin_delete_barbershop', exists (select 1 from pg_proc where proname = 'admin_delete_barbershop'), null
  union all
  -- Proteção contra conflito de horário no banco
  select 'constraint appointments_no_overlap', exists (select 1 from pg_constraint where conname = 'appointments_no_overlap'), null
  union all
  -- RLS em todas as tabelas do schema public
  select 'RLS ligado em todas as tabelas public',
         not exists (select 1 from pg_tables where schemaname = 'public' and not rowsecurity),
         (select string_agg(tablename, ', ') from pg_tables where schemaname = 'public' and not rowsecurity)
  union all
  -- Extensões
  select 'extensões pg_cron, pg_net, supabase_vault, btree_gist',
         (select count(*) from pg_extension where extname in ('pg_cron','pg_net','supabase_vault','btree_gist')) = 4,
         (select string_agg(extname, ', ') from pg_extension where extname in ('pg_cron','pg_net','supabase_vault','btree_gist'))
  union all
  -- Vault: segredo que autentica o Cron/pg_net na rota /api/push/dispatch/ da Vercel
  select 'vault: barbersaas_dispatch_secret', exists (select 1 from vault.secrets where name = 'barbersaas_dispatch_secret'), null
  union all
  select 'migration 10: pg_net acorda a Vercel (/api/push/dispatch/), não a Edge Function',
         pg_get_functiondef('private.wake_dispatcher()'::regprocedure) like '%/api/push/dispatch/%'
           and to_regprocedure('public.dispatch_status()') is not null,
         (select value from private.app_config where key = 'app_url')
  union all
  -- Cron
  select 'cron barbersaas-notifications (* * * * *)', exists (select 1 from cron.job where jobname = 'barbersaas-notifications' and active), null
  union all
  select 'cron barbersaas-maintenance', exists (select 1 from cron.job where jobname = 'barbersaas-maintenance' and active), null
  union all
  select 'cron: últimas 10 execuções sem falha',
         not exists (select 1 from (select status from cron.job_run_details d join cron.job j using (jobid)
                                    where j.jobname like 'barbersaas-%' order by d.start_time desc limit 10) x where status <> 'succeeded'),
         (select string_agg(status || ' ' || to_char(start_time, 'DD/MM HH24:MI'), ', ')
            from (select d.status, d.start_time from cron.job_run_details d join cron.job j using (jobid)
                   where j.jobname like 'barbersaas-%' order by d.start_time desc limit 5) y)
  union all
  -- Fila de notificações: nada preso há mais de 10 min
  select 'notification_outbox sem pendências antigas (>10 min)',
         not exists (select 1 from public.notification_outbox where status = 'pending' and created_at < now() - interval '10 minutes'),
         (select string_agg(status || '=' || n, ', ') from (select status, count(*) n from public.notification_outbox group by 1) s)
  union all
  select 'pg_net: última resposta da Vercel /api/push/dispatch/ (200 ok; 401 segredo; 503 VAPID/service role na Vercel)',
         coalesce((select status_code = 200 from net._http_response order by id desc limit 1), true),
         (select string_agg(coalesce(status_code::text, 'erro') || ' ' || left(coalesce(content::text, error_msg, ''), 60), ' | ')
            from (select status_code, content, error_msg from net._http_response order by id desc limit 3) r)
  union all
  select 'push_subscriptions (ativas)', true, (select count(*)::text from public.push_subscriptions)
  union all
  -- Realtime
  select 'realtime: appointments na publicação supabase_realtime',
         exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'appointments'), null
  union all
  -- Storage
  select 'storage: bucket shop-assets público', exists (select 1 from storage.buckets where id = 'shop-assets' and public), null
  union all
  select 'storage: policies insert/update/delete de shop-assets',
         (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'shop-assets%') >= 3,
         (select string_agg(policyname, ', ') from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'shop-assets%')
  union all
  -- Admin DEV
  select 'platform_admins: exatamente 1 conta', (select count(*) from public.platform_admins) = 1,
         (select string_agg(u.email, ', ') from public.platform_admins pa join auth.users u on u.id = pa.user_id)
  union all
  -- Funções SECURITY DEFINER sem search_path fixo (não deve haver)
  select 'SECURITY DEFINER com search_path fixo',
         not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                     where n.nspname in ('public','private') and p.prosecdef
                       and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')),
         (select string_agg(p.proname, ', ') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname in ('public','private') and p.prosecdef
             and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%'))
  union all
  -- anon só executa as 3 RPCs públicas (+ is_platform_admin, que devolve false)
  select 'anon executa só RPCs públicas',
         not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                     where n.nspname = 'public' and p.prosecdef and has_function_privilege('anon', p.oid, 'execute')
                       and p.proname not in ('get_public_shop','get_available_slots','create_public_booking','is_platform_admin')),
         (select string_agg(p.proname, ', ') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.prosecdef and has_function_privilege('anon', p.oid, 'execute'))
)
select item, ok, detalhe from checks;

-- Agendamentos de homologação criados pelo assistente (para conferir/cancelar):
-- select id, client_name, starts_at at time zone 'America/Sao_Paulo' as inicio, status, source
-- from public.appointments where client_name ilike 'TESTE HOMOLOGACAO%' order by starts_at;
