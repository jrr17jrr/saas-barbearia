-- =====================================================================
-- BarberSaaS · 09 · Exclusão definitiva de barbearia (somente admin DEV)
--
-- Suspender = bloqueio temporário · Cancelar = encerra preservando dados ·
-- Excluir = remove a barbearia e TODOS os dados exclusivos dela.
--
-- Uma única função = uma única transação: qualquer erro desfaz tudo (sem exclusão parcial).
-- Exige o nome exato da barbearia como confirmação também no servidor.
-- Contas de login não são apagadas aqui (Auth exige a Admin API): os vínculos são revogados
-- e a função devolve as contas que ficaram sem nenhuma barbearia, para o backend remover.
-- Contas com acesso a outras barbearias e o admin DEV são sempre preservados.
-- Idempotente; depende das migrations 01–08.
-- =====================================================================

create or replace function public.admin_delete_barbershop(p_id uuid, p_confirm_name text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.barbershops;
  v_members uuid[];
  v_orphans uuid[];
  v_counts jsonb;
  v_files int := 0;
begin
  perform private.require_admin();
  select * into v from public.barbershops where id = p_id for update;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  if lower(trim(coalesce(p_confirm_name, ''))) <> lower(trim(v.name)) then
    raise exception 'CONFIRMATION_MISMATCH' using errcode = '22023';
  end if;

  select coalesce(array_agg(user_id), '{}') into v_members from public.barbershop_members where barbershop_id = p_id;

  v_counts := jsonb_build_object(
    'appointments', (select count(*) from public.appointments where barbershop_id = p_id),
    'clients', (select count(*) from public.clients where barbershop_id = p_id),
    'services', (select count(*) from public.services where barbershop_id = p_id),
    'professionals', (select count(*) from public.professionals where barbershop_id = p_id),
    'members', coalesce(array_length(v_members, 1), 0));

  -- Ordem explícita: agendamentos têm FK RESTRICT para clientes/serviços/profissionais
  delete from public.notification_outbox where barbershop_id = p_id;
  delete from public.push_subscriptions where barbershop_id = p_id;
  delete from public.notification_preferences where barbershop_id = p_id;
  delete from public.appointments where barbershop_id = p_id;
  delete from public.blocked_times where barbershop_id = p_id;
  delete from public.special_days where barbershop_id = p_id;
  delete from public.professional_hours where barbershop_id = p_id;
  delete from public.professional_services where barbershop_id = p_id;
  delete from public.professionals where barbershop_id = p_id;
  delete from public.services where barbershop_id = p_id;
  delete from public.business_hours where barbershop_id = p_id;
  delete from public.clients where barbershop_id = p_id;
  delete from public.barbershop_settings where barbershop_id = p_id;
  delete from public.barbershop_members where barbershop_id = p_id;
  delete from public.booking_rate_events where bucket like 'phone:' || p_id::text || ':%';
  -- Demais tabelas ligadas por FK (inclusive legadas) seguem o ON DELETE do banco;
  -- se alguma bloquear, a transação inteira é desfeita.
  delete from public.barbershops where id = p_id;

  -- Imagens da barbearia (logo/fotos). Se o Storage recusar exclusão direta via SQL,
  -- os arquivos ficam órfãos (não acessíveis pelo painel) e a exclusão segue.
  begin
    if exists (select 1 from information_schema.tables where table_schema = 'storage' and table_name = 'objects') then
      execute 'delete from storage.objects where bucket_id = ''shop-assets'' and name like $1' using p_id::text || '/%';
      get diagnostics v_files = row_count;
    end if;
  exception when others then
    raise log 'admin_delete_barbershop(%): arquivos do storage mantidos: %', p_id, sqlerrm;
    v_files := -1;
  end;

  -- Contas que ficaram sem nenhuma barbearia (nunca o admin DEV)
  select coalesce(array_agg(u), '{}') into v_orphans from unnest(v_members) u
  where not exists (select 1 from public.barbershop_members m where m.user_id = u)
    and not exists (select 1 from public.platform_admins a where a.user_id = u);

  -- Histórico preservado: registros antigos ficam com barbershop_id nulo (FK SET NULL)
  insert into public.audit_log (actor_id, barbershop_id, action, details)
  values ((select auth.uid()), null, 'barbershop.delete', jsonb_build_object(
    'deleted_shop_id', v.id, 'name', v.name, 'slug', v.slug, 'plan', v.plan::text, 'status', v.status::text,
    'owner_email', v.owner_email, 'counts', v_counts, 'storage_files', v_files,
    'revoked_users', to_jsonb(v_members), 'orphan_users', to_jsonb(v_orphans)));

  return jsonb_build_object('deleted', true, 'id', v.id, 'name', v.name, 'counts', v_counts,
    'storage_files', v_files, 'orphan_user_ids', to_jsonb(v_orphans));
end $$;

revoke execute on function public.admin_delete_barbershop(uuid, text) from public, anon;
grant execute on function public.admin_delete_barbershop(uuid, text) to authenticated, service_role;

notify pgrst, 'reload schema';
