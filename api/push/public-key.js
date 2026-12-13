// GET /api/push/public-key/ — chave PÚBLICA VAPID (vai para o navegador de qualquer forma).
import * as lib from '../_lib/push.js';

export const deps = { lib, env: process.env };

export default function handler(req, res) {
  const { lib, env } = deps;
  if (req.method !== 'GET') return lib.send(res, 405, { error: 'method_not_allowed' });
  const vapid = lib.vapidConfig(env);
  if (!vapid.configured) return lib.send(res, 503, { error: vapid.problems.includes('private_key_invalid') ? 'vapid_invalid' : 'vapid_not_configured' });
  return lib.send(res, 200, { publicKey: vapid.publicKey });
}
