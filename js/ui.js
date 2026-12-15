// Utilitários de interface compartilhados (sem dependências).

export const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const brl = v => Number(v || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
export const DEFAULT_TZ = "America/Sao_Paulo";

// ------------------------------------------------------------------ pagamentos (mesmos códigos do banco)
export const PAYMENT_METHODS = [["pix", "Pix"], ["cash", "Dinheiro"], ["debit", "Cartão de débito"], ["credit", "Cartão de crédito"], ["other", "Outro"]];
export const PAYMENT_SHORT = { pix: "Pix", cash: "Dinheiro", debit: "Débito", credit: "Crédito", other: "Outro", none: "Não informado" };
// "35", "35,5", "R$ 1.234,56", "40.00" → número; vazio/inválido → NaN
export function parseMoney(v) {
  const s = String(v ?? "").replace(/[^\d,.]/g, "");
  if (!/\d/.test(s)) return NaN;
  const n = s.includes(",") ? Number(s.replace(/\./g, "").replace(",", ".")) : /^\d{1,3}(\.\d{3})+$/.test(s) ? Number(s.replace(/\./g, "")) : Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}
export const moneyInput = v => Number(v || 0).toFixed(2).replace(".", ",");

// ------------------------------------------------------------------ datas no fuso da barbearia
export function dateKey(d = new Date(), tz = DEFAULT_TZ) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d));
}
export function fmtTime(d, tz = DEFAULT_TZ) {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(new Date(d));
}
export function fmtDate(d, tz = DEFAULT_TZ, opts = { day: "2-digit", month: "2-digit" }) {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: tz, ...opts }).format(new Date(d));
}
export function fmtDateLong(key) {
  const [y, m, d] = key.split("-").map(Number);
  const s = new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(new Date(Date.UTC(y, m - 1, d, 12)));
  return s.charAt(0).toUpperCase() + s.slice(1);
}
export function addDays(key, n) {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n, 12));
  return dt.toISOString().slice(0, 10);
}
export function weekday(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
}
// Períodos do Dashboard/Financeiro — mesma definição de private.period_bounds no banco
// (semana = segunda a domingo; mês = mês inteiro).
export function periodRange(period, today) {
  if (period === "yesterday") return [addDays(today, -1), addDays(today, -1)];
  if (period === "week") { const wd = weekday(today); const mon = addDays(today, wd === 0 ? -6 : 1 - wd); return [mon, addDays(mon, 6)]; }
  if (period === "month") { const first = today.slice(0, 8) + "01"; const next = addDays(first, 32).slice(0, 8) + "01"; return [first, addDays(next, -1)]; }
  return [today, today];
}
export const WEEKDAYS_SHORT = ["DOM", "SEG", "TER", "QUA", "QUI", "SEX", "SÁB"];
export const WEEKDAYS = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];

// Converte data+hora locais de um fuso em ISO UTC (correto mesmo com mudança de fuso).
export function zonedToISO(key, hhmm, tz = DEFAULT_TZ) {
  const [y, m, d] = key.split("-").map(Number);
  const [h, mi] = hhmm.split(":").map(Number);
  let guess = Date.UTC(y, m - 1, d, h, mi);
  for (let i = 0; i < 2; i++) guess = Date.UTC(y, m - 1, d, h, mi) - tzOffsetMs(guess, tz);
  return new Date(guess).toISOString();
}
function tzOffsetMs(utcMs, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utcMs;
}

// ------------------------------------------------------------------ telefone
export function phoneDigits(v) { return String(v || "").replace(/\D/g, ""); }
export function normalizePhone(v) {
  const d = phoneDigits(v);
  if (!d) return "";
  return d.length === 10 || d.length === 11 ? "55" + d : d;
}
export function isValidPhone(v) { const n = normalizePhone(v); return n.length >= 12 && n.length <= 13; }
export function fmtPhone(v) {
  let d = phoneDigits(v);
  if (d.startsWith("55") && d.length >= 12) d = d.slice(2);
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return v || "";
}
export function maskPhoneInput(input) {
  input.addEventListener("input", () => {
    const d = phoneDigits(input.value).slice(0, 11);
    input.value = d.length > 10 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`
      : d.length > 6 ? `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`
      : d.length > 2 ? `(${d.slice(0, 2)}) ${d.slice(2)}` : d;
  });
}
// ------------------------------------------------------------------ celular do cliente (agendamento público: site + chatbot)
// Regra única: DDD (2) + celular (9) = 11 dígitos, exibido como (21) 99999-9999.
// O banco continua recebendo o que já recebia (normalize_phone → 55 + 11 dígitos).
export const MOBILE_DIGITS = 11;
// Só os dígitos nacionais: remove o +55/55 de quem cola o número completo e corta no limite.
export function mobileDigits(v) {
  const raw = String(v ?? "");
  let d = phoneDigits(raw);
  if (d.startsWith("55") && (raw.trim().startsWith("+") || (d.length > MOBILE_DIGITS && d.length <= MOBILE_DIGITS + 2))) d = d.slice(2);
  return d.slice(0, MOBILE_DIGITS);
}
// Máscara progressiva: 2 → (2, 21 → (21, 219 → (21) 9 … → (21) 99999-9999
export function formatMobile(v) {
  const d = mobileDigits(v);
  if (!d) return "";
  if (d.length <= 2) return `(${d}`;
  if (d.length <= 7) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
}
// Mensagem amigável quando o celular não serve; "" quando está ok.
export function mobileError(v) {
  const d = mobileDigits(v);
  if (!d) return "Informe seu WhatsApp com DDD, por exemplo (21) 99999-9999.";
  if (d.length < MOBILE_DIGITS) return "Número incompleto. Digite o DDD e os 9 dígitos do celular: (21) 99999-9999.";
  if (!/^[1-9][1-9]9\d{8}$/.test(d) || /^(\d)\1+$/.test(d.slice(2))) return "Esse número não parece um celular válido. Confira o DDD e o número.";
  return "";
}
// Liga a máscara num <input>: só aceita dígitos, formata enquanto digita, não passa de 11 dígitos,
// trata colar (inclusive +55) e o backspace sobre "(", ")", " " e "-". Devolve a função que desliga.
export function bindMobileMask(input) {
  const digitsBefore = (s, i) => phoneDigits(s.slice(0, i)).length;
  const caretAfterDigits = (s, n) => { if (!n) return s.startsWith("(") ? 1 : 0; let c = 0; for (let i = 0; i < s.length; i++) if (/\d/.test(s[i]) && ++c === n) return i + 1; return s.length; };
  let last = mobileDigits(input.value);
  const apply = (digits, caretDigits) => {
    last = digits;
    input.value = formatMobile(digits);
    const pos = caretAfterDigits(input.value, Math.min(caretDigits, digits.length));
    if (document.activeElement === input) input.setSelectionRange(pos, pos);
  };
  const onBefore = e => {
    if (!e.cancelable) return; // ex.: composição do teclado Android → tratado no "input"
    const { value } = input, s = input.selectionStart ?? value.length, en = input.selectionEnd ?? value.length;
    if (e.inputType === "insertText") {
      e.preventDefault();
      const add = phoneDigits(e.data); if (!add) return;
      const head = phoneDigits(value.slice(0, s)), tail = phoneDigits(value.slice(en));
      const room = MOBILE_DIGITS - head.length - tail.length; if (room <= 0) return;
      apply(head + add.slice(0, room) + tail, head.length + Math.min(add.length, room));
    } else if (e.inputType === "deleteContentBackward" && s === en && s > 0) {
      e.preventDefault(); // apaga o dígito anterior, mesmo que o cursor esteja logo depois de ")" ou "-"
      const head = phoneDigits(value.slice(0, s)), tail = phoneDigits(value.slice(en));
      if (head.length) apply(head.slice(0, -1) + tail, head.length - 1);
    } else if (e.inputType === "deleteContentForward" && s === en) {
      e.preventDefault();
      const head = phoneDigits(value.slice(0, s)), tail = phoneDigits(value.slice(en));
      apply(head + tail.slice(1), head.length);
    }
  };
  const onPaste = e => {
    e.preventDefault();
    const text = e.clipboardData?.getData("text") || "";
    const { value } = input, s = input.selectionStart ?? value.length, en = input.selectionEnd ?? value.length;
    const head = phoneDigits(value.slice(0, s)), tail = phoneDigits(value.slice(en));
    const add = mobileDigits(text).slice(0, Math.max(0, MOBILE_DIGITS - head.length - tail.length));
    apply(head + add + tail, head.length + add.length);
  };
  // rede de segurança (autopreenchimento, teclados sem beforeinput): reformata pelo que ficou no campo
  const onInput = () => {
    const raw = phoneDigits(input.value);
    // passou do limite digitando → mantém o número anterior; número inteiro colado/preenchido (+55) → normaliza
    const over = raw.length > MOBILE_DIGITS && raw.length <= last.length + 1 && !input.value.includes("+");
    const d = over ? last : mobileDigits(input.value);
    const before = over ? last.length : Math.min(digitsBefore(input.value, input.selectionStart ?? input.value.length), d.length);
    if (formatMobile(d) !== input.value || d !== last) apply(d, before);
  };
  input.addEventListener("beforeinput", onBefore);
  input.addEventListener("paste", onPaste);
  input.addEventListener("input", onInput);
  if (input.value) input.value = formatMobile(input.value);
  return () => { input.removeEventListener("beforeinput", onBefore); input.removeEventListener("paste", onPaste); input.removeEventListener("input", onInput); };
}
export const waLink = (phone, text = "") => `https://wa.me/${normalizePhone(phone)}${text ? "?text=" + encodeURIComponent(text) : ""}`;

// ------------------------------------------------------------------ mensagens de erro (sem detalhes sensíveis)
const ERRORS = {
  SLOT_UNAVAILABLE: "Esse horário acabou de ficar indisponível. Escolha outro horário.",
  SERVICE_NOT_FOUND: "Serviço indisponível.",
  PROFESSIONAL_NOT_FOUND: "Profissional indisponível.",
  SHOP_NOT_FOUND: "Empresa não encontrada.",
  SHOP_UNAVAILABLE: "Esta empresa não está recebendo agendamentos no momento.",
  FEATURE_UNAVAILABLE: "Este recurso não está disponível no seu plano.",
  INVALID_NAME: "Informe um nome válido.",
  INVALID_PHONE: "Informe um WhatsApp válido com DDD.",
  RATE_LIMIT: "Muitas tentativas em pouco tempo. Aguarde alguns minutos e tente novamente.",
  TOO_MANY_ACTIVE: "Você já possui agendamentos ativos suficientes neste estabelecimento. Fale com o estabelecimento pelo WhatsApp.",
  INVALID_STATUS: "Este agendamento não permite essa ação.",
  NOT_FOUND: "Registro não encontrado.",
  FORBIDDEN: "Você não tem permissão para esta ação.",
  NO_DEVICE: "Ative as notificações neste aparelho primeiro.",
  SLUG_TAKEN: "Esse endereço (slug) já está em uso.",
  INVALID_RANGE: "Período inválido.",
  INVALID_PLAN: "Plano inválido.",
  INVALID_EMAIL: "Informe um e-mail válido.",
  INVALID_SLUG: "Endereço (slug) inválido: use pelo menos 3 letras ou números.",
  LAST_OWNER: "A empresa precisa ter pelo menos um proprietário.",
  CONFIRMATION_MISMATCH: "O nome digitado não confere com o nome da empresa.",
  INVALID_ROLE: "Cargo inválido.",
  // Banco ainda sem as migrations novas (RPC/tabela inexistente no schema cache)
  PGRST202: "O sistema está sendo atualizado. Tente novamente em alguns minutos.",
  PGRST205: "O sistema está sendo atualizado. Tente novamente em alguns minutos.",
};
export function errorMessage(err, fallback = "Não foi possível concluir. Verifique sua conexão e tente novamente.") {
  const msg = String(err?.message || err || "") + (err?.code ? " " + err.code : "");
  for (const code of Object.keys(ERRORS)) if (msg.includes(code)) return ERRORS[code];
  if (/Failed to fetch|NetworkError|network/i.test(msg)) return "Sem conexão com o servidor. Verifique a internet.";
  if (/foreign key|violates foreign/i.test(msg)) return "Este registro possui histórico vinculado e não pode ser excluído. Desative-o.";
  if (/duplicate key|unique/i.test(msg)) return "Já existe um registro com esses dados.";
  if (/JWT|token|session/i.test(msg)) return "Sua sessão expirou. Entre novamente.";
  return fallback;
}

// ------------------------------------------------------------------ toasts
let toastBox;
export function toast(message, type = "info", ms = 3200) {
  if (!toastBox) {
    toastBox = document.createElement("div");
    toastBox.className = "ui-toasts";
    toastBox.setAttribute("role", "status");
    toastBox.setAttribute("aria-live", "polite");
    document.body.appendChild(toastBox);
  }
  const t = document.createElement("div");
  t.className = `ui-toast ${type}`;
  t.textContent = message;
  toastBox.appendChild(t);
  setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 300); }, ms);
}

// ------------------------------------------------------------------ modal acessível
let modalLayer, lastFocus;
export function openModal(html, { onClose, labelledBy = "uiModalTitle", wide = false } = {}) {
  closeModal();
  lastFocus = document.activeElement;
  modalLayer = document.createElement("div");
  modalLayer.className = "ui-modal-layer";
  modalLayer.innerHTML = `<div class="ui-modal${wide ? " wide" : ""}" role="dialog" aria-modal="true" aria-labelledby="${labelledBy}">${html}</div>`;
  document.body.appendChild(modalLayer);
  document.body.classList.add("ui-modal-open");
  modalLayer.addEventListener("click", e => { if (e.target === modalLayer) closeModal(); });
  modalLayer.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => closeModal()));
  modalLayer._onClose = onClose;
  const focusable = modalLayer.querySelector("input,select,textarea,button:not([data-close])") || modalLayer.querySelector("button");
  setTimeout(() => focusable?.focus(), 30);
  return modalLayer.querySelector(".ui-modal");
}
export function closeModal() {
  if (!modalLayer) return;
  const cb = modalLayer._onClose;
  modalLayer.remove();
  modalLayer = null;
  document.body.classList.remove("ui-modal-open");
  lastFocus?.focus?.();
  cb?.();
}
if (typeof document !== "undefined") document.addEventListener("keydown", e => { if (e.key === "Escape" && modalLayer) closeModal(); });

export function modalHead(title, eyebrow = "") {
  return `<div class="ui-modal-head"><div>${eyebrow ? `<small>${esc(eyebrow)}</small>` : ""}<h2 id="uiModalTitle">${esc(title)}</h2></div><button type="button" class="ui-icon-btn" data-close aria-label="Fechar">×</button></div>`;
}

export function confirmDialog({ title, message, confirmText = "Confirmar", danger = false }) {
  return new Promise(resolve => {
    let decided = false;
    const m = openModal(`${modalHead(title)}<p class="ui-muted">${esc(message)}</p>
      <div class="ui-actions"><button type="button" class="ui-btn" data-close>Voltar</button>
      <button type="button" class="ui-btn ${danger ? "danger" : "primary"}" id="uiConfirmOk">${esc(confirmText)}</button></div>`,
      { onClose: () => { if (!decided) resolve(false); } });
    m.querySelector("#uiConfirmOk").onclick = () => { decided = true; closeModal(); resolve(true); };
  });
}

// ------------------------------------------------------------------ estados: carregando / vazio / erro
export function stateHTML(kind, message = "", retry = false) {
  if (kind === "loading") return `<div class="ui-state loading" role="status"><span class="ui-spinner" aria-hidden="true"></span><span>${esc(message || "Carregando...")}</span></div>`;
  if (kind === "empty") return `<div class="ui-state empty">${esc(message || "Nada por aqui ainda.")}</div>`;
  return `<div class="ui-state error" role="alert"><span>${esc(message || "Não foi possível carregar.")}</span>${retry ? `<button type="button" class="ui-btn" data-retry>Tentar novamente</button>` : ""}</div>`;
}
export function setState(el, kind, message, onRetry) {
  el.innerHTML = stateHTML(kind, message, !!onRetry);
  if (onRetry) el.querySelector("[data-retry]")?.addEventListener("click", onRetry);
}

// Botão com estado de carregamento; nunca diz "salvo" se houve erro.
export async function withBusy(btn, fn, busyText = "Salvando...") {
  if (!btn) return fn();
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  btn.textContent = busyText;
  try { return await fn(); }
  finally { btn.disabled = false; btn.removeAttribute("aria-busy"); btn.innerHTML = original; }
}

export function debounce(fn, ms = 300) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export const THEMES = {
  cyan: { primary: "#08a9df", background: "#0b1220", card: "#131e31", label: "Ciano" },
  gold: { primary: "#d6a83b", background: "#0c0c0d", card: "#191919", label: "Dourado" },
  light: { primary: "#2563eb", background: "#f5f7fa", card: "#ffffff", label: "Claro" },
  red: { primary: "#e63946", background: "#0b0b0d", card: "#19191d", label: "Vermelho" },
};
export function isLightColor(hex) {
  const c = String(hex || "#000000").replace("#", "");
  const r = parseInt(c.slice(0, 2), 16), g = parseInt(c.slice(2, 4), 16), b = parseInt(c.slice(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 > 170;
}
export function safeUrl(u) {
  try { const x = new URL(u); return ["https:", "http:"].includes(x.protocol) ? x.href : ""; } catch { return ""; }
}
export function socialUrl(kind, value) {
  if (!value) return "";
  const v = String(value).trim();
  if (/^https?:\/\//i.test(v)) return safeUrl(v);
  const handle = v.replace(/^@/, "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!handle) return "";
  if (kind === "instagram") return `https://instagram.com/${handle}`;
  if (kind === "tiktok") return `https://tiktok.com/@${handle}`;
  if (kind === "facebook") return `https://facebook.com/${handle}`;
  return "";
}

/** Avatar do assistente: foto (circular, sem distorção) ou, sem foto / se a imagem falhar, a inicial do nome. */
export function renderAvatar(el, url, name) {
  const initial = (String(name || "").trim().charAt(0) || "A").toUpperCase();
  const src = safeUrl(url);
  if (src && el.dataset.photo === src && el.querySelector("img")) return; // mesma foto já exibida
  el.dataset.photo = src;
  el.classList.toggle("has-photo", !!src);
  if (!src) { el.textContent = initial; return; }
  const img = document.createElement("img");
  img.alt = ""; img.decoding = "async"; img.src = src;
  img.onerror = () => { el.classList.remove("has-photo"); el.dataset.photo = ""; el.textContent = initial; };
  el.replaceChildren(img);
}
