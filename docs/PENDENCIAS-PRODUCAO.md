# Pendências de produção — BarberSaaS

Atualizado em 2026-12-07. Somente ações que **não puderam ser executadas** pelo assistente, por
falta de acesso ao banco de produção (sem token do Supabase CLI e sem a extensão do Chrome
conectada). Todo o código e as migrations estão na `main`.

Para conferir o estado a qualquer momento (somente leitura, não grava nada):

```powershell
npm run smoke
```

Em 2026-12-08 o resultado é `17/20`: faltam os itens A, B e C abaixo. Depois deles, `20/20`.

> Concluídos: migration 07 (enums → text) aplicada pelo responsável em 2026-12-06 (smoke 17/17);
> SQL de emergência de RLS e migrations 02–06.

---

## A. (URGENTE) Publicar a Edge Function `admin-users`

Confirmado em 2026-12-07: `POST /functions/v1/admin-users` → **HTTP 404 (função não publicada)**.
Sem ela o painel DEV **não cria contas de acesso** (e-mail + senha do responsável), não troca
e-mail/senha, não bloqueia usuários e o proprietário não adiciona barbeiros/gerentes.
Enquanto isso, "Nova barbearia" ainda cria a barbearia, mas avisa que a conta ficou pendente.

Onde: no terminal, na pasta do projeto. Depende só de estar logado no Supabase CLI.

```powershell
npx supabase login
npx supabase functions deploy admin-users --project-ref idtvkslyyexwbqcgrozh --no-verify-jwt
```

`--no-verify-jwt` é intencional: a função valida o login do usuário com `auth.getUser()` e exige
`platform_admins` (DEV) ou cargo `owner` (proprietário). As variáveis `SUPABASE_URL`,
`SUPABASE_ANON_KEY` e `SUPABASE_SERVICE_ROLE_KEY` já existem por padrão nas Edge Functions;
a service role fica só no servidor, nunca no navegador.

Conferir: `npm run smoke` → "Edge Function admin-users: sem login → 401".

A mesma função também remove, após a exclusão de uma barbearia, as contas que ficaram sem
nenhuma barbearia (item C). Sem ela, essas contas apenas ficam sem acesso.

## B. (URGENTE) Aplicar a migration 08 — cargos, usuários e contas

### Nome
`supabase/migrations/20261207000100_accounts_roles.sql`

### O que faz
- Cargos aplicados no banco: **barbeiro** não altera serviços, profissionais, horários,
  site/chatbot nem dados da barbearia e não vê o financeiro (o dashboard chega sem valores);
  **gerente** configura tudo, exceto usuários; **proprietário** também gerencia usuários.
- RPCs novas: `shop_members`, `shop_set_member_role`, `shop_remove_member`,
  `shop_link_professional` (proprietário) e `admin_list_barbershops`/`admin_shop_members`
  com conta vinculada, último login e bloqueio.
- Funções `svc_*` executáveis **somente** pela service role (Edge Function `admin-users`).
- Não apaga dados. Idempotente. Depende das migrations 01–07 (já aplicadas).

### Onde executar (recomendado: SQL Editor)
Supabase Dashboard → projeto `idtvkslyyexwbqcgrozh` → **SQL Editor** → New query → colar o
conteúdo inteiro do arquivo → **Run**.

(`npx supabase db push` também funciona, mas se o histórico remoto de migrations estiver vazio
ele reaplica 01–07 antes; elas são idempotentes, porém o SQL Editor é mais direto.)

## C. Aplicar a migration 09 — exclusão definitiva de barbearia

### Nome
`supabase/migrations/20261208000100_delete_barbershop.sql`

### O que faz
Cria `admin_delete_barbershop(id, nome_confirmado)`, executável só pelo admin DEV. Em uma única
transação apaga agendamentos, clientes, serviços, profissionais, horários, dias especiais,
bloqueios, configurações, notificações, inscrições push e vínculos de usuários da barbearia,
registra `barbershop.delete` no `audit_log` e devolve as contas que ficaram sem nenhuma barbearia.
Qualquer erro desfaz tudo. Depende da migration 08 (aplicar B antes de C).

### Onde executar
SQL Editor → New query → colar o arquivo inteiro → **Run**.

### Ordem
Aplique B antes de C; A pode ser feito a qualquer momento. O frontend publicado já funciona antes delas (sem as
telas novas de contas/usuários) e passa a usá-las automaticamente depois.

### Conferir
1. `npm run smoke` → `20/20`.
2. Entrar em `/dev/` com o admin → **+ Nova barbearia** → preencher e-mail e senha do
   responsável → criar → sair → entrar com o e-mail/senha criados → o painel da barbearia abre.

---

## 1. (CONCLUÍDO em 2026-12-06) Migration 07 — enums legados → text

### Nome
`supabase/migrations/20261206000100_enum_to_text_compat.sql`

### Motivo
O banco real tem colunas criadas antes do repositório com tipos **ENUM**
(`barbershops.status` = `barbershop_status`, `barbershops.plan` = `plan_code`,
`barbershop_members.role` = `member_role`), enquanto todas as funções esperam `text`.
Confirmado em 2026-12-06 pela API pública:

```
get_public_shop('barbearia-vision') → {"available": false,
  "reason": "function private.plan_has(public.plan_code, unknown) does not exist"}
```

Consequências enquanto não for aplicada:
- **site público e chatbot de TODAS as barbearias fora do ar**;
- `my_context` / `shop_context` → HTTP 404 (42883) para usuários logados; painel não abre;
- `admin_list_barbershops` / `admin_shop_members` → HTTP 400 (42804);
- `admin_create_barbershop` / `admin_update_barbershop` falham ao gravar plano/status.

A migration converte essas colunas para `text` com os mesmos CHECKs de uma instalação nova
(valores preservados, nenhuma linha apagada), recria policies/índices que citavam os enums,
remove sobrecargas improvisadas (ex.: `plan_has(plan_code, text)`), recria na forma canônica as
RPCs corrigidas manualmente no painel (`my_context`, `admin_list_barbershops`) e também
`shop_context`, `admin_shop_members` e `get_public_shop`, refaz os grants e recarrega o PostgREST.
É idempotente e roda numa transação: se algo inesperado existir (ex.: uma VIEW dependente das
colunas), ela para com mensagem clara e **não altera nada**.

### Comando (opção A — recomendada, registra no histórico de migrations)
```powershell
npx supabase login
npx supabase link --project-ref idtvkslyyexwbqcgrozh
npx supabase db push
```

### Comando (opção B — SQL Editor)
Abrir `supabase/migrations/20261206000100_enum_to_text_compat.sql`, copiar todo o conteúdo e
executar em: Supabase Dashboard → projeto → **SQL Editor** → New query → colar → **Run**.
(Se depois alguém rodar `db push`, ela roda de novo sem efeito: é idempotente.)

### Dependências
Nenhuma além das migrations 01–06 (já aplicadas).

### Resultado esperado
`Success. No rows returned` (as mensagens `NOTICE` listam o que foi convertido).

### Verificação
```powershell
npm run smoke   # deve mostrar 17/17
```
E no SQL Editor:
```sql
select table_name, column_name, data_type from information_schema.columns
where table_schema = 'public' and column_name in ('status','plan','role')
  and table_name in ('barbershops','barbershop_members');   -- todas devem ser "text"
```
Depois, entrar com `visionariodev@gmail.com` em `/dev/` → a lista de barbearias deve carregar,
e "Acessar painel" deve abrir o dashboard em modo suporte.

---

## 2. Chaves VAPID (Web Push)

### Nome
Gerar e configurar as chaves VAPID como secrets das Edge Functions.

### Motivo
A chave privada não pode ser gerada por mim e colocada em lugar nenhum do repositório; ela precisa ir
direto para os Supabase Secrets, o que exige login.

### Comando
```powershell
npx web-push generate-vapid-keys
npx supabase secrets set VAPID_PUBLIC_KEY="<Public Key>" VAPID_PRIVATE_KEY="<Private Key>" VAPID_SUBJECT="mailto:visionariodev@gmail.com"
```
(Copie as duas chaves do primeiro comando. **Não** salve a privada em arquivo nem no GitHub.)

### Onde
PowerShell, na pasta do projeto (depois do `npx supabase login` do item 1).

### Resultado esperado
`Finished supabase secrets set.`

### Verificação
```powershell
npx supabase secrets list
```
Devem aparecer `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT` (só os hashes).

---

## 3. Publicar as Edge Functions

### Nome
Deploy de `push-dispatch`, `push` e `admin-users`.

### Motivo
Exige login no Supabase CLI.

### Comando
```powershell
npx supabase functions deploy push-dispatch --no-verify-jwt
npx supabase functions deploy push --no-verify-jwt
npx supabase functions deploy admin-users --no-verify-jwt
```
`--no-verify-jwt` é seguro aqui: `push-dispatch` valida o segredo do Vault (sem segredo → 401) e
`push`/`admin-users` validam o JWT do usuário com `auth.getUser()` (sem login → 401).

### Onde
PowerShell, na pasta do projeto.

### Resultado esperado
`Deployed Functions on project idtvkslyyexwbqcgrozh: push-dispatch` (e as outras duas).

### Verificação
```powershell
npm run smoke
```
“push-dispatch: sem segredo → 401” e “push: sem login → 401” devem ficar `OK`.
Depois de 1–2 minutos, no SQL Editor (o Cron só chama a função quando há pendência):
```sql
select status, count(*) from public.notification_outbox group by 1;
select id, status_code, left(content::text, 120) from net._http_response order by id desc limit 5;
```

---

## 4. Conta do administrador DEV

### Nome
Criar/convidar `visionariodev@gmail.com` no Supabase Auth.

### Motivo
Não invento senha e não tenho acesso ao Dashboard. Ao confirmar o e-mail, o trigger
`private.handle_auth_user` coloca a conta em `platform_admins` automaticamente (se a conta já existir
e estiver confirmada, a migration 02 faz isso no `db push`).

### Comando
Authentication → Users → **Invite user** → `visionariodev@gmail.com`.
Abrir o e-mail e definir a senha na página `/redefinir-senha/`.

### Onde
Supabase Dashboard.

### Resultado esperado
Login em `https://saas-barbearia-swart.vercel.app/login/` abre o painel, e o menu mostra **Painel DEV**.

### Verificação
```sql
select u.email from public.platform_admins pa join auth.users u on u.id = pa.user_id;
```
Deve retornar só `visionariodev@gmail.com`.

---

## 5. Configuração do Auth (recomendado)

### Nome
URLs de redirecionamento e cadastro público.

### Motivo
São configurações do Dashboard.

### Comando
Authentication → URL Configuration:
- Site URL: `https://saas-barbearia-swart.vercel.app`
- Redirect URLs: `https://saas-barbearia-swart.vercel.app/**`

Authentication → Sign In / Providers → Email → desativar **Allow new users to sign up**
(as contas são criadas pelo DEV via convite).
Authentication → Sessions: manter **Time-box user sessions** e **Inactivity timeout** desligados.

### Onde
Supabase Dashboard.

### Resultado esperado
O link “Esqueci minha senha” leva para `/redefinir-senha/` do domínio de produção.

### Verificação
Pedir a recuperação de senha em `/login/` e conferir o link do e-mail.

---

### Sessão longa (não deslogar sozinho) — conferir
Supabase Dashboard → **Authentication → Sessions** (e **JWT Keys / Settings**):
- **Time-box user sessions**: `0` / desativado (senão o usuário é deslogado após N horas, mesmo ativo);
- **Inactivity timeout**: `0` / desativado (senão é deslogado após N horas sem abrir o app);
- **Detect and revoke compromised refresh tokens**: ativado (mantém a segurança);
- **Refresh token reuse interval**: `10` s (padrão; tolera duas abas renovando juntas);
- **JWT expiry**: `3600` s (padrão). O app renova sozinho; não é preciso aumentar.

O frontend já trata falha de rede/servidor sem deslogar (ver `js/auth.js`). Se alguma dessas
opções estiver ligada, o logout vem do servidor e nenhum código do app consegue evitá-lo.

---

## 6. Advisors do Supabase

### Nome
Rodar Security e Performance Advisors depois do item 1.

### Motivo
Exige acesso ao Dashboard ou ao CLI logado.

### Comando
Dashboard → Advisors → **Security Advisor** e **Performance Advisor** → Refresh.

### Onde
Supabase Dashboard.

### Resultado esperado
Avisos **intencionais**, que podem ser ignorados:
- *Function Search Path Mutable*: não deve aparecer (todas as funções usam `set search_path = ''`).
- *Security Definer function executable by anon*: aparece só para `get_public_shop`,
  `get_available_slots` e `create_public_booking`. Elas são públicas por definição (site/chatbot sem
  login) e validam tudo internamente: slug, plano, status, serviço, profissional, grade de horários,
  nome, WhatsApp e rate limit.
- *Security Definer executable by authenticated*: as RPCs do painel/DEV. Cada uma valida o tenant
  (`private.can_access_shop`) ou exige `platform_admins`.
- *RLS enabled, no policy*: `notification_deliveries`, que é acessada somente pelo service_role.

Qualquer outro aviso **ERROR** deve ser corrigido.

### Verificação
Nenhum item de nível ERROR fora da lista acima.

---

## 7. Testes manuais em aparelho físico

Itens que não podem ser simulados. A infraestrutura está pronta, mas o resultado só vale com teste real:

| Teste | Como |
|---|---|
| Android: instalar PWA | Chrome → menu → Instalar app |
| Android: ativar push | Configurações → Notificações → Ativar notificações → Permitir |
| Android: push teste | Configurações → Enviar notificação de teste |
| Android: PWA fechado | Fechar o app, fazer um agendamento pelo site público em outro aparelho → deve chegar “Novo agendamento!” |
| Android: toque abre Agenda | Tocar na notificação → abre `/agendamentos/` no agendamento |
| iPhone (iOS 16.4+): instalar | Safari → Compartilhar → Adicionar à Tela de Início → abrir pelo ícone → fazer login dentro do app |
| iPhone: ativar push e teste | Mesmo fluxo do Android, **dentro do app instalado** |
| iPhone no Safari normal | Configurações deve mostrar o aviso “instale na Tela de Início” |
| Lembrete | Criar agendamento para daqui a ~35 min (lembrete padrão 30 min) e aguardar |
| Cancelamento/remarcação | Cancelar/remarcar pelo painel em outro aparelho → push nos demais |
| Sessão | Fechar o app por 2+ horas e reabrir → deve continuar logado |
