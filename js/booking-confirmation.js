// Tela final do agendamento público (site e chatbot): resumo + botão OPCIONAL de WhatsApp.
// Só é exibida depois que create_public_booking gravou o agendamento (status confirmado no banco).
// O botão apenas abre o WhatsApp do cliente (wa.me) com a mensagem pronta: não chama o banco,
// não cria agendamento nem lançamento financeiro. O número é o do estabelecimento carregado
// pelo slug (get_public_shop), nunca um número fixo no código.
import { esc, brl, fmtDate, fmtTime, safeUrl, phoneDigits, normalizePhone, waLink } from "/js/ui.js";

// Monta os dados do resumo a partir da resposta do banco (r) e do estabelecimento carregado.
export function confirmationInfo(r, shop, clientName) {
  const tz = r.timezone || shop.timezone || "America/Sao_Paulo";
  const wd = fmtDate(r.starts_at, tz, { weekday: "long" });
  return {
    id: r.id,
    shopName: shop.name || r.shop_name || "",
    logo: safeUrl(shop.logo_url) || "",
    client: String(clientName || "").trim(),
    service: r.service_name || "",
    professional: r.professional_name || "",
    date: fmtDate(r.starts_at, tz, { day: "2-digit", month: "2-digit", year: "numeric" }),
    weekday: wd.charAt(0).toUpperCase() + wd.slice(1),
    time: fmtTime(r.starts_at, tz),
    price: brl(r.price).replace(/\s/g, " "),
  };
}

export function confirmationMessage(info) {
  return [
    "Olá! Acabei de realizar um agendamento.",
    "",
    `👤 Cliente: ${info.client}`,
    `✂️ Serviço: ${info.service}`,
    ...(info.professional ? [`👨‍💼 Profissional: ${info.professional}`] : []),
    `📅 Data: ${info.date}`,
    `🕐 Horário: ${info.time}`,
    `💰 Valor: ${info.price}`,
    "",
    "Agendamento confirmado ✅",
  ].join("\n");
}

// Link do WhatsApp do estabelecimento; vazio quando a empresa não tem WhatsApp (válido) cadastrado/ativo.
export function confirmationWaLink(shopWhatsapp, info) {
  const n = normalizePhone(shopWhatsapp);
  if (!phoneDigits(shopWhatsapp) || n.length < 10 || n.length > 15) return "";
  return waLink(n, confirmationMessage(info));
}

const WA_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2Zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2Zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8s-.4-.1-.6.1-.7.8-.8 1-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.3-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.8 11.8 0 0 0 4.5 4c1.7.7 2.3.8 3.2.6a2.7 2.7 0 0 0 1.8-1.2 2.2 2.2 0 0 0 .1-1.3c0-.1-.2-.2-.5-.3Z"/></svg>';

// Botão verde (largura total) que abre o WhatsApp do CLIENTE já na conversa com o número DA EMPRESA.
export function confirmationWaButton(waHref) {
  return waHref ? `<a class="vs-confirm-wa" href="${esc(waHref)}" target="_blank" rel="noopener">${WA_ICON}<span>Enviar confirmação no WhatsApp</span></a>` : "";
}

// HTML do cartão com o resumo. A ordem dos botões (WhatsApp → Fazer outro agendamento) é montada por cada fluxo.
export function confirmationHtml(info, { hasWhatsapp = false, after = "" } = {}) {
  const initial = esc((info.shopName || "?").trim().charAt(0).toUpperCase());
  const row = (k, v) => `<div class="vs-confirm-row"><dt>${k}</dt><dd>${v}</dd></div>`;
  return `<section class="vs-confirm" aria-labelledby="vsConfirmTitle" data-appointment="${esc(info.id || "")}">
    <div class="vs-confirm-shop">
      <span class="vs-confirm-logo" aria-hidden="true">${info.logo ? `<img src="${esc(info.logo)}" alt="">` : ""}<b>${initial}</b></span>
      <span>${esc(info.shopName)}</span>
    </div>
    <h3 id="vsConfirmTitle">Agendamento realizado! ✅</h3>
    <p class="vs-confirm-sub">Seu horário está reservado. Não é preciso fazer mais nada.</p>
    <dl class="vs-confirm-list">
      ${row("Cliente", esc(info.client))}
      ${row("Serviço", esc(info.service))}
      ${info.professional ? row("Profissional", esc(info.professional)) : ""}
      ${row("Data", `${esc(info.date)}<small>${esc(info.weekday)}</small>`)}
      ${row("Horário", esc(info.time))}
      ${row("Valor", esc(info.price))}
      ${row("Status", '<span class="vs-confirm-status">Confirmado</span>')}
    </dl>
    <p class="vs-confirm-note">${hasWhatsapp ? "Enviar a mensagem é opcional: o agendamento já está confirmado. " : ""}Para remarcar ou cancelar, fale com o estabelecimento.</p>
    ${after}
  </section>`;
}

// Logo quebrada → fica a inicial do estabelecimento (sem handler inline no HTML).
export function wireConfirmation(root) {
  root?.querySelectorAll(".vs-confirm-logo img").forEach(img => {
    const drop = () => img.remove();
    img.addEventListener("error", drop);
    if (img.complete && !img.naturalWidth) drop();
  });
}

// A última confirmação fica na aba (sessionStorage) para que recarregar a página mostre o mesmo
// resumo, sem chamar o banco de novo — recarregar nunca cria outro agendamento.
const KEY = (slug, channel) => `vs-agenda:confirmacao:${channel}:${slug}`;
const MAX_AGE = 6 * 3600 * 1000;
export function saveConfirmation(slug, channel, info) {
  try { sessionStorage.setItem(KEY(slug, channel), JSON.stringify({ at: Date.now(), info })); } catch { /* aba privada sem storage */ }
}
export function loadConfirmation(slug, channel) {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY(slug, channel)) || "null");
    if (v?.info?.id && Date.now() - v.at < MAX_AGE) return v.info;
    sessionStorage.removeItem(KEY(slug, channel));
  } catch { /* ignora */ }
  return null;
}
export function clearConfirmation(slug, channel) {
  try { sessionStorage.removeItem(KEY(slug, channel)); } catch { /* ignora */ }
}
