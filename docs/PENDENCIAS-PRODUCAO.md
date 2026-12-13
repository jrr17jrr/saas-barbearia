# Pendências de produção — VS Agenda (antigo BarberSaaS)

Atualizado em **2026-12-13**. Aqui ficam só as ações que o assistente **não conseguiu executar**:
nesta sessão não havia token do Supabase CLI (`AccessTokenRequiredError`) nem extensão do Chrome
conectada. Por isso não houve acesso ao Dashboard, ao SQL Editor, aos Secrets nem ao login DEV.

## Estado confirmado em 2026-12-12 (somente leitura, pela API pública)

| Item | Resultado |
|---|---|
| `npm run smoke` | 21/22. A única falha é o item 1 abaixo |
| Migrations 07, 08 e 09 | Aplicadas: RPCs existem, recusam anon e o site/chatbot funciona sem erro de enum |
| Edge Function `admin-users` | Publicada: sem login → 401 (push saiu das Edge Functions em 2026-12-13) |
| Vercel | Publicado o commit `4f6d817` (= `main` antes desta sessão) |
| Disponibilidade (`get_available_slots`) | Datas passadas sem horários; horários ocupados somem, considerando a duração |
| **Conflito real** | 2 reservas simultâneas (site + chatbot) no mesmo horário: 1 gravada, 1 `SLOT_UNAVAILABLE` |
| Validações públicas | Horário passado → recusado; nome com `<script>` → `INVALID_NAME` |
| RLS anon | anon não lê nenhuma tabela privada nem colunas privadas de `barbershops` |

Conferir a qualquer momento: `npm run smoke` (somente leitura).

---

## 2026-12-13 (noite): "null value in column auth_key" ao ativar notificações

### Migration 12: chaves das subscriptions (ação sua, uma vez, OBRIGATÓRIA para o push)
- **Causa:** a tabela real `push_subscriptions` é anterior às migrations e tem a coluna legada
  `auth_key NOT NULL`. O registro do aparelho (`save_push_subscription`) grava a chave nas colunas
  `p256dh`/`auth` (as que o envio lê) e deixava `auth_key` vazia → o banco recusava.
  O navegador (iPhone inclusive) já entregava `keys.p256dh` e `keys.auth` corretamente.
- **Correção:** trigger que mantém `auth ↔ auth_key` e `p256dh ↔ p256dh_key` sempre iguais,
  mais preenchimento das linhas existentes. O `NOT NULL` continua (a chave é obrigatória no Web Push).
  Nenhuma subscription é apagada. Idempotente.
- **Onde:** Supabase → SQL Editor → colar
  `supabase/migrations/20261213000300_push_subscription_legacy_keys.sql` → Run.
  Alternativa (com `npx supabase login`): `npm run prod:admin -- --apply-push-keys-migration`.
- **Resultado esperado:** "Success. No rows returned".
- **Verificar:** no aparelho, Configurações → Ativar notificações → status
  "Notificações ativadas · Dispositivo registrado" → Enviar notificação de teste.

---

## 2026-12-13 (tarde): chave VAPID, central de notificações e agenda

### A. Migration 11: central de notificações (ação sua, uma vez)
- **Motivo:** o sino 🔔 do painel lê `shop_notifications` (nova tabela, RLS por barbearia).
  Sem a migration o painel funciona normalmente, mas o sino fica sem avisos.
- **Onde:** Supabase → SQL Editor → colar `supabase/migrations/20261213000200_notification_center.sql` → Run.
  Alternativa (com `npx supabase login` feito): `npm run prod:admin -- --apply-center-migration`.
- **Resultado esperado:** "Success. No rows returned". Ela é idempotente (pode rodar de novo).
  Os agendamentos/cancelamentos/remarcações dos últimos 30 dias já entram no sino.
- **Verificar:** `npm run smoke` → "migration 11 aplicada" OK.

### B. Chave VAPID
- **Causa do erro no iPhone** (`applicationServerKey must contain a valid P-256 public key`):
  o valor de `VAPID_PUBLIC_KEY` na Vercel tem o tamanho certo, mas **não é um ponto válido da
  curva P-256** (colado errado/de outro par). Nenhum navegador aceita.
- **Correção no código:** a chave pública entregue ao navegador agora é **derivada da
  `VAPID_PRIVATE_KEY`** (sempre casa com a privada que assina o push). `VAPID_PUBLIC_KEY`
  errada passa a ser só um aviso em `/api/push/health/` (`vapidProblems`).
- **Ação sua só se o smoke apontar `VAPID_PRIVATE_KEY inválida`:** gere um par novo
  (`npx web-push generate-vapid-keys`), cadastre os dois valores na Vercel (Production) e faça
  Redeploy. Opcional: corrigir `VAPID_PUBLIC_KEY` na Vercel para a chave do mesmo par (some o aviso).
- **Verificar:** `npm run smoke` → "chave VAPID válida (ponto P-256…)" OK; no celular,
  Configurações → Ativar notificações → status "Notificações ativadas · Dispositivo registrado".

---

## Push agora sai da Vercel (2026-12-13, mesmo padrão do VS Planner)

```
agendamento → notification_outbox (Supabase) → pg_cron (1/min) + pg_net (na hora)
  → POST https://saas-barbearia-swart.vercel.app/api/push/dispatch/   (Authorization: Bearer <segredo do Vault>)
  → Web Push assinado com as chaves VAPID das variáveis da VERCEL → PWA (Android / iPhone instalado)
```

- **Supabase:** fila, inscrições, preferências, deduplicação, retry/backoff, Cron, Vault e o
  isolamento por barbearia (`dispatch_targets`). Não guarda mais VAPID.
- **Vercel:** `api/push/dispatch.js` (fila), `api/push/test.js` (botão de teste),
  `api/push/public-key.js` (chave pública) e `api/push/health.js` (diagnóstico sem segredos).
- **Removido:** Edge Functions `push` e `push-dispatch` (código apagado do repositório) e o uso
  de Secrets VAPID no Supabase. `admin-users` continua como Edge Function (não é push).

### P1. Variáveis de ambiente na Vercel (ação sua)

- **Onde:** Vercel → projeto `saas-barbearia` → Settings → Environment Variables → ambiente
  **Production** (marque também Preview se quiser testar em preview).
- **Variáveis:**

  | Nome | Valor | Segredo? |
  |---|---|---|
  | `VAPID_PUBLIC_KEY` | "Public Key" do par VAPID | não (vai para o navegador) |
  | `VAPID_PRIVATE_KEY` | "Private Key" do mesmo par | **sim**, marque como Sensitive |
  | `VAPID_SUBJECT` | `mailto:visionariodev@gmail.com` | não (opcional; esse é o padrão) |
  | `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API Keys → `service_role` (legada) ou uma chave `sb_secret_...` | **sim**, Sensitive |

- **Par VAPID:** se você já tem um par (do Supabase ou do VS Planner deste projeto), reutilize; se
  não tiver, gere um no seu terminal (a chave privada não pode passar pelo chat):
  ```powershell
  npx web-push generate-vapid-keys
  ```
  Trocar o par depois invalida as inscrições atuais (cada aparelho só precisa tocar em
  "Ativar notificações" de novo).
- **Depois de salvar:** Vercel → Deployments → último deploy de Production → **Redeploy**
  (variáveis novas só valem em deploys novos).
- **Como verificar:** `npm run smoke` → "VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY configuradas" e
  "SUPABASE_SERVICE_ROLE_KEY configurada" em OK. Ou abra
  `https://saas-barbearia-swart.vercel.app/api/push/health/`: `vapid` e `serviceRole` = `true`.

### P2. Migration 10 no Supabase (ação sua, uma vez)

- **Arquivo:** `supabase/migrations/20261213000100_push_via_vercel.sql` (idempotente). Faz o pg_net
  chamar a Vercel em vez da Edge Function e cria `dispatch_status`/`dispatch_configure`
  (somente service_role). Não toca em dados.
- **Onde:** Dashboard → SQL Editor → colar o arquivo inteiro → Run. Ou, com o CLI logado:
  `npm run prod:admin -- --apply-push-migration`.
- **Resultado esperado:** "Success. No rows returned" (ou uma linha vazia do `wake_dispatcher`).
- **Como verificar:** `npm run smoke` → "migration 10 aplicada" e "Cron ... ativos" em OK.

### P3. Apagar as Edge Functions antigas `push` e `push-dispatch` (ação sua)

- **Motivo:** o código saiu do repositório e nada mais as chama; apagar evita duas arquiteturas.
- **Onde:** Dashboard → Edge Functions → `push` → Delete; idem `push-dispatch`. Ou:
  `npx supabase functions delete push --project-ref idtvkslyyexwbqcgrozh` e o mesmo para
  `push-dispatch` (ou `npm run prod:admin -- --remove-legacy-push`).
- **Opcional:** os Secrets `VAPID_*` das Edge Functions, se existirem, podem ser apagados.
- **Como verificar:** `npm run smoke` → "Fluxo antigo desativado" em OK.

### Também pendentes (configuração do Auth)

- **Cadastro público LIGADO.** `GET /auth/v1/settings` → `disable_signup: false`. Corrigir em
  Dashboard → **Authentication → Sign In / Providers → Email** → desligar
  **Allow new users to sign up** → Save. O app não usa cadastro público: as contas são criadas
  pela Edge Function `admin-users` (API admin), que continua funcionando.
- Time-box e Inactivity timeout não aparecem em nenhuma API pública. Conferir em
  **Authentication → Sessions** (os dois em 0).

## Caminho rápido (2026-12-13): três comandos resolvem os itens 1 a 6

Em 2026-12-13 o acesso foi tentado de novo e continua bloqueado: sem token do CLI e nenhum
navegador conectado. Tudo o que depende de acesso administrativo virou script.

```powershell
# 1) login no Supabase CLI (abre o navegador; ação sua)
npx supabase login

# 2) aplica a migration 10, apaga as Edge Functions antigas de push e roda, só lendo: SQL de
#    verificação, Security/Performance Advisor e as configurações de sessão/cadastro do Auth
npm run prod:admin -- --apply-push-migration --remove-legacy-push
npm run smoke                      # esperado: tudo OK

# 3) homologação REAL ponta a ponta (cria "TESTE Homologação" + "TESTE Homologação B")
$env:DEV_EMAIL="visionariodev@gmail.com"; $env:DEV_PASSWORD="<senha DEV>"
$env:HOMOLOG_OWNER_EMAIL="<seu e-mail de teste, ex.: seuemail+teste@gmail.com>"
npm run homologacao
Remove-Item Env:DEV_PASSWORD
```

O `homologacao` testa, na produção:
- **DEV:** login, listar, pesquisar, criar com conta, editar, membros e modo suporte;
- **proprietário:** login, refresh de sessão, contexto, configurações, logo no Storage e a
  garantia de que ele não muda o próprio plano;
- **cadastros:** serviços (preço, duração, desativar), profissional com serviço associado,
  horário da barbearia e individual com almoço, bloqueio e data fechada;
- **disponibilidade:** site, chatbot e painel com a mesma resposta;
- **agendamento:** site, Realtime, chatbot, deduplicação do cliente e conflito simultâneo;
- **agenda:** manual, remarcar, cancelar, concluir e no-show;
- **números:** clientes (visitas, gasto, última visita), financeiro e dashboard;
- **planos e status:** Site, Chatbot e Completo; suspender, cancelar e reativar;
- **isolamento:** a barbearia A não lê, edita, exclui, cria, agenda nem envia arquivos na B, e
  não lê a Vision;
- **notificações:** fila, Cron → pg_net → Vercel `/api/push/dispatch/`, lembrete sem duplicar e o push de teste.

No fim, cancela o agendamento "TESTE HOMOLOGACAO A" da Vision e apaga a barbearia B. A barbearia A
fica como **demo**, para testes manuais e para o push em aparelho. Para apagar tudo, rode
`npm run homologacao -- --cleanup`.

Se `prod:admin` mostrar o Auth diferente do esperado, ajuste no Dashboard (item 3). **Não** use
`supabase config push`: ele sobrescreve o Auth inteiro.

---

## 1. Push via Vercel

Ver **P1, P2 e P3** no topo deste arquivo. A ordem não quebra nada: sem as variáveis, a rota
responde 503 e a fila espera (retry com backoff, até 5 tentativas por evento); sem a migration 10,
o banco ainda chama a Edge Function antiga, que também responde 503.

## 2. Rodar a verificação do banco (Cron, Vault, Realtime, Storage, RLS)

- **Motivo:** cron, Vault, `pg_net`, Realtime e Storage não são visíveis pela API pública.
- **O que já está pronto:** `supabase/manual/01_verificacao_producao.sql` (somente leitura, não altera nada).
- **Onde:** Supabase Dashboard → projeto `idtvkslyyexwbqcgrozh` → **SQL Editor** → New query →
  colar o arquivo inteiro → **Run**.
- **Resultado esperado:** todas as linhas com `ok = true`. O que cada uma significa:
  - `cron barbersaas-notifications` / `barbersaas-maintenance`: os Crons estão ativos;
  - `vault: barbersaas_dispatch_secret`: existe o segredo que o Cron usa para chamar `/api/push/dispatch/` na Vercel;
  - `pg_net: respostas recentes`: `200` = envio OK; **`503 vapid_not_configured` = falta o item 1**;
  - `notification_outbox sem pendências antigas`: a fila está andando;
  - `realtime`, `storage`, `RLS`, `SECURITY DEFINER`, `anon executa só RPCs públicas`.
- **Como verificar:** se alguma linha vier `false`, a coluna `detalhe` mostra o motivo.

## 3. Configuração de sessão do Supabase Auth (evitar logout por tempo)

- **Motivo:** são configurações do Dashboard, e o app não consegue anulá-las. O frontend já
  renova o token, tolera falta de rede e erro 5xx sem deslogar, e só volta ao login quando o
  servidor recusa o refresh token (coberto por 6 testes E2E de sessão).
- **Onde:** Dashboard → **Authentication → Sessions**.
- **O que conferir:**
  - **Time-box user sessions** = `0` (desligado);
  - **Inactivity timeout** = `0` (desligado);
  - **Detect and revoke compromised refresh tokens** = ligado;
  - **Refresh token reuse interval** = `10` s.
  
  Em **Authentication → JWT Keys/Settings**, **JWT expiry** = `3600`.
- **Ainda em Authentication:**
  - **URL Configuration**: Site URL `https://saas-barbearia-swart.vercel.app` e Redirect URLs
    `https://saas-barbearia-swart.vercel.app/**`;
  - **Sign In / Providers → Email**: desligar **Allow new users to sign up** (as contas são
    criadas pelo DEV/proprietário, via Edge Function `admin-users`).
- **Como verificar:** fechar o PWA por 2 horas ou mais e reabrir. Deve continuar logado.

## 4. Security Advisor e Performance Advisor

- **Onde:** Dashboard → **Advisors** → Security Advisor / Performance Advisor → **Refresh**.
- **Avisos intencionais (podem ser ignorados):**
  - *Security Definer executable by anon*: só `get_public_shop`, `get_available_slots` e
    `create_public_booking`. São o site e o chatbot sem login e validam slug, plano, status,
    serviço, profissional, grade de horários, nome, WhatsApp e rate limit;
  - *Security Definer executable by authenticated*: RPCs do painel/DEV (cada uma valida o tenant
    com `private.can_access_shop`/`can_manage_shop` ou exige `platform_admins`);
  - *RLS enabled, no policy*: `notification_deliveries` (só service_role).
- **Resultado esperado:** nenhum item **ERROR** fora dessa lista. Se aparecer algum, copie o texto
  do aviso para a próxima sessão.

## 5. Homologação com barbearia de teste (exige o login DEV)

- **Motivo:** o assistente não tem a senha do DEV e não pode inventar senha. O fluxo inteiro está
  coberto por testes E2E locais com Supabase simulado, mas falta a execução real.
- **Passo a passo:**
  1. `/login/` com `visionariodev@gmail.com` → **Painel DEV**.
  2. **+ Nova barbearia**: nome `TESTE Homologação`, slug `teste-homologacao`, plano **Completo**,
     situação **Demo**. No responsável, use um e-mail **seu** de teste (ex.: alias
     `seuemail+teste@gmail.com`) e defina a senha você mesmo.
  3. Sair e entrar com a conta de teste → configurar dados, logo (Configurações), serviço,
     profissional, horários e um bloqueio.
  4. Em outro aparelho, abrir `https://saas-barbearia-swart.vercel.app/link/teste-homologacao` → agendar. O agendamento deve aparecer na Agenda **sem recarregar**
     (Realtime), e o push "Novo agendamento" deve chegar.
  5. Remarcar → o horário antigo volta a ficar livre no site. Concluir → o cliente mostra a visita
     e o gasto, e o Dashboard/Financeiro somam o valor.
  6. Repetir pelo chatbot: `/chat/teste-homologacao`.
  7. Gating: no DEV, trocar o plano para **Site** → o chatbot mostra "indisponível". Trocar para
     **Chatbot** → o site mostra "indisponível". Voltar para **Completo**.
  8. Isolamento: logado na barbearia de teste, a Barbearia Vision não deve aparecer em lugar nenhum.
- **Limpeza:** no DEV → barbearia `TESTE Homologação` → **Excluir** (digitar o nome). Isso apaga
  tudo dela e a conta de teste que ficar sem barbearia.

## 6. Limpar o agendamento de teste do teste de conflito

- **O que é:** em 2026-12-12 o teste de concorrência em produção gravou **1** agendamento na
  barbearia demo **Barbearia Vision**: cliente `TESTE HOMOLOGACAO A`, 28/12/2026 às 18:00
  (Corte), WhatsApp fictício `(11) 90000-0001`. A segunda tentativa foi recusada, como esperado.
- **Onde:** painel da Barbearia Vision → Agenda → 28/12 → cancelar.
  Ou no SQL Editor:
  ```sql
  update public.appointments set status = 'cancelled'
  where client_name like 'TESTE HOMOLOGACAO%' and status = 'confirmed';
  ```

## 7. Testes em aparelho físico (não simuláveis)

| Teste | Como |
|---|---|
| Android: instalar PWA | Chrome → menu → Instalar app |
| Android: ativar push | Configurações → Notificações → Ativar → Permitir |
| Android: push teste | Configurações → Enviar notificação de teste |
| Android: app fechado | Agendar pelo site em outro aparelho → chega "Novo agendamento" |
| Toque na notificação | Abre `/agendamentos/` já no agendamento |
| iPhone (iOS ≥ 16.4) | Safari → Compartilhar → Adicionar à Tela de Início → abrir **pelo ícone** → logar → ativar notificações **dentro do app** |
| iPhone no Safari comum | Configurações mostra o aviso "instale na Tela de Início" (push não funciona fora do app instalado) |
| Dois aparelhos | Ativar push nos dois → o teste chega nos dois |
| Lembrete | Agendamento para daqui a ~35 min (lembrete padrão de 30 min) |
| Sessão | Fechar o app por 2+ horas, reabrir → continua logado |

**Push no iPhone só pode ser considerado funcionando depois desse teste real.**
