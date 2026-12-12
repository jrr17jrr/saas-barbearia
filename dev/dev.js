import { supabase } from "/supabase-client.js";
import { esc, toast, openModal, closeModal, modalHead, withBusy, confirmDialog, setState, stateHTML, errorMessage, fmtPhone, debounce, maskPhoneInput, isValidPhone } from "/js/ui.js";
import { registerServiceWorker } from "/js/pwa.js";
import { logout, loginUrl, watchAuth } from "/js/app.js";
import { resolveSession, withFreshSession, isTransientError, showReconnectScreen } from "/js/auth.js";
import { callAdminUsers, passwordField, bindPasswordToggles, checkPasswords } from "/js/accounts.js";

registerServiceWorker();
const $ = id => document.getElementById(id);
const PLAN = { complete: "Completo", site: "Site", chatbot: "Chatbot" };
// Preços comerciais (R$/mês). Só informativo: não há cobrança automática na V1.
const PLAN_PRICE = { chatbot: 39.9, site: 39.9, complete: 59.9 };
const brl = v => Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const STATUS = { active: "Ativa", demo: "Demo", suspended: "Suspensa", cancelled: "Cancelada" };
const ROLE = { owner: "Proprietário", manager: "Gerente", barber: "Barbeiro" };
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
let shops = [];

const auth = await resolveSession();
if (auth.status === "signed_out") location.replace(loginUrl());
else if (auth.status === "offline") showReconnectScreen();
else {
  watchAuth();
  const { data: isAdmin, error, transient } = await withFreshSession(() => supabase.rpc("is_platform_admin"));
  if (transient || (error && isTransientError(error))) showReconnectScreen();
  else if (error) {
    console.error("[barbersaas] is_platform_admin", error);
    document.body.innerHTML = `<main class="ui-fullscreen"><div class="ui-fullscreen-card"><h1>Barber<span>SaaS</span></h1><h2>Não foi possível carregar</h2><p>${esc(errorMessage(error))}</p><div class="ui-actions"><button type="button" class="ui-btn primary" onclick="location.reload()">Tentar novamente</button></div></div></main>`;
  } else if (isAdmin !== true) {
    document.body.innerHTML = `<main class="ui-fullscreen"><div class="ui-fullscreen-card"><h1>Barber<span>SaaS</span></h1><h2>Acesso restrito</h2><p>Esta área é exclusiva do administrador da plataforma.</p><div class="ui-actions"><a class="ui-btn primary" href="/dashboard/">Ir para o painel</a></div></div></main>`;
  } else init();
}

function init() {
  $("logout").onclick = logout;
  $("newShop").onclick = () => edit();
  $("search").oninput = debounce(load, 350);
  $("fStatus").onchange = render; $("fPlan").onchange = render; $("fAccount").onchange = render;
  load();
}

async function load() {
  setState($("shops"), "loading");
  const { data, error } = await withFreshSession(() => supabase.rpc("admin_list_barbershops", { p_search: $("search").value.trim() || null }));
  if (error) return setState($("shops"), "error", errorMessage(error), load);
  shops = data;
  const c = s => data.filter(x => x.status === s).length;
  $("stats").innerHTML = `<div class="stat"><small>Barbearias</small><b>${data.length}</b></div><div class="stat"><small>Ativas</small><b>${c("active")}</b></div>
    <div class="stat"><small>Demo</small><b>${c("demo")}</b></div><div class="stat"><small>Suspensas / canceladas</small><b>${c("suspended")} / ${c("cancelled")}</b></div>
    <div class="stat"><small>Sem conta de acesso</small><b>${data.filter(x => !x.owner_user_id).length}</b></div>
    <div class="stat"><small>Agendamentos</small><b>${data.reduce((a, x) => a + Number(x.appointments_count), 0)}</b></div>
    <div class="stat"><small>Receita mensal (ativas)</small><b>${brl(data.filter(x => x.status === "active").reduce((a, x) => a + (PLAN_PRICE[x.plan] || 0), 0))}</b></div>`;
  render();
}

const fmtDT = v => v ? new Date(v).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

/** Situação da conta de acesso do responsável. */
function accountState(s) {
  if (s.owner_user_id) {
    if (s.owner_blocked) return { cls: "off", label: "Acesso bloqueado", key: "blocked" };
    return { cls: "ok", label: "Conta ativa", key: "ok" };
  }
  if (s.pending_account_exists) return { cls: "warn", label: "Conta pendente (convite não aceito)", key: "none" };
  return { cls: "warn", label: s.owner_email ? "Sem conta de acesso" : "Sem responsável", key: "none" };
}

function render() {
  const fs = $("fStatus").value, fp = $("fPlan").value, fa = $("fAccount").value;
  const list = shops.filter(s => (!fs || s.status === fs) && (!fp || s.plan === fp) && (!fa || accountState(s).key === fa));
  if (!list.length) return ($("shops").innerHTML = stateHTML("empty", shops.length ? "Nenhuma barbearia com esses filtros." : "Nenhuma barbearia cadastrada."));
  $("shops").innerHTML = list.map(s => {
    const acc = accountState(s);
    return `<article class="shop">
    <div><b>${esc(s.name)}</b><span class="badge st-${s.status}">${STATUS[s.status] || esc(s.status)}</span><span class="badge pl">${PLAN[s.plan] || esc(s.plan)}</span>
      <small>/${esc(s.slug)} · criada em ${fmtDT(s.created_at)}</small>
      <small>${esc(s.owner_name || "Sem responsável")}${s.owner_email ? " · " + esc(s.owner_email) : ""}</small>
      <small><span class="ui-badge ${acc.cls}">${acc.label}</span>${s.owner_user_id ? ` · último login: ${fmtDT(s.owner_last_sign_in_at)}` : ""}</small></div>
    <div class="meta"><span>📱 ${s.whatsapp ? fmtPhone(s.whatsapp) : "—"}</span><span>📍 ${esc(s.address || "—")}</span>
      <span>👥 ${s.clients_count} clientes · 📅 ${s.appointments_count} agend. (${s.upcoming_count} futuros) · 🔑 ${s.members_count} usuário(s)</span><span>Último acesso ao painel: ${fmtDT(s.last_access_at)}</span></div>
    <div class="actions"><button class="ui-btn small" type="button" data-details="${s.id}">Detalhes</button><button class="ui-btn small" type="button" data-edit="${s.id}">Editar</button><button class="ui-btn small primary" type="button" data-support="${s.id}">Acessar painel</button></div></article>`;
  }).join("");
  $("shops").querySelectorAll("[data-edit]").forEach(b => b.onclick = () => edit(shops.find(s => s.id === b.dataset.edit)));
  $("shops").querySelectorAll("[data-details]").forEach(b => b.onclick = () => details(shops.find(s => s.id === b.dataset.details)));
  $("shops").querySelectorAll("[data-support]").forEach(b => b.onclick = () => support(shops.find(s => s.id === b.dataset.support), b));
}

async function support(s, btn) {
  await withBusy(btn, async () => {
    const { error } = await supabase.rpc("admin_start_support", { p_shop_id: s.id });
    if (error) return toast(errorMessage(error), "error");
    sessionStorage.setItem("barbersaas.supportShop", s.id);
    location.href = "/dashboard/";
  }, "Abrindo...");
}

async function sendReset(email) {
  try {
    await callAdminUsers({ action: "send_reset", email });
    toast(`E-mail de recuperação enviado para ${email}.`, "success", 5000);
  } catch (e) { toast(e.message, "error", 7000); }
}

// ------------------------------------------------------------------ detalhes
async function details(s) {
  const acc = accountState(s);
  const m = openModal(`${modalHead(s.name, "Detalhes")}
    <div class="ui-detail"><span>Slug: <b>${esc(s.slug)}</b></span><span>Situação: ${STATUS[s.status]} · Plano: ${PLAN[s.plan]}</span>
    <span>Responsável: ${esc(s.owner_name || "—")}${s.owner_email ? " · " + esc(s.owner_email) : ""}</span>
    <span>Conta de acesso: <span class="ui-badge ${acc.cls}">${acc.label}</span>${s.owner_user_id ? ` · último login ${fmtDT(s.owner_last_sign_in_at)}` : ""}</span>
    <span>WhatsApp: ${s.whatsapp ? fmtPhone(s.whatsapp) : "—"} · Endereço: ${esc(s.address || "—")}</span>
    <span>Criada em: ${fmtDT(s.created_at)} · Último acesso ao painel: ${fmtDT(s.last_access_at)}</span>
    <span>${s.clients_count} clientes · ${s.appointments_count} agendamentos · ${s.upcoming_count} futuros</span>
    <span>Site: <a style="color:#7dd3fc" href="/link-agendamento/?barbearia=${encodeURIComponent(s.slug)}" target="_blank" rel="noopener">abrir</a> · Chatbot: <a style="color:#7dd3fc" href="/chatbot/?barbearia=${encodeURIComponent(s.slug)}" target="_blank" rel="noopener">abrir</a></span></div>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h3 class="ui-section-title">Usuários com acesso</h3><button type="button" class="ui-btn small" id="addMember">+ Adicionar usuário</button></div>
    <div class="members" id="mList"></div>
    <h3 class="ui-section-title">Alterar situação</h3>
    <div class="ui-actions" style="display:grid;grid-template-columns:repeat(2,1fr)">
      <button type="button" class="ui-btn" data-st="active">Ativar</button><button type="button" class="ui-btn" data-st="demo">Colocar em demo</button>
      <button type="button" class="ui-btn danger" data-st="suspended">Suspender</button><button type="button" class="ui-btn danger" data-st="cancelled">Cancelar</button></div>
    <div class="ui-actions"><button type="button" class="ui-btn" id="editFromDetails">Editar dados e acesso</button><button type="button" class="ui-btn primary" id="supportFromDetails">Acessar painel (suporte)</button></div>`, { wide: true });
  m.querySelectorAll("[data-st]").forEach(b => { if (b.dataset.st === s.status) b.disabled = true; b.onclick = () => setStatus(s, b.dataset.st); });
  m.querySelector("#editFromDetails").onclick = () => edit(s);
  m.querySelector("#supportFromDetails").onclick = e => support(s, e.target);
  m.querySelector("#addMember").onclick = () => addMember(s);
  const box = m.querySelector("#mList");
  setState(box, "loading");
  const { data, error } = await supabase.rpc("admin_shop_members", { p_shop_id: s.id });
  if (error) return setState(box, "error", errorMessage(error));
  box.innerHTML = data.length ? data.map(u => `<div><span><b>${esc(u.full_name || u.email)}</b>${u.full_name ? ` · ${esc(u.email)}` : ""} · ${ROLE[u.role] || esc(u.role)}
      ${u.blocked ? ' <span class="ui-badge off">Bloqueado</span>' : ""}${u.confirmed ? "" : ' <span class="ui-badge warn">Não confirmado</span>'}${u.is_owner_account ? ' <span class="ui-badge ok">Responsável</span>' : ""}
      <br><small class="ui-muted">Último login: ${fmtDT(u.last_sign_in_at)} · último uso do painel: ${fmtDT(u.last_seen_at)}${u.professional_name ? ` · agenda: ${esc(u.professional_name)}` : ""}</small></span>
      <span class="member-actions"><button type="button" class="ui-btn small" data-block="${u.user_id}" data-blocked="${u.blocked ? 1 : 0}">${u.blocked ? "Desbloquear" : "Bloquear"}</button>
      <button type="button" class="ui-btn small" data-reset="${esc(u.email)}">Enviar recuperação</button>
      <button type="button" class="ui-btn small danger" data-rm="${u.user_id}">Remover</button></span></div>`).join("")
    : stateHTML("empty", "Nenhum usuário vinculado. Use “Editar dados e acesso” para criar a conta do responsável.");
  box.querySelectorAll("[data-rm]").forEach(b => b.onclick = async () => {
    if (!(await confirmDialog({ title: "Remover acesso", message: "Este usuário perderá o acesso ao painel desta barbearia. A conta e os dados da barbearia não são apagados.", confirmText: "Remover", danger: true }))) return details(s);
    const { error: e } = await supabase.rpc("admin_remove_member", { p_shop_id: s.id, p_user_id: b.dataset.rm });
    if (e) return toast(errorMessage(e), "error");
    toast("Acesso removido.", "success"); await load(); details(shops.find(x => x.id === s.id) || s);
  });
  box.querySelectorAll("[data-block]").forEach(b => b.onclick = async () => {
    const blocked = b.dataset.blocked !== "1";
    if (blocked && !(await confirmDialog({ title: "Bloquear acesso", message: "O usuário não conseguirá mais entrar nem renovar a sessão (em até 1 hora as sessões abertas expiram). Os dados são mantidos e você pode desbloquear depois.", confirmText: "Bloquear", danger: true }))) return details(s);
    await withBusy(b, async () => {
      try {
        await callAdminUsers({ action: "set_blocked", shop_id: s.id, user_id: b.dataset.block, blocked });
        toast(blocked ? "Acesso bloqueado." : "Acesso desbloqueado.", "success");
        await load(); details(shops.find(x => x.id === s.id) || s);
      } catch (e) { toast(e.message, "error", 7000); }
    }, "...");
  });
  box.querySelectorAll("[data-reset]").forEach(b => b.onclick = () => withBusy(b, () => sendReset(b.dataset.reset), "Enviando..."));
}

function addMember(s) {
  const m = openModal(`${modalHead("Adicionar usuário", s.name)}
    <div class="ui-grid2"><label class="ui-field">Nome<input id="uName" maxlength="80"></label>
    <label class="ui-field">Cargo<select id="uRole"><option value="barber">Barbeiro</option><option value="manager">Gerente</option><option value="owner">Proprietário</option></select></label></div>
    <label class="ui-field">E-mail de login<input id="uEmail" type="email" maxlength="120" autocomplete="off"></label>
    <div class="ui-grid2">${passwordField("uPw", "Senha inicial", { hint: "Mínimo de 8 caracteres" })}${passwordField("uPw2", "Confirmar senha")}</div>
    <p class="ui-muted" style="font-size:12px">Se o e-mail já tiver uma conta, deixe a senha em branco: a conta é vinculada e a senha atual dela é mantida.</p>
    <div class="ui-actions"><button type="button" class="ui-btn" data-close>Cancelar</button><button type="button" class="ui-btn primary" id="uSave">Adicionar</button></div>`, { wide: true });
  bindPasswordToggles(m);
  m.querySelector("#uSave").onclick = e => withBusy(e.target, async () => {
    const email = m.querySelector("#uEmail").value.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return toast("E-mail inválido.", "error");
    const p1 = m.querySelector("#uPw").value, p2 = m.querySelector("#uPw2").value;
    const pwErr = checkPasswords(p1, p2, { optional: true });
    if (pwErr) return toast(pwErr, "error");
    try {
      const r = await callAdminUsers({ action: "member_create", shop_id: s.id, email, password: p1 || null, full_name: m.querySelector("#uName").value.trim() || null, role: m.querySelector("#uRole").value });
      toast(r.already_member ? "Este usuário já tinha acesso a esta barbearia." : r.mode === "linked" ? "Conta existente vinculada (senha mantida)." : "Usuário criado. Ele já pode entrar com o e-mail e a senha definidos.", "success", 6000);
      await load(); details(shops.find(x => x.id === s.id) || s);
    } catch (err) { toast(err.message, "error", 8000); }
  }, "Adicionando...");
}

async function setStatus(s, status) {
  const danger = status === "suspended" || status === "cancelled";
  if (danger && !(await confirmDialog({ title: `${STATUS[status]} barbearia`, message: `${s.name} perderá o acesso ao painel e o agendamento público será desativado. Nenhum dado é apagado.`, confirmText: "Confirmar", danger: true }))) return details(s);
  const { error } = await supabase.rpc("admin_update_barbershop", { p_id: s.id, p_patch: { status } });
  if (error) return toast(errorMessage(error), "error");
  closeModal(); toast(`Situação alterada para ${STATUS[status]}.`, "success"); load();
}

// ------------------------------------------------------------------ cadastro / edição
function edit(s = null) {
  const hasAccount = !!s?.owner_user_id;
  const acc = s ? accountState(s) : null;
  const accountBox = !s
    ? `<p class="ui-muted" style="font-size:12px">A conta do responsável é criada já confirmada: ele entra direto com este e-mail e senha.</p>`
    : hasAccount
      ? `<div class="ui-detail"><span>Conta vinculada: <b>${esc(s.owner_account_email || s.owner_email || "")}</b> <span class="ui-badge ${acc.cls}">${acc.label}</span></span>
         <span>Último login: ${fmtDT(s.owner_last_sign_in_at)} · último uso do painel: ${fmtDT(s.last_access_at)}</span></div>`
      : `<div class="ui-detail"><span><span class="ui-badge warn">${acc.label}</span></span><span>Informe o e-mail e uma senha inicial para criar a conta do responsável.${s.pending_account_exists ? " Existe um convite antigo para este e-mail: a senha informada ativa essa conta." : ""}</span></div>`;
  const m = openModal(`${modalHead(s ? "Editar barbearia" : "Nova barbearia", "Plataforma")}
    <div class="ui-grid2"><label class="ui-field">Nome da barbearia<input id="eName" maxlength="80" value="${esc(s?.name || "")}"></label>
    <label class="ui-field">Slug (endereço)<input id="eSlug" maxlength="60" value="${esc(s?.slug || "")}" placeholder="gerado a partir do nome"><small>Ex.: barbearia-vision → /link-agendamento/?barbearia=barbearia-vision</small></label></div>
    <div class="ui-grid2"><label class="ui-field">WhatsApp<input id="eWa" inputmode="tel" value="${esc(s?.whatsapp ? fmtPhone(s.whatsapp) : "")}"></label>
    <label class="ui-field">Endereço<input id="eAddr" maxlength="160" value="${esc(s?.address || "")}"></label></div>
    <div class="ui-grid2"><label class="ui-field">Plano<select id="ePlan">${Object.entries(PLAN).map(([k, v]) => `<option value="${k}" ${(s?.plan || "complete") === k ? "selected" : ""}>${v} — ${brl(PLAN_PRICE[k])}/mês</option>`).join("")}</select></label>
    <label class="ui-field">Situação<select id="eStatus">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${(s?.status || "active") === k ? "selected" : ""}>${v}</option>`).join("")}</select></label></div>
    <h3 class="ui-section-title">Responsável e acesso ao painel</h3>
    ${accountBox}
    <div class="ui-grid2"><label class="ui-field">Nome do responsável<input id="eOwner" maxlength="80" value="${esc(s?.owner_name || "")}"></label>
    <label class="ui-field">E-mail de login<input id="eEmail" type="email" maxlength="120" autocomplete="off" value="${esc(s?.owner_account_email || s?.owner_email || "")}"></label></div>
    <div class="ui-grid2">${passwordField("ePw", s && hasAccount ? "Nova senha (opcional)" : "Senha inicial", { placeholder: s && hasAccount ? "Deixe em branco para manter a atual" : "", hint: "Mínimo de 8 caracteres" })}
    ${passwordField("ePw2", "Confirmar senha")}</div>
    ${s && hasAccount ? `<div class="ui-actions" style="justify-content:flex-start"><button type="button" class="ui-btn small" id="eReset">Enviar e-mail de recuperação</button>
      <button type="button" class="ui-btn small ${s.owner_blocked ? "" : "danger"}" id="eBlock">${s.owner_blocked ? "Desbloquear acesso" : "Bloquear acesso"}</button></div>` : ""}
    ${s ? `<div class="danger-zone"><h3 class="ui-section-title">Zona de perigo</h3>
      <p class="ui-muted" style="font-size:12px"><b>Suspender</b> bloqueia temporariamente · <b>Cancelar</b> encerra o serviço preservando os dados (ambos em “Detalhes”) · <b>Excluir</b> apaga definitivamente a barbearia e todos os dados dela.</p>
      <button type="button" class="ui-btn danger" id="eDelete">Excluir barbearia</button></div>` : ""}
    ${s ? "" : '<p class="ui-muted" style="font-size:12px">A barbearia é criada com configurações, horário padrão (seg–sex 09–19 com almoço, sáb 09–17) e um profissional inicial.</p>'}
    <div class="ui-actions"><button type="button" class="ui-btn" data-close>Cancelar</button><button type="button" class="ui-btn primary" id="eSave">${s ? "Salvar" : "Criar barbearia"}</button></div>`, { wide: true });
  maskPhoneInput(m.querySelector("#eWa"));
  bindPasswordToggles(m);
  m.querySelector("#eReset")?.addEventListener("click", e => withBusy(e.target, () => sendReset(s.owner_account_email || s.owner_email), "Enviando..."));
  m.querySelector("#eBlock")?.addEventListener("click", async e => {
    const blocked = !s.owner_blocked;
    if (blocked && !(await confirmDialog({ title: "Bloquear acesso", message: "O responsável não conseguirá mais entrar (sessões abertas expiram em até 1 hora). Os dados são mantidos.", confirmText: "Bloquear", danger: true }))) return edit(s);
    await withBusy(e.target, async () => {
      try {
        await callAdminUsers({ action: "set_blocked", shop_id: s.id, user_id: s.owner_user_id, blocked });
        closeModal(); toast(blocked ? "Acesso bloqueado." : "Acesso desbloqueado.", "success"); load();
      } catch (err) { toast(err.message, "error", 7000); }
    }, "...");
  });

  m.querySelector("#eDelete")?.addEventListener("click", () => deleteShop(s));
  m.querySelector("#eSave").onclick = e => withBusy(e.target, async () => {
    const v = id => m.querySelector(id).value.trim();
    const email = v("#eEmail").toLowerCase(), p1 = m.querySelector("#ePw").value, p2 = m.querySelector("#ePw2").value;
    if (v("#eName").length < 2) return toast("Informe o nome da barbearia.", "error");
    if (v("#eSlug") && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(v("#eSlug"))) return toast("Slug: use apenas letras minúsculas, números e hífens.", "error");
    if (v("#eWa") && !isValidPhone(v("#eWa"))) return toast("WhatsApp inválido (inclua o DDD).", "error");
    if (email && !EMAIL_RE.test(email)) return toast("E-mail de login inválido.", "error");

    if (!s) {
      if (!email) return toast("Informe o e-mail de login do responsável.", "error");
      const pwErr = checkPasswords(p1, p2, { optional: true });
      if (pwErr) return toast(pwErr, "error");
      let r;
      try {
        r = await callAdminUsers({ action: "create_shop", name: v("#eName"), slug: v("#eSlug") || null, owner_name: v("#eOwner") || null, email, password: p1 || null,
          whatsapp: v("#eWa") || null, address: v("#eAddr") || null, plan: v("#ePlan"), status: v("#eStatus") });
      } catch (err) {
        if (err.code !== "not_deployed") return toast(err.message, "error", 8000);
        // Edge Function ainda não publicada: cria só a barbearia (o acesso é concluído depois em "Editar")
        const { data, error } = await supabase.rpc("admin_create_barbershop", { p_name: v("#eName"), p_slug: v("#eSlug") || null, p_owner_name: v("#eOwner") || null, p_owner_email: email,
          p_whatsapp: v("#eWa") || null, p_address: v("#eAddr") || null, p_plan: v("#ePlan"), p_status: v("#eStatus") });
        if (error) return toast(errorMessage(error), "error");
        closeModal();
        toast(`Barbearia criada (/${data.slug}), mas a conta de acesso não pôde ser criada: o serviço de contas (Edge Function admin-users) não está publicado no Supabase.`, "error", 10000);
        return load();
      }
      closeModal();
      if (r.account_error) {
        toast(`Barbearia criada (/${r.shop.slug}), mas a conta não foi criada. Abra “Editar” para concluir o acesso.`, "error", 9000);
      } else {
        toast(r.account.mode === "linked" ? `Barbearia criada: /${r.shop.slug}. Conta existente vinculada (senha mantida).` : `Barbearia criada: /${r.shop.slug}. O responsável já pode entrar com ${email}.`, "success", 7000);
      }
      return load();
    }

    const pwErr = checkPasswords(p1, p2, { optional: true });
    if (pwErr) return toast(pwErr, "error");
    const currentLogin = (s.owner_account_email || s.owner_email || "").toLowerCase();
    const patch = { name: v("#eName"), slug: v("#eSlug") || s.slug, owner_name: v("#eOwner"), whatsapp: v("#eWa"), address: v("#eAddr"), plan: v("#ePlan"), status: v("#eStatus") };
    // Sem conta e sem senha: só guarda o e-mail do responsável (vincula sozinho se já existir conta ativa com ele)
    if (!hasAccount && !p1) patch.owner_email = email;
    const { error } = await supabase.rpc("admin_update_barbershop", { p_id: s.id, p_patch: patch });
    if (error) return toast(errorMessage(error), "error");

    const accountChange = hasAccount ? (email && (email !== currentLogin || p1)) : (email && p1);
    if (hasAccount && !email) toast("O e-mail de login não foi alterado (campo vazio).", "info", 5000);
    if (accountChange) {
      try {
        const r = await callAdminUsers({ action: "set_owner_account", shop_id: s.id, email, password: p1 || null });
        const msg = r.mode === "updated"
          ? [r.email_changed && "e-mail de login alterado", r.password_reset && "senha redefinida"].filter(Boolean).join(" e ") || "nenhuma alteração de acesso"
          : r.mode === "linked" ? "conta existente vinculada" : "conta de acesso criada";
        toast(`Dados salvos; ${msg}.`, "success", 6000);
      } catch (err) {
        toast(`Dados da barbearia salvos, mas o acesso não foi alterado: ${err.message}`, "error", 9000);
        return load();
      }
    } else toast("Barbearia atualizada.", "success");
    closeModal(); load();
  }, s ? "Salvando..." : "Criando...");
}

// ------------------------------------------------------------------ exclusão definitiva
function deleteShop(s) {
  const m = openModal(`${modalHead("Excluir barbearia", "Ação permanente")}
    <div class="ui-state error" role="alert" style="text-align:left;display:block">
      <b>Esta exclusão é permanente e não pode ser desfeita.</b><br>
      Serão apagados de <b>${esc(s.name)}</b>: ${Number(s.appointments_count)} agendamento(s), ${Number(s.clients_count)} cliente(s), serviços, profissionais,
      horários, bloqueios, configurações do site/chatbot, notificações e imagens. ${Number(s.members_count)} usuário(s) perderão o acesso;
      contas sem acesso a nenhuma outra barbearia também são removidas. A conta do administrador é sempre preservada.</div>
    <p class="ui-muted" style="margin-top:10px">Para manter os dados, use <b>Cancelar</b> ou <b>Suspender</b> em “Detalhes”.</p>
    <label class="ui-field">Digite o nome da barbearia para confirmar: <b>${esc(s.name)}</b><input id="delName" autocomplete="off" spellcheck="false"></label>
    <div class="ui-actions"><button type="button" class="ui-btn" data-close>Voltar</button><button type="button" class="ui-btn danger" id="delOk" disabled>Excluir definitivamente</button></div>`);
  const input = m.querySelector("#delName"), ok = m.querySelector("#delOk");
  const norm = v => v.trim().toLowerCase();
  input.oninput = () => { ok.disabled = norm(input.value) !== norm(s.name); };
  ok.onclick = () => withBusy(ok, async () => {
    const { data, error } = await supabase.rpc("admin_delete_barbershop", { p_id: s.id, p_confirm_name: input.value });
    if (error) return toast(errorMessage(error, "Não foi possível excluir. Nada foi apagado."), "error", 7000);
    let extra = "";
    const orphans = data.orphan_user_ids || [];
    if (orphans.length) {
      try {
        const r = await callAdminUsers({ action: "delete_orphan_users", user_ids: orphans });
        extra = r.deleted.length ? ` ${r.deleted.length} conta(s) sem outra barbearia removida(s).` : "";
        if (r.kept.length) extra += ` ${r.kept.length} conta(s) mantida(s) sem acesso.`;
      } catch {
        extra = ` ${orphans.length} conta(s) ficaram sem acesso (não removidas: serviço de contas indisponível).`;
      }
    }
    closeModal();
    toast(`Barbearia “${s.name}” excluída definitivamente.${extra}`, "success", 8000);
    load();
  }, "Excluindo...");
}
