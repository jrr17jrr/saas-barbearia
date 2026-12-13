-- =====================================================================
-- BarberSaaS · 12 · push_subscriptions: colunas legadas de chaves
--
-- Causa do erro em produção ("null value in column auth_key ... violates
-- not-null constraint"): a tabela public.push_subscriptions do banco real é
-- anterior às migrations e tem a coluna legada auth_key NOT NULL (e pode ter
-- p256dh_key). A migration 05 criou/usa as colunas p256dh e auth, que são as
-- lidas pelo envio (dispatch_targets). O RPC save_push_subscription grava em
-- p256dh/auth e deixava auth_key vazia → o INSERT era recusado.
--
-- Correção (sem remover NOT NULL, a chave auth é obrigatória no Web Push):
--  * trigger BEFORE INSERT/UPDATE mantém as colunas legadas e as atuais
--    sempre iguais (auth ↔ auth_key, p256dh ↔ p256dh_key), qualquer que seja
--    o caminho de gravação;
--  * backfill das subscriptions já existentes (nenhuma linha é apagada);
--  * genérico: se a coluna legada não existir, nada muda.
-- Idempotente: pode ser executada mais de uma vez.
-- =====================================================================

create or replace function private.push_subscriptions_sync_keys()
returns trigger language plpgsql set search_path = '' as $$
declare
  j jsonb := to_jsonb(new);
  pair text[];
begin
  foreach pair slice 1 in array array[array['auth', 'auth_key'], array['p256dh', 'p256dh_key']] loop
    if j ? pair[2] then
      if nullif(j ->> pair[1], '') is not null then
        j := j || jsonb_build_object(pair[2], j -> pair[1]);   -- atual → legado
      elsif nullif(j ->> pair[2], '') is not null then
        j := j || jsonb_build_object(pair[1], j -> pair[2]);   -- legado → atual
      end if;
    end if;
  end loop;
  new := jsonb_populate_record(new, j);
  return new;
end $$;
revoke all on function private.push_subscriptions_sync_keys() from public, anon, authenticated;

drop trigger if exists push_subscriptions_sync_keys on public.push_subscriptions;
create trigger push_subscriptions_sync_keys before insert or update on public.push_subscriptions
  for each row execute function private.push_subscriptions_sync_keys();

-- Backfill: subscriptions antigas gravadas só nas colunas legadas passam a
-- ser enviadas; as atuais ganham o espelho legado.
do $$
declare pair text[];
begin
  foreach pair slice 1 in array array[array['auth', 'auth_key'], array['p256dh', 'p256dh_key']] loop
    if exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = 'push_subscriptions' and column_name = pair[2]) then
      execute format('update public.push_subscriptions set %1$I = %2$I where coalesce(%1$I, '''') = '''' and coalesce(%2$I, '''') <> ''''', pair[1], pair[2]);
      execute format('update public.push_subscriptions set %2$I = %1$I where coalesce(%2$I, '''') = '''' and coalesce(%1$I, '''') <> ''''', pair[1], pair[2]);
    end if;
  end loop;
end $$;
