// Mock de supabase/functions/_shared/common.ts para testar a lógica das Edge Functions no Node.
export const state = { user: null, userRpc: {}, admin: null, logs: [] };
export function json(_req, body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
export function log(event, data = {}) { state.logs.push({ event, ...data }); }
export function serviceClient() { return state.admin; }
export async function userFromRequest() {
  if (!state.user) return null;
  return { userId: state.user, client: { rpc: async (fn, args) => state.userRpc[fn] ? state.userRpc[fn](args) : { data: null, error: { message: 'unexpected rpc ' + fn } } } };
}
