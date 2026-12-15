// Testes unitários dos utilitários usados em todo o front (fuso horário, telefone, URLs, erros).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zonedToISO, dateKey, addDays, weekday, normalizePhone, isValidPhone, fmtPhone, safeUrl, socialUrl, errorMessage, esc } from '../js/ui.js';

test('zonedToISO converte horário local de São Paulo para UTC', () => {
  assert.equal(zonedToISO('2026-11-03', '10:00', 'America/Sao_Paulo'), '2026-11-03T13:00:00.000Z');
  assert.equal(zonedToISO('2026-11-03', '00:00', 'America/Sao_Paulo'), '2026-11-03T03:00:00.000Z');
  assert.equal(zonedToISO('2026-07-01', '09:30', 'America/Manaus'), '2026-07-01T13:30:00.000Z');
});

test('dateKey usa o fuso da barbearia (virada de dia)', () => {
  assert.equal(dateKey('2026-11-04T02:30:00Z', 'America/Sao_Paulo'), '2026-11-03');
  assert.equal(dateKey('2026-11-04T03:30:00Z', 'America/Sao_Paulo'), '2026-11-04');
});

test('addDays e weekday atravessam meses', () => {
  assert.equal(addDays('2026-10-31', 1), '2026-11-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(weekday('2026-11-01'), 0);
});

test('telefone: normalização igual à do banco', () => {
  assert.equal(normalizePhone('(21) 98888-7777'), '5521988887777');
  assert.equal(normalizePhone('2133334444'), '552133334444');
  assert.equal(normalizePhone('+55 21 98888-7777'), '5521988887777');
  assert.equal(isValidPhone('123'), false);
  assert.equal(isValidPhone('21988887777'), true);
  assert.equal(fmtPhone('5521988887777'), '(21) 98888-7777');
});

test('URLs: bloqueia javascript: e monta redes sociais', () => {
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('https://x.com/a'), 'https://x.com/a');
  assert.equal(socialUrl('instagram', '@barbearia.vision'), 'https://instagram.com/barbearia.vision');
  assert.equal(socialUrl('tiktok', 'abc"><script>'), 'https://tiktok.com/@abcscript');
});

test('erros do banco viram mensagens amigáveis sem detalhes internos', () => {
  assert.match(errorMessage({ message: 'SLOT_UNAVAILABLE' }), /indisponível/);
  assert.match(errorMessage({ message: 'update or delete on table "services" violates foreign key constraint' }), /histórico/);
  assert.match(errorMessage(new Error('Failed to fetch')), /conexão/);
  assert.equal(esc('<b a="1">'), '&lt;b a=&quot;1&quot;&gt;');
});

// Regressão (produção 2026-11-03): com trailingSlash=false a Vercel redirecionava /login/ → /login
// e todos os assets relativos (login.js, dashboard.css...) davam 404.
test('vercel.json mantém a barra final quando as páginas usam assets relativos', async () => {
  const { readFileSync, readdirSync, existsSync } = await import('node:fs');
  const cfg = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const pages = readdirSync(new URL('..', import.meta.url), { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(new URL(`../${d.name}/index.html`, import.meta.url)));
  const relative = pages.filter(d => /(src|href)="(?!\/|https?:|#|mailto:|data:)[^"]+\.(js|css)"/.test(
    readFileSync(new URL(`../${d.name}/index.html`, import.meta.url), 'utf8')));
  assert.ok(relative.length > 0);
  assert.equal(cfg.trailingSlash, true, `páginas com assets relativos: ${relative.map(d => d.name).join(', ')}`);
});

test('links curtos /link/:slug e /chat/:slug funcionam com e sem barra final', async () => {
  const { readFileSync } = await import('node:fs');
  const cfg = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const sources = cfg.redirects.map(r => r.source);
  for (const s of ['/link/:slug', '/link/:slug/', '/chat/:slug', '/chat/:slug/']) assert.ok(sources.includes(s), `falta redirect ${s}`);
});

test('marca: nenhum texto visível com BarberSaaS (só identificadores internos)', async () => {
  const { readFileSync, readdirSync, statSync } = await import('node:fs');
  const { join, extname } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const skip = new Set(['node_modules', 'dist', '.git', 'tests', 'scripts', 'supabase', 'docs', '.vercel', '.claude']);
  // identificadores técnicos mantidos de propósito (chaves de storage, cache do SW, cron/Vault, header interno)
  const internal = /barbersaas[._-](shop|supportShop|seen|notifications|maintenance|dispatch_secret|source|%)|barbersaas-\$\{|"barbersaas-"|x-barbersaas-source/g;
  const bad = [];
  const walk = d => { for (const n of readdirSync(d)) { const p = join(d, n); if (skip.has(n)) continue;
    if (statSync(p).isDirectory()) walk(p);
    else if (['.html', '.js', '.css', '.webmanifest'].includes(extname(n))) {
      readFileSync(p, 'utf8').split('\n').forEach((l, i) => { if (/barber\s*-?\s*(<span>)?\s*saas/i.test(l.replace(internal, ''))) bad.push(`${p}:${i + 1}`); });
    } } };
  walk(root);
  assert.deepEqual(bad, []);
  const m = JSON.parse(readFileSync(join(root, 'manifest.webmanifest'), 'utf8'));
  assert.equal(m.name, 'VS Agenda');
  assert.equal(m.short_name, 'VS Agenda');
});

test('PWA iOS: botões fixos do topo respeitam a safe area (viewport-fit=cover)', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../ui.css', import.meta.url), 'utf8');
  for (const sel of ['.menu-mobile', '.notif-bell'])
    assert.match(css, new RegExp(`\\${sel}\\{top:max\\(18px,calc\\(env\\(safe-area-inset-top`), `${sel} sem safe-area-inset-top`);
  assert.match(css, /\.content\{padding-top:max\(78px,calc\(env\(safe-area-inset-top/);
});

test('Central de Notificações: classe do body não reaproveita estilo de item (fundo continua escuro)', async () => {
  const { readFileSync } = await import('node:fs');
  const js = readFileSync(new URL('../js/notifications.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../ui.css', import.meta.url), 'utf8');
  const cls = js.match(/document\.body\.classList\.toggle\("([^"]+)"/)[1];
  assert.doesNotMatch(css, new RegExp(`(^|[},\\s])\\.${cls}\\b`, 'm'), `.${cls} tem estilo próprio e vazaria para o <body>`);
  assert.match(readFileSync(new URL('../menu.css', import.meta.url), 'utf8'), /html\{background:#0b1220\}/);
});

test('periodRange: Hoje/Ontem/Semana (seg–dom)/Mês inteiro, como no banco', async () => {
  const { periodRange } = await import('../js/ui.js');
  assert.deepEqual(periodRange('today', '2026-12-15'), ['2026-12-15', '2026-12-15']);
  assert.deepEqual(periodRange('yesterday', '2026-12-01'), ['2026-11-30', '2026-11-30']);
  assert.deepEqual(periodRange('week', '2026-12-15'), ['2026-12-14', '2026-12-20']); // terça
  assert.deepEqual(periodRange('week', '2026-12-20'), ['2026-12-14', '2026-12-20']); // domingo
  assert.deepEqual(periodRange('week', '2026-12-14'), ['2026-12-14', '2026-12-20']); // segunda
  assert.deepEqual(periodRange('month', '2026-12-15'), ['2026-12-01', '2026-12-31']);
  assert.deepEqual(periodRange('month', '2028-02-10'), ['2028-02-01', '2028-02-29']);
  assert.deepEqual(periodRange('month', '2026-01-31'), ['2026-01-01', '2026-01-31']);
});

test('parseMoney aceita formatos brasileiros e recusa vazio', async () => {
  const { parseMoney, moneyInput } = await import('../js/ui.js');
  assert.equal(parseMoney('35'), 35);
  assert.equal(parseMoney('35,5'), 35.5);
  assert.equal(parseMoney('R$ 1.234,56'), 1234.56);
  assert.equal(parseMoney('40.00'), 40);
  assert.equal(parseMoney('1.500'), 1500);
  assert.ok(Number.isNaN(parseMoney('')));
  assert.ok(Number.isNaN(parseMoney('abc')));
  assert.equal(moneyInput(40), '40,00');
});
