// Redireciona o módulo compartilhado das Edge Functions (que importa npm:@supabase/supabase-js)
// para um mock controlado pelo teste.
export async function resolve(specifier, context, next) {
  if (specifier.endsWith('/_shared/common.ts')) {
    return { url: new URL('./edge-common-mock.js', import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
