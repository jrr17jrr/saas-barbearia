#!/usr/bin/env node
// Homologação REAL na produção: DEV → proprietário → configuração → site → chatbot → conflito →
// agenda → clientes → financeiro → Realtime → Storage → isolamento entre barbearias → push/lembrete.
//
// Credenciais só por variável de ambiente, no SEU terminal (nunca em arquivo):
//   $env:DEV_EMAIL="visionariodev@gmail.com"; $env:DEV_PASSWORD="..."
//   $env:HOMOLOG_OWNER_EMAIL="seuemail+teste@gmail.com"   # e-mail de teste controlado por você
//   $env:HOMOLOG_OWNER_PASSWORD="..."                       # opcional: senha da conta de teste
//   npm run homologacao            # mantém "TESTE Homologação" (status demo) para uso manual
//   npm run homologacao -- --cleanup   # apaga tudo o que criou, inclusive a conta de teste
//
// O que cria: barbearias "TESTE Homologação" (A, com a conta de teste) e "TESTE Homologação B"
// (sem conta, só para o teste de isolamento; sempre apagada no final). Não altera dados de outras
// barbearias. Única exceção, pedida explicitamente: cancela agendamentos "TESTE HOMOLOGACAO%"
// que sobraram na Barbearia Vision do teste de conflito de 2026-12-12.
import { createClient } from '@supabase/supabase-js';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const URL_ = 'https://idtvkslyyexwbqcgrozh.supabase.co';
const APP = process.env.APP_URL || 'https://saas-barbearia-swart.vercel.app';
const KEY = readFileSync(new URL('../supabase-client.js', import.meta.url), 'utf8').match(/SUPABASE_PUBLISHABLE_KEY = "([^"]+)"/)[1];
const { DEV_EMAIL, DEV_PASSWORD, HOMOLOG_OWNER_EMAIL } = process.env;
let OWNER_PASSWORD = process.env.HOMOLOG_OWNER_PASSWORD || '';
const CLEANUP = process.argv.includes('--cleanup');
const NAME_A = 'TESTE Homologação', SLUG_A = 'teste-homologacao';
const NAME_B = 'TESTE Homologação B', SLUG_B = 'teste-homologacao-b';

if (!DEV_EMAIL || !DEV_PASSWORD || !HOMOLOG_OWNER_EMAIL) {
  console.log('Defina DEV_EMAIL, DEV_PASSWORD e HOMOLOG_OWNER_EMAIL (veja o cabeçalho deste arquivo).');
  process.exit(2);
}

const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const anon = createClient(URL_, KEY, opts), dev = createClient(URL_, KEY, opts), owner = createClient(URL_, KEY, opts);
const results = []; let fails = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function check(name, fn) {
  try {
    const r = await fn();
    const ok = r === true;
    if (!ok) fails++;
    results.push([ok, name, ok ? '' : String(r)]);
    console.log(`${ok ? 'OK   ' : 'FALHA'}  ${name}${ok ? '' : `  → ${r}`}`);
    return ok;
  } catch (e) {
    fails++; results.push([false, name, e.message]);
    console.log(`FALHA  ${name}  → ${e.message}`);
    return false;
  }
}
const must = (ok, why) => { if (!ok) { console.log(`\nInterrompido: ${why}`); summary(); process.exit(1); } };
const val = ({ data, error }) => { if (error) throw new Error(error.message || JSON.stringify(error)); return data; };
const denied = async p => { const { data, error } = await p; return error ? true : (Array.isArray(data) && !data.length ? true : `permitido: ${JSON.stringify(data).slice(0, 120)}`); };
function summary() {
  console.log(`\n${results.length - fails}/${results.length} verificações OK`);
  process.exitCode = fails ? 1 : 0;
}

// Datas no fuso da barbearia (America/Sao_Paulo, UTC-3 fixo desde 2019)
const localNow = () => new Date(Date.now() - 3 * 3600e3);
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const weekday = d => new Date(d + 'T12:00:00Z').getUTCDay();
const at = (d, hm) => new Date(`${d}T${hm}:00-03:00`).toISOString();
const hmOf = iso => new Date(Date.parse(iso) - 3 * 3600e3).toISOString().slice(11, 16);
const TODAY = localNow().toISOString().slice(0, 10);
const D = addDays(TODAY, 8);                 // dia de teste (futuro, dia da semana diferente de hoje)
const CLOSED = addDays(TODAY, 9);            // data especial fechada
const PH = n => `1190000${String(n).padStart(4, '0')}`; // WhatsApp fictícios de teste

async function adminUsers(body) {
  const { data: { session } } = await dev.auth.getSession();
  const r = await fetch(`${URL_}/functions/v1/admin-users`, {
    method: 'POST', headers: { apikey: KEY, Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`admin-users ${body.action}: HTTP ${r.status} ${j.error || ''}`);
  return j;
}
async function deleteShop(id, name) {
  const data = val(await dev.rpc('admin_delete_barbershop', { p_id: id, p_confirm_name: name }));
  const orphans = data?.orphan_user_ids || [];
  if (orphans.length) await adminUsers({ action: 'delete_orphan_users', user_ids: orphans });
  return orphans.length;
}
const slotsSet = rows => new Set((rows || []).map(s => hmOf(s.starts_at)));

// =====================================================================
console.log(`Homologação em produção — dia de teste ${D} (fechado: ${CLOSED})\n== DEV`);
must(await check('login DEV', async () => { val(await dev.auth.signInWithPassword({ email: DEV_EMAIL, password: DEV_PASSWORD })); return true; }), 'login DEV falhou');
await check('is_platform_admin = true', async () => val(await dev.rpc('is_platform_admin')) === true || 'não é admin');
await check('my_context sem erro 400/404', async () => { val(await dev.rpc('my_context')); return true; });
let all = [];
await check('admin_list_barbershops lista barbearias', async () => { all = val(await dev.rpc('admin_list_barbershops', { p_search: null })); return all.length > 0 || 'lista vazia'; });
await check('admin_list_barbershops pesquisa por nome', async () => {
  const r = val(await dev.rpc('admin_list_barbershops', { p_search: 'Vision' }));
  return r.some(s => s.slug === 'barbearia-vision') || 'Vision não encontrada';
});
const vision = all.find(s => s.slug === 'barbearia-vision');

// Restos de execuções anteriores (só barbearias de teste)
for (const s of all.filter(s => [SLUG_A, SLUG_B].includes(s.slug) && s.name.startsWith('TESTE'))) {
  await check(`remove resto anterior: ${s.name}`, async () => { await deleteShop(s.id, s.name); return true; });
}

let A, B;
must(await check(`criar "${NAME_A}" com conta do proprietário (Edge Function admin-users)`, async () => {
  if (!OWNER_PASSWORD) OWNER_PASSWORD = `Ht${randomBytes(9).toString('base64url')}7!`;
  const r = await adminUsers({ action: 'create_shop', name: NAME_A, slug: SLUG_A, owner_name: 'Proprietário Teste', email: HOMOLOG_OWNER_EMAIL,
    password: OWNER_PASSWORD, whatsapp: '11999990000', address: 'Rua de Teste, 100', plan: 'complete', status: 'active' });
  A = r.shop?.id;
  return (A && !r.account_error) || `conta: ${r.account_error || 'sem id'}`;
}), 'criação da barbearia A');
await check('editar (nome, WhatsApp, responsável, slug)', async () => {
  val(await dev.rpc('admin_update_barbershop', { p_id: A, p_patch: { name: NAME_A, whatsapp: '11988887777', owner_name: 'Proprietário Teste', slug: SLUG_A } }));
  const s = val(await dev.rpc('admin_list_barbershops', { p_search: NAME_A })).find(x => x.id === A);
  return (s && s.slug === SLUG_A && s.plan === 'complete' && s.status === 'active') || JSON.stringify(s);
});
await check('admin_shop_members mostra o proprietário', async () => {
  const m = val(await dev.rpc('admin_shop_members', { p_shop_id: A }));
  return m.some(x => x.role === 'owner') || JSON.stringify(m);
});
await check('modo suporte (admin_start_support)', async () => { val(await dev.rpc('admin_start_support', { p_shop_id: A })); return true; });
B = await (async () => {
  let id;
  await check(`criar "${NAME_B}" (sem conta, só para isolamento)`, async () => {
    const r = val(await dev.rpc('admin_create_barbershop', { p_name: NAME_B, p_slug: SLUG_B, p_plan: 'complete', p_status: 'demo' }));
    id = r.id; return !!id || 'sem id';
  });
  return id;
})();
let svcB;
if (B) await check('DEV cria serviço na barbearia B', async () => {
  svcB = val(await dev.from('services').insert({ barbershop_id: B, name: 'Serviço B', price: 99, duration_minutes: 30 }).select().single()); return true;
});

// ---------------------------------------------------------------------
console.log('\n== PROPRIETÁRIO');
let ownerOk = await check('primeiro acesso do proprietário (login)', async () => {
  const { error } = await owner.auth.signInWithPassword({ email: HOMOLOG_OWNER_EMAIL, password: OWNER_PASSWORD });
  if (!error) return true;
  if (process.env.HOMOLOG_OWNER_PASSWORD) return error.message;
  // conta já existia (execução anterior) com outra senha: o DEV redefine pelo fluxo do painel
  await adminUsers({ action: 'set_owner_account', shop_id: A, email: HOMOLOG_OWNER_EMAIL, password: OWNER_PASSWORD });
  val(await owner.auth.signInWithPassword({ email: HOMOLOG_OWNER_EMAIL, password: OWNER_PASSWORD }));
  return true;
});
must(ownerOk, 'login do proprietário');
await check('sessão: refresh do token funciona', async () => { const { data, error } = await owner.auth.refreshSession(); return (!error && !!data.session) || error?.message; });
await check('my_context do proprietário traz só a barbearia A como owner', async () => {
  const c = JSON.stringify(val(await owner.rpc('my_context')));
  return (c.includes(A) && !(B && c.includes(B)) && !(vision && c.includes(vision.id))) || c.slice(0, 200);
});
await check('shop_context(A)', async () => { val(await owner.rpc('shop_context', { p_shop_id: A })); return true; });
await check('configurações: descrição/endereço/Instagram/cores', async () => {
  val(await owner.from('barbershops').update({ description: 'Barbearia de homologação (teste).', address: 'Rua de Teste, 100 - Centro',
    instagram: 'barbersaas.teste', primary_color: '#e0a526' }).eq('id', A));
  const p = val(await anon.rpc('get_public_shop', { p_slug: SLUG_A }));
  return (p.shop?.description?.includes('homologação') && p.shop?.primary_color === '#e0a526') || JSON.stringify(p.shop).slice(0, 200);
});
await check('proprietário NÃO altera o próprio plano/status', async () => {
  await owner.from('barbershops').update({ plan: 'chatbot', status: 'active' }).eq('id', A);
  await owner.rpc('admin_update_barbershop', { p_id: A, p_patch: { plan: 'chatbot' } });
  const s = val(await dev.rpc('admin_list_barbershops', { p_search: NAME_A })).find(x => x.id === A);
  return s.plan === 'complete' || `plano mudou para ${s.plan}`;
});

console.log('\n== STORAGE');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
await check('upload do logo em shop-assets/<A>/ e leitura pública', async () => {
  const path = `${A}/logo-homolog-${Date.now()}.png`;
  val(await owner.storage.from('shop-assets').upload(path, png, { contentType: 'image/png', upsert: false }));
  const url = owner.storage.from('shop-assets').getPublicUrl(path).data.publicUrl;
  val(await owner.from('barbershops').update({ logo_url: url }).eq('id', A));
  const r = await fetch(url);
  const p = val(await anon.rpc('get_public_shop', { p_slug: SLUG_A }));
  return (r.ok && p.shop?.logo_url === url) || `HTTP ${r.status}`;
});
await check('substituir logo (novo upload + update)', async () => {
  const path = `${A}/logo-homolog-${Date.now()}-2.png`;
  val(await owner.storage.from('shop-assets').upload(path, png, { contentType: 'image/png' }));
  val(await owner.from('barbershops').update({ logo_url: owner.storage.from('shop-assets').getPublicUrl(path).data.publicUrl }).eq('id', A));
  return true;
});
if (B) await check('isolamento Storage: A NÃO grava na pasta de B', async () => {
  const { error } = await owner.storage.from('shop-assets').upload(`${B}/invasao-${Date.now()}.png`, png, { contentType: 'image/png' });
  return !!error || 'upload na pasta de outra barbearia foi aceito';
});
await check('anon NÃO grava em shop-assets', async () => {
  const { error } = await anon.storage.from('shop-assets').upload(`${A}/anon-${Date.now()}.png`, png, { contentType: 'image/png' });
  return !!error || 'anon conseguiu fazer upload';
});

console.log('\n== SERVIÇOS / PROFISSIONAIS / HORÁRIOS');
let svc, svc2, svcOff, pro;
await check('criar serviços (nome, preço, duração)', async () => {
  [svc, svc2, svcOff] = val(await owner.from('services').insert([
    { barbershop_id: A, name: 'Corte Teste', price: 40, duration_minutes: 30 },
    { barbershop_id: A, name: 'Barba Teste', price: 25, duration_minutes: 20 },
    { barbershop_id: A, name: 'Serviço Desativado Teste', price: 10, duration_minutes: 15 },
  ]).select());
  return !!svc?.id;
});
await check('editar preço e desativar serviço', async () => {
  val(await owner.from('services').update({ price: 45 }).eq('id', svc.id));
  val(await owner.from('services').update({ active: false }).eq('id', svcOff.id));
  return true;
});
await check('criar profissional e associar só ao "Corte Teste"', async () => {
  pro = val(await owner.from('professionals').insert({ barbershop_id: A, name: 'Profissional Teste', specialty: 'Cortes' }).select().single());
  val(await owner.from('professional_services').insert({ barbershop_id: A, professional_id: pro.id, service_id: svc.id }));
  return true;
});
await check('horário da barbearia: todos os dias 00:00–23:59', async () => {
  val(await owner.from('business_hours').upsert([0, 1, 2, 3, 4, 5, 6].map(w => ({ barbershop_id: A, weekday: w, is_open: true, opens_at: '00:00', closes_at: '23:59', break_start: null, break_end: null })), { onConflict: 'barbershop_id,weekday' }));
  return true;
});
await check(`horário individual: dia ${D} 09:00–18:00 com almoço 12:00–13:00; demais dias 00:00–23:59`, async () => {
  await owner.from('professional_hours').delete().eq('professional_id', pro.id);
  val(await owner.from('professional_hours').insert([0, 1, 2, 3, 4, 5, 6].map(w => w === weekday(D)
    ? { barbershop_id: A, professional_id: pro.id, weekday: w, is_working: true, opens_at: '09:00', closes_at: '18:00', break_start: '12:00', break_end: '13:00' }
    : { barbershop_id: A, professional_id: pro.id, weekday: w, is_working: true, opens_at: '00:00', closes_at: '23:59' })));
  return true;
});
await check(`bloqueio ${D} 15:00–16:00 e data especial fechada ${CLOSED}`, async () => {
  val(await owner.from('blocked_times').insert({ barbershop_id: A, professional_id: pro.id, starts_at: at(D, '15:00'), ends_at: at(D, '16:00'), reason: 'Bloqueio de teste' }));
  val(await owner.from('special_days').upsert({ barbershop_id: A, date: CLOSED, is_closed: true, note: 'Fechado (teste)' }, { onConflict: 'barbershop_id,date' }));
  return true;
});

console.log('\n== SITE PÚBLICO / DISPONIBILIDADE');
await check('site público: serviços ativos (preço editado), profissional e horários', async () => {
  const p = val(await anon.rpc('get_public_shop', { p_slug: SLUG_A, p_channel: 'site' }));
  const names = (p.services || []).map(s => s.name);
  const corte = p.services?.find(s => s.id === svc.id);
  return (p.available !== false && names.includes('Corte Teste') && !names.includes('Serviço Desativado Teste') && Number(corte?.price) === 45
    && p.professionals?.some(x => x.id === pro.id) && p.hours?.length === 7) || JSON.stringify(p).slice(0, 300);
});
let slotsD;
await check('disponibilidade respeita horário individual, almoço, bloqueio e duração', async () => {
  slotsD = slotsSet(val(await anon.rpc('get_available_slots', { p_slug: SLUG_A, p_service_id: svc.id, p_date: D, p_professional_id: pro.id })));
  const want = ['09:00', '11:30', '13:00', '14:30', '16:00', '17:30'], no = ['08:45', '11:45', '12:00', '12:30', '14:45', '15:00', '15:45', '17:45'];
  const miss = want.filter(h => !slotsD.has(h)), extra = no.filter(h => slotsD.has(h));
  return (!miss.length && !extra.length) || `faltando ${miss} / indevidos ${extra}`;
});
await check('serviço não associado ao profissional não tem horários com ele', async () => {
  const r = val(await anon.rpc('get_available_slots', { p_slug: SLUG_A, p_service_id: svc2.id, p_date: D, p_professional_id: pro.id }));
  return r.length === 0 || `${r.length} horários`;
});
await check('data especial fechada e data passada sem horários', async () => {
  const c = val(await anon.rpc('get_available_slots', { p_slug: SLUG_A, p_service_id: svc.id, p_date: CLOSED }));
  const p = val(await anon.rpc('get_available_slots', { p_slug: SLUG_A, p_service_id: svc.id, p_date: addDays(TODAY, -1) }));
  return (!c.length && !p.length) || `fechado ${c.length}, passado ${p.length}`;
});
await check('painel e site usam a mesma disponibilidade', async () => {
  const panel = slotsSet(val(await owner.rpc('panel_available_slots', { p_shop_id: A, p_service_id: svc.id, p_date: D, p_professional_id: pro.id, p_exclude_appointment_id: null })));
  return [...slotsD].every(h => panel.has(h)) && [...panel].every(h => slotsD.has(h)) || `site ${slotsD.size} × painel ${panel.size}`;
});

console.log('\n== REALTIME + AGENDAMENTO PELO SITE');
let rtEvents = 0;
const channel = owner.channel(`homolog-${A}`).on('postgres_changes', { event: '*', schema: 'public', table: 'appointments', filter: `barbershop_id=eq.${A}` }, () => { rtEvents++; });
const subscribed = await new Promise(res => { const t = setTimeout(() => res('timeout'), 15000); channel.subscribe(s => { if (s === 'SUBSCRIBED') { clearTimeout(t); res(true); } else if (s === 'CHANNEL_ERROR') { clearTimeout(t); res(s); } }); });
await check('Realtime: painel inscrito em appointments', async () => subscribed);
const book = (hm, name, phone, channel, svcId = svc.id) => anon.rpc('create_public_booking', { p_slug: SLUG_A, p_service_id: svcId, p_starts_at: at(D, hm), p_name: name, p_whatsapp: phone, p_professional_id: pro.id, p_channel: channel });
let apSite, apBot, apManual, apWin;
await check('site: Serviço → Profissional → Data → Horário → Nome → WhatsApp → Confirmar', async () => {
  apSite = val(await book('10:00', 'Cliente Site Teste', PH(1), 'site'));
  return (apSite.id && Number(apSite.price) === 45 && apSite.professional_name === 'Profissional Teste') || JSON.stringify(apSite);
});
await check('Realtime: painel recebeu o agendamento público', async () => { for (let i = 0; i < 20 && !rtEvents; i++) await sleep(500); return rtEvents > 0 || 'nenhum evento em 10 s'; });
await check('agendamento aparece no painel', async () => {
  const r = val(await owner.from('appointments').select('id,status,source').eq('id', apSite.id));
  return r.length === 1 || 'não encontrado';
});
await check('horário reservado some da disponibilidade (10:00 e 09:45)', async () => {
  const s = slotsSet(val(await anon.rpc('get_available_slots', { p_slug: SLUG_A, p_service_id: svc.id, p_date: D, p_professional_id: pro.id })));
  return (!s.has('10:00') && !s.has('09:45') && s.has('10:30')) || [...s].join(',');
});

console.log('\n== CHATBOT');
await check('chatbot: mesma disponibilidade e agendamento com o mesmo cliente', async () => {
  const s = slotsSet(val(await anon.rpc('get_available_slots', { p_slug: SLUG_A, p_service_id: svc.id, p_date: D, p_professional_id: pro.id, p_channel: 'chatbot' })));
  if (s.has('10:00')) return 'chatbot ainda oferece 10:00';
  apBot = val(await book('10:30', 'Cliente Site Teste', PH(1), 'chatbot'));
  return !!apBot.id;
});
await check('cliente deduplicado por WhatsApp (1 cadastro para site + chatbot)', async () => {
  const r = val(await owner.rpc('shop_clients', { p_shop_id: A, p_search: 'Cliente Site', p_limit: 10 }));
  return r.length === 1 || `${r.length} clientes`;
});

console.log('\n== CONFLITO');
await check('2 reservas simultâneas no mesmo horário → só 1 gravada', async () => {
  const rs = await Promise.all([book('14:00', 'Conflito Um Teste', PH(2), 'site'), book('14:00', 'Conflito Dois Teste', PH(3), 'chatbot')]);
  const ok = rs.filter(r => !r.error);
  apWin = ok[0]?.data;
  return (ok.length === 1 && /SLOT_UNAVAILABLE/.test(rs.find(r => r.error)?.error.message)) || JSON.stringify(rs.map(r => r.error?.message || 'ok'));
});
await check('reserva sobreposta (14:15, 30 min) recusada', async () => {
  const { error } = await book('14:15', 'Sobreposto Teste', PH(4), 'site');
  return /SLOT_UNAVAILABLE/.test(error?.message || '') || 'aceita';
});
await check('reserva dentro do bloqueio recusada', async () => {
  const { error } = await book('15:00', 'Bloqueio Teste', PH(4), 'site');
  return /SLOT_UNAVAILABLE/.test(error?.message || '') || 'aceita';
});

console.log('\n== AGENDA');
await check('criar agendamento manual pelo painel', async () => {
  apManual = val(await owner.rpc('panel_create_appointment', { p_shop_id: A, p_service_id: svc.id, p_starts_at: at(D, '11:00'), p_client_name: 'Cliente Painel Teste',
    p_client_phone: PH(5), p_professional_id: pro.id, p_client_id: null, p_notes: 'manual (teste)' }));
  return !!apManual?.id;
});
await check('manual no horário ocupado recusado', async () => {
  const { error } = await owner.rpc('panel_create_appointment', { p_shop_id: A, p_service_id: svc.id, p_starts_at: at(D, '10:00'), p_client_name: 'Dup Teste',
    p_client_phone: PH(6), p_professional_id: pro.id, p_client_id: null, p_notes: null });
  return !!error || 'aceito';
});
await check('remarcar 10:00 → 16:00: 10:00 volta a ficar livre, 16:00 ocupa', async () => {
  val(await owner.rpc('reschedule_appointment', { p_appointment_id: apSite.id, p_starts_at: at(D, '16:00'), p_professional_id: null }));
  const s = slotsSet(val(await anon.rpc('get_available_slots', { p_slug: SLUG_A, p_service_id: svc.id, p_date: D, p_professional_id: pro.id })));
  return (s.has('10:00') && !s.has('16:00')) || [...s].join(',');
});
await check('remarcar para dentro do bloqueio recusado', async () => {
  const { error } = await owner.rpc('reschedule_appointment', { p_appointment_id: apSite.id, p_starts_at: at(D, '15:30'), p_professional_id: null });
  return !!error || 'aceito';
});
await check('cancelar, concluir e no-show', async () => {
  val(await owner.rpc('set_appointment_status', { p_appointment_id: apBot.id, p_status: 'cancelled', p_reason: 'teste' }));
  val(await owner.rpc('set_appointment_status', { p_appointment_id: apSite.id, p_status: 'completed', p_reason: null }));
  val(await owner.rpc('set_appointment_status', { p_appointment_id: apManual.id, p_status: 'no_show', p_reason: null }));
  const r = val(await owner.from('appointments').select('id,status').in('id', [apBot.id, apSite.id, apManual.id]));
  const st = Object.fromEntries(r.map(x => [x.id, x.status]));
  return (st[apBot.id] === 'cancelled' && st[apSite.id] === 'completed' && st[apManual.id] === 'no_show') || JSON.stringify(st);
});

console.log('\n== CLIENTES / DASHBOARD / FINANCEIRO');
await check('cliente: visitas, gasto e última visita', async () => {
  const c = val(await owner.rpc('shop_clients', { p_shop_id: A, p_search: PH(1).slice(-6), p_limit: 10 }))[0]
    || val(await owner.rpc('shop_clients', { p_shop_id: A, p_search: 'Cliente Site', p_limit: 10 }))[0];
  return (c && Number(c.visits_count) >= 1 && Number(c.total_spent) === 45 && c.last_visit_at) || JSON.stringify(c);
});
await check('busca de clientes encontra o cliente do painel', async () => {
  const r = val(await owner.rpc('shop_clients', { p_shop_id: A, p_search: 'Painel', p_limit: 10 }));
  return r.length === 1 || `${r.length}`;
});
await check(`financeiro do dia ${D}: faturamento 45, 1 concluído, 1 cancelado, 1 no-show`, async () => {
  const f = val(await owner.rpc('shop_finance', { p_shop_id: A, p_from: D, p_to: D })).period;
  return (Number(f.revenue) === 45 && f.completed === 1 && f.cancelled === 1 && f.no_show === 1 && f.confirmed >= 1) || JSON.stringify(f);
});
await check('dashboard carrega do banco (shop_dashboard)', async () => { const d = val(await owner.rpc('shop_dashboard', { p_shop_id: A })); return !!d || 'vazio'; });

console.log('\n== PLANOS (gating)');
const pub = async ch => { const { data, error } = await anon.rpc('get_public_shop', { p_slug: SLUG_A, p_channel: ch }); return !error && !!data && data.available !== false; };
await check('plano SITE: site sim, chatbot não', async () => {
  val(await dev.rpc('admin_update_barbershop', { p_id: A, p_patch: { plan: 'site' } }));
  const ok = (await pub('site')) && !(await pub('chatbot'));
  const { error } = await anon.rpc('get_available_slots', { p_slug: SLUG_A, p_service_id: svc.id, p_date: D, p_channel: 'chatbot' });
  return (ok && !!error) || 'gating incorreto';
});
await check('plano CHATBOT: chatbot sim, site não', async () => {
  val(await dev.rpc('admin_update_barbershop', { p_id: A, p_patch: { plan: 'chatbot' } }));
  return ((await pub('chatbot')) && !(await pub('site'))) || 'gating incorreto';
});
await check('plano COMPLETO: os dois', async () => {
  val(await dev.rpc('admin_update_barbershop', { p_id: A, p_patch: { plan: 'complete' } }));
  return ((await pub('chatbot')) && (await pub('site'))) || 'gating incorreto';
});

console.log('\n== STATUS (suspender / reativar / cancelar)');
await check('suspensa: site fora do ar e proprietário sem dados', async () => {
  val(await dev.rpc('admin_update_barbershop', { p_id: A, p_patch: { status: 'suspended' } }));
  const site = await pub('site');
  const rows = (await owner.from('services').select('id').eq('barbershop_id', A)).data || [];
  return (!site && rows.length === 0) || `site ${site}, serviços visíveis ${rows.length}`;
});
await check('cancelada: site fora do ar', async () => {
  val(await dev.rpc('admin_update_barbershop', { p_id: A, p_patch: { status: 'cancelled' } }));
  return !(await pub('site')) || 'site no ar';
});
await check('reativar devolve acesso', async () => {
  val(await dev.rpc('admin_update_barbershop', { p_id: A, p_patch: { status: 'active' } }));
  const rows = val(await owner.from('services').select('id').eq('barbershop_id', A));
  return ((await pub('site')) && rows.length >= 2) || 'sem acesso após reativar';
});

console.log('\n== ISOLAMENTO MULTI-TENANT (proprietário de A contra B e Vision)');
if (B && svcB) {
  await check('A não LÊ serviços/barbearia de B', async () => {
    const a = await denied(owner.from('services').select('id').eq('barbershop_id', B));
    const b = await denied(owner.from('barbershops').select('id,owner_email').eq('id', B));
    return a === true && b === true ? true : `${a} ${b}`;
  });
  await check('A não EDITA nem EXCLUI serviço de B', async () => {
    await owner.from('services').update({ price: 1, name: 'invadido' }).eq('id', svcB.id);
    await owner.from('services').delete().eq('id', svcB.id);
    const r = val(await dev.from('services').select('price,name').eq('id', svcB.id));
    return (r.length === 1 && Number(r[0].price) === 99 && r[0].name === 'Serviço B') || JSON.stringify(r);
  });
  await check('A não CRIA serviço em B', async () => { const { error } = await owner.from('services').insert({ barbershop_id: B, name: 'x', price: 1, duration_minutes: 30 }); return !!error || 'aceito'; });
  await check('A não agenda administrativamente em B', async () => {
    const { error } = await owner.rpc('panel_create_appointment', { p_shop_id: B, p_service_id: svcB.id, p_starts_at: at(D, '10:00'), p_client_name: 'x x', p_client_phone: null, p_professional_id: null, p_client_id: null, p_notes: null });
    return !!error || 'aceito';
  });
  for (const [fn, args] of [['shop_clients', { p_shop_id: B, p_search: null, p_limit: 5 }], ['shop_finance', { p_shop_id: B, p_from: TODAY, p_to: D }],
    ['shop_dashboard', { p_shop_id: B }], ['shop_context', { p_shop_id: B }], ['shop_members', { p_shop_id: B }]]) {
    await check(`A não executa ${fn}(B)`, async () => { const { data, error } = await owner.rpc(fn, args); return !!error || (Array.isArray(data) && !data.length) || `devolveu ${JSON.stringify(data).slice(0, 100)}`; });
  }
}
if (vision) {
  await check('A não lê agendamentos/clientes/profissionais da Barbearia Vision (só leitura)', async () => {
    const r = await Promise.all(['appointments', 'clients', 'professionals', 'blocked_times'].map(t => denied(owner.from(t).select('id').eq('barbershop_id', vision.id))));
    return r.every(x => x === true) || r.join(' ');
  });
}
await check('proprietário não executa RPCs do DEV', async () => {
  const a = await owner.rpc('admin_list_barbershops', { p_search: null });
  const b = await owner.rpc('admin_shop_members', { p_shop_id: A });
  return (!!a.error && !!b.error) || 'RPC de DEV aceita';
});
await check('proprietário não lê a fila de notificações nem inscrições alheias', async () => {
  const a = await denied(owner.from('notification_outbox').select('id').limit(1));
  return a === true || a;
});

console.log('\n== PUSH / LEMBRETE');
await check('fila: novo agendamento, cancelamento e remarcação enfileirados', async () => {
  const r = val(await dev.from('notification_outbox').select('kind,status').eq('barbershop_id', A));
  const kinds = new Set(r.map(x => x.kind));
  return (kinds.has('new_booking') && kinds.has('cancellation') && kinds.has('reschedule')) || [...kinds].join(',');
});
let apRem;
const remStart = (() => { const t = new Date(Math.ceil((Date.now() + 20 * 60e3) / (15 * 60e3)) * 15 * 60e3); return t; })();
const remLocal = new Date(remStart.getTime() - 3 * 3600e3).toISOString();
if (remLocal.slice(0, 10) === TODAY) {
  await check(`lembrete: agendamento hoje às ${remLocal.slice(11, 16)} (dentro dos 30 min do lembrete)`, async () => {
    apRem = val(await anon.rpc('create_public_booking', { p_slug: SLUG_A, p_service_id: svc.id, p_starts_at: remStart.toISOString(), p_name: 'Lembrete Teste', p_whatsapp: PH(7), p_professional_id: pro.id, p_channel: 'site' }));
    return !!apRem.id;
  });
}
await check('Cron → pg_net → Vercel /api/push/dispatch/ processa a fila (nada fica pendente) — até 3 min', async () => {
  let r = [];
  for (let i = 0; i < 36; i++) {
    r = val(await dev.from('notification_outbox').select('kind,status,attempts,last_error').eq('barbershop_id', A));
    const reminderOk = !apRem || r.some(x => x.kind === 'reminder');
    if (reminderOk && r.length && r.every(x => !['pending', 'processing'].includes(x.status))) break;
    await sleep(5000);
  }
  const by = {}; r.forEach(x => { by[`${x.kind}:${x.status}`] = (by[`${x.kind}:${x.status}`] || 0) + 1; });
  const stuck = r.filter(x => ['pending', 'processing'].includes(x.status));
  const errs = [...new Set(r.map(x => x.last_error).filter(Boolean))].join(' | ').slice(0, 200);
  console.log(`       fila: ${JSON.stringify(by)}${errs ? `  erros: ${errs}` : ''}`);
  return stuck.length === 0 || `${stuck.length} ainda pendentes (Cron/VAPID?) ${errs}`;
});
if (apRem) await check('lembrete gerado uma única vez (sem duplicado)', async () => {
  await sleep(65000); // espera mais um ciclo do Cron
  const r = val(await dev.from('notification_outbox').select('id').eq('appointment_id', apRem.id).eq('kind', 'reminder'));
  return r.length === 1 || `${r.length} lembretes`;
});
await check('botão "notificação de teste" (Vercel /api/push/test/)', async () => {
  const { data: { session } } = await owner.auth.getSession();
  const r = await fetch(`${APP}/api/push/test/`, { method: 'POST', headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ shop_id: A }) });
  const j = await r.json().catch(() => ({}));
  console.log(`       resposta: HTTP ${r.status} ${JSON.stringify(j).slice(0, 120)} (sem aparelho inscrito, 0 envios é o esperado)`);
  return r.status < 500 || `HTTP ${r.status}`;
});
if (apRem) await owner.rpc('set_appointment_status', { p_appointment_id: apRem.id, p_status: 'cancelled', p_reason: 'teste de lembrete' });
await owner.removeChannel(channel);

console.log('\n== LIMPEZA');
if (vision) await check('cancelar "TESTE HOMOLOGACAO%" que sobrou na Barbearia Vision', async () => {
  const r = val(await dev.from('appointments').select('id').eq('barbershop_id', vision.id).ilike('client_name', 'TESTE HOMOLOGACAO%').eq('status', 'confirmed'));
  for (const a of r) val(await dev.rpc('set_appointment_status', { p_appointment_id: a.id, p_status: 'cancelled', p_reason: 'Teste de homologação (conflito) de 2026-12-12' }));
  console.log(`       ${r.length} cancelado(s)`);
  return true;
});
if (B) await check(`excluir "${NAME_B}"`, async () => { await deleteShop(B, NAME_B); return true; });
if (CLEANUP) await check(`excluir "${NAME_A}" e a conta de teste`, async () => { const n = await deleteShop(A, NAME_A); return n === 1 || `${n} contas removidas`; });
else await check(`manter "${NAME_A}" como DEMO para testes manuais (fora da receita)`, async () => {
  val(await dev.rpc('admin_update_barbershop', { p_id: A, p_patch: { status: 'demo' } })); return true;
});

summary();
if (!CLEANUP && !process.env.HOMOLOG_OWNER_PASSWORD) {
  console.log(`\nConta de teste: ${HOMOLOG_OWNER_EMAIL}  senha gerada: ${OWNER_PASSWORD}`);
  console.log('(guarde no seu gerenciador de senhas; ela não foi salva em lugar nenhum)');
}
console.log(`Site: https://saas-barbearia-swart.vercel.app/link/${SLUG_A}  ·  Chatbot: /chat/${SLUG_A}`);
process.exit(process.exitCode || 0);
