// Chamadas à Edge Function admin-users (contas criadas/alteradas no backend).
// Senhas vão direto para o Supabase Auth pelo backend: nunca são guardadas no navegador.
import { SUPABASE_URL } from "/supabase-client.js";
import { accessToken } from "/js/auth.js";

const MESSAGES = {
  unauthorized: "Sua sessão expirou. Entre novamente.",
  forbidden: "Você não tem permissão para esta ação.",
  invalid_email: "E-mail inválido.",
  weak_password: "A senha deve ter pelo menos 8 caracteres.",
  password_too_long: "A senha pode ter no máximo 72 caracteres.",
  password_required: "Informe uma senha inicial para criar a conta de acesso.",
  existing_account_password: "Este e-mail já possui uma conta ativa. Deixe a senha em branco para vincular a conta existente (a senha atual dela é mantida) ou use “Redefinir senha” depois.",
  email_in_use: "Este e-mail já é usado por outra conta.",
  protected_account: "A conta do administrador da plataforma não pode ser alterada por aqui.",
  invalid_role: "Cargo inválido.",
  not_found: "Registro não encontrado. Atualize a página.",
  invalid_name: "Informe o nome da barbearia.",
  invalid_slug: "Slug inválido (mínimo de 3 letras/números).",
  slug_taken: "Este slug já está em uso por outra barbearia.",
  invalid_plan: "Plano inválido.",
  invalid_status: "Situação inválida.",
  rate_limited: "Muitos e-mails enviados em pouco tempo. Aguarde alguns minutos e tente novamente.",
  reset_failed: "Não foi possível enviar o e-mail de recuperação (verifique a configuração de e-mail do Supabase).",
  create_failed: "Não foi possível criar a conta. Tente novamente.",
  update_failed: "Não foi possível atualizar a conta. Tente novamente.",
  link_failed: "Não foi possível vincular a conta à barbearia.",
  lookup_failed: "Falha ao consultar a conta. Tente novamente.",
};

export function accountErrorMessage(code) {
  return MESSAGES[code] || "Não foi possível concluir a operação. Tente novamente.";
}

/** Executa uma ação da Edge Function. Lança Error com .code e mensagem amigável. */
export async function callAdminUsers(body) {
  const token = await accessToken();
  if (!token) throw Object.assign(new Error("Sem conexão ou sessão indisponível. Tente novamente."), { code: "offline" });
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/functions/v1/admin-users`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error("Sem conexão com o servidor. Verifique a internet e tente novamente."), { code: "offline" });
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 404 && !data.error) throw Object.assign(new Error("Serviço de contas (Edge Function admin-users) não publicado no Supabase."), { code: "not_deployed" });
  if (!res.ok) throw Object.assign(new Error(accountErrorMessage(data.error)), { code: data.error || `http_${res.status}` });
  return data;
}

/** Campo de senha com botão mostrar/ocultar (HTML). */
export function passwordField(id, label, { placeholder = "", hint = "" } = {}) {
  return `<label class="ui-field">${label}<span class="pw-wrap"><input id="${id}" type="password" autocomplete="new-password" minlength="8" maxlength="72" placeholder="${placeholder}">
    <button type="button" class="pw-toggle" data-pw="${id}" aria-label="Mostrar senha" aria-pressed="false">Mostrar</button></span>${hint ? `<small>${hint}</small>` : ""}</label>`;
}

export function bindPasswordToggles(root) {
  root.querySelectorAll("[data-pw]").forEach(btn => btn.onclick = () => {
    const input = root.querySelector("#" + btn.dataset.pw);
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.textContent = show ? "Ocultar" : "Mostrar";
    btn.setAttribute("aria-pressed", String(show));
    btn.setAttribute("aria-label", show ? "Ocultar senha" : "Mostrar senha");
  });
}

/** Valida senha + confirmação. Vazio é permitido quando optional (mantém a senha atual). */
export function checkPasswords(p1, p2, { optional = false } = {}) {
  if (!p1 && !p2 && optional) return null;
  if (!p1) return "Informe a senha.";
  if (p1.length < 8) return "A senha deve ter pelo menos 8 caracteres.";
  if (p1.length > 72) return "A senha pode ter no máximo 72 caracteres.";
  if (p1 !== p2) return "As senhas não conferem.";
  return null;
}
