// Recuperação de senha e aceite de convite (links do Supabase Auth).
//
// Formatos de link aceitos (o e-mail do Supabase pode usar qualquer um):
//  - /redefinir-senha/#access_token=...&type=recovery   (fluxo implícito: detectSessionInUrl cria a sessão)
//  - /redefinir-senha/?token_hash=...&type=recovery     (template com token_hash: verifyOtp)
//  - /redefinir-senha/?code=...                          (PKCE: exchangeCodeForSession)
//  - ...#error=access_denied&error_code=otp_expired      (link vencido/já usado)
// Links que caem em outra página (raiz, /dashboard/, /login/) são encaminhados para cá por
// supabase-client.js / index.html sem perder o token.
import { supabase } from "/supabase-client.js";

const $ = id => document.getElementById(id);
const say = (t, ok = false) => { $("msg").textContent = t; $("msg").className = "msg" + (ok ? " ok" : ""); };
const hash = new URLSearchParams(location.hash.slice(1));
const query = new URLSearchParams(location.search);
const linkType = hash.get("type") || query.get("type") || "";
const EXPIRED = 'Este link expirou ou já foi utilizado. <a href="/login/">Solicite um novo link</a>.';

let ready = false;
function showForm() {
  if (ready) return; ready = true;
  $("title").textContent = linkType === "invite" ? "Criar sua senha" : "Criar nova senha";
  $("info").textContent = linkType === "invite"
    ? "Bem-vindo! Crie a senha de acesso ao painel."
    : "Digite a nova senha e confirme. Ela passa a valer no próximo login.";
  $("form").hidden = false;
  $("p1").focus();
}
const fail = () => { if (!ready) $("info").innerHTML = EXPIRED; };

async function start() {
  if (hash.get("error") || query.get("error") || hash.get("error_code")) return fail();

  supabase.auth.onAuthStateChange((event, session) => {
    if (session && ["PASSWORD_RECOVERY", "SIGNED_IN", "INITIAL_SESSION"].includes(event)) showForm();
  });

  try {
    if (query.get("token_hash") && linkType) {
      const { error } = await supabase.auth.verifyOtp({ token_hash: query.get("token_hash"), type: linkType });
      if (error) return fail();
    } else if (query.get("code")) {
      const { error } = await supabase.auth.exchangeCodeForSession(query.get("code"));
      if (error) return fail();
    }
  } catch { return fail(); }

  // getSession aguarda o processamento do token do link (detectSessionInUrl)
  const { data: { session } } = await supabase.auth.getSession();
  if (session) showForm();
  // remove o token da barra de endereço/histórico
  if (location.search || location.hash) history.replaceState(null, "", "/redefinir-senha/");
  setTimeout(fail, 6000);
}
start();

$("form").addEventListener("submit", async e => {
  e.preventDefault();
  const p1 = $("p1").value, p2 = $("p2").value;
  if (p1.length < 8) return say("Use pelo menos 8 caracteres.");
  if (p1 !== p2) return say("As senhas não conferem.");
  $("submit").disabled = true;
  try {
    const { error } = await supabase.auth.updateUser({ password: p1 });
    if (error) throw error;
    $("form").hidden = true;
    $("info").textContent = "Senha alterada com sucesso!";
    say("Redirecionando para o login...", true);
    // encerra só a sessão temporária do link neste aparelho e volta para o login
    try { await supabase.auth.signOut({ scope: "local" }); } catch { /* sem rede: o login trata */ }
    setTimeout(() => location.replace("/login/?senha=alterada"), 1500);
  } catch (err) {
    $("submit").disabled = false;
    const m = String(err?.message || "");
    say(/weak|short|characters|pwned|leaked/i.test(m) ? "Senha muito fraca. Use letras, números e símbolos." :
      /same|different/i.test(m) ? "A nova senha precisa ser diferente da anterior." :
      /session|jwt|expired/i.test(m) ? "Este link expirou. Solicite um novo em Esqueci minha senha." :
      /fetch|network/i.test(m) ? "Sem conexão com o servidor. Tente novamente." :
      "Não foi possível salvar. Solicite um novo link.");
  }
});
