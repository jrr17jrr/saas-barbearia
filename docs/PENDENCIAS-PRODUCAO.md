# Pendências de produção — BarberSaaS

Atualizado em **2026-12-12**. Aqui ficam só as ações que o assistente **não conseguiu executar**:
nesta sessão não havia token do Supabase CLI (`AccessTokenRequiredError`) nem extensão do Chrome
conectada. Por isso não houve acesso ao Dashboard, ao SQL Editor, aos Secrets nem ao login DEV.

## Estado confirmado em 2026-12-12 (somente leitura, pela API pública)

| Item | Resultado |
|---|---|
| `npm run smoke` | 21/22. A única falha é o item 1 abaixo |
| Migrations 07, 08 e 09 | Aplicadas: RPCs existem, recusam anon e o site/chatbot funciona sem erro de enum |
| Edge Functions `admin-users`, `push`, `push-dispatch` | Publicadas: sem login/segredo → 401 |
| Vercel | Publicado o commit `4f6d817` (= `main` antes desta sessão) |
| Disponibilidade (`get_available_slots`) | Datas passadas sem horários; horários ocupados somem, considerando a duração |
| **Conflito real** | 2 reservas simultâneas (site + chatbot) no mesmo horário: 1 gravada, 1 `SLOT_UNAVAILABLE` |
| Validações públicas | Horário passado → recusado; nome com `<script>` → `INVALID_NAME` |
| RLS anon | anon não lê nenhuma tabela privada nem colunas privadas de `barbershops` |

Conferir a qualquer momento: `npm run smoke` (somente leitura).

---

## 1. Republicar a Edge Function `push` e confirmar as chaves VAPID

- **Motivo:** nesta versão, `GET /functions/v1/push` devolve a chave pública VAPID sem exigir login
  (ela não é segredo). Isso permite ao smoke confirmar se `VAPID_PUBLIC_KEY` e
  `VAPID_PRIVATE_KEY` estão configurados. A versão publicada ainda exige login, então o
  assistente não consegue saber se os secrets existem.
- **O que já está pronto:** o código da função na `main`, o fluxo inteiro outbox → pg_cron/pg_net →
  `push-dispatch` → Web Push, deduplicação, retry/backoff e a limpeza de inscrições inválidas,
  tudo coberto pelos testes de banco.
- **O que falta:** fazer o deploy e, se os secrets não existirem, criá-los.
- **Onde:** PowerShell, na pasta do projeto.
- **Comandos:**
  ```powershell
  npx supabase login
  npx supabase functions deploy push --project-ref idtvkslyyexwbqcgrozh --no-verify-jwt
  npx supabase secrets list --project-ref idtvkslyyexwbqcgrozh
  ```
  Se `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT` **não** aparecerem na lista:
  ```powershell
  npx web-push generate-vapid-keys
  npx supabase secrets set --project-ref idtvkslyyexwbqcgrozh VAPID_PUBLIC_KEY="<Public Key>" VAPID_PRIVATE_KEY="<Private Key>" VAPID_SUBJECT="mailto:visionariodev@gmail.com"
  ```
  Nunca salve a chave privada em arquivo, no GitHub ou no frontend. Ela vai só para os Secrets.
  Não troque chaves que já existem: isso invalida todas as inscrições push atuais (o app recria
  a inscrição sozinho, mas cada aparelho precisa abrir o app de novo).
- **Resultado esperado:** `Deployed Functions on project idtvkslyyexwbqcgrozh: push`.
- **Como verificar:** `npm run smoke` → `22/22`, com a linha
  "Push: secrets VAPID configurados (GET /push devolve a chave pública)" em `OK`.

## 2. Rodar a verificação do banco (Cron, Vault, Realtime, Storage, RLS)

- **Motivo:** cron, Vault, `pg_net`, Realtime e Storage não são visíveis pela API pública.
- **O que já está pronto:** `supabase/manual/01_verificacao_producao.sql` (somente leitura, não altera nada).
- **Onde:** Supabase Dashboard → projeto `idtvkslyyexwbqcgrozh` → **SQL Editor** → New query →
  colar o arquivo inteiro → **Run**.
- **Resultado esperado:** todas as linhas com `ok = true`. O que cada uma significa:
  - `cron barbersaas-notifications` / `barbersaas-maintenance`: os Crons estão ativos;
  - `vault: barbersaas_dispatch_secret`: existe o segredo que o Cron usa para chamar `push-dispatch`;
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
