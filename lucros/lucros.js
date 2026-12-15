import { initPanel, watchAppointments } from "/js/app.js";
import { esc, brl, fmtDate, fmtTime, dateKey, addDays, setState, stateHTML, errorMessage, toast, periodRange, PAYMENT_SHORT } from "/js/ui.js";

const ctx = await initPanel({ active: "financeiro" });
if (ctx) {
  const { supabase, shop, tz } = ctx;
  const $ = id => document.getElementById(id);
  const STATUS = { completed: "Concluído", cancelled: "Cancelado", no_show: "Faltou" };
  const MONTHS = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

  // Mesmos períodos do Dashboard (semana = seg–dom, mês inteiro) → mesmos valores
  function presetRange(p) {
    const today = dateKey(new Date(), tz);
    if (p === "30") return [addDays(today, -29), today];
    if (p === "prev") { const first = today.slice(0, 8) + "01"; const lastPrev = addDays(first, -1); return [lastPrev.slice(0, 8) + "01", lastPrev]; }
    return periodRange(p, today);
  }
  function applyPreset() {
    if ($("preset").value === "custom") return;
    const [f, t] = presetRange($("preset").value);
    $("from").value = f; $("to").value = t;
  }
  $("preset").onchange = () => { applyPreset(); if ($("preset").value !== "custom") load(); };
  ["from", "to"].forEach(id => $(id).addEventListener("change", () => { $("preset").value = "custom"; }));
  $("method").onchange = () => load();
  $("periodForm").onsubmit = e => { e.preventDefault(); load(); };

  // Vindo do card "Faturamento" do Dashboard: abre no mesmo período
  const qs = new URLSearchParams(location.search);
  const isKey = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
  const METHODS = ["pix", "cash", "debit", "credit", "other"];
  if (isKey(qs.get("de")) && isKey(qs.get("ate")) && qs.get("de") <= qs.get("ate")) {
    const p = qs.get("periodo");
    $("preset").value = [...$("preset").options].some(o => o.value === p) ? p : "custom";
    $("from").value = qs.get("de"); $("to").value = qs.get("ate");
  } else applyPreset();
  if (METHODS.includes(qs.get("forma"))) $("method").value = qs.get("forma");

  function renderSplit(f) {
    const by = f.by_method || {};
    const total = Number(f.total_all_methods || 0);
    const keys = [...METHODS, ...(Number(by.none?.count) > 0 ? ["none"] : [])];
    $("payTotal").textContent = brl(total);
    $("payGrid").innerHTML = keys.map(k => {
      const v = by[k] || { revenue: 0, count: 0 };
      const pct = total > 0 ? Math.round(Number(v.revenue) / total * 100) : 0;
      return `<button type="button" data-m="${k}" aria-pressed="${$("method").value === k}" ${k === "none" ? "disabled" : ""} title="${k === "none" ? "Concluídos antes do registro da forma de pagamento" : "Filtrar por " + PAYMENT_SHORT[k]}">
        <small>${PAYMENT_SHORT[k]}</small><b>${brl(v.revenue)}</b><em>${v.count} atend. · ${pct}%</em><i><span style="width:${pct}%"></span></i></button>`;
    }).join("");
    $("payGrid").querySelectorAll("[data-m]:not([disabled])").forEach(b => b.onclick = () => {
      $("method").value = $("method").value === b.dataset.m ? "" : b.dataset.m;
      load();
    });
  }

  let seq = 0;
  async function load() {
    const from = $("from").value, to = $("to").value;
    if (!from || !to || from > to) return toast("Período inválido.", "error");
    ["history", "byService", "byPro", "monthly"].forEach(id => setState($(id), "loading"));
    const method = $("method").value || null;
    const mine = ++seq;
    const { data: f, error } = await supabase.rpc("shop_finance", { p_shop_id: shop.id, p_from: from, p_to: to, p_method: method });
    if (mine !== seq) return; // filtro trocado enquanto carregava
    if (error) { ["history", "byService", "byPro", "monthly"].forEach(id => setState($(id), "error", errorMessage(error), load)); return; }
    $("cToday").textContent = brl(f.revenue_today);
    $("cWeek").textContent = brl(f.revenue_week);
    $("cMonth").textContent = brl(f.revenue_month);
    const prev = Number(f.revenue_prev_month);
    $("cMonthSub").textContent = prev > 0 ? `${Number(f.revenue_month) >= prev ? "+" : ""}${Math.round((Number(f.revenue_month) - prev) / prev * 100)}% vs. mês anterior` : "Sem comparação com mês anterior";
    $("cTicket").textContent = brl(f.period.avg_ticket);
    $("pRevenueLabel").textContent = method ? `Faturamento no período · ${PAYMENT_SHORT[method]}` : "Faturamento no período";
    $("pRevenue").textContent = brl(f.period.revenue);
    renderSplit(f);
    $("pCount").textContent = f.period.completed;
    $("pExpected").textContent = brl(f.period.expected);
    $("pLost").textContent = `${f.period.cancelled} · ${f.period.no_show}`;

    $("history").innerHTML = f.history.length ? f.history.slice(0, 60).map(a => `<div class="payment"><div><h3>${esc(a.client_name || "Cliente")}</h3>
      <p>${esc(a.service_name || "")} · ${fmtDate(a.starts_at, tz)} ${fmtTime(a.starts_at, tz)}${a.status !== "completed" ? ` <span class="status-pill ${a.status}">${STATUS[a.status]}</span>` : `<span class="pay-tag">${PAYMENT_SHORT[a.payment_method || "none"]}</span>`}</p></div>
      <strong style="${a.status !== "completed" ? "text-decoration:line-through;opacity:.5" : ""}">${brl(a.amount ?? a.price)}</strong></div>`).join("")
      : stateHTML("empty", method ? `Nenhum atendimento pago com ${PAYMENT_SHORT[method]} no período.` : "Nenhum atendimento finalizado no período.");
    const rank = (list, el) => { el.innerHTML = list.length ? list.map(x => `<div class="service-profit"><span>${esc(x.name)} <small style="color:#94a3b8">(${x.count})</small></span><strong>${brl(x.revenue)}</strong></div>`).join("") : stateHTML("empty", "Sem dados no período."); };
    rank(f.by_service, $("byService"));
    rank(f.by_professional, $("byPro"));

    if (f.monthly.length < 2) { $("monthly").innerHTML = stateHTML("empty", "A evolução aparece quando houver pelo menos dois meses com atendimentos concluídos."); return; }
    const max = Math.max(...f.monthly.map(m => Number(m.revenue)), 1);
    $("monthly").innerHTML = `<div class="bars" role="img" aria-label="Faturamento mensal">${f.monthly.map(m => {
      const [y, mo] = m.month.split("-");
      return `<div class="bar"><b>${brl(m.revenue).replace(",00", "")}</b><i style="height:${Math.max(2, Number(m.revenue) / max * 100)}%"></i><small>${MONTHS[+mo - 1]}/${y.slice(2)}</small></div>`;
    }).join("")}</div>`;
  }

  load();
  watchAppointments(shop.id, load, { debounceMs: 1500 });
}
