// Central de notificações do painel (sino 🔔).
// Independente do push: os avisos vêm do banco (shop_notifications, migration 11) e aparecem
// mesmo para quem não permitiu notificações no celular. Isolamento por barbearia no banco
// (RLS + RPCs que checam o vínculo); aqui só filtramos a barbearia atual.
import { supabase } from "/supabase-client.js";
import { esc, toast } from "/js/ui.js";

const KIND_ICON = { new_booking: "📅", cancellation: "✖", reschedule: "↻" };
// mesmo desenho de antes, na grade de 20px com viewBox 1:1 (antes: viewBox 24 encolhido para 21px = traços fora do pixel)
const BELL = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 7a5 5 0 0 1 10 0c0 5.5 3 7 3 7H2s3-1.5 3-7"/><path d="M8.5 17a1.7 1.7 0 0 0 3 0"/></svg>';

function when(iso, tz) {
  const d = new Date(iso);
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return "agora";
  if (mins < 60) return `há ${mins} min`;
  const fmt = o => new Intl.DateTimeFormat("pt-BR", { timeZone: tz, ...o }).format(d);
  const day = fmt({ year: "numeric", month: "2-digit", day: "2-digit" });
  const today = new Intl.DateTimeFormat("pt-BR", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return `${day === today ? "hoje" : fmt({ day: "2-digit", month: "2-digit" })} às ${fmt({ hour: "2-digit", minute: "2-digit" })}`;
}
// só caminhos internos do painel (o texto vem do banco, mas nunca abrimos URL externa)
const safeUrl = u => (typeof u === "string" && /^\/(?!\/)[\w\-/?=&.%]*$/.test(u) ? u : "/agendamentos/");

export function initNotificationCenter({ shop, user, tz = "America/Sao_Paulo" }) {
  if (!shop?.id || document.getElementById("notifBell")) return null;
  let items = [], unread = 0, open = false, loading = false, loaded = false;

  const bell = document.createElement("button");
  bell.type = "button"; bell.id = "notifBell"; bell.className = "notif-bell";
  bell.setAttribute("aria-haspopup", "dialog"); bell.setAttribute("aria-expanded", "false"); bell.setAttribute("aria-controls", "notifPanel");
  bell.innerHTML = `${BELL}<span class="notif-badge" id="notifBadge" hidden></span>`;
  const panel = document.createElement("section");
  panel.id = "notifPanel"; panel.className = "notif-panel"; panel.hidden = true;
  panel.setAttribute("role", "dialog"); panel.setAttribute("aria-label", "Notificações");
  panel.innerHTML = `<header class="notif-head"><h2>Notificações</h2>
      <button type="button" class="notif-readall" id="notifReadAll">Marcar todas como lidas</button>
      <button type="button" class="notif-close" id="notifClose" aria-label="Fechar">×</button></header>
    <div class="notif-list" id="notifList"></div>`;
  const backdrop = document.createElement("div");
  backdrop.className = "notif-backdrop"; backdrop.hidden = true;
  document.body.append(backdrop, panel, bell);
  const $ = id => document.getElementById(id);

  function renderBadge() {
    const b = $("notifBadge");
    b.hidden = unread < 1;
    b.textContent = unread > 9 ? "9+" : String(unread);
    bell.setAttribute("aria-label", unread ? `Notificações: ${unread} não lida${unread > 1 ? "s" : ""}` : "Notificações");
    $("notifReadAll").disabled = unread < 1;
  }
  function renderList() {
    const list = $("notifList");
    if (!loaded) { list.innerHTML = '<p class="notif-empty"><span class="ui-spinner"></span></p>'; return; }
    if (!items.length) { list.innerHTML = '<p class="notif-empty">Nenhuma notificação por enquanto.<br><small>Novos agendamentos, cancelamentos e remarcações aparecem aqui.</small></p>'; return; }
    list.innerHTML = items.map(n => `<div class="notif-item ${n.read ? "" : "unread"} k-${esc(n.kind)}">
        <button type="button" class="notif-open" data-id="${Number(n.id)}">
          <span class="notif-icon" aria-hidden="true">${KIND_ICON[n.kind] || "•"}</span>
          <span class="notif-text"><b>${esc(n.title)}</b><span>${esc(n.body)}</span><small>${esc(when(n.created_at, tz))}${n.read ? "" : ' · <i class="notif-new">não lida</i>'}</small></span>
        </button>
        ${n.read ? "" : `<button type="button" class="notif-mark" data-mark="${Number(n.id)}" title="Marcar como lida" aria-label="Marcar como lida">✓</button>`}
      </div>`).join("");
  }

  async function load() {
    if (loading) return; loading = true;
    try {
      const { data, error } = await supabase.rpc("shop_notifications_list", { p_shop_id: shop.id, p_limit: 40 });
      if (error) throw error;
      items = Array.isArray(data?.items) ? data.items : [];
      unread = Number(data?.unread) || 0;
      loaded = true;
    } catch (e) {
      // sem rede/migration pendente: o sino fica sem badge, nunca quebra o painel
      console.warn("[vs-agenda] notificações", e?.message || e);
      if (!loaded) { items = []; loaded = true; }
    } finally { loading = false; }
    renderBadge(); if (open) renderList();
  }

  async function markRead(ids) {
    const targets = ids ? items.filter(n => ids.includes(n.id) && !n.read) : items.filter(n => !n.read);
    if (!targets.length && ids) return;
    targets.forEach(n => { n.read = true; });
    unread = ids ? Math.max(0, unread - targets.length) : 0;
    renderBadge(); renderList();
    const { error } = await supabase.rpc("shop_notifications_mark_read", ids ? { p_shop_id: shop.id, p_ids: ids } : { p_shop_id: shop.id });
    if (error) { toast("Não foi possível marcar como lida.", "error"); load(); }
  }

  function setOpen(v) {
    open = v;
    panel.hidden = !v; backdrop.hidden = !v;
    bell.setAttribute("aria-expanded", String(v));
    document.body.classList.toggle("notif-panel-open", v);
    if (v) { renderList(); load(); $("notifClose").focus(); } else bell.focus();
  }
  bell.onclick = () => setOpen(!open);
  backdrop.onclick = () => setOpen(false);
  $("notifClose").onclick = () => setOpen(false);
  document.addEventListener("keydown", e => { if (e.key === "Escape" && open) setOpen(false); });
  $("notifReadAll").onclick = () => markRead(null);
  $("notifList").addEventListener("click", async e => {
    const mark = e.target.closest("[data-mark]");
    if (mark) return markRead([Number(mark.dataset.mark)]);
    const btn = e.target.closest("[data-id]");
    if (!btn) return;
    const n = items.find(x => x.id === Number(btn.dataset.id));
    if (!n) return;
    if (!n.read) await Promise.race([markRead([n.id]), new Promise(r => setTimeout(r, 1200))]);
    const url = safeUrl(n.url);
    setOpen(false);
    if (location.pathname + location.search === url) location.reload(); else location.href = url;
  });
  // Realtime: novo aviso atualiza o sino sem recarregar (RLS garante a barbearia)
  let timer;
  const channel = supabase.channel(`shop-notifications-${shop.id}`)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "shop_notifications", filter: `barbershop_id=eq.${shop.id}` }, payload => {
      const n = payload.new || {};
      if (n.barbershop_id !== shop.id) return;
      if (n.actor_user_id !== user?.id && n.title) toast(`🔔 ${n.title} ${n.body || ""}`.trim(), "info", 5000);
      clearTimeout(timer); timer = setTimeout(load, 400);
    })
    .subscribe();
  window.addEventListener("pagehide", () => { clearTimeout(timer); supabase.removeChannel(channel); }, { once: true });
  // ao voltar do background (app suspenso pode ter perdido eventos)
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") load(); });

  renderBadge();
  load();
  return { reload: load, open: () => setOpen(true) };
}
