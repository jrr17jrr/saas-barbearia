// Converte uma PushSubscription do navegador nos parâmetros do RPC save_push_subscription.
// Sem dependências (testável no Node). Compatível com Chrome/Android, Safari/WebKit (iPhone/PWA),
// Firefox e Edge: usa subscription.toJSON().keys e, se faltar algo, subscription.getKey().

const b64url = buf => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const clean = v => (typeof v === "string" ? v.trim().replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : "");
const byteLength = v => { try { return atob(v.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (v.length % 4)) % 4)).length; } catch { return 0; } };

export function subscriptionKeys(sub) {
  if (!sub) throw Object.assign(new Error("Assinatura de notificação ausente."), { code: "subscription_invalid" });
  let json = {};
  try { json = (typeof sub.toJSON === "function" ? sub.toJSON() : sub) || {}; } catch { json = {}; }
  const keys = json.keys || {};
  const fromGetKey = name => {
    try { const k = typeof sub.getKey === "function" ? sub.getKey(name) : null; return k ? b64url(k) : ""; } catch { return ""; }
  };
  const endpoint = String(json.endpoint || sub.endpoint || "");
  const p256dh = clean(keys.p256dh) || fromGetKey("p256dh");
  const auth = clean(keys.auth) || fromGetKey("auth");
  // p256dh: ponto P-256 não comprimido (65 bytes); auth: segredo de 16 bytes
  if (!/^https:\/\//.test(endpoint) || byteLength(p256dh) !== 65 || byteLength(auth) !== 16) {
    throw Object.assign(new Error("O navegador não entregou as chaves da assinatura de notificação."), { code: "subscription_invalid" });
  }
  return { endpoint, p256dh, auth };
}

export function subscriptionRpcParams(shopId, sub, { userAgent = "", deviceLabel = null } = {}) {
  const { endpoint, p256dh, auth } = subscriptionKeys(sub);
  return { p_shop_id: shopId, p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth, p_user_agent: userAgent, p_device_label: deviceLabel };
}
