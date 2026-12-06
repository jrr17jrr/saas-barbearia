// Sessão resiliente do BarberSaaS.
//
// Regras (não desativam nenhuma proteção do Supabase Auth):
//  - Falha TEMPORÁRIA (sem internet, servidor fora, timeout, lock entre abas) NUNCA desloga
//    nem manda para o login: a sessão salva é mantida e a tela oferece reconexão automática.
//  - "JWT expired" numa chamada: renova o token (refresh token) e repete a chamada uma vez.
//  - Logout só acontece quando o usuário pede, quando a sessão é revogada ou quando o
//    refresh token é recusado pelo servidor (o SDK remove a sessão e emite SIGNED_OUT).
//
// Comportamento do @supabase/auth-js 2.95 que motiva este módulo (verificado no código):
//  - getSession() com access token vencido tenta o refresh; se a rede falhar devolve
//    { session: null, error: AuthRetryableFetchError } mas MANTÉM a sessão no storage.
//  - Se o lock entre abas (navigator.locks) estourar o tempo, getSession() LANÇA exceção.
import { supabase, SUPABASE_URL } from "/supabase-client.js";

export const AUTH_STORAGE_KEY = `sb-${new URL(SUPABASE_URL).hostname.split(".")[0]}-auth-token`;

export function hasStoredSession() {
  try { return !!localStorage.getItem(AUTH_STORAGE_KEY); } catch { return false; }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));


/** Erro passageiro (rede/servidor/lock) — não é motivo para encerrar a sessão. */
export function isTransientError(e) {
  if (!e) return false;
  const name = String(e.name || "");
  if (/RetryableFetch|LockAcquireTimeout/.test(name)) return true;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  const st = Number(e.status);
  if (st === 0 || st === 408 || st === 429 || st >= 500) return true;
  return /Failed to fetch|NetworkError|Load failed|network|timed? ?out|ECONN|fetch failed/i.test(String(e.message || e));
}

/** Token de acesso vencido/inválido numa chamada ao PostgREST ou a uma Edge Function. */
export function isJwtError(e) {
  if (!e) return false;
  return e.code === "PGRST301" || e.code === "PGRST302" || e.code === "PGRST303" ||
    /JWT expired|invalid JWT|JWSError|JWT issued at future/i.test(String(e.message || ""));
}

/**
 * Descobre o estado da sessão sem confundir "sem rede" com "deslogado".
 * O SDK já repete o refresh com backoff (~30 s) em falha de rede; aqui limitamos a espera
 * a `timeoutMs` para não deixar a tela carregando indefinidamente — o refresh continua em
 * segundo plano e a tela de reconexão recarrega sozinha quando ele concluir.
 * @returns {Promise<{status: "ok", session} | {status: "signed_out"} | {status: "offline", error}>}
 */
export async function resolveSession({ timeoutMs = 8000 } = {}) {
  let data = null, error = null;
  try {
    const r = await Promise.race([
      supabase.auth.getSession(),
      sleep(timeoutMs).then(() => ({ data: null, error: Object.assign(new Error("session timeout"), { name: "SessionTimeout", status: 0 }) })),
    ]);
    ({ data, error } = r);
  } catch (e) { error = e; }
  if (data?.session) return { status: "ok", session: data.session };
  if (!error) return { status: "signed_out" };
  // Erro definitivo (refresh token recusado/revogado): o SDK já removeu a sessão do storage.
  // Se ela continua salva, o erro foi passageiro (rede, servidor, lock, timeout).
  return hasStoredSession() ? { status: "offline", error } : { status: "signed_out" };
}

/**
 * Executa uma chamada do supabase-js ({ data, error }). Se o servidor disser que o JWT
 * venceu, renova a sessão e repete uma vez. Nunca desloga por conta própria.
 */
export async function withFreshSession(call) {
  let res = await call();
  // postgrest-js não coloca o status dentro do erro: 0 = sem rede; 5xx = servidor fora
  const transientStatus = r => r?.error && (r.status === 0 || r.status === 408 || r.status === 429 || r.status >= 500);
  if (transientStatus(res)) return { ...res, transient: true };
  if (res?.error && isJwtError(res.error)) {
    let refreshed = null, refreshError = null;
    try { ({ data: { session: refreshed }, error: refreshError } = await supabase.auth.refreshSession()); }
    catch (e) { refreshError = e; }
    if (refreshed) { res = await call(); if (transientStatus(res)) res = { ...res, transient: true }; }
    else if (refreshError && isTransientError(refreshError)) res = { ...res, transient: true };
  }
  return res;
}

/** Token atual para chamadas fetch() às Edge Functions (renova se estiver vencendo). */
export async function accessToken() {
  const r = await resolveSession();
  return r.status === "ok" ? r.session.access_token : null;
}

/**
 * Tela de "sem conexão" que NÃO desloga: tenta de novo sozinha quando a internet volta,
 * a cada 20 s e quando o app volta ao primeiro plano.
 */
export function showReconnectScreen(message = "Não conseguimos falar com o servidor agora. Você continua conectado: assim que a conexão voltar, o painel abre sozinho.") {
  document.body.innerHTML = `<main class="ui-fullscreen"><div class="ui-fullscreen-card"><h1>Barber<span>SaaS</span></h1>
    <h2>Sem conexão</h2><p>${message.replace(/[<>&]/g, "")}</p>
    <div class="ui-actions"><button type="button" class="ui-btn primary" id="reconnectBtn">Tentar novamente</button></div></div></main>`;
  const retry = () => location.reload();
  document.getElementById("reconnectBtn").onclick = retry;
  // o SDK segue tentando renovar em segundo plano; quando conseguir, abre o painel
  supabase.auth.onAuthStateChange(event => { if (event === "TOKEN_REFRESHED" || event === "SIGNED_IN") retry(); });
  window.addEventListener("online", retry, { once: true });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && navigator.onLine !== false) retry(); });
  setTimeout(function tick() { if (navigator.onLine !== false) retry(); else setTimeout(tick, 20000); }, 20000);
}
