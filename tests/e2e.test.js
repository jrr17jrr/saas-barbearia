// Testes E2E no Chrome headless contra o build (dist/), com a API do Supabase simulada.
// Validam: guarda de rota, login, fluxo público completo, chatbot, painel, DEV, PWA e layout mobile.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { build } from '../scripts/build.js';
import { serve } from '../scripts/serve.js';
import { findChrome } from '../scripts/make-icons.js';

const BASE = 'http://127.0.0.1:4179';
const SUPA = 'https://idtvkslyyexwbqcgrozh.supabase.co';
const SHOP_ID = '11111111-1111-4111-8111-111111111111';
const SVC = '22222222-2222-4222-8222-222222222222';
const PRO1 = '33333333-3333-4333-8333-333333333333';
const PRO2 = '44444444-4444-4444-8444-444444444444';
const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const slotA = `${tomorrow}T13:00:00.000Z`, slotB = `${tomorrow}T13:30:00.000Z`;

const publicShop = (features = { site: true, chatbot: true }) => ({
  available: true,
  shop: { slug: 'barbearia-teste', name: 'Barbearia Teste', description: 'Desc', address: 'Rua A, 1', whatsapp: '5521999990000', instagram: '@teste', facebook: null, tiktok: null, logo_url: null, review_link: 'https://g.page/r/x', maps_link: null, google_rating: 4.8, public_status_text: 'Aberto agora', theme: 'gold', primary_color: '#d6a83b', background_color: '#0c0c0d', card_color: '#191919', timezone: 'America/Sao_Paulo', max_days_ahead: 30, is_demo: false, features },
  chatbot: { name: 'Vision Bot', greeting: 'Olá! <b>teste</b>', sync_with_site: true, theme: 'gold' },
  services: [{ id: SVC, name: 'Corte <script>', description: 'Tradicional', price: 40, duration_minutes: 30, image_url: null }],
  professionals: [{ id: PRO1, name: 'Ana', specialty: 'Degradê', photo_url: null, service_ids: [] }, { id: PRO2, name: 'Bruno', specialty: null, photo_url: null, service_ids: [] }],
  hours: [0, 1, 2, 3, 4, 5, 6].map(d => ({ weekday: d, is_open: true, opens_at: '09:00:00', closes_at: '19:00:00' })),
  today: { date: new Date().toISOString().slice(0, 10), special: null },
});

const fakeJwt = (() => {
  const b = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256', typ: 'JWT' })}.${b({ sub: 'u1', role: 'authenticated', exp: 4102444800, email: 'dono@example.com' })}.sig`;
})();
const user = { id: 'u1', aud: 'authenticated', role: 'authenticated', email: 'dono@example.com', user_metadata: { full_name: 'Ricardo Teste' }, app_metadata: {}, created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: fakeJwt, refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: 4102444800, user };

let server, browser;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PUB = `${SUPA}/storage/v1/object/public/shop-assets`;
const notifData = () => ({ unread: 2, items: [
  { id: 11, kind: 'new_booking', title: 'Novo agendamento!', body: 'Junior agendou Corte para amanhã às 09:15.', url: `/agendamentos/?appointment=a1&date=${tomorrow}`, appointment_id: 'a1', created_at: new Date(Date.now() - 5 * 60000).toISOString(), read: false },
  { id: 10, kind: 'cancellation', title: 'Agendamento cancelado', body: 'Maria cancelou Barba de hoje às 18:00.', url: `/agendamentos/?appointment=a2&date=${tomorrow}`, appointment_id: 'a2', created_at: new Date(Date.now() - 3 * 3600000).toISOString(), read: false },
  { id: 9, kind: 'reschedule', title: 'Agendamento remarcado', body: 'Pedro <img src=x onerror=alert(1)> · Corte agora amanhã às 10:00.', url: 'https://evil.example/x', appointment_id: 'a3', created_at: '2026-12-01T12:00:00Z', read: true },
] });
const calls = [];
const spToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const periodData = (body, extra = {}) => {
  const t = spToday();
  const ranges = { today: [t, t], yesterday: ['2026-12-14', '2026-12-14'], week: ['2026-12-14', '2026-12-20'], month: ['2026-12-01', '2026-12-31'], custom: [body.p_from, body.p_to] };
  const [from, to] = ranges[body.p_period] || ranges.today;
  const n = { today: 7, yesterday: 4, week: 30, month: 120, custom: 9 }[body.p_period] ?? 7;
  return { period: body.p_period, from, to, finance_visible: true, appointments: n, appointments_prev: 4, confirmed: 5, completed: 2, cancelled: 3, no_show: 1, revenue: n * 10 + 80, revenue_count: 2, clients_served: 6, clients_total: 42, top_service: { name: 'Corte', count: 50 }, top_professional: { name: 'Ana', count: 44 }, ...extra };
};

function mockFor(page, { admin = false, publicData = publicShop(), override = null } = {}) {
  return async req => {
    const url = req.url();
    if (new URL(url).pathname.startsWith('/api/push/')) return req.respond({ status: 503, contentType: 'application/json', body: '{"error":"vapid_not_configured"}' });
    if (!url.startsWith(SUPA)) return req.continue();
    const path = new URL(url).pathname;
    let body = null; try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = { raw: true }; } // upload de imagem é multipart
    calls.push({ path, method: req.method(), body, auth: req.headers()['authorization'] });
    const ok = data => req.respond({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(data) });
    if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
    if (override && await override({ req, path, body, ok })) return;
    if (req.method() === 'GET' && path.startsWith('/storage/v1/object/public/')) return req.respond({ status: 200, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: PNG });
    const rpc = path.replace('/rest/v1/rpc/', '');
    switch (rpc) {
      case 'get_public_shop': return ok(publicData);
      case 'get_available_slots': return ok([{ starts_at: slotA, professional_id: PRO1 }, { starts_at: slotB, professional_id: PRO2 }]);
      case 'create_public_booking': return ok({ id: 'a1', starts_at: body.p_starts_at, ends_at: body.p_starts_at, service_name: 'Corte', price: 40, professional_name: 'Ana', shop_name: 'Barbearia Teste', timezone: 'America/Sao_Paulo' });
      case 'my_context': return ok({ user_id: 'u1', is_platform_admin: admin, profile: {}, shops: [{ id: SHOP_ID, name: 'Barbearia Teste', slug: 'barbearia-teste', status: 'active', plan: 'complete', role: 'owner', features: { site: true, chatbot: true } }] });
      case 'shop_context': return ok({ id: SHOP_ID, name: 'Barbearia Teste', slug: 'barbearia-teste', status: 'active', plan: 'complete', timezone: 'America/Sao_Paulo', role: 'owner', support_mode: false, features: { site: true, chatbot: true } });
      case 'shop_dashboard': return ok({ today: tomorrow, today_total: 7, today_confirmed: 5, today_completed: 2, yesterday_total: 4, upcoming_count: 9, clients_total: 42, clients_month: 20, revenue_today: 150, revenue_week: 900, revenue_month: 3200, expected_today: 200, month_completed: 80, month_cancelled: 3, month_no_show: 1, top_service: { name: 'Corte', count: 50 }, top_professional: { name: 'Ana', count: 44 }, today_list: [{ id: 'a1', starts_at: slotA, ends_at: slotB, client_name: 'João <img>', service_name: 'Corte', status: 'confirmed', price: 40, professional_name: 'Ana' }], next_list: [] });
      case 'shop_dashboard_period': return ok(periodData(body));
      case 'complete_appointment': return ok({ id: body.p_appointment_id, status: 'completed', payment_method: body.p_payment_method, paid_amount: body.p_amount, price: 40, already_completed: false });
      case 'shop_finance': return ok({ from: body.p_from, to: body.p_to, method: body.p_method ?? null, total_all_methods: 3200, by_method: { pix: { revenue: 1800, count: 45 }, cash: { revenue: 600, count: 15 }, debit: { revenue: 400, count: 10 }, credit: { revenue: 300, count: 7 }, other: { revenue: 0, count: 0 }, none: { revenue: 100, count: 3 } }, revenue_today: 150, revenue_week: 900, revenue_month: 3200, revenue_prev_month: 2800, period: { revenue: 3200, completed: 80, cancelled: 3, no_show: 1, confirmed: 10, expected: 400, avg_ticket: 40 }, by_day: [], by_service: [{ name: 'Corte', revenue: 2000, count: 50 }], by_professional: [{ name: 'Ana', revenue: 1800, count: 44 }], history: [], monthly: [{ month: '2026-10', revenue: 2800, count: 70 }, { month: '2026-11', revenue: 3200, count: 80 }] });
      case 'shop_clients': return ok([{ id: 'c1', name: 'João', whatsapp: '5521988887777', phone: null, notes: null, created_at: '2026-01-01', visits_count: 3, total_spent: 120, first_visit_at: '2026-09-01T12:00:00Z', last_visit_at: '2026-10-20T12:00:00Z', next_appointment_at: null, no_show_count: 0, favorite_service: 'Corte' }]);
      case 'admin_list_barbershops': return ok([{ id: SHOP_ID, name: 'Barbearia Teste', slug: 'barbearia-teste', status: 'active', plan: 'complete', owner_name: 'Ricardo', owner_email: 'dono@example.com', owner_user_id: 'u1', whatsapp: '5521999990000', address: 'Rua A', created_at: '2026-10-01T10:00:00Z', last_access_at: null, clients_count: 42, appointments_count: 100, upcoming_count: 9, members_count: 1 }]);
      case 'is_platform_admin': return ok(admin);
      case 'touch_last_seen': return ok(null);
      case 'save_push_subscription': return ok('s1');
      case 'shop_notifications_list': return ok(notifData());
      case 'shop_notifications_mark_read': return ok(1);
    }
    if (path.startsWith('/auth/v1/user')) return ok(user);
    if (path.startsWith('/auth/v1/logout')) return req.respond({ status: 204, headers: { 'access-control-allow-origin': '*' } });
    if (path.startsWith('/rest/v1/')) {
      const table = path.split('/')[3];
      const accept = req.headers()['accept'] || '';
      const single = accept.includes('vnd.pgrst.object');
      const rows = {
        services: [{ id: SVC, name: 'Corte', price: 40, duration_minutes: 30, active: true, sort_order: 1, description: null, image_url: null }],
        professionals: [{ id: PRO1, name: 'Ana', active: true, sort_order: 0, phone: null, specialty: null, photo_url: null, user_id: null }],
        business_hours: [1, 2, 3, 4, 5, 6].map(d => ({ weekday: d, is_open: true, opens_at: '09:00:00', closes_at: '19:00:00', break_start: '12:00:00', break_end: '13:00:00' })),
        appointments: [{ id: 'a1', starts_at: slotA, ends_at: slotB, status: 'confirmed', client_name: 'Maria', client_phone: '5521977776666', service_name: 'Corte', price: 40, source: 'site', notes: null, professional_id: PRO1, service_id: SVC, client_id: 'c1', cancel_reason: null }],
        barbershops: [{ id: SHOP_ID, name: 'Barbearia Teste', slug: 'barbearia-teste', plan: 'complete', status: 'active', whatsapp: '5521999990000', theme: 'cyan', primary_color: '#08a9df', background_color: '#0b1220', card_color: '#131e31', slot_interval_minutes: 15, min_notice_minutes: 30, max_days_ahead: 30, instagram_enabled: true, whatsapp_enabled: true }],
        barbershop_settings: [{ barbershop_id: SHOP_ID, site_enabled: true, chatbot_enabled: true, chatbot_name: 'Bot', chatbot_greeting: 'Oi', chatbot_sync_with_site: true, chatbot_theme: 'cyan', reminder_minutes: 30 }],
      }[table] || [];
      if (req.method() !== 'GET' && req.method() !== 'HEAD') return req.respond({ status: single ? 200 : 201, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(single ? rows[0] || {} : rows) });
      return ok(single ? rows[0] || null : rows);
    }
    return ok({});
  };
}

async function newPage({ auth = false, admin = false, publicData, mobile = false, override = null, storedSession = session } = {}) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/WebSocket|realtime|Failed to load resource|ERR_|status of 50/i.test(m.text())) errors.push(m.text()); });
  if (mobile) await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await page.setRequestInterception(true);
  page.on('request', mockFor(page, { admin, publicData, override }));
  // grava a sessão só no primeiro carregamento (reloads usam o que o SDK salvou)
  if (auth) await page.evaluateOnNewDocument(s => { if (!sessionStorage.getItem('__seeded')) { sessionStorage.setItem('__seeded', '1'); localStorage.setItem('sb-idtvkslyyexwbqcgrozh-auth-token', s); } }, JSON.stringify(storedSession));
  page.errors = errors;
  return page;
}
// E2E_SHOTS=<pasta> salva capturas das telas principais para revisão visual
const shot = (page, name) => process.env.E2E_SHOTS ? page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png` }) : null;
const clickText = async (page, sel, text) => {
  await page.waitForFunction((s, t) => [...document.querySelectorAll(s)].some(e => e.textContent.includes(t) && !e.disabled), { timeout: 8000 }, sel, text);
  await page.evaluate((s, t) => [...document.querySelectorAll(s)].find(e => e.textContent.includes(t) && !e.disabled).click(), sel, text);
};

before(async () => {
  build();
  server = await serve('dist', 4179);
  browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.close(); });

test('rota privada sem sessão redireciona para login com next', async () => {
  const page = await newPage();
  await page.goto(`${BASE}/agendamentos/?date=2026-11-02`, { waitUntil: 'networkidle0' });
  assert.match(page.url(), /\/login\/\?next=%2Fagendamentos%2F/);
  assert.ok(await page.$('#email'));
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('login: valida campos e mostra erro de credenciais', async () => {
  const page = await newPage();
  await page.goto(`${BASE}/login/`, { waitUntil: 'networkidle0' });
  await page.type('#email', 'x');
  await page.click('#submit');
  assert.match(await page.$eval('#msg', e => e.textContent), /e-mail válido/);
  await page.close();
});

test('sessão persistida abre o painel sem pedir login (dashboard com dados reais)', async () => {
  const page = await newPage({ auth: true });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  assert.match(page.url(), /\/dashboard\//);
  await page.waitForFunction(() => document.querySelector('#kToday').textContent === '7');
  assert.equal(await page.$eval('#kRevenue', e => e.textContent.replace(/\s/g, ' ')), 'R$ 150,00');
  assert.ok(!(await page.content()).includes('<img>João'), 'nome do cliente escapado');
  assert.ok(await page.$('#navLogout'));
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('todas as páginas do painel carregam sem erros', async () => {
  for (const path of ['/agendamentos/', '/clientes/', '/profissionais/', '/servicos/', '/horarios/', '/lucros/', '/chatbot-config/', '/editar-link/', '/configuracoes/']) {
    const page = await newPage({ auth: true });
    await page.goto(BASE + path, { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => !document.querySelector('.ui-state.loading'), { timeout: 8000 }).catch(() => {});
    assert.match(page.url(), new RegExp(path.replace(/\//g, '\\/')), path);
    assert.ok(!(await page.$('.ui-state.error')), `estado de erro em ${path}`);
    assert.deepEqual(page.errors, [], `erros em ${path}`);
    await page.close();
  }
});

test('agenda: abre detalhes do agendamento via deep link da notificação', async () => {
  const page = await newPage({ auth: true });
  await page.goto(`${BASE}/agendamentos/?appointment=a1&date=${tomorrow}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.ui-modal', { timeout: 8000 });
  const txt = await page.$eval('.ui-modal', e => e.textContent);
  assert.match(txt, /Maria/);
  assert.match(txt, /Concluir atendimento/);
  await page.close();
});

test('site público: fluxo completo Serviço → Profissional → Data → Horário → Dados → Revisão → Confirmar', async () => {
  calls.length = 0;
  const page = await newPage({ mobile: true });
  await page.goto(`${BASE}/link-agendamento/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  assert.equal(await page.$eval('#pName', e => e.textContent), 'Barbearia Teste');
  assert.ok(!(await page.$('script[src=""]')) && !(await page.content()).includes('<script>Corte'), 'XSS escapado');
  await page.click('#mainBook');
  await clickText(page, '.booking-service-option', 'Corte');
  await clickText(page, '.booking-service-option', 'Ana');
  await page.waitForSelector('.booking-day');
  await page.evaluate(() => document.querySelectorAll('.booking-day')[1].click());
  await page.waitForSelector('.booking-time');
  await page.evaluate(() => document.querySelector('.booking-time').click());
  await page.click('.booking-next');
  await page.type('#bName', 'João da Silva');
  await page.type('#bPhone', '21988887777');
  await page.click('.booking-next');
  await page.waitForSelector('.booking-summary');
  await page.click('.booking-next');
  await page.waitForSelector('.vs-confirm');
  const bk = calls.find(c => c.method === 'POST' && c.path.endsWith('create_public_booking'));
  assert.equal(bk.body.p_slug, 'barbearia-teste');
  assert.equal(bk.body.p_service_id, SVC);
  assert.equal(bk.body.p_professional_id, PRO1);
  assert.equal(bk.body.p_starts_at, slotA);
  assert.equal(bk.body.p_channel, 'site');
  assert.ok(!('p_price' in bk.body), 'preço nunca é enviado pelo navegador');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `overflow horizontal ${overflow}px`);
  assert.deepEqual(page.errors, []);
  await page.close();
});

// ---- Tela final do agendamento público + WhatsApp opcional ----
const BR_DATE = d => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(d));
const confirmRows = page => page.$$eval('.vs-confirm-row', rs => Object.fromEntries(rs.map(r => [r.querySelector('dt').textContent, r.querySelector('dd').firstChild.textContent.replace(/\s/g, ' ').trim()])));
const waMessage = href => { const u = new URL(href); return { phone: u.pathname.slice(1), text: u.searchParams.get('text') }; };
// o teste não sai para o wa.me: só registra o clique (o link real abre o WhatsApp do cliente)
const trapWaClicks = page => page.evaluate(() => { window.__wa = 0; document.addEventListener('click', e => { if (e.target.closest('.vs-confirm-wa')) { e.preventDefault(); window.__wa++; } }, true); });
async function bookOnSite(page, { name = 'Ricardo Lima', doubleClick = false } = {}) {
  await page.click('#mainBook');
  await clickText(page, '.booking-service-option', 'Corte');
  await clickText(page, '.booking-service-option', 'Ana');
  await page.waitForSelector('.booking-day');
  await page.evaluate(() => document.querySelectorAll('.booking-day')[1].click());
  await page.waitForSelector('.booking-time');
  await page.evaluate(() => document.querySelector('.booking-time').click());
  await page.click('.booking-next');
  await page.type('#bName', name);
  await page.type('#bPhone', '21988887777');
  await page.click('.booking-next');
  await page.waitForSelector('.booking-summary');
  if (doubleClick) await page.evaluate(() => { const b = document.querySelector('.booking-next'); b.click(); b.click(); b.click(); });
  else await page.click('.booking-next');
  await page.waitForSelector('.vs-confirm');
}
const bookingPosts = () => calls.filter(c => c.method === 'POST' && c.path.endsWith('create_public_booking')).length;

test('site público: tela final com resumo, WhatsApp opcional da empresa e sem duplicar (cliques, reload)', async () => {
  calls.length = 0;
  const page = await newPage({ mobile: true });
  await page.goto(`${BASE}/link-agendamento/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  await bookOnSite(page, { doubleClick: true });
  assert.equal(bookingPosts(), 1, 'cliques repetidos em Confirmar não criam outro agendamento');
  assert.equal(await page.$eval('.vs-confirm h3', e => e.textContent), 'Agendamento realizado! ✅');
  assert.match(await page.$eval('.vs-confirm-shop', e => e.textContent), /Barbearia Teste/);
  const rows = await confirmRows(page);
  assert.deepEqual(rows, { Cliente: 'Ricardo Lima', 'Serviço': 'Corte', Profissional: 'Ana', Data: BR_DATE(slotA), 'Horário': '10:00', Valor: 'R$ 40,00', Status: 'Confirmado' });
  // botão opcional → WhatsApp do estabelecimento (número cadastrado), mensagem preenchida
  const href = await page.$eval('.vs-confirm-wa', a => a.href);
  assert.equal(await page.$eval('.vs-confirm-wa', a => a.target), '_blank');
  const wa = waMessage(href);
  assert.equal(wa.phone, '5521999990000');
  assert.equal(wa.text, `Olá! Acabei de realizar um agendamento.\n\n👤 Cliente: Ricardo Lima\n✂️ Serviço: Corte\n👨‍💼 Profissional: Ana\n📅 Data: ${BR_DATE(slotA)}\n🕐 Horário: 10:00\n💰 Valor: R$ 40,00\n\nAgendamento confirmado ✅`);
  assert.equal(await page.$eval('.vs-confirm-wa', a => a.textContent.trim()), 'Enviar confirmação no WhatsApp');
  // ordem: resumo → WhatsApp → Fazer outro agendamento → Fechar
  assert.deepEqual(await page.$$eval('.vs-confirm-list, .vs-confirm-wa, .vs-confirm-again, .vs-confirm-close', els => els.map(e => e.className)),
    ['vs-confirm-list', 'vs-confirm-wa', 'vs-confirm-again', 'vs-confirm-close']);
  await shot(page, 'mobile-site-confirmacao');
  await trapWaClicks(page);
  for (let i = 0; i < 3; i++) await page.click('.vs-confirm-wa');
  assert.equal(await page.evaluate(() => window.__wa), 3);
  assert.equal(bookingPosts(), 1, 'tocar no WhatsApp várias vezes não cria agendamento');
  // só leitura pública + 1 agendamento: nenhum pagamento, conclusão ou lançamento financeiro
  const writes = calls.filter(c => c.method !== 'OPTIONS' && c.method !== 'GET').map(c => c.path.replace('/rest/v1/rpc/', ''));
  assert.deepEqual([...new Set(writes)].sort(), ['create_public_booking', 'get_available_slots', 'get_public_shop']);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `overflow horizontal ${overflow}px`);
  const box = await page.$eval('.vs-confirm-wa', e => { const r = e.getBoundingClientRect(); return { h: r.height, right: r.right }; });
  assert.ok(box.h >= 44 && box.right <= 390, `botão do WhatsApp ${JSON.stringify(box)}`);
  // recarregar mostra o mesmo resumo sem chamar o banco de novo
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('.booking-overlay.open .vs-confirm');
  assert.equal((await confirmRows(page)).Cliente, 'Ricardo Lima');
  assert.equal(bookingPosts(), 1, 'recarregar a tela final não duplica o agendamento');
  // fechar encerra a tela final; novo reload volta ao site normal
  await page.click('.vs-confirm-close');
  await page.reload({ waitUntil: 'networkidle0' });
  assert.equal(await page.$('.booking-overlay.open'), null);
  assert.equal(bookingPosts(), 1);
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('site público: empresa sem WhatsApp não mostra o botão; outra empresa abre o próprio número', async () => {
  calls.length = 0;
  const noWa = publicShop(); noWa.shop.whatsapp = null;
  let page = await newPage({ mobile: true, publicData: noWa });
  await page.goto(`${BASE}/link-agendamento/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  await bookOnSite(page);
  assert.equal(await page.$('.vs-confirm-wa'), null, 'sem WhatsApp cadastrado → sem botão');
  assert.equal((await confirmRows(page)).Status, 'Confirmado');
  assert.deepEqual(page.errors, []);
  await page.close();
  // multi-tenant: outra empresa, outro número, outra logo
  const other = publicShop(); other.shop.slug = 'studio-b'; other.shop.name = 'Studio B'; other.shop.whatsapp = '5511977776666'; other.shop.logo_url = 'https://example.invalid/logo-quebrada.png';
  page = await newPage({ mobile: true, publicData: other });
  await page.goto(`${BASE}/link-agendamento/?barbearia=studio-b`, { waitUntil: 'networkidle0' });
  await bookOnSite(page, { name: 'Maria Souza' });
  const wa = waMessage(await page.$eval('.vs-confirm-wa', a => a.href));
  assert.equal(wa.phone, '5511977776666');
  assert.match(wa.text, /Cliente: Maria Souza/);
  assert.equal(calls.filter(c => c.method === 'POST' && c.path.endsWith('create_public_booking')).at(-1).body.p_slug, 'studio-b');
  await page.waitForFunction(() => !document.querySelector('.vs-confirm-logo img'), { timeout: 8000 });
  assert.equal(await page.$eval('.vs-confirm-logo b', e => e.textContent), 'S', 'logo quebrada → inicial');
  await page.close();
});

test('chatbot: tela final com resumo e WhatsApp; recarregar não duplica; "Fazer outro agendamento" recomeça', async () => {
  calls.length = 0;
  const page = await newPage({ mobile: true });
  await page.goto(`${BASE}/chatbot/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  const type = async v => { await page.waitForSelector('#chatInputbar:not(.hidden)'); await page.type('#chatInput', v); await page.click('#chatSend'); };
  await type('Carlos Souza');
  await type('(21) 97777-6666');
  await clickText(page, '#chatOptions button', 'Corte');
  await clickText(page, '#chatOptions button', 'Ana');
  await page.waitForFunction(() => document.querySelectorAll('#chatOptions button').length > 1);
  await page.evaluate(() => document.querySelectorAll('#chatOptions button')[1].click());
  await page.waitForFunction(() => [...document.querySelectorAll('#chatOptions button')].some(b => /\d\d:\d\d/.test(b.textContent)));
  await page.evaluate(() => [...document.querySelectorAll('#chatOptions button')].find(b => /\d\d:\d\d/.test(b.textContent)).click());
  await clickText(page, '#chatOptions button', 'Confirmar agendamento');
  await page.waitForSelector('#chatMessages .vs-confirm', { timeout: 10000 });
  assert.equal(bookingPosts(), 1);
  const rows = await confirmRows(page);
  assert.equal(rows.Cliente, 'Carlos Souza'); assert.equal(rows.Status, 'Confirmado'); assert.equal(rows.Valor, 'R$ 40,00');
  const wa = waMessage(await page.$eval('.vs-confirm-wa', a => a.href));
  assert.equal(wa.phone, '5521999990000');
  assert.match(wa.text, /^Olá! Acabei de realizar um agendamento\.\n\n👤 Cliente: Carlos Souza\n✂️ Serviço: Corte\n👨‍💼 Profissional: Ana\n📅 Data: /);
  assert.match(wa.text, /\n💰 Valor: R\$ 40,00\n\nAgendamento confirmado ✅$/);
  assert.doesNotMatch(wa.text, /97777/, 'a mensagem vai PARA a empresa; não leva/usa o número do cliente como destino');
  // ordem: cartão (na conversa) → botão verde largura total → Fazer outro agendamento
  assert.deepEqual(await page.$$eval('#chatOptions > *', els => els.map(e => e.className || e.id)), ['vs-confirm-wa', 'chatAgain']);
  const waBox = await page.$eval('#chatOptions .vs-confirm-wa', e => { const r = e.getBoundingClientRect(), o = e.parentElement.getBoundingClientRect(); return { w: r.width, ow: o.width, h: r.height }; });
  assert.ok(waBox.h >= 44 && waBox.w >= waBox.ow - 40, `botão largura total ${JSON.stringify(waBox)}`);
  await shot(page, 'mobile-chatbot-confirmacao');
  await trapWaClicks(page);
  await page.click('.vs-confirm-wa'); await page.click('.vs-confirm-wa');
  assert.equal(bookingPosts(), 1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `overflow horizontal ${overflow}px`);
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('#chatMessages .vs-confirm');
  assert.equal((await confirmRows(page)).Cliente, 'Carlos Souza');
  assert.equal(bookingPosts(), 1, 'recarregar não duplica');
  await clickText(page, '#chatOptions button', 'Fazer outro agendamento');
  await page.waitForSelector('#chatInputbar:not(.hidden)');
  assert.equal(await page.$('#chatMessages .vs-confirm'), null);
  await page.type('#chatInput', 'Novo Nome');
  assert.equal(await page.$eval('#chatInput', e => e.value), 'Novo Nome', 'campo do nome volta sem a máscara do telefone');
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('#chatInputbar:not(.hidden)');
  assert.equal(await page.$('#chatMessages .vs-confirm'), null, 'depois de recomeçar, reload abre o chat do zero');
  assert.equal(bookingPosts(), 1);
  assert.deepEqual(page.errors, []);
  await page.close();
});

// ---- Máscara e limite do WhatsApp do cliente (site + chatbot usam bindMobileMask) ----
const pasteInto = (page, sel, text) => page.$eval(sel, (el, t) => { el.focus(); const dt = new DataTransfer(); dt.setData('text/plain', t); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); }, text);
const val = (page, sel) => page.$eval(sel, e => e.value);
async function checkMask(page, sel) {
  const steps = [];
  await page.focus(sel);
  for (const k of '21999998888') { await page.keyboard.type(k); steps.push(await val(page, sel)); }
  assert.deepEqual(steps, ['(2', '(21', '(21) 9', '(21) 99', '(21) 999', '(21) 9999', '(21) 99999', '(21) 99999-8', '(21) 99999-88', '(21) 99999-888', '(21) 99999-8888']);
  await page.keyboard.type('7777abc+');
  assert.equal(await val(page, sel), '(21) 99999-8888', 'não passa de 11 dígitos nem aceita letras');
  for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace');
  assert.equal(await val(page, sel), '(21) 9999', 'backspace atravessa o "-" e apaga dígitos');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace');
  assert.equal(await val(page, sel), '(21', 'backspace atravessa ") "');
  for (let i = 0; i < 2; i++) await page.keyboard.press('Backspace');
  assert.equal(await val(page, sel), '');
  await pasteInto(page, sel, '+55 (21) 98888-7777');
  assert.equal(await val(page, sel), '(21) 98888-7777', 'colar +55 mostra só o formato nacional');
  await page.$eval(sel, e => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await pasteInto(page, sel, '21988887777123456');
  assert.equal(await val(page, sel), '(21) 98888-7777', 'colar número maior não passa do limite');
  await page.$eval(sel, e => { e.setSelectionRange(e.value.length, e.value.length); });
  await pasteInto(page, sel, '99');
  assert.equal(await val(page, sel), '(21) 98888-7777', 'colar com o campo cheio não acrescenta dígitos');
  await page.$eval(sel, e => { e.value = '5521977776666'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.equal(await val(page, sel), '(21) 97777-6666', 'autopreenchimento com 55 vira formato nacional');
  await page.$eval(sel, e => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
}

test('site público: WhatsApp do cliente com máscara (DD) 99999-9999, limite de 11 dígitos e validação', async () => {
  calls.length = 0;
  const page = await newPage({ mobile: true });
  await page.goto(`${BASE}/link-agendamento/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  await page.click('#mainBook');
  await clickText(page, '.booking-service-option', 'Corte');
  await clickText(page, '.booking-service-option', 'Ana');
  await page.waitForSelector('.booking-day');
  await page.evaluate(() => document.querySelectorAll('.booking-day')[1].click());
  await page.waitForSelector('.booking-time');
  await page.evaluate(() => document.querySelector('.booking-time').click());
  await page.click('.booking-next');
  await page.type('#bName', 'Ricardo Lima');
  await checkMask(page, '#bPhone');
  // incompleto
  await page.type('#bPhone', '2199999');
  await page.click('.booking-next');
  assert.match(await page.$eval('#bErr', e => e.textContent), /incompleto/);
  assert.equal(await page.$('.booking-summary'), null, 'não avança com número incompleto');
  // inválido (não é celular)
  await page.$eval('#bPhone', e => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.type('#bPhone', '21388887777');
  await page.click('.booking-next');
  assert.match(await page.$eval('#bErr', e => e.textContent), /não parece um celular/);
  // válido → revisão → agendamento com o número que o banco já espera
  await page.$eval('#bPhone', e => { e.value = ''; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await pasteInto(page, '#bPhone', '+55 21 98888-7777');
  await page.click('.booking-next');
  await page.waitForSelector('.booking-summary');
  assert.match(await page.$eval('.booking-summary', e => e.textContent), /\(21\) 98888-7777/);
  await page.click('.booking-next');
  await page.waitForSelector('.vs-confirm');
  const bk = calls.filter(c => c.method === 'POST' && c.path.endsWith('create_public_booking'));
  assert.equal(bk.length, 1);
  assert.equal(bk[0].body.p_whatsapp.replace(/\D/g, ''), '21988887777');
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('chatbot: WhatsApp do cliente com a mesma máscara/limite; incompleto e inválido pedem de novo', async () => {
  calls.length = 0;
  const page = await newPage({ mobile: true });
  await page.goto(`${BASE}/chatbot/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#chatInputbar:not(.hidden)');
  await page.type('#chatInput', 'Carlos Souza'); await page.click('#chatSend');
  await page.waitForFunction(() => document.querySelector('#chatInput').placeholder.includes('99999'));
  await page.waitForSelector('#chatInputbar:not(.hidden)');
  await checkMask(page, '#chatInput');
  const send = async v => { await page.waitForSelector('#chatInputbar:not(.hidden)'); await page.type('#chatInput', v); await page.click('#chatSend'); };
  const botCount = () => page.$$eval('#chatMessages .msg:not(.user)', e => e.length);
  let n = await botCount();
  await send('2199999');
  await page.waitForFunction(k => document.querySelectorAll('#chatMessages .msg:not(.user):not(.typing)').length > k, {}, n);
  assert.match(await page.$eval('#chatMessages', e => e.textContent), /incompleto/);
  n = await botCount();
  await send('21388887777');
  await page.waitForFunction(k => document.querySelectorAll('#chatMessages .msg:not(.user):not(.typing)').length > k, {}, n);
  assert.match(await page.$eval('#chatMessages', e => e.textContent), /não parece um celular/);
  await send('21977776666123');
  assert.equal(await page.$$eval('#chatMessages .msg.user', e => e.at(-1).textContent), '(21) 97777-6666', 'mensagem do cliente já sai formatada e no limite');
  await page.waitForFunction(() => [...document.querySelectorAll('#chatOptions button')].some(b => b.textContent.includes('Corte')));
  assert.equal(calls.filter(c => c.method === 'POST' && c.path.endsWith('create_public_booking')).length, 0);
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('chatbot: empresa sem WhatsApp não mostra o botão; outra empresa abre o próprio número', async () => {
  const run = async (shopData, slug, name) => {
    const page = await newPage({ mobile: true, publicData: shopData });
    await page.goto(`${BASE}/chatbot/?barbearia=${slug}`, { waitUntil: 'networkidle0' });
    const type = async v => { await page.waitForSelector('#chatInputbar:not(.hidden)'); await page.type('#chatInput', v); await page.click('#chatSend'); };
    await type(name);
    await type('21977776666');
    await clickText(page, '#chatOptions button', 'Corte');
    await clickText(page, '#chatOptions button', 'Ana');
    await page.waitForFunction(() => document.querySelectorAll('#chatOptions button').length > 1);
    await page.evaluate(() => document.querySelectorAll('#chatOptions button')[1].click());
    await page.waitForFunction(() => [...document.querySelectorAll('#chatOptions button')].some(b => /\d\d:\d\d/.test(b.textContent)));
    await page.evaluate(() => [...document.querySelectorAll('#chatOptions button')].find(b => /\d\d:\d\d/.test(b.textContent)).click());
    await clickText(page, '#chatOptions button', 'Confirmar agendamento');
    await page.waitForSelector('#chatMessages .vs-confirm', { timeout: 10000 });
    await page.waitForSelector('#chatAgain');
    const href = await page.$eval('#chatOptions', e => e.querySelector('.vs-confirm-wa')?.href || null);
    assert.deepEqual(page.errors, []);
    await page.close();
    return href;
  };
  const noWa = publicShop(); noWa.shop.whatsapp = null;
  assert.equal(await run(noWa, 'barbearia-teste', 'Ana Lima'), null, 'sem WhatsApp → sem botão');
  const a = publicShop(); a.shop.whatsapp = '5521911112222';
  const b = publicShop(); b.shop.slug = 'studio-b'; b.shop.name = 'Studio B'; b.shop.whatsapp = '(11) 93333-4444';
  assert.equal(waMessage(await run(a, 'barbearia-teste', 'Ana Lima')).phone, '5521911112222');
  assert.equal(waMessage(await run(b, 'studio-b', 'Bia Costa')).phone, '5511933334444', 'cada empresa abre o próprio WhatsApp');
});

test('site público: barbearia indisponível/plano sem site mostra mensagem', async () => {
  const page = await newPage({ publicData: { available: false, reason: 'FEATURE_UNAVAILABLE' } });
  await page.goto(`${BASE}/link-agendamento/?barbearia=x`, { waitUntil: 'networkidle0' });
  assert.match(await page.$eval('.public-state', e => e.textContent), /não está disponível/);
  await page.close();
});

test('chatbot: fluxo completo grava agendamento com canal chatbot', async () => {
  calls.length = 0;
  const page = await newPage({ mobile: true });
  await page.goto(`${BASE}/chatbot/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  const type = async v => { await page.waitForSelector('#chatInputbar:not(.hidden)'); await page.type('#chatInput', v); await page.click('#chatSend'); };
  await type('Carlos Souza');
  await type('(21) 97777-6666');
  await clickText(page, '#chatOptions button', 'Corte');
  await clickText(page, '#chatOptions button', 'Bruno');
  await page.waitForFunction(() => document.querySelectorAll('#chatOptions button').length > 1);
  await page.evaluate(() => document.querySelectorAll('#chatOptions button')[1].click());
  await page.waitForFunction(() => [...document.querySelectorAll('#chatOptions button')].some(b => /\d\d:\d\d/.test(b.textContent)));
  await page.evaluate(() => [...document.querySelectorAll('#chatOptions button')].find(b => /\d\d:\d\d/.test(b.textContent)).click());
  await clickText(page, '#chatOptions button', 'Confirmar agendamento');
  await page.waitForFunction(() => document.querySelector('#chatMessages').textContent.includes('Agendamento realizado'), { timeout: 10000 });
  const bk = calls.find(c => c.method === 'POST' && c.path.endsWith('create_public_booking'));
  assert.equal(bk.body.p_channel, 'chatbot');
  assert.equal(bk.body.p_professional_id, PRO2);
  assert.equal(bk.body.p_whatsapp, '5521977776666');
  assert.ok(!(await page.$eval('#chatMessages', e => e.innerHTML)).includes('<b>teste</b>'), 'saudação escapada');
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('chatbot: plano sem chatbot mostra indisponível', async () => {
  const page = await newPage({ publicData: { available: false, reason: 'FEATURE_UNAVAILABLE' } });
  await page.goto(`${BASE}/chatbot/?barbearia=x`, { waitUntil: 'networkidle0' });
  assert.match(await page.$eval('#chatMessages', e => e.textContent), /não está disponível/);
  await page.close();
});

test('painel DEV: admin vê lista; usuário comum é bloqueado', async () => {
  let page = await newPage({ auth: true, admin: true });
  await page.goto(`${BASE}/dev/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.shop');
  assert.match(await page.$eval('.shop', e => e.textContent), /barbearia-teste/);
  await clickText(page, 'button', '+ Nova empresa');
  assert.ok(await page.$('#eName'));
  assert.deepEqual(page.errors, []);
  await page.close();
  page = await newPage({ auth: true, admin: false });
  await page.goto(`${BASE}/dev/`, { waitUntil: 'networkidle0' });
  assert.match(await page.content(), /Acesso restrito/);
  await page.close();
});

test('PWA: manifest válido, service worker ativo e páginas privadas com tags', async () => {
  const page = await newPage({ auth: true });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  const manifest = await page.evaluate(async () => (await fetch(document.querySelector('link[rel=manifest]').href)).json());
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.scope, '/');
  assert.ok(manifest.icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable'));
  assert.equal(manifest.name, 'VS Agenda');
  // ícones do VS Agenda: todos existem, são PNG e têm o tamanho declarado
  const pngSize = async url => page.evaluate(async u => {
    const r = await fetch(u); if (!r.ok) return `HTTP ${r.status}`;
    const b = new DataView(await r.arrayBuffer()); return b.getUint32(0) === 0x89504e47 ? `${b.getUint32(16)}x${b.getUint32(20)}` : 'não é PNG';
  }, url);
  for (const i of manifest.icons) assert.equal(await pngSize(i.src), i.sizes, i.src);
  for (const p of ['any', 'maskable']) for (const s of ['192x192', '512x512']) assert.ok(manifest.icons.some(i => i.purpose === p && i.sizes === s), `${p} ${s}`);
  const apple = await page.$eval('link[rel=apple-touch-icon]', e => e.getAttribute('href'));
  assert.equal(await pngSize(apple), '180x180');
  assert.equal(await pngSize('/icons/favicon-32.png'), '32x32');
  assert.equal(await pngSize('/icons/badge-96.png'), '96x96');
  const ico = await page.evaluate(async () => { const r = await fetch('/favicon.ico'); const b = new DataView(await r.arrayBuffer()); return [r.status, b.getUint16(2, true), b.getUint16(4, true)]; });
  assert.deepEqual(ico, [200, 1, 3], 'favicon.ico com 16, 32 e 48');
  const swState = await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; return r.active?.state; });
  assert.equal(swState, 'activated');
  const sw = await page.evaluate(async () => (await fetch('/sw.js')).text());
  assert.match(sw, /const VERSION = "\d{4}-\d{2}-\d{2}-/);
  await page.close();
});

test('mobile: painel sem overflow horizontal e menu abre/fecha', async () => {
  for (const path of ['/dashboard/', '/agendamentos/', '/configuracoes/']) {
    const page = await newPage({ auth: true, mobile: true });
    await page.goto(BASE + path, { waitUntil: 'networkidle0' });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `${path}: overflow ${overflow}px`);
    await page.click('#menuBtn');
    assert.equal(await page.$eval('.sidebar', e => e.classList.contains('active')), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval('.sidebar', e => e.classList.contains('active')), false);
    await page.close();
  }
});

// ------------------------------------------------------------------ sessão (regressões)
const STORAGE_KEY = 'sb-idtvkslyyexwbqcgrozh-auth-token';
const expiredSession = { ...session, expires_at: Math.floor(Date.now() / 1000) - 120, access_token: fakeJwt + 'old', refresh_token: 'refresh-ok' };
const refreshed = () => ({ ...session, access_token: fakeJwt, refresh_token: 'refresh-2', expires_at: Math.floor(Date.now() / 1000) + 3600 });
const isRefresh = (path, req) => path === '/auth/v1/token' && req.url().includes('grant_type=refresh_token');

test('mobile/iPhone: ícones do menu e do sino são SVG nítidos (tamanho e posição inteiros, sem filtro/escala) e o badge 9+ continua', async () => {
  const override = async ({ path, ok }) => path.endsWith('shop_notifications_list') ? (ok({ ...notifData(), unread: 12 }), true) : false;
  const page = await newPage({ auth: true, mobile: true, override });
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }); // iPhone (DPR 3)
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelector('#notifBadge') && !document.querySelector('#notifBadge').hidden);
  const icon = sel => page.$eval(sel, btn => {
    const svg = btn.querySelector(':scope > svg'), b = btn.getBoundingClientRect(), r = svg?.getBoundingClientRect();
    const cs = el => getComputedStyle(el);
    const chain = []; for (let e = svg; e && e !== document.body; e = e.parentElement) chain.push(cs(e));
    return svg && {
      text: [...btn.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(''),
      viewBox: svg.getAttribute('viewBox'), w: svg.getAttribute('width'), h: svg.getAttribute('height'),
      rect: [r.width, r.height], offset: [r.left - b.left, r.top - b.top], btnPos: [b.left, b.top], btn: [b.width, b.height],
      center: [r.left + r.width / 2 - (b.left + b.width / 2), r.top + r.height / 2 - (b.top + b.height / 2)],
      stroke: cs(svg).stroke, color: cs(btn).color, fill: cs(svg).fill, cap: cs(svg).strokeLinecap, join: cs(svg).strokeLinejoin,
      effects: chain.map(c => [c.filter, c.transform, c.opacity, c.backdropFilter]).flat().filter(v => v && v !== 'none' && v !== '1'),
    };
  });
  const check = (name, i, btn) => {
    assert.ok(i, `${name}: ícone precisa ser <svg> (hoje é texto)`);
    assert.equal(i.text, '', `${name}: sem caractere/emoji junto do ícone`);
    assert.equal(i.viewBox, `0 0 ${i.w} ${i.h}`, `${name}: viewBox 1:1 com o tamanho (sem escala fracionada)`);
    assert.ok(Number.isInteger(+i.w) && +i.w === +i.h, `${name}: width/height inteiros`);
    assert.deepEqual(i.rect, [+i.w, +i.h], `${name}: renderizado no tamanho exato`);
    assert.ok(i.offset.every(Number.isInteger) && i.btnPos.every(Number.isInteger), `${name}: posição em pixel inteiro ${JSON.stringify(i)}`);
    assert.deepEqual(i.center, [0, 0], `${name}: centralizado no botão`);
    assert.deepEqual(i.btn, btn, `${name}: tamanho do botão mantido`);
    assert.equal(i.stroke, i.color, `${name}: stroke = currentColor`);
    assert.equal(i.fill, 'none'); assert.equal(i.cap, 'round'); assert.equal(i.join, 'round');
    assert.deepEqual(i.effects, [], `${name}: sem filter/transform/opacity`);
  };
  await shot(page, 'iphone-topo-fechado');
  check('menu', await icon('#menuBtn'), [44, 44]);
  check('sino', await icon('#notifBell'), [44, 44]);
  assert.equal(await page.$eval('#notifBadge', e => e.textContent), '9+');
  assert.deepEqual(await page.$eval('#notifBadge', e => { const r = e.getBoundingClientRect(), b = e.parentElement.getBoundingClientRect(); return [r.right - b.right, r.top - b.top, getComputedStyle(e).backgroundColor]; }), [4, -4, 'rgb(239, 68, 68)'], 'badge vermelho no mesmo lugar (CSS inalterado: right/top -5px a partir da borda interna)');
  // menu aberto: o mesmo botão vira "fechar", também em SVG nítido; fechar volta ao hambúrguer
  await page.click('#menuBtn');
  await page.waitForFunction(() => document.querySelector('.sidebar.active'));
  await new Promise(r => setTimeout(r, 400)); // fim da transição de posição
  await shot(page, 'iphone-topo-menu-aberto');
  check('menu aberto', await icon('#menuBtn'), [44, 44]);
  assert.equal(await page.$eval('#menuBtn', e => e.getAttribute('aria-label')), 'Fechar menu');
  await page.keyboard.press('Escape');
  assert.equal(await page.$eval('#menuBtn', e => e.getAttribute('aria-label')), 'Abrir menu');
  await new Promise(r => setTimeout(r, 400)); // botão volta deslizando para a esquerda
  check('menu fechado de novo', await icon('#menuBtn'), [44, 44]);
  // sino continua abrindo a central
  await page.click('#notifBell');
  await page.waitForSelector('#notifPanel:not([hidden])');
  // desktop: sino de 40px também alinhado em pixel inteiro
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 }); // sair do modo mobile recarrega a página
  await page.waitForSelector('#notifBell svg');
  check('sino desktop', await icon('#notifBell'), [40, 40]);
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('sessão: token vencido + SEM REDE ao abrir o app não desloga; reconecta sozinho quando a rede volta', async () => {
  let online = false;
  const page = await newPage({ auth: true, storedSession: expiredSession, override: async ({ req, path, ok }) => {
    if (isRefresh(path, req)) { if (!online) { await req.abort('internetdisconnected'); return true; } await ok(refreshed()); return true; }
  } });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.body.textContent.includes('Sem conexão'), { timeout: 20000 });
  assert.match(page.url(), /\/dashboard\//, 'não redirecionou para o login');
  assert.ok(await page.evaluate(k => !!localStorage.getItem(k), STORAGE_KEY), 'sessão salva preservada');
  online = true;
  await Promise.all([page.waitForNavigation({ timeout: 20000 }).catch(() => {}), page.click('#reconnectBtn')]);
  await page.waitForFunction(() => document.querySelector('#kToday')?.textContent === '7', { timeout: 20000 });
  assert.equal(JSON.parse(await page.evaluate(k => localStorage.getItem(k), STORAGE_KEY)).refresh_token, 'refresh-2');
  await page.close();
});

test('sessão: "JWT expired" numa RPC renova o token e repete a chamada (sem logout)', async () => {
  let first = true, refreshes = 0;
  const page = await newPage({ auth: true, override: async ({ req, path, ok }) => {
    if (path.endsWith('/rpc/my_context') && first) {
      first = false;
      await req.respond({ status: 401, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ code: 'PGRST301', message: 'JWT expired' }) });
      return true;
    }
    if (isRefresh(path, req)) { refreshes++; await ok(refreshed()); return true; }
  } });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelector('#kToday')?.textContent === '7', { timeout: 15000 });
  assert.equal(refreshes, 1);
  assert.match(page.url(), /\/dashboard\//);
  assert.ok(await page.evaluate(k => !!localStorage.getItem(k), STORAGE_KEY));
  await page.close();
});

test('sessão: erro 500 de RPC não desloga (tela de reconexão, sessão mantida)', async () => {
  const page = await newPage({ auth: true, override: async ({ req, path }) => {
    if (path.endsWith('/rpc/my_context')) { await req.respond({ status: 503, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"message":"upstream"}' }); return true; }
  } });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.body.textContent.includes('Sem conexão'), { timeout: 15000 });
  assert.match(page.url(), /\/dashboard\//);
  assert.ok(await page.evaluate(k => !!localStorage.getItem(k), STORAGE_KEY));
  await page.close();
});

test('sessão: refresh token REVOGADO leva ao login (logout legítimo)', async () => {
  const page = await newPage({ auth: true, storedSession: expiredSession, override: async ({ req, path }) => {
    if (isRefresh(path, req)) {
      await req.respond({ status: 400, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' }) });
      return true;
    }
  } });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => location.pathname.startsWith('/login/'), { timeout: 15000 });
  assert.equal(await page.evaluate(k => localStorage.getItem(k), STORAGE_KEY), null);
  await page.close();
});

test('sessão: logout em outra aba encerra esta aba também', async () => {
  const ctx = await browser.createBrowserContext();
  const open = async () => {
    const p = await ctx.newPage();
    await p.setRequestInterception(true);
    p.on('request', mockFor(p, {}));
    return p;
  };
  const a = await open();
  await a.goto(`${BASE}/login/`, { waitUntil: 'domcontentloaded' });
  await a.evaluate((k, s) => localStorage.setItem(k, s), STORAGE_KEY, JSON.stringify(session));
  await a.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  const b = await open();
  await b.goto(`${BASE}/clientes/`, { waitUntil: 'networkidle0' });
  assert.match(b.url(), /\/clientes\//);
  await a.bringToFront();
  await a.evaluate(() => document.getElementById('navLogout').click());
  await b.waitForFunction(() => location.pathname.startsWith('/login/'), { timeout: 15000 });
  await ctx.close();
});

test('painel DEV: falha de rede não mostra "Acesso restrito" nem desloga', async () => {
  const page = await newPage({ auth: true, admin: true, override: async ({ req, path }) => {
    if (path.endsWith('/rpc/is_platform_admin')) { await req.abort('internetdisconnected'); return true; }
  } });
  await page.goto(`${BASE}/dev/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.body.textContent.includes('Sem conexão'), { timeout: 15000 });
  assert.ok(!(await page.content()).includes('Acesso restrito'));
  assert.match(page.url(), /\/dev\//);
  await page.close();
});

// ------------------------------------------------------------------ contas, cargos e usuários (migration 08 + admin-users)
const fnCalls = () => calls.filter(c => c.path === '/functions/v1/admin-users' && c.method === 'POST');
// openModal foca o 1º campo após 30 ms: espera o foco assentar antes de digitar
const modalReady = page => page.waitForFunction(() => document.activeElement?.closest?.('.ui-modal')).then(() => new Promise(r => setTimeout(r, 80)));
const dumpOnFail = async (page, p) => { try { return await p; } catch (e) { console.log('DEBUG', page.url(), page.errors, await page.evaluate(() => (document.querySelector('.ui-toasts')?.textContent || '') + ' | ' + (document.querySelector('.ui-modal')?.innerHTML || '').length + ' save=' + JSON.stringify({ n: document.querySelectorAll('#eSave').length, dis: document.querySelector('#eSave')?.disabled, txt: document.querySelector('#eSave')?.textContent, layers: document.querySelectorAll('.ui-modal-layer').length, pw: document.querySelector('#ePw')?.value, wa: document.querySelector('#eWa')?.value })), calls.filter(c => c.method === 'POST').map(c => c.path).join(',')); throw e; } };
const adminUsersMock = (responses) => async ({ req, path, body, ok }) => {
  if (path !== '/functions/v1/admin-users') return false;
  const r = responses[body.action] || { status: 400, body: { error: 'bad_request' } };
  await req.respond({ status: r.status || 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(r.body ?? r) });
  return true;
};

test('painel DEV: cadastro cria barbearia + conta (senha, confirmação, mostrar senha) pelo backend', async () => {
  const page = await newPage({ auth: true, admin: true, override: adminUsersMock({ create_shop: { ok: true, shop: { id: 'n1', slug: 'nova-barbearia', name: 'Nova Barbearia' }, account: { mode: 'created' } } }) });
  calls.length = 0;
  await page.goto(`${BASE}/dev/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-edit]');
  await page.$eval('#newShop', e => e.click());
  await page.waitForSelector('#eName'); await modalReady(page);
  for (const id of ['eName', 'eSlug', 'eOwner', 'eEmail', 'ePw', 'ePw2', 'eWa', 'eAddr', 'ePlan', 'eStatus']) assert.ok(await page.$('#' + id), `campo ${id}`);
  await page.type('#eName', 'Nova Barbearia');
  await page.type('#eOwner', 'Carlos');
  await page.type('#eEmail', 'carlos@example.com');
  await page.type('#ePw', 'senha1234');
  await page.type('#ePw2', 'senha9999');
  await page.$eval('[data-pw="ePw"]', e => e.click());
  assert.equal(await page.$eval('#ePw', e => e.type), 'text', 'mostrar senha');
  await page.$eval('#eSave', e => e.click());
  await page.waitForFunction(() => document.querySelector('.ui-toasts')?.textContent.includes('não conferem'));
  assert.equal(fnCalls().length, 0, 'não envia com senhas diferentes');
  await page.$eval('#ePw2', e => { e.value = ''; });
  await page.type('#ePw2', 'senha1234');
  await page.select('#ePlan', 'site');
  await page.$eval('#eSave', e => e.click());
  await page.waitForFunction(() => document.querySelector('.ui-toasts')?.textContent.includes('Empresa criada'));
  const c = fnCalls()[0];
  assert.equal(c.body.action, 'create_shop');
  assert.equal(c.body.email, 'carlos@example.com');
  assert.equal(c.body.password, 'senha1234');
  assert.equal(c.body.plan, 'site');
  assert.match(c.auth, /^Bearer /);
  assert.ok(!calls.some(x => x.path.includes('admin_create_barbershop')), 'criação passa pelo backend');
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('painel DEV: editar sem senha mantém a senha; nova senha usa set_owner_account; conta existente mostra último login', async () => {
  const page = await newPage({ auth: true, admin: true, override: adminUsersMock({ set_owner_account: { ok: true, mode: 'updated', email_changed: false, password_reset: true } }) });
  calls.length = 0;
  await page.goto(`${BASE}/dev/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-edit]');
  assert.match(await page.$eval('#shops', e => e.textContent), /Conta ativa/);
  await page.$eval('[data-edit]', e => e.click());
  await page.waitForSelector('#eSave'); await modalReady(page);
  assert.match(await page.$eval('.ui-modal', e => e.textContent), /Conta vinculada/);
  assert.match(await page.$eval('#ePw', e => e.placeholder), /manter/);
  await page.$eval('#eSave', e => e.click());
  await dumpOnFail(page, page.waitForFunction(() => document.querySelector('.ui-toasts')?.textContent.includes('Empresa atualizada'), { timeout: 8000 }));
  const upd = calls.find(x => x.path.endsWith('/admin_update_barbershop') && x.method === 'POST');
  assert.ok(upd && !('owner_email' in upd.body.p_patch), 'e-mail da conta não é sobrescrito pela RPC');
  assert.equal(fnCalls().length, 0, 'sem senha = nenhuma alteração de acesso');
  await page.waitForSelector('[data-edit]');
  await page.$eval('[data-edit]', e => e.click());
  await page.waitForSelector('#eSave'); await modalReady(page);
  await page.type('#ePw', 'novaSenha99');
  await page.type('#ePw2', 'novaSenha99');
  await page.$eval('#eSave', e => e.click());
  await dumpOnFail(page, page.waitForFunction(() => document.querySelector('.ui-toasts')?.textContent.includes('senha redefinida'), { timeout: 8000 }));
  assert.deepEqual({ ...fnCalls()[0].body }, { action: 'set_owner_account', shop_id: SHOP_ID, email: 'dono@example.com', password: 'novaSenha99' });
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('painel DEV: barbearia sem conta aparece no filtro e Edge Function fora do ar dá mensagem clara', async () => {
  const noAccount = async ({ path, ok }) => {
    if (path.endsWith('/admin_list_barbershops')) { ok([{ id: SHOP_ID, name: 'Legada', slug: 'legada', status: 'active', plan: 'complete', owner_name: null, owner_email: 'legado@example.com', owner_user_id: null, whatsapp: null, address: null, created_at: '2026-10-01T10:00:00Z', last_access_at: null, clients_count: 0, appointments_count: 0, upcoming_count: 0, members_count: 0, pending_account_exists: false }]); return true; }
    if (path === '/functions/v1/admin-users') return false; // cai no 404 abaixo
    return false;
  };
  const page = await newPage({ auth: true, admin: true, override: async a => (await noAccount(a)) || (a.path === '/functions/v1/admin-users' && (await a.req.respond({ status: 404, contentType: 'text/plain', headers: { 'access-control-allow-origin': '*' }, body: 'not found' }), true)) });
  await page.goto(`${BASE}/dev/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-edit]');
  await page.select('#fAccount', 'none');
  assert.match(await page.$eval('#shops', e => e.textContent), /Sem conta de acesso/);
  await page.select('#fAccount', 'ok');
  assert.match(await page.$eval('#shops', e => e.textContent), /Nenhuma empresa/);
  await page.select('#fAccount', '');
  await page.$eval('[data-edit]', e => e.click());
  await page.waitForSelector('#eSave'); await modalReady(page);
  await page.type('#ePw', 'senha1234');
  await page.type('#ePw2', 'senha1234');
  await page.$eval('#eSave', e => e.click());
  await dumpOnFail(page, page.waitForFunction(() => document.querySelector('.ui-toasts')?.textContent.includes('não publicado'), { timeout: 8000 }));
  await page.close();
});

const barberCtx = async ({ path, ok, body }) => {
  if (path.endsWith('/shop_context')) { ok({ id: SHOP_ID, name: 'Barbearia Teste', slug: 'barbearia-teste', status: 'active', plan: 'complete', timezone: 'America/Sao_Paulo', role: 'barber', support_mode: false, features: { site: true, chatbot: true } }); return true; }
  if (path.endsWith('/shop_dashboard_period')) { ok(periodData(body, { appointments: 1, finance_visible: false, revenue: null, revenue_count: null })); return true; }
  if (path.endsWith('/shop_dashboard')) { ok({ today: tomorrow, finance_visible: false, today_total: 1, today_confirmed: 1, today_completed: 0, yesterday_total: 0, upcoming_count: 1, clients_total: 3, clients_month: 1, revenue_today: null, revenue_week: null, revenue_month: null, expected_today: null, month_completed: 0, month_cancelled: 0, month_no_show: 0, top_service: null, top_professional: null, today_list: [], next_list: [] }); return true; }
  return false;
};

test('cargo barbeiro: menu sem financeiro/configuração, página restrita e dashboard sem valores', async () => {
  const page = await newPage({ auth: true, override: barberCtx });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelector('#kToday').textContent === '1');
  const nav = await page.$eval('.sidebar .menu', e => e.textContent);
  assert.match(nav, /Agenda/); assert.match(nav, /Clientes/);
  for (const hidden of ['Financeiro', 'Serviços', 'Profissionais', 'Horários', 'Meu site', 'Chatbot']) assert.ok(!nav.includes(hidden), `menu sem ${hidden}`);
  assert.equal(await page.$eval('#kRevenue', e => e.textContent), '—');
  assert.equal(await page.$eval('.finance', e => getComputedStyle(e).display), 'none');
  await page.goto(`${BASE}/lucros/`, { waitUntil: 'networkidle0' });
  assert.match(await page.$eval('main', e => e.textContent), /Acesso restrito/);
  assert.ok(!calls.some(c => c.path.endsWith('/shop_finance') && c.auth), 'financeiro nem é consultado');
  await page.goto(`${BASE}/configuracoes/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelector('#accRole').textContent === 'Barbeiro');
  assert.equal(await page.$eval('#shopDataBox', e => e.hidden), true);
  assert.equal(await page.$eval('#usersBox', e => e.hidden), true);
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('proprietário: Configurações lista usuários e adiciona barbeiro com senha pelo backend', async () => {
  const members = [{ user_id: 'u1', email: 'dono@example.com', full_name: 'Ricardo', role: 'owner', last_sign_in_at: null, blocked: false, professional_id: null }];
  const page = await newPage({ auth: true, override: async a => {
    if (a.path.endsWith('/shop_members')) { a.ok(members); return true; }
    return adminUsersMock({ member_create: { ok: true, mode: 'created', already_member: false, role: 'barber' } })(a);
  } });
  calls.length = 0;
  await page.goto(`${BASE}/configuracoes/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelector('#usersList')?.textContent.includes('dono@example.com'));
  assert.equal(await page.$eval('#usersBox', e => e.hidden), false);
  assert.equal(await page.$eval('[data-rm="u1"]', e => e.disabled), true, 'não remove a si mesmo');
  await page.$eval('#addUser', e => e.click());
  await page.waitForSelector('#uEmail'); await modalReady(page);
  await page.type('#uName', 'Zé Barbeiro');
  await page.type('#uEmail', 'ze@example.com');
  await page.type('#uPw', 'barbeiro123');
  await page.type('#uPw2', 'barbeiro123');
  await page.$eval('#uSave', e => e.click());
  await page.waitForFunction(() => document.querySelector('.ui-toasts')?.textContent.includes('Usuário criado'));
  const c = fnCalls()[0];
  assert.equal(c.body.action, 'member_create');
  assert.equal(c.body.role, 'barber');
  assert.equal(c.body.shop_id, SHOP_ID);
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('painel DEV: excluir barbearia exige digitar o nome, avisa que é permanente e atualiza a lista', async () => {
  let deleted = false;
  const page = await newPage({ auth: true, admin: true, override: async a => {
    if (a.path.endsWith('/admin_list_barbershops')) { a.ok(deleted ? [] : [{ id: SHOP_ID, name: 'Barbearia Temporária', slug: 'barbearia-temporaria', status: 'active', plan: 'complete', owner_name: 'T', owner_email: 'temp@example.com', owner_user_id: 'u9', whatsapp: null, address: null, created_at: '2026-12-01T10:00:00Z', last_access_at: null, clients_count: 2, appointments_count: 5, upcoming_count: 1, members_count: 1 }]); return true; }
    if (a.path.endsWith('/admin_delete_barbershop')) { deleted = true; a.ok({ deleted: true, id: SHOP_ID, name: 'Barbearia Temporária', counts: {}, orphan_user_ids: ['u9'] }); return true; }
    return adminUsersMock({ delete_orphan_users: { ok: true, deleted: ['u9'], kept: [] } })(a);
  } });
  calls.length = 0;
  await page.goto(`${BASE}/dev/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-edit]');
  await page.$eval('[data-edit]', e => e.click());
  await page.waitForSelector('#eDelete'); await modalReady(page);
  assert.match(await page.$eval('.danger-zone', e => e.textContent), /Suspender.*Cancelar.*Excluir/s);
  await page.$eval('#eDelete', e => e.click());
  await page.waitForSelector('#delName'); await modalReady(page);
  assert.match(await page.$eval('.ui-modal', e => e.textContent), /permanente e não pode ser desfeita/);
  assert.equal(await page.$eval('#delOk', e => e.disabled), true);
  await page.type('#delName', 'Barbearia Errada');
  assert.equal(await page.$eval('#delOk', e => e.disabled), true, 'nome errado não habilita');
  await page.$eval('#delName', e => { e.value = ''; });
  await page.type('#delName', 'barbearia temporária');
  assert.equal(await page.$eval('#delOk', e => e.disabled), false);
  await page.$eval('#delOk', e => e.click());
  await dumpOnFail(page, page.waitForFunction(() => document.querySelector('.ui-toasts')?.textContent.includes('excluída definitivamente'), { timeout: 8000 }));
  const del = calls.find(c => c.path.endsWith('/admin_delete_barbershop') && c.method === 'POST');
  assert.deepEqual(del.body, { p_id: SHOP_ID, p_confirm_name: 'barbearia temporária' });
  assert.deepEqual(fnCalls()[0].body, { action: 'delete_orphan_users', user_ids: ['u9'] });
  await page.waitForFunction(() => document.querySelector('#shops').textContent.includes('Nenhuma empresa cadastrada'));
  assert.match(await page.$eval('#stats', e => e.textContent), /Empresas0/);
  assert.deepEqual(page.errors, []);
  await page.close();
});

// ---- Recuperação de senha (link do e-mail do Supabase) ----
const recoveryHash = type => `#access_token=${fakeJwt}&expires_at=4102444800&expires_in=3600&refresh_token=r2&token_type=bearer&type=${type}`;

for (const entry of ['/', '/dashboard/', '/login/']) {
  test(`recuperação de senha: link que cai em ${entry} abre "Criar nova senha", salva e volta ao login`, async () => {
    const page = await newPage();
    await page.goto(`${BASE}${entry}${recoveryHash('recovery')}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#form:not([hidden])', { timeout: 8000 });
    assert.equal(new URL(page.url()).pathname, '/redefinir-senha/');
    assert.equal(new URL(page.url()).hash, '', 'token removido da barra de endereço');
    assert.match(await page.$eval('#title', e => e.textContent), /Criar nova senha/);
    // confirmação diferente é recusada
    await page.type('#p1', 'NovaSenha#2026'); await page.type('#p2', 'Outra#2026');
    await page.click('#submit');
    assert.match(await page.$eval('#msg', e => e.textContent), /não conferem/);
    await page.$eval('#p2', e => { e.value = ''; });
    await page.type('#p2', 'NovaSenha#2026');
    const before = calls.length;
    await page.click('#submit');
    await page.waitForFunction(() => /sucesso/.test(document.getElementById('info').textContent));
    const upd = calls.slice(before).find(c => c.path === '/auth/v1/user' && c.method === 'PUT');
    assert.ok(upd, 'senha enviada ao Supabase Auth');
    assert.equal(upd.body.password, 'NovaSenha#2026');
    assert.ok(!('email' in upd.body), 'só a senha muda');
    await page.waitForFunction(() => location.pathname === '/login/', { timeout: 8000 });
    await page.waitForFunction(() => /Senha alterada com sucesso/.test(document.getElementById('msg').textContent));
    assert.equal(await page.evaluate(() => localStorage.getItem('sb-idtvkslyyexwbqcgrozh-auth-token')), null, 'sessão do link encerrada');
    assert.deepEqual(page.errors, []);
    await page.close();
  });
}

test('recuperação de senha: convite mostra "Criar sua senha"; link vencido mostra aviso', async () => {
  const page = await newPage();
  await page.goto(`${BASE}/redefinir-senha/${recoveryHash('invite')}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#form:not([hidden])');
  assert.match(await page.$eval('#title', e => e.textContent), /Criar sua senha/);
  await page.goto(`${BASE}/?x=1#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => location.pathname === '/redefinir-senha/' && /expirou/.test(document.getElementById('info').textContent));
  assert.equal(await page.$eval('#form', f => f.hidden), true);
  await page.close();
});

test('recuperação de senha: login normal com sessão salva continua indo ao painel', async () => {
  const page = await newPage({ auth: true });
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => location.pathname === '/dashboard/');
  await page.close();
});

// ---- Central de notificações (sino) ----
test('central de notificações: badge, lista, marcar lida/todas e abrir o agendamento', async () => {
  const page = await newPage({ auth: true, mobile: true });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.getElementById('notifBadge') && !document.getElementById('notifBadge').hidden);
  assert.equal(await page.$eval('#notifBadge', e => e.textContent), '2');
  assert.match(await page.$eval('#notifBell', e => e.getAttribute('aria-label')), /2 não lidas/);
  await page.click('#notifBell');
  await page.waitForSelector('#notifPanel:not([hidden]) .notif-open');
  await page.waitForNetworkIdle({ idleTime: 150 }); // abrir recarrega a lista (load) e recria os itens
  assert.equal(await page.$$eval('.notif-item.unread', e => e.length), 2);
  await shot(page, 'mobile-notificacoes');
  assert.match(await page.$eval('#notifList', e => e.textContent), /Junior agendou Corte para amanhã às 09:15/);
  assert.equal(await page.$('#notifList img'), null, 'texto do banco é escapado (sem XSS)');
  // painel cabe na tela do celular, sem overflow horizontal
  const box = await page.$eval('#notifPanel', e => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, w: innerWidth }; });
  assert.ok(box.l >= 0 && box.r <= box.w, JSON.stringify(box));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  // marcar uma
  let before = calls.length;
  await page.click('.notif-mark[data-mark="10"]');
  await page.waitForFunction(() => document.getElementById('notifBadge').textContent === '1');
  const markCall = async from => { for (let i = 0; i < 50; i++) { const c = calls.slice(from).find(x => x.method === 'POST' && x.path.endsWith('/shop_notifications_mark_read')); if (c) return c; await new Promise(r => setTimeout(r, 50)); } return {}; };
  assert.deepEqual((await markCall(before)).body, { p_shop_id: SHOP_ID, p_ids: [10] });
  // marcar todas
  before = calls.length;
  await page.click('#notifReadAll');
  await page.waitForFunction(() => document.getElementById('notifBadge').hidden);
  assert.deepEqual((await markCall(before)).body, { p_shop_id: SHOP_ID });
  // fechar pelo fundo e reabrir; tocar no aviso abre a agenda no agendamento certo
  await page.click('#notifClose');
  assert.equal(await page.$eval('#notifPanel', e => e.hidden), true);
  await page.click('#notifBell');
  await page.waitForSelector('#notifPanel:not([hidden]) .notif-open');
  await page.waitForNetworkIdle({ idleTime: 150 }); // abrir recarrega a lista (load) e recria os itens
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.notif-open[data-id="11"]')]);
  assert.equal(new URL(page.url()).pathname, '/agendamentos/');
  await page.waitForSelector('.ui-modal', { timeout: 8000 });
  assert.match(await page.$eval('.ui-modal', e => e.textContent), /Maria/, 'abriu os detalhes do agendamento a1');
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('central de notificações: URL externa vinda do banco nunca é aberta', async () => {
  const page = await newPage({ auth: true });
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  await page.click('#notifBell');
  await page.waitForSelector('.notif-open[data-id="9"]');
  await shot(page, 'desktop-notificacoes');
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('.notif-open[data-id="9"]')]);
  assert.equal(new URL(page.url()).origin, BASE);
  assert.equal(new URL(page.url()).pathname, '/agendamentos/');
  await page.close();
});

// ---- Agenda: resumo deixa claro qual dia está sendo mostrado ----
test('agenda: resumo identifica o dia (hoje/amanhã/data) e "Voltar para hoje" só aparece fora de hoje', async () => {
  const page = await newPage({ auth: true, mobile: true });
  await page.goto(`${BASE}/agendamentos/`, { waitUntil: 'networkidle0' });
  const ddmm = k => k.split('-').reverse().slice(0, 2).join('/');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  const tmr = new Date(Date.parse(today + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
  const after = new Date(Date.parse(today + 'T12:00:00Z') + 2 * 86400000).toISOString().slice(0, 10);
  const text = id => page.$eval(id, e => e.textContent.trim());
  await page.waitForFunction(() => document.getElementById('sTotal').textContent !== '—');
  assert.equal(await text('#summaryTitle'), `Resumo de hoje — ${ddmm(today)}`);
  assert.equal(await page.$eval('#goToday', e => e.hidden), true);
  assert.equal(await text('#dayBadge'), 'Hoje');
  for (const id of ['#sTotal', '#sDone', '#sCancelled', '#sNoShow', '#sBlocks']) assert.match(await text(id), /^\d+$/);
  await shot(page, 'mobile-agenda-hoje');
  await page.click('#next');
  await page.waitForFunction(t => document.getElementById('summaryTitle').textContent.includes(t), {}, ddmm(tmr));
  assert.equal(await text('#summaryTitle'), `Resumo de amanhã — ${ddmm(tmr)}`);
  await page.waitForFunction(() => !document.querySelector('#timeline .ui-spinner'));
  await shot(page, 'mobile-agenda-amanha');
  assert.equal(await page.$eval('#goToday', e => e.hidden), false);
  await page.click('#next');
  await page.waitForFunction(t => document.getElementById('summaryTitle').textContent === `Resumo de ${t}`, {}, ddmm(after));
  assert.equal(await page.$eval('#dayBadge', e => e.hidden), true);
  await page.click('#goToday');
  await page.waitForFunction(t => document.getElementById('summaryTitle').textContent === `Resumo de hoje — ${t}`, {}, ddmm(today));
  await page.click('#weekView');
  await page.waitForFunction(() => /^Resumo da semana — \d\d\/\d\d a \d\d\/\d\d$/.test(document.getElementById('summaryTitle').textContent));
  // data escolhida no calendário
  await page.click('#todayView');
  await page.$eval('#datePick', (e, v) => { e.value = v; e.dispatchEvent(new Event('change')); }, after);
  await page.waitForFunction(t => document.getElementById('summaryTitle').textContent === `Resumo de ${t}`, {}, ddmm(after));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'sem overflow horizontal no celular');
  assert.deepEqual(page.errors, []);
  await page.close();
});

// ---- Logo do estabelecimento e foto do assistente (chatbot) ----
test('chatbot público: logo da empresa no topo e foto do assistente; sem imagens → logo padrão e inicial', async () => {
  const logo = `${PUB}/${SHOP_ID}/logo-1.png`, avatar = `${PUB}/${SHOP_ID}/chatbot-1.png`;
  const withImgs = publicShop(); withImgs.shop.logo_url = logo; withImgs.chatbot.avatar_url = avatar;
  let page = await newPage({ mobile: true, publicData: withImgs });
  await page.goto(`${BASE}/chatbot/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  let st = await page.evaluate(() => ({ logo: shopLogo.src, pending: shopLogo.classList.contains('pending'), avatar: document.querySelector('.avatar img')?.src,
    fit: getComputedStyle(document.querySelector('.avatar img')).objectFit, w: document.querySelector('.avatar img').getBoundingClientRect().width, h: document.querySelector('.avatar img').getBoundingClientRect().height }));
  assert.equal(st.logo, logo); assert.equal(st.pending, false); assert.equal(st.avatar, avatar);
  assert.equal(st.fit, 'cover'); assert.equal(Math.round(st.w), Math.round(st.h), 'avatar circular sem distorção');
  await shot(page, 'mobile-chatbot-logo-e-foto');
  assert.deepEqual(page.errors, []);
  await page.close();
  page = await newPage({ mobile: true }); // publicShop(): logo_url null, sem avatar_url (banco antes da migration)
  await page.goto(`${BASE}/chatbot/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  st = await page.evaluate(() => ({ logo: new URL(shopLogo.src).pathname, pending: shopLogo.classList.contains('pending'), img: !!document.querySelector('.avatar img'), text: document.querySelector('.avatar').textContent }));
  assert.deepEqual(st, { logo: '/img/logo.png', pending: false, img: false, text: 'V' });
  await page.close();
  // logo quebrada → volta para a logo padrão
  const broken = publicShop(); broken.shop.logo_url = 'https://img.invalid/x.png';
  page = await newPage({ mobile: true, publicData: broken });
  await page.goto(`${BASE}/chatbot/?barbearia=barbearia-teste`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => new URL(shopLogo.src).pathname === '/img/logo.png');
  await page.close();
});

test('painel chatbot: enviar, trocar e remover a foto do assistente (prévia + gravação + limpeza do storage)', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const file = join(mkdtempSync(join(tmpdir(), 'vsa-')), 'foto.png'); writeFileSync(file, PNG);
  const saved = `${PUB}/${SHOP_ID}/chatbot-antiga.png`;
  calls.length = 0;
  const override = async ({ req, path, ok }) => {
    if (path === '/rest/v1/barbershop_settings' && req.method() === 'GET')
      return ok({ barbershop_id: SHOP_ID, chatbot_enabled: true, chatbot_name: 'Vision Bot', chatbot_greeting: 'Oi', chatbot_sync_with_site: true, chatbot_theme: 'cyan', chatbot_avatar_url: saved }), true;
    if (path.startsWith('/storage/v1/object/shop-assets/') && req.method() === 'POST') return ok({ Key: path.split('/object/')[1] }), true;
    if (path === '/storage/v1/object/shop-assets' && req.method() === 'DELETE') return ok([]), true;
    return false;
  };
  const page = await newPage({ auth: true, mobile: true, override });
  await page.goto(`${BASE}/chatbot-config/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#botPhoto:not([hidden]) #photoPreview img');
  assert.equal(await page.$eval('#avatar img', e => e.src), saved, 'prévia usa a foto salva');
  // trocar: upload na pasta da empresa, prévia atualiza na hora
  await (await page.$('#photoInput')).uploadFile(file);
  await page.waitForFunction(s => document.querySelector('#avatar img')?.src.includes('/chatbot-') && !document.querySelector('#avatar img').src.endsWith('antiga.png'), {}, saved);
  const up = calls.find(c => c.method === 'POST' && c.path.startsWith('/storage/v1/object/shop-assets/'));
  assert.match(up.path, new RegExp(`/shop-assets/${SHOP_ID}/chatbot-\\d+-[a-z0-9]+\\.png$`));
  const newUrl = await page.$eval('#photoPreview img', e => e.src);
  await shot(page, 'mobile-painel-chatbot-foto');
  // nome do bot muda e a prévia acompanha sem perder a foto
  await page.$eval('#name', e => { e.value = 'Zeca'; e.dispatchEvent(new Event('input')); });
  assert.equal(await page.$eval('#pname', e => e.textContent), 'Zeca');
  assert.equal(await page.$eval('#avatar img', e => e.src), newUrl);
  await page.click('#save');
  await page.waitForFunction(() => document.getElementById('state').textContent.includes('salvas'));
  let patch = calls.filter(c => c.method === 'PATCH' && c.path === '/rest/v1/barbershop_settings').at(-1);
  assert.equal(patch.body.chatbot_avatar_url, newUrl);
  assert.equal('logo_url' in patch.body, false, 'foto do bot não mexe na logo');
  const dels = () => calls.filter(c => c.method === 'DELETE' && c.path === '/storage/v1/object/shop-assets');
  for (let i = 0; i < 100 && !dels().length; i++) await new Promise(r => setTimeout(r, 50));
  const delOld = dels().at(-1);
  assert.deepEqual(delOld.body.prefixes, [`${SHOP_ID}/chatbot-antiga.png`], 'foto substituída sai do storage');
  // remover: volta para a inicial na prévia e grava null
  await page.click('#removePhoto');
  assert.equal(await page.$('#avatar img'), null);
  assert.equal(await page.$eval('#avatar', e => e.textContent), 'Z');
  const patches = () => calls.filter(c => c.method === 'PATCH' && c.path === '/rest/v1/barbershop_settings');
  const before2 = patches().length;
  await page.click('#save');
  for (let i = 0; i < 100 && patches().length === before2; i++) await new Promise(r => setTimeout(r, 50));
  patch = patches().at(-1);
  assert.equal(patch.body.chatbot_avatar_url, null);
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('painel chatbot: sem a coluna no banco (migration pendente) a seção de foto fica oculta e nada é gravado nela', async () => {
  calls.length = 0;
  const page = await newPage({ auth: true, mobile: true });
  await page.goto(`${BASE}/chatbot-config/`, { waitUntil: 'networkidle0' });
  assert.equal(await page.$eval('#botPhoto', e => e.hidden), true);
  assert.equal(await page.$eval('#avatar', e => e.textContent), 'B');
  await page.click('#save');
  await page.waitForFunction(() => document.getElementById('state').textContent.includes('salvas'));
  const patch = calls.filter(c => c.method === 'PATCH' && c.path === '/rest/v1/barbershop_settings').at(-1);
  assert.equal('chatbot_avatar_url' in patch.body, false);
  assert.deepEqual(page.errors, []);
  await page.close();
});

// ---- Dashboard por período, conclusão com pagamento e Financeiro por forma ----
test('dashboard: período Hoje/Ontem/Semana/Mês/Personalizado atualiza os cards e os cards levam às páginas certas', async () => {
  const page = await newPage({ auth: true, mobile: true });
  const periodCalls = () => calls.filter(c => c.path.endsWith('/shop_dashboard_period') && c.method === 'POST').map(c => c.body);
  calls.length = 0;
  await page.goto(`${BASE}/dashboard/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelector('#kToday').textContent === '7');
  const txt = id => page.$eval(id, e => e.textContent.trim());
  const href = id => page.$eval(id, e => e.getAttribute('href'));
  assert.equal(await page.$eval('#periodBar [data-p="today"]', e => e.getAttribute('aria-pressed')), 'true');
  assert.equal(await txt('#lAppts'), 'Agendamentos Hoje');
  assert.equal(await txt('#lRevenue'), 'Faturamento Hoje');
  assert.equal(periodCalls()[0].p_period, 'today');
  await shot(page, 'mobile-dashboard-hoje');
  for (const [p, label, n] of [['yesterday', 'Agendamentos Ontem', '4'], ['week', 'Agendamentos na Semana', '30'], ['month', 'Agendamentos no Mês', '120']]) {
    await page.click(`#periodBar [data-p="${p}"]`);
    await page.waitForFunction((l, v) => document.querySelector('#lAppts').textContent === l && document.querySelector('#kToday').textContent === v, {}, label, n);
    assert.equal(periodCalls().at(-1).p_period, p);
    assert.match(page.url(), new RegExp(`periodo=${p}`));
  }
  assert.equal(await txt('#lServices'), 'Serviços no Mês');
  assert.equal(await txt('#lTopService'), 'Serviço mais vendido (mês)');
  assert.equal(await txt('#periodRange'), '01/12 a 31/12');
  assert.equal(await txt('#kRevenue').then(v => v.replace(/\s/g, ' ')), 'R$ 1.280,00');
  await shot(page, 'mobile-dashboard-mes');
  // destinos dos cards (preservam o período quando faz sentido)
  assert.equal(await href('#cardRevenue'), '/lucros/?periodo=month&de=2026-12-01&ate=2026-12-31');
  assert.match(await href('#cardAppts'), /^\/agendamentos\/\?date=\d{4}-\d{2}-\d{2}$/);
  assert.equal(await href('#cardClients'), '/clientes/');
  assert.equal(await href('#cardServices'), '/servicos/');
  assert.equal(await href('#cardTopService'), '/servicos/');
  assert.equal(await href('#cardTopPro'), '/profissionais/');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'sem overflow horizontal');
  // personalizado
  await page.click('#periodBar [data-p="custom"]');
  assert.equal(await page.$eval('#periodCustom', e => e.hidden), false);
  await page.$eval('#pFrom', e => { e.value = '2026-11-03'; });
  await page.$eval('#pTo', e => { e.value = '2026-11-10'; });
  await page.click('#periodCustom button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#lAppts').textContent === 'Agendamentos no Período');
  assert.deepEqual((({ p_period, p_from, p_to }) => ({ p_period, p_from, p_to }))(periodCalls().at(-1)), { p_period: 'custom', p_from: '2026-11-03', p_to: '2026-11-10' });
  assert.equal(await txt('#periodRange'), '03/11 a 10/11');
  // semana abre a agenda em modo semana; o card inteiro é clicável (toque fora do texto)
  await page.click('#periodBar [data-p="week"]');
  await page.waitForFunction(() => document.querySelector('#kToday').textContent === '30');
  assert.match(await href('#cardAppts'), /view=week/);
  await page.click('#periodBar [data-p="month"]');
  await page.waitForFunction(() => document.querySelector('#kToday').textContent === '120');
  calls.length = 0;
  const box = await page.$eval('#cardRevenue', e => { const r = e.getBoundingClientRect(); return { x: r.right - 12, y: r.top + 10 }; });
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.mouse.click(box.x, box.y)]);
  assert.equal(new URL(page.url()).pathname, '/lucros/');
  await page.waitForFunction(() => document.querySelector('#pRevenue').textContent !== '—');
  const f = calls.filter(c => c.path.endsWith('/shop_finance') && c.method === 'POST').at(-1).body;
  assert.deepEqual([f.p_from, f.p_to], ['2026-12-01', '2026-12-31'], 'Financeiro abre no mesmo período do Dashboard');
  assert.equal(await page.$eval('#preset', e => e.value), 'month');
  if (process.env.E2E_SHOTS) {
    await page.setViewport({ width: 1366, height: 900 });
    await shot(page, 'desktop-financeiro');
    await page.goto(`${BASE}/dashboard/?periodo=week`, { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.querySelector('#kToday').textContent === '30');
    await shot(page, 'desktop-dashboard-semana');
  }
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('agenda: "Concluir atendimento" direto no card abre o modal com valor ajustável e forma de pagamento', async () => {
  const now = new Date();
  const appt = { id: 'a9', starts_at: now.toISOString(), ends_at: new Date(now.getTime() + 1800000).toISOString(), status: 'confirmed', client_name: 'Carlos', client_phone: '5521977776666', service_name: 'Corte', price: 40, source: 'site', notes: null, professional_id: PRO1, service_id: SVC, client_id: 'c1', cancel_reason: null, payment_method: null, paid_amount: null };
  const future = { ...appt, id: 'a10', client_name: 'Futuro', starts_at: `${tomorrow}T15:00:00.000Z`, ends_at: `${tomorrow}T15:30:00.000Z` };
  const override = async ({ req, path, ok }) => {
    if (path === '/rest/v1/appointments' && req.method() === 'GET') {
      const id = new URL(req.url()).searchParams.get('id');
      const rows = [appt, future].filter(r => !id || id === `eq.${r.id}`);
      ok((req.headers()['accept'] || '').includes('vnd.pgrst.object') ? rows[0] : rows); return true;
    }
    return false;
  };
  const page = await newPage({ auth: true, mobile: true, override });
  calls.length = 0;
  await page.goto(`${BASE}/agendamentos/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#timeline [data-complete="a9"]');
  assert.equal(await page.$('#timeline [data-complete="a10"]'), null, 'agendamento futuro conclui só pelo Gerenciar');
  assert.ok(await page.$('#timeline [data-open="a9"]'), 'Gerenciar continua no card');
  await shot(page, 'mobile-agenda-concluir');
  await page.click('#timeline [data-complete="a9"]');
  await page.waitForSelector('.ui-modal #cAmount');
  const modal = await page.$eval('.ui-modal', e => e.textContent);
  for (const t of ['Carlos', 'Corte', 'Ana', 'Pix', 'Dinheiro', 'Cartão de débito', 'Cartão de crédito', 'Outro']) assert.ok(modal.includes(t), `modal mostra ${t}`);
  assert.equal(await page.$eval('#cAmount', e => e.value), '40,00');
  assert.equal(await page.$eval('#cOk', e => e.disabled), true, 'exige forma de pagamento');
  await page.click('[data-pay="pix"]');
  await page.$eval('#cAmount', e => { e.value = '35,50'; e.dispatchEvent(new Event('input')); });
  assert.equal(await page.$eval('#cOk', e => e.disabled), false);
  await shot(page, 'mobile-modal-concluir');
  const inView = await page.$eval('#cOk', e => { const r = e.getBoundingClientRect(); return r.bottom <= innerHeight && r.top >= 0; });
  assert.ok(inView, 'botão de confirmar visível no celular');
  await page.click('#cOk');
  await page.waitForFunction(() => document.querySelector('.ui-toasts')?.textContent.includes('Atendimento concluído'));
  const c = calls.filter(x => x.path.endsWith('/complete_appointment') && x.method === 'POST');
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].body, { p_appointment_id: 'a9', p_payment_method: 'pix', p_amount: 35.5 });
  assert.ok(!calls.some(x => x.path.endsWith('/set_appointment_status')), 'conclusão passa pela RPC com pagamento');
  // pelo "Gerenciar", "Concluir atendimento" abre o mesmo fluxo
  await page.waitForNetworkIdle({ idleTime: 150 });
  await page.waitForSelector('#timeline [data-open="a9"]');
  await page.click('#timeline [data-open="a9"]');
  await page.waitForSelector('.ui-modal [data-act="completed"]');
  await page.click('.ui-modal [data-act="completed"]');
  await page.waitForSelector('.ui-modal #cAmount');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(page.errors, []);
  await page.close();
});

test('financeiro: divisão por forma de pagamento e filtro por forma', async () => {
  const page = await newPage({ auth: true, mobile: true });
  calls.length = 0;
  await page.goto(`${BASE}/lucros/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#payGrid [data-m="pix"]');
  const labels = await page.$$eval('#payGrid button small', els => els.map(e => e.textContent));
  assert.deepEqual(labels, ['Pix', 'Dinheiro', 'Débito', 'Crédito', 'Outro', 'Não informado']);
  assert.equal(await page.$eval('#payTotal', e => e.textContent.replace(/\s/g, ' ')), 'R$ 3.200,00');
  assert.equal(await page.$eval('#payGrid [data-m="pix"] b', e => e.textContent.replace(/\s/g, ' ')), 'R$ 1.800,00');
  const last = () => calls.filter(c => c.path.endsWith('/shop_finance') && c.method === 'POST').at(-1).body;
  assert.equal(last().p_method, null);
  assert.deepEqual([last().p_from.slice(8), last().p_to.slice(0, 8) === last().p_from.slice(0, 8)], ['01', true], 'padrão: mês atual inteiro');
  await page.select('#method', 'pix');
  await page.waitForFunction(() => document.querySelector('#pRevenueLabel').textContent.includes('Pix'));
  assert.equal(last().p_method, 'pix');
  await page.click('#payGrid [data-m="credit"]');
  await page.waitForFunction(() => document.querySelector('#method').value === 'credit');
  await page.waitForFunction(() => document.querySelector('#payGrid [data-m="credit"]')?.getAttribute('aria-pressed') === 'true');
  assert.equal(last().p_method, 'credit');
  const n = calls.length;
  await page.select('#preset', 'today');
  for (let i = 0; i < 100 && !calls.slice(n).some(c => c.path.endsWith('/shop_finance') && c.method === 'POST'); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(last().p_from, last().p_to);
  assert.equal(last().p_method, 'credit', 'filtro de forma combina com o período');
  await shot(page, 'mobile-financeiro-formas');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'sem overflow horizontal');
  assert.deepEqual(page.errors, []);
  await page.close();
});
