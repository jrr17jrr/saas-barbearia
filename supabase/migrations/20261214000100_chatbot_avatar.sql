-- Foto do assistente (chatbot) — VS Agenda
--
-- * barbershop_settings.chatbot_avatar_url: URL pública da foto do bot, enviada pelo painel para o bucket
--   shop-assets na pasta da própria empresa (mesmas policies de storage da logo; nada de bucket novo).
--   É independente de barbershops.logo_url (logo do estabelecimento, topo do site/chatbot).
-- * A constraint aceita só NULL ou um arquivo de shop-assets dentro da pasta {barbershop_id}/ da mesma linha:
--   uma empresa não consegue apontar o avatar para fora do próprio espaço.
-- * get_public_shop passa a devolver chatbot.avatar_url (corpo idêntico ao da 20261206000100 + esse campo).
-- Idempotente: pode rodar mais de uma vez.

alter table public.barbershop_settings add column if not exists chatbot_avatar_url text;

alter table public.barbershop_settings drop constraint if exists barbershop_settings_chatbot_avatar_check;
alter table public.barbershop_settings add constraint barbershop_settings_chatbot_avatar_check check (
  chatbot_avatar_url is null or (
    length(chatbot_avatar_url) <= 1024
    and chatbot_avatar_url ~ ('^https://[^/?#]+/storage/v1/object/public/shop-assets/' || barbershop_id::text || '/[A-Za-z0-9._-]+$')
  )
);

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
      'sync_with_site', v_set.chatbot_sync_with_site, 'theme', v_set.chatbot_theme,
      'avatar_url', v_set.chatbot_avatar_url),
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

-- create or replace mantém a assinatura e os grants; reforça mesmo assim (anon precisa executar).
grant execute on function public.get_public_shop(text, text) to anon, authenticated, service_role;

notify pgrst, 'reload schema';
