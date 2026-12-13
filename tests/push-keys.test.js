// Conversão PushSubscription (formato real do navegador) → parâmetros de save_push_subscription.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { subscriptionKeys, subscriptionRpcParams } from '../js/push-keys.js';

const SHOP = '11111111-1111-4111-8111-111111111111';
const p256 = () => { const e = createECDH('prime256v1'); e.generateKeys(); return e.getPublicKey(); };
const toB64url = buf => Buffer.from(buf).toString('base64url');
const ab = buf => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

// Imita a PushSubscription do navegador: toJSON() com keys.p256dh/keys.auth em base64url e getKey() com ArrayBuffer
function browserSub({ endpoint, pub = p256(), auth = randomBytes(16), toJSONKeys = true } = {}) {
  return {
    endpoint,
    options: { userVisibleOnly: true },
    getKey: name => (name === 'p256dh' ? ab(pub) : name === 'auth' ? ab(auth) : null),
    toJSON: () => ({ endpoint, expirationTime: null, ...(toJSONKeys ? { keys: { p256dh: toB64url(pub), auth: toB64url(auth) } } : {}) }),
    _pub: pub, _auth: auth,
  };
}

test('iPhone/Safari (WebKit): toJSON() com keys.p256dh e keys.auth vira p_p256dh/p_auth', () => {
  const sub = browserSub({ endpoint: 'https://web.push.apple.com/QGx1Y2FzL2RldmljZS10b2tlbg' });
  const p = subscriptionRpcParams(SHOP, sub, { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15', deviceLabel: 'iPhone · Safari (app)' });
  assert.deepEqual(Object.keys(p).sort(), ['p_auth', 'p_device_label', 'p_endpoint', 'p_p256dh', 'p_shop_id', 'p_user_agent']);
  assert.equal(p.p_shop_id, SHOP);
  assert.equal(p.p_endpoint, 'https://web.push.apple.com/QGx1Y2FzL2RldmljZS10b2tlbg');
  assert.equal(p.p_p256dh, toB64url(sub._pub));
  assert.equal(p.p_auth, toB64url(sub._auth));
  assert.ok(p.p_auth && p.p_p256dh, 'nenhuma chave nula');
  assert.equal(Buffer.from(p.p_p256dh, 'base64url').length, 65);
  assert.equal(Buffer.from(p.p_auth, 'base64url').length, 16);
});

test('Android/Chrome (FCM) e desktop (Firefox/Edge) no mesmo formato', () => {
  for (const endpoint of ['https://fcm.googleapis.com/fcm/send/abc:def', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
    const sub = browserSub({ endpoint });
    const k = subscriptionKeys(sub);
    assert.equal(k.endpoint, endpoint);
    assert.equal(k.p256dh, toB64url(sub._pub));
    assert.equal(k.auth, toB64url(sub._auth));
  }
});

test('toJSON() sem keys: usa getKey() (ArrayBuffer) como alternativa', () => {
  const sub = browserSub({ endpoint: 'https://web.push.apple.com/x', toJSONKeys: false });
  const k = subscriptionKeys(sub);
  assert.equal(k.p256dh, toB64url(sub._pub));
  assert.equal(k.auth, toB64url(sub._auth));
});

test('chaves em base64 padrão (+ / =) são normalizadas para base64url', () => {
  const pub = p256(), auth = randomBytes(16);
  const sub = { endpoint: 'https://fcm.googleapis.com/x', toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: pub.toString('base64'), auth: auth.toString('base64') } }) };
  const k = subscriptionKeys(sub);
  assert.equal(k.p256dh, toB64url(pub));
  assert.equal(k.auth, toB64url(auth));
});

test('subscription sem auth / chave inválida / endpoint inseguro é recusada antes de chegar ao banco', () => {
  const pub = p256();
  const cases = [
    { endpoint: 'https://fcm.googleapis.com/x', toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: toB64url(pub) } }) },
    { endpoint: 'https://fcm.googleapis.com/x', toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: toB64url(pub), auth: null } }), getKey: () => null },
    { endpoint: 'https://fcm.googleapis.com/x', toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'curta', auth: toB64url(randomBytes(16)) } }) },
    browserSub({ endpoint: 'http://inseguro.example/x' }),
    null,
  ];
  for (const sub of cases) assert.throws(() => subscriptionKeys(sub), e => e.code === 'subscription_invalid');
});
