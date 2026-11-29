# Publicando o NovoSeminovo

Opção escolhida: **um VPS só**, rodando tudo (site, API, banco) junto via Docker Compose, com HTTPS automático. O domínio continua registrado na UOL — só o DNS aponta pro IP desse servidor.

> **Importante:** os arquivos de Docker (`Dockerfile`, `docker-compose.yml`, `Caddyfile`) foram escritos com cuidado, seguindo os comandos de build que já foram testados à exaustão nesta sessão em dev — mas o build em container em si **ainda não foi testado**, porque este ambiente de desenvolvimento não tem Docker disponível. A primeira subida no servidor é o teste de verdade; se algum passo falhar, me mande o erro (`docker compose logs`) que eu ajusto.

## 1. Contratar o VPS

Especificação mínima: Ubuntu 22.04 (ou mais novo), **2 vCPU, 2GB RAM, 40GB SSD**. Com menos que isso, Postgres + API + site rodando juntos ficam apertados.

- **UOL Cloud Server**: já é a mesma conta/painel que você usa — veja os planos disponíveis no seu painel UOL.
- **DigitalOcean** ou **Hetzner**: alternativas populares, bem documentadas, se a UOL não tiver um plano que caiba no orçamento.

Ao criar, escolha **Ubuntu 22.04 LTS**, anote o **IP público** e garanta acesso **root via SSH** (a maioria dos provedores manda a senha/chave por e-mail ou deixa baixar uma chave `.pem`).

## 2. Apontar o domínio pro servidor

No painel de DNS do domínio na UOL, crie dois registros **A**, ambos apontando pro IP do VPS:

| Tipo | Nome | Valor |
|---|---|---|
| A | `@` (ou o domínio raiz) | IP do VPS |
| A | `api` | IP do VPS |

Propagação pode levar de alguns minutos a algumas horas. Dá pra seguir com os próximos passos enquanto isso propaga — só o certificado HTTPS (passo 5) depende do DNS já estar resolvendo.

## 3. Preparar o servidor

Conecte via SSH (`ssh root@IP_DO_SERVIDOR`) e instale o Docker:

```bash
curl -fsSL https://get.docker.com | sh
```

## 4. Clonar o projeto e configurar

```bash
git clone https://github.com/diegolouis201/NovoSeminovo.git
cd NovoSeminovo
git checkout claude/vehicle-marketplace-platform-lmif9s   # ou a branch/main depois de mergeado

cp .env.docker.example .env
nano .env   # preencha DOMAIN e gere POSTGRES_PASSWORD / JWT_SECRET / AUTH_SECRET
```

Pra gerar cada segredo: `openssl rand -hex 32`. Use `-hex` (não `-base64`) especificamente pro `POSTGRES_PASSWORD` — ele entra numa URL de conexão (`postgresql://usuario:SENHA@postgres:5432/...`) e o base64 às vezes sorteia `/`, `+` ou `=`, que quebram essa URL (o Prisma recusa com "invalid port number" ou erro parecido). Hex só usa `0-9a-f`, sempre seguro.

## 5. Subir tudo

```bash
docker compose up --build -d
```

A primeira vez demora alguns minutos (building das duas imagens). Acompanhe com:

```bash
docker compose logs -f
```

O Caddy só emite o certificado HTTPS com sucesso se o DNS do passo 2 já estiver resolvendo pro IP do servidor — se der erro de certificado, confirme a propagação (`ping seudominio.com.br` deve devolver o IP do VPS) e rode `docker compose restart caddy`.

## 6. Primeira configuração do banco

Com os containers no ar:

```bash
docker compose exec api pnpm --filter @novoseminovo/db push
docker compose exec api pnpm --filter @novoseminovo/db seed   # opcional — cria as contas de teste do README (senha "senha1234")
```

## 7. Verificar

Acesse `https://seudominio.com.br` — deve carregar o site; `https://api.seudominio.com.br/listings` deve devolver uma lista (vazia ou com os anúncios do seed) em JSON.

## Chaves secretas (arquivos `secrets/`, só no servidor)

O site usa três mensagens secretas: `jwt_secret` (assina o "crachá" de login da
API), `auth_secret` (criptografa o cookie de sessão do site) e `data_key`
(criptografa CPF, telefones e chave Pix guardados no banco). Há ainda a
`marketing_feed_key`, que libera a consulta de empresas cadastradas pelo CRM
de marketing (docs/crm-conversoes.md), a `finance_feed_key`, do CRM financeiro
(docs/crm-financeiro.md), e a `crm_feed_key`, do CRM geral (docs/crm-geral.md). Elas ficam em
arquivos na pasta `~/NovoSeminovo/secrets/`, que **nunca vai para o GitHub**
(está no `.gitignore`). O docker monta essa pasta só para leitura em
`/run/secrets` e a API e o site leem o arquivo sempre que precisam (releitura a
cada minuto). Em produção a variável `JWT_SECRET`/`AUTH_SECRET` do `.env` é
ignorada: sem o arquivo, o sistema não sobe.

- **Criar (uma vez, antes do deploy)**: `sh scripts/criar-segredos.sh`. Gera
  64 caracteres aleatórios por arquivo (`openssl rand -base64 48`), com
  permissão `600` (só o dono lê). Rodar de novo não troca as chaves existentes.
- **Gerar à mão** (mesmo resultado):
  `mkdir -p secrets && chmod 700 secrets && openssl rand -base64 48 | tr -d '\n' > secrets/jwt_secret && chmod 600 secrets/jwt_secret`
  (idem para `auth_secret`). Mínimo de 32 caracteres; nunca inventar "de cabeça".
- **Trocar as chaves** (ex.: suspeita de vazamento): `sh scripts/criar-segredos.sh --trocar`
  e `docker compose restart api web`. Todo mundo precisa entrar de novo.
  O `--trocar` **não** mexe na `data_key`.
- **`data_key` é a única que não pode ser perdida nem trocada**: com outra
  chave, os CPFs e telefones já gravados viram texto ilegível para sempre.
  Guarde uma cópia fora do servidor (gerenciador de senhas, ex.: Bitwarden),
  nunca junto com o backup do banco: `cat secrets/data_key; echo` mostra para
  copiar. Para restaurar o site em outro servidor: banco do backup + esta
  chave em `secrets/data_key`.
- Arquivo com permissão aberta para outros usuários é recusado (mensagem
  pede `chmod 600`).
- Nunca colar o conteúdo dos arquivos em chat, e-mail ou print. O backup do
  servidor não leva a pasta: se o VPS for perdido, `jwt_secret` e `auth_secret`
  podem ser geradas de novo (só obriga todos a entrar de novo); a `data_key`
  vem da sua cópia.

## Creditas (financiamento de veículo, Autofin C2C)

As duas chaves que a Creditas envia (consumer key e consumer secret) ficam em
arquivos na mesma pasta `secrets/` (nunca no `.env`, nunca no GitHub). A API lê
`/run/secrets/creditas_consumer_key` e `/run/secrets/creditas_consumer_secret`
(o docker já monta `secrets/` ali). Sem os dois arquivos, a integração fica
desligada: o pedido vira card no quadro com o motivo, sem quebrar nada. O
endereço padrão é o de **homologação** (`CREDITAS_AUTH_URL` e
`CREDITAS_API_URL` no `.env` trocam para produção quando a Creditas liberar).

- **Salvar as chaves** (dentro de `~/NovoSeminovo`; o que você cola não aparece na tela):
  ```sh
  cd ~/NovoSeminovo && umask 077 && mkdir -p secrets && chmod 700 secrets
  read -rsp "Cole a consumer key e aperte Enter: " K; echo; printf '%s' "$K" > secrets/creditas_consumer_key; unset K
  read -rsp "Cole o consumer secret e aperte Enter: " S; echo; printf '%s' "$S" > secrets/creditas_consumer_secret; unset S
  chmod 600 secrets/creditas_consumer_key secrets/creditas_consumer_secret && ls -l secrets/creditas_*
  ```
- **Testar o login na Creditas** (mostra só `token ok (expira em 7200s)`, nunca a chave):
  `docker run --rm -v ~/NovoSeminovo/scripts:/s -v ~/NovoSeminovo/secrets:/secrets:ro -w /s node:20-alpine node creditas-teste.mjs /s/creditas-lead-teste.json`
- **Enviar um lead de teste**: copie o modelo (`cp scripts/creditas-lead-teste.exemplo.json scripts/creditas-lead-teste.json`),
  troque nome/CPF/nascimento/celular/e-mail pelos seus (`nano scripts/creditas-lead-teste.json`;
  esse arquivo nunca vai para o GitHub) e rode o comando acima com `--enviar` no final.
  Mostra o código HTTP e o id do lead (ou o erro da Creditas).
- **Formulário no site**: por padrão só administrador logado vê (teste), até a
  redação do termo BACEN ser confirmada (advogado + Creditas). Para ligar para
  todos: `NEXT_PUBLIC_CREDITAS_FORM=1` no `.env` (`0` desliga até para admin) e
  `docker compose build web && docker compose up -d web`.

## Meta Pixel e API de Conversões

Conta para a Meta os leads e cadastros que vieram dos anúncios (eventos `Lead`
e `CompleteRegistration`), pelo navegador (pixel) e pelo servidor (API de
Conversões), com o mesmo id — a Meta junta e conta uma vez. Só de quem clicou
em "Aceitar" no aviso de cookies. **Fica desligado** até os dois passos abaixo;
sem eles o site funciona igual.

1. **ID do pixel** (Gerenciador de Eventos da Meta → Conectar dados → Web; é o
   número do conjunto de dados, só algarismos). No servidor, troque
   `123456789012345` pelo seu ID e cole:
   ```sh
   cd ~/NovoSeminovo && sed -i '/^NEXT_PUBLIC_META_PIXEL_ID=/d' .env && echo 'NEXT_PUBLIC_META_PIXEL_ID=123456789012345' >> .env && grep META_PIXEL .env
   ```
   Se tiver letra, espaço ou outro sinal, o site considera inválido e deixa
   desligado.
2. **Token da API de Conversões** (Gerenciador de Eventos → o conjunto de
   dados → Configurações → API de Conversões → "Gerar token de acesso").
   Nunca no `.env`, no GitHub nem em chat — só no arquivo:
   ```sh
   cd ~/NovoSeminovo && umask 077 && mkdir -p secrets && chmod 700 secrets && nano secrets/meta_capi_token
   ```
   No nano: cole o token (botão direito ou Ctrl+Shift+V), salve com **Ctrl+O**,
   **Enter** e saia com **Ctrl+X**. Depois tire espaços/quebras de linha que
   vierem juntos na colagem, proteja o arquivo e confira o tamanho (mostra só
   o número de caracteres e as 3 primeiras letras, nunca o token):
   ```sh
   cd ~/NovoSeminovo && tr -d ' \t\r\n' < secrets/meta_capi_token > secrets/meta_capi_token.novo && mv secrets/meta_capi_token.novo secrets/meta_capi_token && chmod 600 secrets/meta_capi_token && wc -c < secrets/meta_capi_token && head -c 3 secrets/meta_capi_token; echo
   ```
   O certo: um número grande (em geral mais de 150) e `EAA`. Número pequeno ou
   outras letras = colou errado; rode o `nano` de novo.
3. **Publicar** (o ID fica gravado no site no build; a API lê o token sozinha):
   ```sh
   cd ~/NovoSeminovo && nohup sh -c 'docker compose build web && docker compose up -d && echo PRONTO-OK' > ~/deploy.log 2>&1 &
   ```
   Conferir com `tail -3 ~/deploy.log` (precisa terminar em `PRONTO-OK`).
4. **Verificar no Gerenciador de Eventos** → o conjunto de dados → **Testar
   eventos**: copie o código de teste (ex.: `TEST12345`) e, trocando pelo seu:
   ```sh
   cd ~/NovoSeminovo && sed -i '/^META_TEST_EVENT_CODE=/d' .env && echo 'META_TEST_EVENT_CODE=TEST12345' >> .env && docker compose up -d api
   ```
   Na mesma tela, abra o site pelo campo "Testar eventos do navegador" (ou numa
   aba anônima), clique em **Aceitar** no aviso de cookies e envie o formulário
   de `https://novoseminovo.com.br/para-lojas/comecar` com dados de teste.
   Devem aparecer `PageView` (Navegador) e `Lead` duas vezes — Navegador e
   Servidor — marcado como desduplicado. Erro do lado do servidor aparece no
   log sem o token: `docker compose logs api --since 15m | grep -i "Conversões"`
   (vazio = sem erro). Terminou o teste: apague o código e reinicie a API
   (senão os eventos reais ficam só na aba de teste):
   ```sh
   cd ~/NovoSeminovo && sed -i '/^META_TEST_EVENT_CODE=/d' .env && docker compose up -d api
   ```
- **Trocar o token**: rode de novo o passo 2; a API passa a usar o novo no próximo evento.
- **Desligar**: apague a linha `NEXT_PUBLIC_META_PIXEL_ID` do `.env` (ou o
  arquivo `secrets/meta_capi_token`, que desliga só o servidor) e rode o passo 3.

## Lead Ads da Meta (formulários do Instagram e Facebook)

Quem preenche um formulário de anúncio (Lead Ads) da página do NovoSeminovo
cai no CRM em segundos: loja/imobiliária/corretor vira card "Lead de
campanha" no funil do Hub (com tarefa para o Comercial); comprador aparece em
Marketing → Leads de compradores como "Formulário Meta". **Fica desligado**
até os passos abaixo (sem eles, o endereço do webhook responde "não
encontrado" e nada é lido da Meta).

São três segredos, cada um num arquivo (nunca no `.env`, no GitHub ou em chat):

| Arquivo | O que é | Onde pegar |
|---|---|---|
| `secrets/meta_app_secret` | Chave secreta do app | developers.facebook.com → seu app → Configurações do app → Básico → "Chave secreta do app" → Mostrar |
| `secrets/meta_webhook_verify_token` | Senha do webhook (você cria) | gerada no servidor (passo 2) |
| `secrets/meta_page_token` | Token da página com permissão `leads_retrieval` (de preferência de um usuário do sistema, que não expira) | business.facebook.com → Configurações do negócio → Usuários do sistema → Gerar token (app acima; permissões `leads_retrieval`, `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata`, `ads_read`) |

1. **Chave secreta do app** (a 1ª linha cria a pasta protegida):
   ```sh
   cd ~/NovoSeminovo && umask 077 && mkdir -p secrets && chmod 700 secrets && nano secrets/meta_app_secret
   ```
   No nano: cole a chave (botão direito ou Ctrl+Shift+V), salve com **Ctrl+O**,
   **Enter** e saia com **Ctrl+X**. Depois limpe espaços/quebras de linha,
   proteja e confira (mostra só o número de caracteres, nunca a chave):
   ```sh
   cd ~/NovoSeminovo && tr -d ' \t\r\n' < secrets/meta_app_secret > secrets/meta_app_secret.novo && mv secrets/meta_app_secret.novo secrets/meta_app_secret && chmod 600 secrets/meta_app_secret && wc -c < secrets/meta_app_secret
   ```
   O certo: `32`.
2. **Senha do webhook**: gere no próprio servidor e veja **uma vez** para colar
   na Meta no passo 5 (é a única vez que ela aparece na tela):
   ```sh
   cd ~/NovoSeminovo && umask 077 && openssl rand -hex 24 > secrets/meta_webhook_verify_token && chmod 600 secrets/meta_webhook_verify_token && cat secrets/meta_webhook_verify_token
   ```
   Copie as 48 letras/números que aparecerem e limpe a tela com `clear`.
3. **Token da página**:
   ```sh
   cd ~/NovoSeminovo && umask 077 && nano secrets/meta_page_token
   ```
   Cole, salve (**Ctrl+O**, **Enter**, **Ctrl+X**) e limpe/confira:
   ```sh
   cd ~/NovoSeminovo && tr -d ' \t\r\n' < secrets/meta_page_token > secrets/meta_page_token.novo && mv secrets/meta_page_token.novo secrets/meta_page_token && chmod 600 secrets/meta_page_token && wc -c < secrets/meta_page_token && head -c 3 secrets/meta_page_token; echo
   ```
   O certo: um número grande (em geral mais de 150) e `EAA`.
4. **Id da página e publicar** (o id não é segredo; a API precisa ser
   reconstruída porque o código é novo, e o banco ganha a tabela
   `meta_leadgens` e colunas novas em `marketing_contacts`):
   ```sh
   cd ~/NovoSeminovo && sed -i '/^META_PAGE_ID=/d' .env && echo 'META_PAGE_ID=828845163855705' >> .env && grep META_PAGE_ID .env
   ```
   Depois rode o comando de deploy de sempre (o do HANDOFF.md, "Deploy —
   comandos corrigidos", que já faz o `prisma db push`) e confira com
   `tail -3 ~/deploy.log` (precisa terminar em `PRONTO-OK`).
5. **Cadastrar o webhook na Meta**: developers.facebook.com → seu app →
   Webhooks (ou "Casos de uso" → Webhooks) → escolha **Page** (Página) →
   "Assinar este objeto":
   - URL de retorno: `https://api.novoseminovo.com.br/webhooks/meta/leadgen`
   - Token de verificação: a senha do passo 2
   - Clique em **Verificar e salvar** e depois em **Assinar** no campo `leadgen`.

   Em seguida ligue o app à página (uma vez), pelo Explorador da Graph API
   (developers.facebook.com/tools/explorer): escolha o app, em "Usuário ou
   página" escolha a página do NovoSeminovo, troque o método para **POST**,
   escreva `828845163855705/subscribed_apps?subscribed_fields=leadgen` e
   clique em **Enviar**; a resposta certa é `"success": true`.
   Se a página tiver "Acesso a leads" restrito (Configurações da página →
   Configurações avançadas de mensagens/Leads → Acesso a leads), dê acesso ao
   app e ao usuário do sistema.
6. **Testar** com a ferramenta da Meta:
   developers.facebook.com/tools/lead-ads-testing → escolha a página e o
   formulário → **Criar lead** (ou "Excluir lead" antes, se já houver um de
   teste). Em segundos ele aparece no Hub (funil, se o nome do formulário ou da
   campanha tiver "lojas", "imobiliarias", "corretores", "parceiros" ou "b2b";
   senão em Marketing → Leads de compradores). Conferir no servidor (sem token
   nem dado pessoal no log):
   ```sh
   cd ~/NovoSeminovo && docker compose logs api --since 15m | grep -i "Lead Ads"
   ```
   Vazio = tudo certo. "HTTP 400 (OAuthException 190)" = token da página
   errado ou vencido (refaça o passo 3); "sem e-mail e sem telefone" = o
   formulário não pediu nenhum dos dois.
- **Rede de segurança**: de 30 em 30 minutos a API lista os formulários da
  página e busca os leads das últimas 24h que o webhook não entregou. Para
  desligar só ela: `META_LEADS_SYNC_DISABLED=1` no `.env` e `docker compose up -d api`.
- **Trocar um segredo**: refaça o passo correspondente; a API lê o arquivo de
  novo a cada lead (trocou a senha do webhook, troque também na Meta).
- **Desligar tudo**: `rm ~/NovoSeminovo/secrets/meta_app_secret` (o webhook
  volta a responder "não encontrado").

## Seguidores da Jornada (Hub → Jornada → Redes sociais)

O painel mostra os seguidores de cada rede. De onde vem cada número:

| Rede | Como chega | O que configurar |
|---|---|---|
| Facebook | sozinho, pela Meta (a cada 6 horas) | nada além do Lead Ads (seção acima) |
| Instagram | sozinho, pela Meta; se a Meta recusar, pelo Windsor | token com as permissões abaixo |
| YouTube | sozinho, pela API do YouTube | chave + canal (passos abaixo) |
| TikTok e LinkedIn | **digitado por você** no próprio painel | nada: atualize toda semana |

Em qualquer rede você pode digitar o número (campo "nº hoje" + **Salvar**, só
aparece para o dono). Quando a leitura automática funciona, ela passa por
cima do número digitado; ao lado do número aparece "automático" ou
"digitado em dd/mm".

**YouTube (uma vez):**

1. Entre em https://console.cloud.google.com com a conta Google do canal.
   No topo, escolha (ou crie) um projeto, ex.: "NovoSeminovo".
2. Menu ☰ → **APIs e serviços** → **Biblioteca** → procure
   **YouTube Data API v3** → **Ativar**.
3. Menu ☰ → **APIs e serviços** → **Credenciais** → **+ Criar credenciais** →
   **Chave de API**. Copie a chave que aparecer (começa com `AIza`).
4. Na mesma tela, clique na chave criada → **Restrições de API** →
   **Restringir chave** → marque só **YouTube Data API v3** → **Salvar**.
5. No servidor, guarde a chave num arquivo (nunca no `.env` nem em chat):
   ```sh
   cd ~/NovoSeminovo && umask 077 && mkdir -p secrets && chmod 700 secrets && nano secrets/youtube_api_key
   ```
   Cole, salve (**Ctrl+O**, **Enter**, **Ctrl+X**) e limpe/confira:
   ```sh
   cd ~/NovoSeminovo && tr -d ' \t\r\n' < secrets/youtube_api_key > secrets/youtube_api_key.novo && mv secrets/youtube_api_key.novo secrets/youtube_api_key && chmod 600 secrets/youtube_api_key && wc -c < secrets/youtube_api_key && head -c 4 secrets/youtube_api_key; echo
   ```
   O certo: `39` e `AIza`.
6. Diga qual é o canal no `.env` (o @ do endereço youtube.com/@... do canal):
   ```sh
   cd ~/NovoSeminovo && grep -q '^YOUTUBE_CHANNEL=' .env && sed -i 's/^YOUTUBE_CHANNEL=.*/YOUTUBE_CHANNEL=@novoseminovooficial/' .env || echo 'YOUTUBE_CHANNEL=@novoseminovooficial' >> .env
   docker compose up -d api
   ```
   Também vale o id do canal (`UC...`). Em até 6 horas (ou ao abrir a
   Jornada, se passou 1 hora da última leitura) o número aparece. O YouTube
   arredonda o total (ex.: 1.230 em vez de 1.234); se o canal esconde o
   número de inscritos, a API não informa e fica "—" (digite à mão).

**Instagram:** a leitura direta pela Meta usa o mesmo token da página do Lead
Ads (`secrets/meta_page_token`). Se o painel mostrar o aviso laranja "A Meta
recusou a leitura do Instagram", gere de novo o token do usuário do sistema
(business.facebook.com → Configurações do negócio → Usuários do sistema →
Gerar token) marcando também **`instagram_basic`**,
**`instagram_manage_insights`** e **`pages_read_engagement`** (além das que
já estavam), e troque o arquivo com os comandos do passo 3 do Lead Ads. A
conta do Instagram precisa ser profissional e estar ligada à página do
Facebook. Enquanto isso o painel tenta o Windsor e, sem ele, mostra o
último número guardado (ou o que você digitar).

## Search Console no Hub (Hub → Marketing → SEO)

A tela **SEO** do Hub mostra cliques, impressões, CTR e posição média das
buscas do Google (7, 28 ou 90 dias, contra o período anterior), as buscas
"quase na página 1", as principais buscas e páginas e os guias. Os números
vêm do Google Search Console por uma **conta de serviço** do Google (um
"robô" só de leitura). Enquanto não estiver configurado, a tela explica o que
falta (não dá erro).

**1. Google Cloud (uma vez):**

1. Entre em https://console.cloud.google.com e escolha o projeto
   "NovoSeminovo" (o mesmo da chave do YouTube serve).
2. Menu ☰ → **APIs e serviços** → **Biblioteca** → procure
   **Google Search Console API** → **Ativar**.
3. Menu ☰ → **IAM e administrador** → **Contas de serviço** →
   **+ Criar conta de serviço** → nome `hub-seo` → **Concluir** (não precisa
   dar papel nenhum no projeto).
4. Clique na conta criada → aba **Chaves** → **Adicionar chave** →
   **Criar nova chave** → **JSON** → **Criar**. O navegador baixa um arquivo
   `.json`. Guarde-o: ele é a senha do robô (não mande por chat nem e-mail).
5. Copie o e-mail da conta (algo como
   `hub-seo@novoseminovo-123456.iam.gserviceaccount.com`).

**2. Search Console (uma vez):** em https://search.google.com/search-console
escolha a propriedade **novoseminovo.com.br** → **Configurações** →
**Usuários e permissões** → **Adicionar usuário** → cole o e-mail do passo 5
→ permissão **Restrita** → **Adicionar**.

**3. Enviar o arquivo para o servidor.** No Windows, abra o **PowerShell**
e rode (troque o caminho pelo do arquivo baixado; ele pede a senha do
servidor):

```powershell
scp "C:\caminho\arquivo.json" root@177.153.68.113:~/NovoSeminovo/secrets/gsc_service_account
```

**4. No servidor**, proteja e confira o arquivo:

```sh
chmod 600 ~/NovoSeminovo/secrets/gsc_service_account && grep -c '"type": "service_account"' ~/NovoSeminovo/secrets/gsc_service_account
```

O certo é aparecer `1`. Depois diga qual é a propriedade no `.env` e
reinicie a API:

```sh
cd ~/NovoSeminovo && grep -q '^GSC_SITE=' .env && sed -i 's/^GSC_SITE=.*/GSC_SITE=sc-domain:novoseminovo.com.br/' .env || echo 'GSC_SITE=sc-domain:novoseminovo.com.br' >> .env
docker compose up -d api
```

Abra o Hub → Marketing → **SEO**. Os números ficam guardados por 6 horas;
o botão **Atualizar** (só o dono) busca de novo, no máximo uma vez a cada 5
minutos. O Google leva 2 a 3 dias para fechar os números, por isso o período
termina 3 dias antes de hoje.

Se aparecer "HTTP 403": falta o passo 2 (usuário Restrito na propriedade) ou
a API do passo 1.2 não foi ativada. "invalid_grant": o arquivo não é o da
chave atual (crie outra chave e repita o passo 3). Para trocar a chave, basta
repetir os passos 3 e 4.

## Prospecção pelo CRM (Hub → Importar empresas e Sequências de prospecção)

As empresas achadas no **Mailerfind** (busca do Google Maps) entram no CRM do
Hub e os e-mails de prospecção saem **do Hub**, pelo e-mail
`contato@novoseminovo.com.br` (Locaweb). Nada é enviado até você aprovar a
sequência no Hub.

**1. Exportar do Mailerfind e importar no Hub (pode fazer já, não precisa do servidor)**

1. No Mailerfind, abra **Prospects** (ou a análise do Google Maps que você rodou).
2. Clique em **Export CSV** e salve o arquivo no computador (até 5 MB / 5.000 empresas por arquivo; se for maior, exporte em partes).
3. No Hub: menu **Vendas → Importar empresas** (ou o botão "Importar empresas (Mailerfind)" na tela Empresas).
4. Escolha o arquivo, confira a **etiqueta** (padrão "Prospecção BH - lojas de carros") e o tipo (Loja de veículos / Imobiliária / Outro).
5. Clique **Analisar arquivo**. Aparecem as colunas reconhecidas, a prévia das 20 primeiras linhas e quantas são novas, já no CRM, já parceiras, repetidas e inválidas. **Nada foi gravado ainda.**
6. Clique **Confirmar importação**. No fim dá para **baixar as recusadas com o motivo** (CSV).
   Mandar o mesmo arquivo de novo não duplica nada.

**2. Senha do e-mail no servidor (uma vez; nunca cole a senha em chat)**

Confira no painel da Locaweb (**E-mail → Configurações de e-mail / Dados para configurar**) o servidor de saída (SMTP). O mais provável é `email-ssl.com.br`, porta `465` (SSL). Se o painel mostrar outro, use o do painel no passo 3.

```sh
cd ~/NovoSeminovo && umask 077 && mkdir -p secrets && chmod 700 secrets && nano secrets/prospeccao_smtp_password
```
Cole **só a senha** do `contato@novoseminovo.com.br`, salve (**Ctrl+O**, **Enter**, **Ctrl+X**) e limpe/confira:
```sh
cd ~/NovoSeminovo && tr -d '\r\n' < secrets/prospeccao_smtp_password > secrets/prospeccao_smtp_password.novo && mv secrets/prospeccao_smtp_password.novo secrets/prospeccao_smtp_password && chmod 600 secrets/prospeccao_smtp_password && wc -c < secrets/prospeccao_smtp_password
```
O número que aparece é a quantidade de letras da senha (a senha em si não aparece).

**3. Servidor de e-mail no `.env`**

```sh
cd ~/NovoSeminovo && for kv in PROSPECCAO_SMTP_HOST=email-ssl.com.br PROSPECCAO_SMTP_PORT=465 PROSPECCAO_SMTP_USER=contato@novoseminovo.com.br; do k=${kv%%=*}; grep -q "^$k=" .env && sed -i "s|^$k=.*|$kv|" .env || echo "$kv" >> .env; done; grep '^PROSPECCAO_' .env
docker compose up -d api
```
(Sem `PROSPECCAO_FROM_NAME` no `.env`, cada e-mail sai com o nome do vendedor da sequência, ex. "Nina | NovoSeminovo". Para fixar um nome: `PROSPECCAO_FROM_NAME=...` no `.env`. Para desligar todos os envios no servidor: `PROSPECCAO_DISABLED=1`.)

**4. No Hub**

1. Menu **Vendas → Sequências de prospecção**. O quadro "Envio" deve mostrar o remetente `Diego | NovoSeminovo <contato@novoseminovo.com.br>`; se mostrar "SMTP não configurado", confira os passos 2 e 3.
2. Abra **Lojas BH** (rascunho com os 3 e-mails). Leia a prévia; se quiser, ajuste os textos e salve.
3. Em **Inscrever empresas**, escolha a etiqueta da importação e clique **Inscrever empresas** (entram só as com e-mail, em "A abordar", que não pediram para sair e não são parceiras).
4. Marque a confirmação e clique **Aprovar e ativar**. Os e-mails saem de segunda a sexta, das 9h às 17h, até o limite do dia (comece com 25; máximo 50), com 2 a 6 minutos entre um e outro.
5. Quando uma empresa responder, abra a ficha dela e clique **Marcar que respondeu**: a sequência para na hora. Quem clicar em "sair" no e-mail (ou responder SAIR, aí marque você mesmo) nunca mais recebe e-mail de sequência nem volta numa importação.
6. Botão de emergência: **Ajustes do envio → Pausar todos os envios agora**.

Recomendado antes de ativar: confira na Locaweb se o domínio tem SPF e DKIM ativos para o e-mail (senão os e-mails tendem a cair no spam).

## Vendedores IA (Hub → Vendedores IA e Respostas para aprovar)

As assistentes comerciais (Nina ativa; Lara, Dani, Caio e João esperando
caixa própria) usam o mesmo `contato@` da prospecção. Elas **leem** as
respostas da caixa (IMAP), escrevem rascunhos e **você aprova** no Hub nos
primeiros 14 dias. Nada novo precisa de senha: a leitura usa a mesma senha
do SMTP (`secrets/prospeccao_smtp_password`).

**1. Atualizar o servidor (muda o banco: tem `prisma db push`)**

```sh
cd ~/NovoSeminovo && git pull origin claude/vehicle-marketplace-platform-lmif9s && nohup sh -c 'docker compose build api && docker compose build web && docker compose build hub && docker compose up -d && sleep 15 && docker compose exec -T -w /app/packages/db api ./node_modules/.bin/prisma db push --accept-data-loss --skip-generate && docker compose restart api && docker image prune -f && docker builder prune -f --filter until=48h && echo PRONTO-OK' > ~/deploy.log 2>&1 &
```
Conferir com `tail -3 ~/deploy.log` (tem que terminar em `PRONTO-OK`).

**2. Leitura da caixa (IMAP), só se o servidor de entrada for diferente**

Por padrão a API lê em `PROSPECCAO_SMTP_HOST` na porta 993 (SSL). Na
Locaweb costuma ser o mesmo servidor. Se o painel da Locaweb mostrar outro
servidor de entrada (IMAP), cole (trocando o endereço):
```sh
cd ~/NovoSeminovo && for kv in PROSPECCAO_IMAP_HOST=email-ssl.com.br PROSPECCAO_IMAP_PORT=993; do k=${kv%%=*}; grep -q "^$k=" .env && sed -i "s|^$k=.*|$kv|" .env || echo "$kv" >> .env; done; grep '^PROSPECCAO_IMAP' .env && docker compose up -d api
```
Opcional: se o Mailerfind/Smartlead mostrar uma etiqueta de aquecimento
(warm-up) nos e-mails, ponha em `PROSPECCAO_WARMUP_TAGS=etiqueta1,etiqueta2`
no `.env` (os cabeçalhos de aquecimento já são reconhecidos sozinhos).

**3. Chave da entrada automática de empresas (para o agendamento que vai chamar `POST /hub/prospects/ingest`)**

```sh
cd ~/NovoSeminovo && umask 077 && mkdir -p secrets && openssl rand -hex 32 | tr -d '\n' > secrets/prospeccao_ingest_key && chmod 600 secrets/prospeccao_ingest_key && wc -c < secrets/prospeccao_ingest_key && docker compose restart api
```
Tem que aparecer `64`. A chave vai no cabeçalho `x-api-key` de quem chamar;
para vê-la (só quando for configurar o agendamento): `cat secrets/prospeccao_ingest_key`.
Sem o arquivo, a entrada responde "desligada" e nada entra.

**4. No Hub (uma vez)**

1. **Vendas → Sequências de prospecção → "Nina: primeira abordagem"**: leia os 3 e-mails (assinados pela Nina, assistente) e clique **Aprovar e ativar**. Até isso, nenhuma empresa recebe e-mail da Nina.
2. Daí em diante as empresas importadas em "A abordar" com e-mail vão para a Nina sozinhas (a cada 5 minutos).
3. **Vendas → Respostas para aprovar**: cada resposta das empresas com o rascunho da Nina. **Aprovar e enviar**, **Editar e enviar** ou **Rejeitar** (o motivo ensina a Nina).
4. Emergência: **Vendas → Vendedores IA → Pausar todos os vendedores agora** (ou pausar só a Nina na página dela). Para desligar tudo no servidor: `PROSPECCAO_DISABLED=1` no `.env`.

## Ativar o Caio (atendimento@) — lojas de veículos

Divisão de 18/11/2026: **Caio** manda pelo `atendimento@novoseminovo.com.br` e cuida das **lojas de veículos** (sequências "Lojas BH" e "Caio: lojas de veículos"); **Nina** manda pelo `contato@` e cuida de **imobiliárias e corretores** ("Nina: imobiliárias e corretores"). Cada caixa tem o seu limite de 25 e-mails por dia. Um mesmo e-mail nunca recebe mensagem das duas caixas.

**1. Deploy (precisa de `prisma db push`: colunas novas)**

```bash
cd ~/NovoSeminovo && git pull origin claude/vehicle-marketplace-platform-lmif9s && nohup sh -c 'docker compose build api && docker compose build hub && docker compose build web && docker compose up -d && sleep 15 && docker compose exec -T -w /app/packages/db api ./node_modules/.bin/prisma db push --accept-data-loss --skip-generate && docker compose restart api && docker image prune -f && docker builder prune -f --filter until=48h && echo PRONTO-OK' > ~/deploy.log 2>&1 &
```
Espere uns 10 minutos e confira: `tail -3 ~/deploy.log` (tem que terminar com `PRONTO-OK`).

**2. Senha do atendimento@ (só no servidor, nunca no GitHub)**

```bash
cd ~/NovoSeminovo && umask 077 && mkdir -p secrets && chmod 700 secrets && nano secrets/prospeccao_atendimento_smtp_password
```
Cole **só a senha** do `atendimento@novoseminovo.com.br`, salve (**Ctrl+O**, **Enter**, **Ctrl+X**) e limpe/confira:
```bash
cd ~/NovoSeminovo && tr -d '\r\n' < secrets/prospeccao_atendimento_smtp_password > secrets/prospeccao_atendimento_smtp_password.novo && mv secrets/prospeccao_atendimento_smtp_password.novo secrets/prospeccao_atendimento_smtp_password && chmod 600 secrets/prospeccao_atendimento_smtp_password && wc -c < secrets/prospeccao_atendimento_smtp_password
```
O número que aparece é a quantidade de letras da senha (a senha não aparece).

**3. Servidor de e-mail no `.env`** (confira no painel da Locaweb, em E-mail → Configurações, se o servidor do atendimento@ também é `email-ssl.com.br`; se for outro, troque no comando)

```bash
cd ~/NovoSeminovo && for kv in PROSPECCAO_ATENDIMENTO_SMTP_HOST=email-ssl.com.br PROSPECCAO_ATENDIMENTO_SMTP_PORT=465 PROSPECCAO_ATENDIMENTO_SMTP_USER=atendimento@novoseminovo.com.br "PROSPECCAO_ATENDIMENTO_FROM_NAME=Caio | NovoSeminovo"; do k=${kv%%=*}; grep -q "^$k=" .env && sed -i "s#^$k=.*#$kv#" .env || echo "$kv" >> .env; done; grep '^PROSPECCAO_ATENDIMENTO' .env && docker compose up -d api
```
(Leitura das respostas: a API usa o mesmo servidor na porta 993. Se a Locaweb indicar outro servidor IMAP, acrescente `PROSPECCAO_ATENDIMENTO_IMAP_HOST=...` no `.env`.)

**4. No Hub (nada é enviado nestes passos)**

1. **Vendas → Vendedores IA**: no quadro "Caixas de e-mail", `atendimento@novoseminovo.com.br` deve aparecer como **"Envio e leitura configurados"**. Se aparecer "Não configurada", o motivo vem escrito ao lado (confira os passos 2 e 3).
2. Botão **Arrumar sequências**: confira a prévia (quantas imobiliárias/corretores saem de "Caio: lojas de veículos" para "Nina: imobiliárias e corretores", quantas saem por já estarem em "Lojas BH", e a lista de conflitos). Marque "Conferi a prévia" e clique **Aplicar a arrumação**. Pode clicar de novo depois: não muda mais nada.
3. **Vendas → Sequências de prospecção**: abra "Lojas BH" e "Caio: lojas de veículos" e confira que o remetente é **Caio (atendimento@novoseminovo.com.br)**; em "Nina: imobiliárias e corretores", **Nina (contato@novoseminovo.com.br)**. Aprove cada sequência só quando quiser que comece a enviar.
4. **Vendedores IA → Caio**: em "Situação" marque **Ativo** e clique **Salvar ajustes**. Se a caixa não estiver configurada ou a primeira abordagem dele não estiver aprovada, aparece o motivo em vermelho e nada muda. Ali também dá para trocar a **assinatura** dele (precisa ter "Caio" e "assistente").
5. Emergência: **Pausar todos os vendedores agora** (Vendedores IA) ou `PROSPECCAO_DISABLED=1` no `.env`.

## Antivírus (opcional, ClamAV)

Toda imagem enviada já é conferida pelo tipo real (bytes, não pela extensão),
limitada a 40 megapixels e 12.000 px de lado (contra "bomba" de imagem),
recusada se animada e **refeita do zero** (vira um JPEG/WebP novo, sem
metadados nem nada escondido). Para também passar tudo no antivírus ClamAV
(fotos, logos, PDF do CRLV):

1. Conferir memória: `free -h` — o ClamAV usa ~1,5 GB de RAM.
2. No `.env`: `COMPOSE_PROFILES=antivirus` e `CLAMAV_HOST=clamav`.
3. `docker compose up -d` (a primeira subida baixa a base de vírus, ~2 minutos).

Com `CLAMAV_HOST` preenchido e o antivírus fora do ar, o envio é recusado
(melhor recusar do que aceitar sem conferir).

## Fotos em vários tamanhos (uma vez, depois do deploy de 16/11/2026)

Desde 16/11/2026 cada foto nova de anúncio ganha, no envio, cópias menores em
WebP (320, 640, 800, 1024 e 1600 px) ao lado da original; o celular baixa só o
tamanho que precisa. As fotos que já existiam continuam funcionando (o site
mostra a original), mas só ficam leves depois desta conversão única. Na pasta
do projeto no servidor, depois do `git pull && docker compose up --build -d`:

1. Atualizar o banco (coluna nova `variant_widths` nas fotos):

   ```bash
   docker compose exec api pnpm --filter @novoseminovo/db push
   ```

2. Converter as fotos antigas (pode demorar alguns minutos; termina com `PRONTO:`):

   ```bash
   docker compose exec api node dist/scripts/gerar-tamanhos-fotos.js
   ```

Pode rodar o passo 2 de novo quantas vezes quiser: ele só mexe em foto que
ainda não tem cópias. Foto que veio do CRM por link (de outro site) fica como
está. Se aparecer "com erro" no resultado, é foto cujo arquivo sumiu do
servidor; o anúncio continua mostrando o que tem.

## Limpar dados de teste (antes dos cadastros reais)

Apaga as contas e anúncios de teste do site. **Ficam**: as contas de
administrador, a equipe do Hub (e tudo delas), o CRM do Hub (empresas, leads de
campanha e da Meta, tarefas, ordens, chamados), financiamentos e envios ao banco
(Credihome/Creditas), pagamentos, configurações, conteúdo de marketing e
registros. Nas linhas que ficam, a ligação com a conta/anúncio/loja de teste
apagado fica vazia. Conta de teste com plano de anúncio pago, assinatura do
Stripe ativa ou financiamento que ela mesma registrou **não** é apagada: aparece
no relatório para decidir depois.

Na pasta do projeto no servidor, um passo de cada vez:

1. Backup antes de tudo (termina com `BACKUP-OK`; se não terminar assim, pare aqui):

   ```bash
   sh scripts/backup.sh
   ```

2. Publicar a versão nova da API:

   ```bash
   git pull && docker compose up --build -d api
   ```

3. Ver o plano (não apaga nada): contas que ficam (e-mail mascarado), quantas
   linhas saem e quantas só perdem a ligação em cada tabela, assinaturas do
   Stripe e a receita que continua contando na Jornada:

   ```bash
   docker compose exec api node dist/scripts/limpar-dados-de-teste.js
   ```

   Confira se a lista "Contas que FICAM" tem a sua conta de administrador e a
   equipe do Hub. Se aparecer `cancele no Stripe antes`, cancele essas
   assinaturas no painel do Stripe e rode o passo 3 de novo.

4. Apagar de verdade (termina com `PRONTO.`):

   ```bash
   docker compose exec api node dist/scripts/limpar-dados-de-teste.js --confirmar
   ```

Pode rodar o passo 4 de novo: o que já saiu não aparece mais ("(nada)"). Se
alguma foto não puder ser apagada do disco/S3, o script avisa a linha e segue.
Para voltar atrás, use "Restaurar o banco" em Manutenção com o backup do passo 1.

## Apagar os leads de teste (24/11/2026)

Apaga os 5 leads de teste da lista de Leads de compradores do Hub: o
"Formulário Meta" de 24/11 16:43 (`test@meta.com`, do Testador de Lead Ads da
Meta) e os pedidos de "Financiamento" de 13/11 19:33 (Diego Louis Pereira,
T-Cross), 27/10 10:35 (Diego Louis), 26/10 16:07 (Ronaldo Murasawwa) e 26/10
15:10 (Diego Louis). Cada um é achado pelo minuto exato + nome (ou pelo e-mail
`test@meta.com`); se aparecer mais de um registro para o mesmo item, nada é
apagado daquele item. Saem junto os consentimentos de crédito desses pedidos
(aceites de teste) e os e-mails do contato da Meta. Pedido que já foi
**enviado à Credihome/Creditas** fica, a não ser que você rode com
`--incluir-enviados`; pedido com negócio registrado (comissão) nunca sai.

Na pasta do projeto no servidor:

1. Backup (termina com `BACKUP-OK`):

   ```bash
   sh scripts/backup.sh
   ```

2. Publicar a versão nova da API:

   ```bash
   git pull && docker compose up --build -d api
   ```

3. Ver o plano (não apaga nada; mostra nome, data, anúncio e id de cada um):

   ```bash
   docker compose exec api node dist/scripts/apagar-leads-de-teste.js
   ```

   Confira se os 5 aparecem com `VAI SER APAGADO`. Se algum aparecer com
   `FICA: já foi enviado a parceiro`, decida antes: apagar também apaga o
   registro desse envio no site (o pedido continua lá no parceiro).

4. Apagar de verdade (termina com `PRONTO.`):

   ```bash
   docker compose exec api node dist/scripts/apagar-leads-de-teste.js --confirmar
   ```

   Só se decidiu apagar também os já enviados a parceiro:

   ```bash
   docker compose exec api node dist/scripts/apagar-leads-de-teste.js --confirmar --incluir-enviados
   ```

Pode rodar de novo: o que já saiu aparece como "não encontrado". O registro
interno do lead da Meta (`meta_leadgens`) fica de propósito: é ele que impede
a rotina de segurança de trazer o mesmo lead de teste de volta.

## Pesquisa NPS por e-mail (19/11/2026)

O que muda no servidor: duas tabelas novas e colunas novas no banco, então o deploy
**precisa do `prisma db push`**, e depois o rebuild de `api`, `web` e `hub`:

```sh
cd ~/NovoSeminovo && git pull origin claude/vehicle-marketplace-platform-lmif9s && nohup sh -c 'docker compose build api && docker compose build web && docker compose build hub && docker compose up -d && sleep 15 && docker compose exec -T -w /app/packages/db api ./node_modules/.bin/prisma db push --accept-data-loss --skip-generate && docker compose restart api && docker image prune -f && echo PRONTO-OK' > ~/deploy.log 2>&1 &
```

Espere aparecer `PRONTO-OK` em `tail ~/deploy.log`.

- Nada é enviado sozinho depois do deploy: o envio automático começa **desligado**.
  No Hub, em **NPS → Envio por e-mail**: clique "Enviar e-mail de teste para mim",
  confira o e-mail e só então "Aprovar e ligar envio automático". "Pausar envio
  automático" para tudo na hora.
- Usa o mesmo e-mail do site dos avisos da conta (`RESEND_API_KEY` e `EMAIL_FROM`
  que já existem). Sem `RESEND_API_KEY`, nada sai e o Hub mostra só a prévia.
- Desligar pelo servidor (emergência): `NPS_EMAIL_DISABLED=1` no `.env` e
  `docker compose up -d api`.
- Opcional: `NPS_LINK_SECRET` (arquivo/variável) para assinar os links; sem ela,
  usa o `JWT_SECRET` com prefixo próprio.

## Catálogo da Meta: feeds de veículos e imóveis (23/11/2026)

Dois links públicos que a Meta (Facebook/Instagram/Marketplace, anúncios de
catálogo) lê sozinha. Não muda o banco: o deploy é só o rebuild da `api`
(sem `prisma db push`):

```sh
cd ~/NovoSeminovo && git pull origin claude/vehicle-marketplace-platform-lmif9s && nohup sh -c 'docker compose build api && docker compose up -d && docker image prune -f && echo PRONTO-OK' > ~/deploy.log 2>&1 &
```

Espere aparecer `PRONTO-OK` em `tail ~/deploy.log` e confira no navegador:

- Veículos: https://api.novoseminovo.com.br/feeds/meta/veiculos.xml
- Imóveis: https://api.novoseminovo.com.br/feeds/meta/imoveis.xml

Conectar na Meta (uma vez para cada feed; um catálogo de **Veículos** e outro
de **Imóveis**, porque a Meta não mistura os dois tipos no mesmo catálogo):

1. Abra business.facebook.com/commerce (Gerenciador de Comércio) e clique em
   **Adicionar catálogo**. Tipo: **Veículos** (no outro: **Imóveis**). Escolha
   "Fazer upload de informações do produto" e dê um nome (ex.: "NovoSeminovo
   Veículos").
2. Dentro do catálogo: **Catálogo → Fontes de dados → Adicionar itens →
   Feed de dados (ou "Feed de dados agendado")**.
3. Cole o link do feed (acima), sem usuário e senha.
4. Frequência: **Diariamente** (ou **A cada hora**, se quiser preço/vendido
   mais rápido). Horário: madrugada. Moeda: **BRL**.
5. Salve e espere a primeira leitura. Em **Fontes de dados → (o feed) →
   Problemas** aparecem os itens que a Meta recusou e o motivo.

Bom saber:

- Anúncio vendido, pausado, suspenso, em análise ou rascunho sai do feed na
  hora; na próxima leitura agendada ele some do catálogo.
- Anúncio sem foto fica de fora (a Meta exige imagem). Quantos ficaram de fora
  aparece no cabeçalho `X-Feed-Sem-Foto` (comando abaixo) e no log da API.

```sh
curl -sI https://api.novoseminovo.com.br/feeds/meta/veiculos.xml | grep -i x-feed
```

## Apresentação para empresas (PDF dos e-mails de prospecção, 26/11/2026)

O PDF de apresentação para lojas, imobiliárias e corretores fica **no
servidor, fora do site**: trocar o arquivo não pede deploy, e o link nunca muda.

- PDF: https://novoseminovo.com.br/apresentacao-empresas.pdf (abre no navegador)
- Link para os e-mails (conta a abertura no Hub e leva ao PDF):
  `https://novoseminovo.com.br/apresentacao-empresas?utm_source=prospeccao&utm_medium=email&utm_campaign=caio_veiculos&utm_content=apresentacao`
  (Nina: `utm_campaign=nina_imoveis`). Nos `utm_*` só letras minúsculas,
  números, `_` e `-` — valor com outra coisa é ignorado.
- Aberturas: Hub → **Prospecção** → seção "Apresentação para empresas (PDF)"
  (por campanha e conteúdo, 7 e 30 dias; a mesma pessoa conta uma vez a cada
  30 minutos; nenhum dado pessoal é gravado).

**1. Deploy (uma vez).** Muda o banco (tabela das aberturas) e o
`docker-compose.yml` (a pasta `arquivos-publicos` montada no `web`, só
leitura). No servidor:

```sh
cd ~/NovoSeminovo && git pull origin claude/vehicle-marketplace-platform-lmif9s && mkdir -p ~/NovoSeminovo/arquivos-publicos && nohup sh -c 'docker compose build api && docker compose build web && docker compose build hub && docker compose up -d && sleep 15 && docker compose exec -T -w /app/packages/db api ./node_modules/.bin/prisma db push --accept-data-loss --skip-generate && docker compose restart api && docker image prune -f && docker builder prune -f --filter until=48h && echo PRONTO-OK' > ~/deploy.log 2>&1 &
```

Espere `PRONTO-OK` em `tail ~/deploy.log`. (O `docker compose up -d` recria o
`web` sozinho por causa da pasta nova.)

**2. Colocar ou trocar o PDF** (do Windows, no **PowerShell**; o arquivo
`NovoSeminovo-para-empresas.pdf` na pasta Downloads). São dois comandos: o
primeiro envia com um nome provisório, o segundo confere que é PDF e troca de
uma vez (quem estiver abrindo o link nunca pega o arquivo pela metade). Cada
um pede a senha do servidor.

```powershell
scp "$env:USERPROFILE\Downloads\NovoSeminovo-para-empresas.pdf" root@177.153.68.113:~/NovoSeminovo/arquivos-publicos/.apresentacao-empresas.pdf.novo
```

```powershell
ssh root@177.153.68.113 "cd ~/NovoSeminovo/arquivos-publicos && head -c 5 .apresentacao-empresas.pdf.novo | grep -q '%PDF-' && chmod 644 .apresentacao-empresas.pdf.novo && mv -f .apresentacao-empresas.pdf.novo apresentacao-empresas.pdf && ls -l apresentacao-empresas.pdf && echo PDF-OK"
```

Tem que terminar com `PDF-OK`. Para trocar o arquivo no futuro: os mesmos dois
comandos (o nome no servidor é sempre `apresentacao-empresas.pdf`). Em até 5
minutos todo mundo vê o novo (cache curto).

**3. Conferir** (PowerShell ou servidor; no PowerShell é `curl.exe`, não `curl`):

```powershell
curl.exe -I https://novoseminovo.com.br/apresentacao-empresas.pdf
```

Esperado: `HTTP/1.1 200`, `content-type: application/pdf`,
`content-disposition: inline; filename="NovoSeminovo-para-empresas.pdf"`,
`cache-control: public, max-age=300`, `x-robots-tag: noindex, nofollow` e
`content-length` com o tamanho do arquivo (ex.: 1319594). E o link de campanha:

```powershell
curl.exe -I "https://novoseminovo.com.br/apresentacao-empresas?utm_source=prospeccao&utm_medium=email&utm_campaign=caio_veiculos&utm_content=apresentacao"
```

Esperado: `HTTP/1.1 303` e `location: /apresentacao-empresas.pdf` (o `-I`
não conta abertura; só o clique de verdade conta).

Se der **404**: o arquivo não está lá com o nome certo, passou de 20 MB, ou não
é PDF (o site confere pelos bytes, não pelo nome). O motivo aparece em
`docker compose logs web | grep apresentacao`.

Por que não bloquear no `robots.txt`: o PDF e o link respondem com
`X-Robots-Tag: noindex, nofollow` e ficam fora do mapa do site. Se o
`robots.txt` bloqueasse, o Google não leria esse aviso e poderia listar o
endereço (sem conteúdo) só por achá-lo em algum link.

## Teto diário de IA nas páginas públicas (29/11/2026)

O que o visitante usa de graça com IA (assistente do site e do WhatsApp,
assistente da loja, carro/imóvel ideal, vitrine, recursos de anunciar e
Arquiteto) tem um teto de
**R$ 20 por dia** (estimativa). Batido o teto, o site continua no ar sem IA
até a meia-noite (horário de Brasília). Borrar placa e a moderação
automática nunca param (são segurança; o custo aparece no mesmo painel). Você recebe um aviso (sino do site e
e-mail) ao passar de 80% e outro ao bater 100%. O gasto de hoje e dos últimos
7 dias fica em **novoseminovo.com.br/admin/operacao** (seção "Gasto com IA").

**1. Deploy (uma vez).** Não muda o banco. Este mesmo deploy leva o novo
limite de 95 MB do vídeo do marketing (por isso monta também o `hub`). No servidor:

```sh
cd ~/NovoSeminovo && git pull origin claude/vehicle-marketplace-platform-lmif9s && nohup sh -c 'docker compose build api && docker compose build web && docker compose build hub && docker compose up -d && docker image prune -f && docker builder prune -f --filter until=48h && echo PRONTO-OK' > ~/deploy.log 2>&1 &
```

Espere `PRONTO-OK` em `tail ~/deploy.log`.

**2. Mudar o teto (opcional).** Exemplo para R$ 30 por dia (`0` desliga a IA
das páginas públicas):

```sh
cd ~/NovoSeminovo && grep -q '^PUBLIC_AI_DAILY_BUDGET_BRL=' .env && sed -i 's/^PUBLIC_AI_DAILY_BUDGET_BRL=.*/PUBLIC_AI_DAILY_BUDGET_BRL=30/' .env || echo 'PUBLIC_AI_DAILY_BUDGET_BRL=30' >> .env; docker compose up -d api
```

A cotação do dólar usada na estimativa é `AI_USD_BRL` (padrão 6,00, de
propósito acima da real, para a conta errar para mais). Para trocar (exemplo
R$ 5,80):

```sh
cd ~/NovoSeminovo && grep -q '^AI_USD_BRL=' .env && sed -i 's/^AI_USD_BRL=.*/AI_USD_BRL=5.80/' .env || echo 'AI_USD_BRL=5.80' >> .env; docker compose up -d api
```

## Cloudflare

Preparado em 29/11/2026 (cópia em `entregas/cloudflare/passo-a-passo.md`, pasta fora do git).

**Para que serve:** o Cloudflare fica entre o visitante e o nosso servidor.
Ataque de volume (milhares de acessos falsos para derrubar o site) bate no
Cloudflare, não no servidor. O site, a API, o Hub e o chat continuam iguais.
O e-mail (Locaweb e Resend) **não** passa pelo Cloudflare: só muda quem
responde "onde fica o domínio".

**Não há janela de quebra:** o ajuste do servidor funciona antes e depois da
troca. Durante a troca, metade da internet ainda vai direto ao servidor e a
outra metade passa pelo Cloudflare, e as duas formas funcionam.

**Faça na ordem.** Nos passos 4 e 6 você me manda prints e **espera meu ok**
antes de continuar.

### Como fica o certificado (cadeado do navegador)

Continua o mesmo de hoje: o servidor (Caddy) renova sozinho o certificado
gratuito do Let's Encrypt. Entre o Cloudflare e o servidor a conexão também é
criptografada e conferida (modo **Full (strict)**). Nada para você instalar.

Por que essa escolha (e não o "Origin Certificate" do Cloudflare): o Origin
Certificate exigiria copiar dois blocos de texto secretos para o servidor e
ligar uma chave no dia exato da troca, e ele **só funciona com o Cloudflare
ligado** — se um dia for preciso voltar atrás, o site ficaria com erro de
certificado até alguém desfazer no servidor. Com o Let's Encrypt, o servidor
funciona igual com ou sem Cloudflare. Para a renovação passar pelo
Cloudflare, a única regra é deixar **"Always Use HTTPS" DESLIGADO** no
Cloudflare (o próprio servidor já manda todo acesso `http://` para
`https://`, menos o endereço que o Let's Encrypt usa para conferir o domínio,
`/.well-known/acme-challenge/`). Assim não precisa de nenhuma regra de
exceção no painel.

---

### Passo 1 — Publicar o ajuste no servidor (antes de tudo)

Pode ser feito hoje, antes de criar a conta. O site "pisca" por uns segundos.
No PowerShell do Windows, entre no servidor (`ssh root@177.153.68.113`) e cole:

```sh
cd ~/NovoSeminovo && git pull origin claude/vehicle-marketplace-platform-lmif9s && docker compose up -d --no-deps caddy && sleep 8 && docker compose exec caddy caddy version && curl -sI https://novoseminovo.com.br | head -1
```

Certo: aparece `v2.11.9` e depois `HTTP/2 200`. Se aparecer erro, me mande o
print e rode `docker compose logs --tail=40 caddy`.

(O que mudou: o servidor passa a aceitar o IP do visitante informado pelo
Cloudflare, mas só quando o acesso vem dos endereços oficiais do Cloudflare.
Sem isso, depois da troca, o limite de acessos por pessoa contaria todo
mundo junto.)

### Passo 2 — Criar a conta no Cloudflare (com verificação em duas etapas)

1. Abra https://dash.cloudflare.com/sign-up e crie a conta com o e-mail
   `diego.louis@novoseminovo.com.br` e uma senha forte (guarde no seu
   gerenciador de senhas).
2. Confirme o e-mail que o Cloudflare manda.
3. Ligue a verificação em duas etapas: clique no bonequinho no canto superior
   direito → **Profile** (Perfil) → **Authentication** (Autenticação) →
   **Two-Factor Authentication** → **Mobile App Authentication** → leia o QR
   code com o Google Authenticator (ou Microsoft Authenticator) → digite o
   código de 6 números.
4. **Guarde os códigos de recuperação** que aparecem (imprima ou salve num
   lugar seguro fora do computador). Sem eles e sem o celular, não dá para
   entrar na conta.

### Passo 3 — Adicionar o domínio no plano grátis

1. Na página inicial do painel: **Add a domain** (Adicionar domínio) ou
   **Onboard a domain**.
2. Digite `novoseminovo.com.br` (sem www).
3. Escolha **Quick scan for DNS records** (procurar os registros
   automaticamente) → **Continue**.
4. Se perguntar sobre **robôs de IA** ("Block AI training bots" / "AI
   Crawl Control" / "Manage your robots.txt"): escolha **não bloquear** /
   **Do not block** e deixe o robots.txt **sem gerenciamento** do Cloudflare.
   O site tem `/llms.txt` e quer ser lido por buscadores e IAs; o Cloudflare
   mexeria no nosso robots.txt.
5. Escolha o plano **Free** ($0) → **Continue**.
6. Vai aparecer a lista de registros DNS. **Não clique em continuar ainda.**

### Passo 4 — Conferir a lista de registros (me mande os prints)

O Cloudflare tenta adivinhar os registros e **pode esquecer algum**. Por
isso, compare com a lista de hoje, que está na **Locaweb** (o painel da
Locaweb é quem responde pelo domínio hoje).

Mande-me **três prints**:

1. A lista inteira do Cloudflare (role a página; pode ser mais de um print).
2. A lista da Locaweb: painel da Locaweb → **Domínios** (ou "Registro de
   Domínio / DNS") → `novoseminovo.com.br` → **DNS** / **Editar zona**.
3. Os servidores DNS atuais no Registro.br: https://registro.br → **Entrar**
   → clique em `novoseminovo.com.br` → seção **DNS** (aparecem 2 ou 3 nomes,
   provavelmente terminando em `locaweb.com.br`). **Anote esses nomes**: são
   o caminho de volta. Se nessa tela aparecer **DNSSEC** ligado (com
   "chaves" ou "DS"), me avise antes de qualquer coisa.

Como cada registro deve ficar no Cloudflare (a nuvem **laranja** = passa pelo
Cloudflare; **cinza** = "DNS only", vai direto):

| Nome | Tipo | Aponta para | Nuvem |
|---|---|---|---|
| `novoseminovo.com.br` (aparece como `@` ou o domínio) | A | `177.153.68.113` | **laranja** |
| `www` | A ou CNAME | `177.153.68.113` ou `novoseminovo.com.br` | **laranja** |
| `api` | A | `177.153.68.113` | **laranja** |
| `hub` | A | `177.153.68.113` | **laranja** |
| `@` | MX | servidores da Locaweb (algo como `mx.a.locaweb.com.br`, `mx.b.locaweb.com.br`) | (MX não tem nuvem) |
| `mail`, `smtp`, `pop`, `imap`, `webmail`, `autodiscover`, `autoconfig`, `ftp` (os que existirem) | A ou CNAME | Locaweb | **cinza** |
| `@` | TXT `v=spf1 ...` (SPF) | — | (TXT não tem nuvem) |
| `_dmarc` | TXT `v=DMARC1 ...` | — | — |
| `resend._domainkey` | TXT (DKIM do Resend, começa com `p=`) | — | — |
| `send` | MX e TXT (`v=spf1 include:amazonses.com ...`) | Resend | — |
| `rsend` | CNAME | Resend | **cinza** |
| outros `..._domainkey` (DKIM da Locaweb, se houver) | TXT ou CNAME | — | **cinza** se for CNAME |
| `@` | TXT `google-site-verification=...` | — | — (sem ele o Search Console do Hub perde a verificação) |
| `@` | TXT `facebook-domain-verification=...`, `openai-domain-verification=...` ou outras verificações | — | — |
| `@` | CAA (se houver) | precisa incluir `letsencrypt.org` | — |

Regras:

- Só **`@`, `www`, `api` e `hub`** ficam laranja. Qualquer outro A/CNAME
  fica **cinza** — principalmente tudo de e-mail e o `rsend` do Resend
  (o Cloudflare costuma deixar CNAME laranja por conta própria: confira).
- Registro A/AAAA de `@`, `www`, `api` ou `hub` apontando para **outro**
  endereço que não `177.153.68.113` (ex.: sobra do WordPress antigo): me
  avise, não apague sozinho.
- Faltou no Cloudflare algo que está na Locaweb: **Add record** e copie
  igual (tipo, nome, conteúdo e prioridade do MX).

Quando eu der o ok, clique em **Continue**. O Cloudflare mostra **dois nomes
de servidor** (algo como `xxxx.ns.cloudflare.com` e `yyyy.ns.cloudflare.com`).
Deixe essa tela aberta.

### Passo 5 — Configurações do Cloudflare (antes de trocar os servidores)

No painel do Cloudflare, dentro de `novoseminovo.com.br` (menu da esquerda):

1. **SSL/TLS → Overview** (Visão geral) → **Configure** → **Custom SSL/TLS**
   → **Full (strict)** → **Save**.
2. **SSL/TLS → Edge Certificates** (Certificados de borda):
   - **Always Use HTTPS**: **DESLIGADO** (o servidor já faz isso; ligado,
     pode atrapalhar o certificado de endereço novo).
   - **HTTP Strict Transport Security (HSTS)**: não mexer (o servidor já
     manda).
   - **Minimum TLS Version**: **TLS 1.2**.
   - **Automatic HTTPS Rewrites**: **ligado** (pode deixar).
3. **Security → Bots** (Segurança → Bots): **Bot Fight Mode** **DESLIGADO**.
   Ligado, ele bloqueia os avisos automáticos da Meta (leads), do Stripe
   (pagamentos) e o robô do catálogo da Meta.
4. **Speed → Optimization** (Velocidade → Otimização) → **Content
   Optimization**: **Rocket Loader** **DESLIGADO** (quebraria os scripts do
   site).
5. **Scrape Shield** (em **Security** ou **Content Protection**, conforme o
   painel): **Email Address Obfuscation** **DESLIGADO**.
6. **Caching → Cache Rules** (Regras de cache) → **Create rule**:
   - Nome: `Não guardar Hub e API`
   - "When incoming requests match…" → **Custom filter expression**:
     campo **Hostname**, operador **equals**, valor `api.novoseminovo.com.br`
     → **Or** → **Hostname** **equals** `hub.novoseminovo.com.br`
   - **Cache eligibility**: **Bypass cache** → **Deploy**.
7. **Caching → Configuration**: **Browser Cache TTL** = **Respect Existing
   Headers**.
8. **Network** (Rede): **WebSockets** **ligado** (o chat usa).
9. **Always Online**: opcional (pode deixar desligado).
10. Não ligue o **"I'm Under Attack Mode"** a não ser durante um ataque (ele
    trava webhooks e o app).

### Passo 6 — Trocar os servidores DNS no Registro.br

Só depois do meu ok nos prints e com o Passo 1 feito.

1. https://registro.br → **Entrar** → clique em `novoseminovo.com.br`.
2. Na seção **DNS**, clique em **Alterar servidores DNS**.
3. Apague os nomes que estão lá (você já anotou no Passo 4) e cole os **dois
   nomes do Cloudflare**, um em cada campo (**Servidor 1** e **Servidor 2**).
   Sem espaço no começo ou no fim.
4. **Salvar alterações**.
5. Volte ao Cloudflare e clique em **Check nameservers now** (Verificar
   agora).

Quanto esperar: normalmente de **1 a 4 horas**; em casos raros até 24–48 h.
O Cloudflare manda um e-mail "**… is now active on a Cloudflare Free plan**".
Nesse meio-tempo o site continua no ar. **Não apague nada na Locaweb**: a
zona de lá é o caminho de volta.

### Passo 7 — Conferir depois do e-mail "active"

Abra em uma janela anônima (Ctrl+Shift+N no Chrome):

- [ ] https://novoseminovo.com.br abre com cadeado.
- [ ] https://www.novoseminovo.com.br vai para o endereço sem www.
- [ ] https://novoseminovo.com.br/cdn-cgi/trace mostra uma linha `ip=` com o
      seu IP e `colo=GRU` (ou outra cidade): prova que passa pelo Cloudflare.
- [ ] https://hub.novoseminovo.com.br: entrar e abrir algumas telas.
- [ ] https://api.novoseminovo.com.br/health responde.
- [ ] **Chat**: abra um anúncio, mande mensagem e responda pelo painel; a
      resposta aparece sem recarregar a página.
- [ ] **Login, cadastro de anúncio com foto** (foto chega normal).
- [ ] **E-mail**: mande um e-mail do Gmail para `contato@novoseminovo.com.br`
      e responda de volta; peça "esqueci a senha" no site (chega pelo Resend).
- [ ] **Lead da Meta**: developers.facebook.com/tools/lead-ads-testing →
      página → formulário → **Criar lead** → aparece no Hub em segundos.
- [ ] **Stripe**: dashboard.stripe.com → **Desenvolvedores → Webhooks** → o
      endpoint `https://api.novoseminovo.com.br/webhooks/stripe` sem erros
      novos (ou "Enviar evento de teste").
- [ ] **Catálogo da Meta**: https://api.novoseminovo.com.br/feeds/meta/veiculos.xml
      e `.../imoveis.xml` abrem; no Gerenciador de Comércio, a próxima
      leitura do feed sem erro.
- [ ] **PDF**: https://novoseminovo.com.br/apresentacao-empresas.pdf abre.
- [ ] **Limite por visitante**: no PowerShell do Windows, cole
      ```powershell
      1..130 | ForEach-Object { try { (Invoke-WebRequest -UseBasicParsing -Method Head "https://api.novoseminovo.com.br/listings").StatusCode } catch { [int]$_.Exception.Response.StatusCode } } | Group-Object | Select-Object Name,Count
      ```
      Certo: uns 120 `200` e o resto `429` (bloqueou **só você**). Logo em
      seguida, no **celular com o Wi-Fi desligado** (4G), o site abre
      normal. Depois de 1 minuto o seu computador volta ao normal.
- [ ] No servidor, nada de erro novo:
      `cd ~/NovoSeminovo && docker compose logs --since 1h caddy | grep -i error | tail -5`

Em 30 a 60 dias o Caddy renova o certificado sozinho, agora passando pelo
Cloudflare. Para ver a validade do certificado do servidor (deve ser sempre
mais de 20 dias à frente):

```sh
echo | openssl s_client -connect 127.0.0.1:443 -servername novoseminovo.com.br 2>/dev/null | openssl x509 -noout -enddate
```

### Limites do plano grátis (bom saber)

- **Envio de arquivo até 100 MB por vez.** Fotos (até 12 MB) e PDFs passam.
  O **vídeo do marketing no Hub** aceita até 95 MB (desde 29/11/2026): acima
  disso o Hub avisa para comprimir o vídeo antes de enviar.
- **Resposta em até 100 segundos.** Nada do site demora isso hoje; se uma
  tela pesada do Hub der "erro 524", me avise.

### Se der problema: como voltar atrás

- **Rápido (minutos), sem mexer no Registro.br:** no Cloudflare, **DNS →
  Records**, clique na nuvem laranja de `@`, `www`, `api` e `hub` para ficar
  **cinza** (DNS only) e salve. Em até 5 minutos o tráfego vai direto ao
  servidor, como antes. O servidor funciona igual nos dois modos.
- **Completo:** no Registro.br, **Alterar servidores DNS** → recoloque os
  nomes antigos anotados no Passo 4 (provavelmente os da Locaweb) →
  **Salvar**. Leva de 1 a 24 horas, e funciona porque a zona da Locaweb
  continua lá intacta.
- **Erro 526 no navegador** (certificado do servidor vencido ou inválido):
  deixe `@`, `www`, `api` e `hub` cinza por 10 minutos (o Caddy renova
  direto), confira com o comando do `openssl` acima e volte para laranja.

### Depois (opcional, com cuidado)

- **Esconder o servidor**: fechar as portas 80 e 443 da VPS para quem não for
  o Cloudflare, para ninguém atacar o IP direto. Exige cuidado: o Docker
  ignora o firewall comum (ufw), um erro deixa o site fora do ar e, se um
  dia for preciso voltar atrás (nuvem cinza), as portas precisam ser
  reabertas antes. Não faça sozinho: me peça e eu preparo e testo os
  comandos. O IP atual pode já estar em históricos públicos; o ganho é
  parcial.
- **DNSSEC**: no Cloudflare, **DNS → Settings → Enable DNSSEC**, e copiar o
  registro DS para o Registro.br. Só depois de uma semana estável.

## Manutenção

- **Atualizar depois de um novo commit**: `git pull && docker compose up --build -d`.
- **Ver logs de um serviço**: `docker compose logs -f api` (ou `web`, `postgres`, `caddy`).
- **Backup automático** (`scripts/backup.sh`): banco todo dia às 03:17 (guarda 14 dias, e cada cópia é restaurada num banco temporário para provar que funciona) e fotos aos domingos (guarda as 4 últimas), em `~/backups`. Ativar uma vez: `sh scripts/instalar-backup.sh`. Rodar na hora: `sh scripts/backup.sh` (termina com `BACKUP-OK`). Registro: `tail ~/backups/backup.log`. Cópia fora da VPS (Google Drive: banco 60 dias; fotos só as 4 últimas, como na VPS — ver "Fotos no Google Drive" abaixo): instalar o rclone (`curl https://rclone.org/install.sh | bash`), entrar na VPS com `ssh -L 53682:127.0.0.1:53682 root@<ip>` e rodar `rclone config create backup drive scope=drive.file` — abrir no navegador do computador o link `http://127.0.0.1:53682/auth…` que ele mostra e entrar na conta Google. A partir daí o script copia para a pasta `novoseminovo-backups` do Drive sozinho (o rclone só enxerga os arquivos que ele mesmo criou).
- **Fotos no Google Drive: só as 4 últimas** (24/11/2026). Cada cópia das fotos tem uns 90 MB e o Drive enchia com 60 dias delas. Depois de cada cópia bem-sucedida, o backup roda `scripts/podar-fotos-drive.sh`: lista `fotos/` no Drive, ordena pela data do nome e apaga **de vez** (sem passar pela lixeira, que continuaria ocupando espaço) só o que passa das 4 mais novas. Nunca apaga com 4 cópias ou menos, nunca mexe fora de `fotos/` nem em arquivo com outro nome (só `fotos-AAAAMMDD-HHMM.tar.gz`) e, se não conseguir listar o Drive, não apaga nada. Se a poda falhar, a cópia do dia continua valendo: o registro mostra `AVISO:` (não `ERRO`), o backup termina com `BACKUP-OK` e chega um e-mail "Backup ok, mas a limpeza das fotos no Google Drive falhou". Rodar só a poda, na hora (termina com "ficam as 4 mais novas" ou "nada a apagar"): `cd ~/NovoSeminovo && sh scripts/podar-fotos-drive.sh`. Arquivos que a regra antiga dos 60 dias já tinha apagado foram para a lixeira do Drive e ainda ocupam espaço até o Google esvaziá-la (30 dias); para liberar na hora, esvazie a lixeira em drive.google.com → Lixeira. Os testes deste script rodam na CI (`node --test scripts/*.test.mjs`, com rclone/docker falsos).
- **Restaurar o banco** (apaga o banco atual e põe o do backup — só em caso de perda): `docker compose stop api web && docker compose exec -T postgres pg_restore -U novoseminovo -d novoseminovo --clean --if-exists --no-owner < ~/backups/banco/banco-AAAAMMDD-HHMM.dump && docker compose start api web`.
- **Restaurar as fotos**: `docker compose exec -T api tar xzf - -C /app/apps/api < ~/backups/fotos/fotos-AAAAMMDD-HHMM.tar.gz`.

## Alertas (site fora do ar, backup, disco)

`sh scripts/instalar-vigia.sh seu@email.com` grava `ALERTA_EMAIL` no `.env`,
agenda o vigia (`scripts/vigia.sh`, a cada 5 minutos) e manda um e-mail de
teste. O vigia confere `https://DOMAIN/` e `https://api.DOMAIN/health`; com 2
falhas seguidas tenta `docker compose up -d` e avisa por e-mail (repete a cada
hora e avisa quando voltar). Também avisa se o último backup do banco tiver
mais de 26 horas, se o backup terminar com erro, ou se sobrar menos de 2 GB no
disco. Registro em `~/backups/vigia.log`. O e-mail sai pelo Resend
(`scripts/alerta.sh`), com a mesma chave do site.

Se a VPS inteira cair, o vigia cai junto: para isso, um monitor externo
gratuito (ex.: UptimeRobot) checando `https://api.DOMAIN/health` a cada 5
minutos.

## Stripe, Resend e S3 passam a funcionar de verdade aqui

As integrações de cobrança (Stripe), e-mail (Resend) e fotos em nuvem (S3/R2) já estão prontas no código, mas não puderam ser testadas no ambiente de desenvolvimento usado até aqui porque ele bloqueava a saída de rede pra essas APIs. Um VPS de verdade não tem esse bloqueio — basta preencher as variáveis correspondentes no `.env` (ver `.env.docker.example` e `apps/api/.env.example` pro que cada uma faz) e rodar `docker compose up -d` de novo.

---

## Alternativa: Vercel (site) + Render (API/banco)

Se preferir não administrar um servidor (sem SSH, sem Docker, sem renovar certificado), essa combinação é 100% gerenciada e tem plano grátis pra começar — fica como opção B caso o VPS não seja mais o caminho escolhido.

### 1. Banco de dados + API no Render

1. Crie uma conta em https://render.com (dá pra entrar com o GitHub).
2. **New → Blueprint**, conecte o repositório e aponte pro `render.yaml` da raiz — ele cria sozinho o serviço da API e o banco Postgres.
   - Se o Blueprint der erro, crie manualmente: **New → PostgreSQL** (plano Free) e **New → Web Service** com Build Command `corepack enable && corepack prepare pnpm@9.0.0 --activate && pnpm install --frozen-lockfile && pnpm db:generate && pnpm --filter @novoseminovo/api build`, Start Command `node apps/api/dist/main.js`, e as variáveis `DATABASE_URL`, `JWT_SECRET`, `WEB_ORIGIN`.
3. No **Shell** do serviço, rode uma vez: `pnpm db:push` (e `pnpm db:seed`, opcional).

### 2. Site no Vercel

1. Conta em https://vercel.com, **Add New → Project**, importe o repositório.
2. **Root Directory**: `apps/web`.
3. Env vars: `NEXT_PUBLIC_API_URL` (URL da API no Render) e `AUTH_SECRET`.
4. Deploy, depois volte no Render e atualize `WEB_ORIGIN` pra URL que o Vercel deu.

### 3. Domínio

No DNS da UOL: domínio raiz segue as instruções que o Vercel mostra em **Settings → Domains**; `api.seudominio.com.br` vira um CNAME pro endereço que o Render mostra em **Custom Domains**.

### Cuidado: plano grátis do Render "dorme"

Sem uso por 15 minutos, o serviço da API hiberna — o primeiro acesso depois demora uns 10–30s. Como `apps/web/lib/api.ts` desiste de falar com a API em 1,5s e cai pros dados de exemplo, a pessoa pode ver conteúdo de demonstração por alguns segundos logo depois de um período parado. Resolve com um ping periódico (ex.: UptimeRobot a cada 10min) ou migrando pro plano pago do Render (a partir de uns US$7/mês).
