import { initPanel, watchAppointments, notifyError, canManage } from "/js/app.js";
import { esc, brl, fmtTime, stateHTML, dateKey, periodRange, toast } from "/js/ui.js";

const ctx = await initPanel({ active: "dashboard" });
if (ctx) {
  const { supabase, shop, tz, user } = ctx;
  const $ = id => document.getElementById(id);
  const STATUS = { confirmed: "Confirmado", completed: "Concluído", cancelled: "Cancelado", no_show: "Faltou" };
  const first = (user.user_metadata?.full_name || "").split(" ")[0];
  $("greeting").textContent = `Olá${first ? ", " + first : ""} 👋 Visão geral da ${shop.name}`;

  const setK = (id, v) => { const el = $(id); el.textContent = v; el.classList.remove("ui-skeleton"); };
  const ddmm = k => k.split("-").reverse().slice(0, 2).join("/");

  // ------------------------------------------------------------ período dos cards
  // Títulos por período: "Agendamentos Hoje", "… na Semana", "… no Mês"
  const LABEL = {
    today: { sfx: "Hoje", short: "hoje", prev: "ontem" },
    yesterday: { sfx: "Ontem", short: "ontem", prev: "anteontem" },
    week: { sfx: "na Semana", short: "semana", prev: "semana anterior" },
    month: { sfx: "no Mês", short: "mês", prev: "período anterior" },
    custom: { sfx: "no Período", short: "período", prev: "período anterior" },
  };
  const qs = new URLSearchParams(location.search);
  const isKey = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
  let period = LABEL[qs.get("periodo")] ? qs.get("periodo") : "today";
  let custom = { from: isKey(qs.get("de")) ? qs.get("de") : null, to: isKey(qs.get("ate")) ? qs.get("ate") : null };
  if (period === "custom" && (!custom.from || !custom.to || custom.from > custom.to)) period = "today";

  function syncBar() {
    document.querySelectorAll("#periodBar [data-p]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.p === period)));
    $("periodCustom").hidden = period !== "custom";
    if (period === "custom") {
      const today = dateKey(new Date(), tz);
      $("pFrom").value = custom.from || periodRange("month", today)[0];
      $("pTo").value = custom.to || today;
    }
    const url = new URL(location.href);
    url.searchParams.delete("periodo"); url.searchParams.delete("de"); url.searchParams.delete("ate");
    if (period !== "today") url.searchParams.set("periodo", period);
    if (period === "custom" && custom.from) { url.searchParams.set("de", custom.from); url.searchParams.set("ate", custom.to); }
    history.replaceState(null, "", url.pathname + url.search);
  }
  document.querySelectorAll("#periodBar [data-p]").forEach(b => b.onclick = () => {
    period = b.dataset.p;
    syncBar();
    if (period !== "custom" || (custom.from && custom.to)) loadPeriod();
    else $("pFrom").focus();
    b.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  $("periodCustom").onsubmit = e => {
    e.preventDefault();
    const f = $("pFrom").value, t = $("pTo").value;
    if (!f || !t || f > t) return toast("Período inválido: a data inicial deve ser anterior à final.", "error");
    custom = { from: f, to: t };
    syncBar();
    loadPeriod();
  };

  // Destinos dos cards (preservam o período quando a página de destino entende)
  const manage = canManage(shop);
  function setLinks(p) {
    const today = dateKey(new Date(), tz);
    const day = p.from <= today && today <= p.to ? today : p.from;
    const agenda = p.period === "today" ? "/agendamentos/" : `/agendamentos/?date=${day}${p.period === "week" ? "&view=week" : ""}`;
    const link = (id, href) => { const el = $(id); if (href) el.setAttribute("href", href); else el.removeAttribute("href"); };
    link("cardAppts", agenda);
    link("cardRevenue", p.finance_visible !== false ? `/lucros/?periodo=${p.period}&de=${p.from}&ate=${p.to}` : null);
    link("cardClients", "/clientes/");
    link("cardServices", manage ? "/servicos/" : null);
    link("cardTopService", manage ? "/servicos/" : null);
    link("cardTopPro", manage ? "/profissionais/" : null);
  }

  let periodSeq = 0;
  async function loadPeriod() {
    const seq = ++periodSeq;
    const args = { p_shop_id: shop.id, p_period: period, p_from: period === "custom" ? custom.from : null, p_to: period === "custom" ? custom.to : null };
    const { data: p, error } = await supabase.rpc("shop_dashboard_period", args);
    if (seq !== periodSeq) return; // resposta de um período que já foi trocado
    if (error) return notifyError(error, "Não foi possível carregar os indicadores do período.");
    const L = LABEL[p.period] || LABEL.today;
    $("lAppts").textContent = `Agendamentos ${L.sfx}`;
    $("lRevenue").textContent = `Faturamento ${L.sfx}`;
    $("lClients").textContent = `Clientes ${L.sfx}`;
    $("lServices").textContent = `Serviços ${L.sfx}`;
    $("lTopService").textContent = `Serviço mais vendido (${L.short})`;
    $("lTopPro").textContent = `Profissional com mais atendimentos (${L.short})`;
    $("lLost").textContent = `Cancelados · Faltas (${L.short})`;
    $("periodRange").textContent = p.from === p.to ? ddmm(p.from) : `${ddmm(p.from)} a ${ddmm(p.to)}`;

    setK("kToday", p.appointments);
    const diff = p.appointments - p.appointments_prev;
    $("kTodaySub").textContent = `${diff >= 0 ? "+" : ""}${diff} vs. ${L.prev}`;
    // Barbeiro: o banco não envia valores (finance_visible = false)
    const fin = p.finance_visible !== false;
    setK("kRevenue", fin ? brl(p.revenue) : "—");
    $("kRevenueSub").textContent = fin ? `${p.revenue_count} atendimento${p.revenue_count === 1 ? "" : "s"} concluído${p.revenue_count === 1 ? "" : "s"}` : "Visível para proprietário e gerente";
    setK("kClients", p.clients_served);
    $("kClientsSub").textContent = `${p.clients_total} cadastrados no total`;
    setK("kServices", p.completed);
    $("kTopService").textContent = p.top_service ? `${p.top_service.name} (${p.top_service.count})` : "Sem dados no período";
    $("kTopPro").textContent = p.top_professional ? `${p.top_professional.name} (${p.top_professional.count})` : "Sem dados no período";
    $("kLost").textContent = `${p.cancelled} cancelados · ${p.no_show} faltas`;
    setLinks(p);
  }

  // ------------------------------------------------------------ listas do dia e resumo financeiro
  async function load() {
    const { data: d, error } = await supabase.rpc("shop_dashboard", { p_shop_id: shop.id });
    if (error) {
      notifyError(error, "Não foi possível carregar o dashboard.");
      $("todayRows").innerHTML = `<tr><td colspan="5">${stateHTML("error", "Não foi possível carregar os dados.", true)}</td></tr>`;
      $("todayRows").querySelector("[data-retry]").onclick = () => { load(); loadPeriod(); };
      return;
    }
    const fin = d.finance_visible !== false;
    if (!fin) { const f = document.querySelector(".finance"); if (f) f.style.display = "none"; }
    if (fin) {
      $("fToday").textContent = brl(d.revenue_today);
      $("fWeek").textContent = brl(d.revenue_week);
      $("fMonth").textContent = brl(d.revenue_month);
      $("fExpected").textContent = brl(d.expected_today);
    }

    $("todayRows").innerHTML = d.today_list.length ? d.today_list.map(a => `<tr>
        <td>${fmtTime(a.starts_at, tz)}</td><td>${esc(a.client_name || "Cliente")}</td><td>${esc(a.service_name || "")}</td>
        <td>${esc(a.professional_name || "")}</td><td><span class="status-pill ${a.status}">${STATUS[a.status]}</span></td></tr>`).join("")
      : `<tr><td colspan="5">${stateHTML("empty", "Nenhum agendamento para hoje.")}</td></tr>`;

    $("nextList").innerHTML = d.next_list.length ? d.next_list.map(a => `<a class="client" href="/agendamentos/?appointment=${a.id}" style="text-decoration:none;color:inherit">
        <div class="avatar"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg></div>
        <div><h3>${esc(a.client_name || "Cliente")}</h3><p>${new Date(a.starts_at).toLocaleDateString("pt-BR", { timeZone: tz, day: "2-digit", month: "2-digit" })} ${fmtTime(a.starts_at, tz)} • ${esc(a.service_name || "")}</p></div></a>`).join("")
      : stateHTML("empty", "Nenhum próximo agendamento.");
  }
  syncBar();
  await Promise.all([load(), loadPeriod()]);
  watchAppointments(shop.id, () => { load(); loadPeriod(); });
}
