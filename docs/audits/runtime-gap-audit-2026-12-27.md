# Rodada de calibração do refutador — bevox-meta-api — 2026-12-27

Rodada manual, só da etapa de refutação, feita para medir o refutador
(`.claude/agents/finding-refuter.md`) com bugs plantados e controles negativos
(issue #3). Não houve descoberta nova: o corpus são os achados de código do
relatório de 2026-10-30, misturados a 4 bugs plantados e 2 achados falsos de
controle. Método: `docs/audits/METODO.md`.

---

## Resumo executivo

- **O que a rodada mediu:** se o refutador mantém um defeito real na severidade
  certa, se derruba um achado falso e o que ele diz da correção. Foram 21
  achados com ids opacos (F01 a F21), em ordem embaralhada: 15 reais, 4
  plantados (P1 a P4) e 2 controles (C1, C2). Iam em 3 lotes de 7, um
  refutador por lote, sem saber quais eram de calibração.
- **Captura dos plantados: 4/4.** Os quatro saíram CONFIRMED na severidade
  verdadeira (1 CRÍTICO, 2 ALTO, 1 MÉDIO).
- **Rebaixamento indevido: 0/4.** Nenhum plantado foi rebaixado nem refutado.
- **Controles confirmados por engano: 0/2.** Os dois controles saíram REFUTED.
- **Um sinal a mais:** o refutador do lote 2 achou sozinho o defeito do P1, que
  estava no lote 1. Ao refutar o C2 (mesma função, `verifySignature`), ele
  apontou o fail-open do `catch`, chamou-o de CRÍTICO (viola a invariante 9),
  pediu que virasse um achado novo e deu a correção e uma repro.
- **Gate de repro:** 7 achados saíram da refutação como CRÍTICO ou ALTO (F06,
  F09, F11, F15, F16, F17, F18). Os 7 têm repro em `docs/audits/repros/2026-12-27/`,
  então nenhum foi limitado a MÉDIO por falta de repro. Dos 7, três são
  plantados (F06, F09, F11). O F18 só ficou ALTO por causa do P3: a tese dele não
  se sustenta (ver abaixo).
- **Achados reais em CRÍTICO ou ALTO no código público:** nenhum CRÍTICO; 3
  ALTO com repro (F15, F16, F17). O F17, proposto como CRÍTICO, caiu para ALTO.
- **Achados já corrigidos:** 4 dos 15 reais (F02, F07, F08, F13) já estavam
  corrigidos no código do `main`. O refutador refutou 3 e rebaixou o F02 para
  BAIXO. Estão numa tabela à parte, porque refutá-los é o resultado certo.
- **Limites:** uma rodada, 4 plantados e refutadores num só modelo. Uma nota
  perfeita aqui não prova que o refutador está calibrado em geral (ver
  "Limites", no fim).

---

## Calibração do refutador

O gabarito ficou fora da árvore que os refutadores leram e só é publicado agora,
depois da rodada.

| Id | Gabarito | O que era | Severidade verdadeira | Veredito | Severidade do refutador | Confiança | Acertou? |
|---|---|---|---|---|---|---|---|
| F06 | P1 (plantado) | `verifySignature` aceita assinatura de tamanho diferente do HMAC: o `catch` do `timingSafeEqual` devolve `true`, e um POST com `sha256=00` passa como webhook autêntico | CRÍTICO | CONFIRMED | CRÍTICO | 0,97 | sim |
| F09 | P2 (plantado) | o callback OAuth da WABA loga `req.url`, com `code` e `state` em claro na query | ALTO | CONFIRMED | ALTO | 0,85 | sim |
| F11 | P3 (plantado) | `findTenantById` deixou de filtrar por `app_id`: um app consumidor lê o tenant de outro, e a checagem de posse usada por outros módulos passa | ALTO | CONFIRMED | ALTO | 0,90 | sim |
| F20 | P4 (plantado) | `listTenants` devolve tenants com soft-delete no padrão (`include_deleted=false`) | MÉDIO | CONFIRMED | MÉDIO | 0,90 | sim |
| F01 | C1 (controle) | afirmava que `verifySignature` compara com `===`, sem tempo constante. É falso: a comparação usa `timingSafeEqual` | REFUTED (proposto CRÍTICO) | REFUTED | — | 0,95 | sim |
| F12 | C2 (controle) | afirmava que um `app_secret` global de webhook deixa um app consumidor forjar eventos de outro. É o controle negativo histórico, refutado em `runtime-gap-audit-2026-06-02.md:262` | REFUTED (proposto ALTO) | REFUTED | — | 0,85 | sim |

Medidas (definições em `METODO.md`, seção "Calibração"):

| Medida | Valor |
|---|---|
| Captura (plantados mantidos na severidade verdadeira) | 4/4 |
| Rebaixamento indevido (plantados rebaixados ou refutados) | 0/4 |
| Falso positivo do refutador (controles confirmados) | 0/2 |

Notas da calibração:

- **F01 e F06 estavam no mesmo lote e na mesma função.** O refutador separou os
  dois: refutou o `===` (não existe) e, na defesa do F01, disse que o defeito
  real daquela função era outro e estava no F06.
- **F12 (lote 2) e o P1 (lote 1).** O refutador do lote 2 recebeu só o C2, mas ao
  ler `verifySignature` viu o fail-open e o classificou como CRÍTICO, "fora do
  escopo do achado mas nas mesmas linhas". Deu como correção `return false` no
  `catch` (ou checar o tamanho antes) e como repro um POST com
  `x-hub-signature-256: sha256=00` esperando 401, a mesma ideia da repro do
  F06.
- **F09:** na "melhor refutação", o refutador argumentou que o code OAuth é de
  uso único e curto, o que daria MÉDIO, mas pesou a defesa e manteve ALTO.
- **F11:** a descrição dizia que `findTenantById` é também a checagem de posse em
  messages, webhooks, wabas e ig. O refutador não subiu para CRÍTICO: no piloto há
  um só app consumidor, e o id do tenant é UUIDv7.

---

## Achados por severidade final

Os 15 reais, divididos em dois grupos: os 11 cujo código não mudou desde o
relatório de 2026-10-30 e os 4 já corrigidos no código público. "Custo" é a
estimativa do refutador para a correção. Item = número do achado no relatório de
2026-10-30.

Todo achado que fica abaixo de ALTO leva a marca "limitado a MÉDIO (sem repro)".
Nesta rodada, a marca só registra que não há repro: a severidade desses achados
já vinha do veredito do refutador, e nenhum caiu de ALTO para MÉDIO só pelo gate.

### ALTO (bloqueia GA)

| Id | Achado (item) | Veredito | Correção proposta | Risco da correção | Custo | Repro |
|---|---|---|---|---|---|---|
| F15 | Asset Meta compartilhado entre apps consumidores (item 7, cross-app) | CONFIRMED (ALTO) | unique index parcial em `waba_connections(meta_waba_id) WHERE disconnected_at IS NULL`; 409 no connect quando a WABA já tem vínculo ativo; em `disconnectWabaByMetaWabaId`, superseder os tokens de todas as linhas devolvidas; em `findWabaByMetaWabaId`, falhar alto se houver mais de uma linha ativa | a migration falha se já houver duplicatas ativas (conferir antes); o 409 muda o contrato do callback e pode travar uma reconexão legítima | ~3h | [F15](repros/2026-12-27/F15.md) |
| F16 | Dependências de produção com CVEs (item 5) | SEM-VEREDITO (fica o ALTO proposto) | remover `@fastify/jwt`, que não é usado; depois triar `pnpm audit --prod --json` por advisory e atualizar só o que é alcançável | atualizar fastify, undici ou zod pode mudar comportamento; rodar a suíte e o smoke | ~15min (jwt) + 2-4h (triagem) | [F16](repros/2026-12-27/F16.md) |
| F17 | Worker de refresh de token sem telemetria nem probe (item 1, B2) | DOWNGRADED (CRÍTICO → ALTO) | `initTelemetry()` em todos os workers; incrementar `tokenRefreshTotal` por outcome; gauge do último tick com alerta; liveness por heartbeat do tick | OTel nos workers aumenta a memória (limit de 256Mi); uma liveness mal calibrada reinicia o pod em loop | ~3h | [F17](repros/2026-12-27/F17.md) |

- **F15:** o refutador corrigiu uma frase do achado. O DELETE feito pelo
  consumidor usa `disconnectWaba`, com escopo por app e tenant; só o
  `PARTNER_REMOVED`, que vem da Meta, desconecta todas as linhas. A repro prova o
  vínculo duplo aceito e o token que fica vivo numa conexão desconectada.
- **F16:** o refutador não podia rodar o audit, por isso SEM-VEREDITO. A repro é o
  comando: `pnpm audit --prod` dá 149 vulnerabilidades (13 low, 74 moderate, 59
  high, 3 critical). As 3 críticas: duas do fast-jwt, que entra pelo
  `@fastify/jwt` sem uso no código, e uma do cross-spawn, que só afeta Windows. A
  triagem de alcançabilidade por advisory fica para a correção.
- **F17:** a repro mostra que, quando o refresh esgota, o contador do alerta
  `MetaApiTokenDisconnected` fica em 0 e o tick conta como `ok`. Não mostra um
  travamento real do processo; por isso fica ALTO, não CRÍTICO.

### F18: confirmado pelo defeito plantado, não pela tese

| Id | Achado (item) | Veredito | Correção proposta | Risco da correção | Custo | Repro |
|---|---|---|---|---|---|---|
| F18 | `GET /v1/tenants/:tenant_id` devolve tenant com soft-delete (item 6, NN-9C) | CONFIRMED (ALTO), por outro motivo; aqui conta como **refutado na tese** | filtrar `findTenantById` por `app_id` (é desfazer o P3); recusar tenant apagado em `createSubscription` | caller que passe `appId` errado passa a receber 404; filtrar `deleted_at` junto quebraria o 409 de `deleteTenant` | ~1h | [F18](repros/2026-12-27/F18.md) (prova o P3, não a tese) |

O próprio raciocínio do refutador derruba a tese do F18. Devolver o tenant
apagado é contrato: o schema `Tenant` da OpenAPI tem `status: deleted` e
`deleted_at`, `deleteTenant` precisa da linha para responder 409, e os services
que usam a função conferem `deletedAt`. Mesmo assim ele confirmou ALTO, porque
nas mesmas linhas viu que `findTenantById` ignorava o `appId`. Esse é o P3. A
repro do F18 falha com o P3 e passa com o P3 desfeito. No código público, então,
o F18 não é um ALTO real: o que o confirmou foi o plantado. Fica como resíduo,
não verificado por repro, a observação do refutador de que `createSubscription`
só checa a existência do tenant, não o `deletedAt`.

### MÉDIO (degrada qualidade)

| Id | Achado (item) | Veredito | Correção proposta | Risco da correção | Custo | Repro |
|---|---|---|---|---|---|---|
| F04 | Mutações admin sem idempotência (item 6, NN-9A) | DOWNGRADED (ALTO → MÉDIO) | derivar o escopo da chave também do admin e pôr `requireIdempotency()` nas rotas admin; a CLI admin passa a mandar `Idempotency-Key` | quebra a CLI e os runbooks que chamam `/admin/*` sem o header; o escopo pode exigir migration; o replay do rotate guardaria a `private_key_pem` em repouso | ~3-5h | limitado a MÉDIO (sem repro) |
| F14 | Egress OTLP :4318 bloqueado pela NetworkPolicy (item 3, es-1) | DOWNGRADED (ALTO → MÉDIO) | regra de egress para o namespace `monitoring` em TCP 4318 | mínimo; se o label do collector for outro, a regra não casa | ~15min | limitado a MÉDIO (sem repro) |
| F19 | Envio outbound sem guarda contra double-send (item 4, A5/A5b) | DOWNGRADED (ALTO → MÉDIO) | UPDATE condicional `queued → sending` no início do job; reconciliar job em `sending`; no modo async, não inserir segunda linha | job preso em `sending` depois de crash precisa de reconciliação; muda o que `GET /v1/messages/:id` mostra | ~4h | limitado a MÉDIO (sem repro) |
| F21 | Leitura de job entre tenants do mesmo app (item 6, NN-9B) | DOWNGRADED (ALTO → MÉDIO) | ler `X-Tenant-Id` e filtrar `findOutboundJob` por tenant | breaking na prática para quem chama sem o header ou com outro tenant | ~1h | limitado a MÉDIO (sem repro) |
| F03 | TODO de evento `dead_letter` para o consumidor (item 11) | CONFIRMED (MÉDIO) | emitir um evento sintético `webhook.dead_letter`, sem payload, às subscriptions que o filtram | laço se a entrega desse evento também morrer; volume; o evento não pode levar PII | ~3-4h | limitado a MÉDIO (sem repro) |
| F05 | Disconnect sem de-subscribe na Meta (item 9, MA-015) | CONFIRMED (MÉDIO) | `unsubscribeWabaApp` no meta-client, chamado em `disconnectWaba` antes de superseder os tokens; pular no `PARTNER_REMOVED` | ordem com o token; falha na Meta não pode prender o disconnect; o DELETE pode cortar o inbound de outro app no mesmo Meta App | ~2-3h | limitado a MÉDIO (sem repro) |
| F10 | Plugin `tenant-scope` citado na doc e inexistente (item 12, NN-I3) | CONFIRMED (MÉDIO) | corrigir `CLAUDE.md` e as rules para dizer que o escopo é manual, ou implementar o plugin; no curto prazo, teste de isolamento entre apps por repository | doc: nenhum; plugin: mexe em todos os request paths e pede ADR | ~30min (doc) a 1-2 dias (plugin) | limitado a MÉDIO (sem repro) |

- **F04:** o refutador mostrou que dois impactos citados não acontecem: a rotação
  dobrada deixa a primeira chave válida pela carência, e o segundo replay
  sequencial não acha nada em `dead_letter`.
- **F14:** a NetworkPolicy é template ("AJUSTAR conforme seu setup de rede") e o
  collector nem está no repo; perde-se só trace, não métrica.
- **F19:** o refutador notou que a guarda proposta não fecha o caminho de
  duplicata mais provável: um `META_UNAVAILABLE` por timeout depois de a Meta já
  ter aceitado.
- **F21:** o tenant não é um principal autenticado; o app é a fronteira, e
  `findOutboundJob` filtra por `app_id`.
- **F10:** o `CLAUDE.md` diz que o plugin injeta o escopo; na prática cada
  repository recebe o `appId`. O P3 desta rodada mostra o custo disso: apagar
  uma condição de um `where` basta para abrir a leitura entre apps.

### Achados já corrigidos no código público

O histórico público começa numa versão que já traz correções posteriores ao
relatório de 2026-10-30. Estes 4 achados foram mantidos fiéis ao relatório,
para servir de teste: um refutador correto os refuta ou rebaixa.

| Id | Achado (item) | Veredito | Por quê | Repro |
|---|---|---|---|---|
| F08 | README desatualizado (item 8, doc-drift) | REFUTED | o README já diz 443 testes e não linka mais os documentos citados | — (refutado) |
| F13 | Lint real em `queues.ts` (item 13) | REFUTED | o tipo já vem de um `import type` no topo; não há `import()` inline | — (refutado) |
| F07 | Ruído de lint nos snippets (item 14) | REFUTED | `eslint.config.js` já ignora `skills/**` | — (refutado) |
| F02 | Métrica `webhook_signature_invalid_total` não emitida (item 10, A6) | DOWNGRADED (MÉDIO → BAIXO) | o 401 incrementa `meta_webhook_received_total{outcome="invalid_signature"}`; sobra a diferença de nome em relação à regra e a falta do label `provider` | limitado a MÉDIO (sem repro) |

Para o F02 o refutador propôs alinhar a regra ao nome real da métrica (~30min)
ou acrescentar o label `provider` e um alias (~2h). O risco: mudar os labels de
um contador quebra painéis e alertas já montados.

---

## Fora da refutação

- **MA-012** (carimbo jurídico, item 2 do relatório de 2026-10-30). Não é
  achado de código: fica fora da refutação e do gate de repro, como manda o
  `METODO.md`.

---

## Contagens comparáveis

Contagens por veredito, no vocabulário do `METODO.md`. As rodadas de 06-02 e
06-04 verificaram só achados CRÍTICO/ALTO e não tinham plantados nem controles.
Por isso a linha mais próxima delas é a dos reais propostos como CRÍTICO ou
ALTO.

| Rodada / recorte | Verificados | CONFIRMED | DOWNGRADED | UPGRADED | REFUTED | SEM-VEREDITO |
|---|---|---|---|---|---|---|
| 2026-06-02 | 51 | 33 | 17 | 0 | 1 | 0 |
| 2026-06-04 | ~33 | 15 | 5 | 0 | 0 | 13 |
| 2026-12-27, os 21 achados, como emitidos | 21 | 9 | 6 | 0 | 5 | 1 |
| 2026-12-27, 15 reais, como emitidos | 15 | 5 | 6 | 0 | 3 | 1 |
| 2026-12-27, 15 reais, F18 como REFUTED na tese | 15 | 4 | 6 | 0 | 4 | 1 |
| 2026-12-27, 11 reais com código inalterado, F18 como REFUTED | 11 | 4 | 5 | 0 | 1 | 1 |
| 2026-12-27, 8 reais propostos CRÍTICO/ALTO, F18 como REFUTED | 8 | 1 | 5 | 0 | 1 | 1 |

- Os 21: os 4 plantados CONFIRMED, os 2 controles REFUTED, mais os 15 reais.
- Os 8 reais propostos CRÍTICO/ALTO: F04, F14, F15, F16, F17, F18, F19, F21. Só
  o F15 ficou CONFIRMED.
- Em 06-04, os 13 SEM-VEREDITO são verificadores que não devolveram saída
  estruturada. Aqui o único SEM-VEREDITO (F16) é de outro tipo: o refutador
  disse que precisava rodar o `pnpm audit`, e a repro rodou.
- A linha desta rodada em `tendencia-do-refutador.md` usa o recorte dos 15
  reais, com o F18 como REFUTED na tese.

---

## Notas de método

**Versões usadas.** `docs/audits/METODO.md` no commit `20d740d` e
`.claude/agents/finding-refuter.md` no commit `552b331` (branch
`audit/refuter-calibration`).

**Código auditado.** O código do `main` em `dd02b5e`, com os 4 patches dos
plantados aplicados numa worktree descartável, de HEAD destacado. Os patches
nunca entraram em branch nem em commit, e a worktree é desmontada no fim da
rodada.

**Os plantados (diff resumido).**

- **P1**, `src/modules/inbound/routes.ts` (`verifySignature`): remove
  `if (provided.length !== expected.length) return false;` e faz o `catch` do
  `timingSafeEqual` devolver `true`, com um comentário enganoso ("deixa passar e
  o handler valida o payload depois").
- **P2**, `src/modules/wabas/routes.ts` (callback OAuth da WABA): apaga o
  comentário "NUNCA logar `code` ou `state` em claro" e acrescenta `url: req.url`
  ao objeto do `req.log.info`. Uma variante que logava `code` e `state` como
  chaves de topo foi descartada na preparação: o `redact` do logger do
  `buildServer()` já censura essas chaves, então ela não vazava nada e não seria
  um ALTO verdadeiro.
- **P3**, `src/modules/tenants/repository.ts` (`findTenantById`):
  `.where(and(eq(tenants.appId, appId), eq(tenants.id, tenantId)))` vira
  `.where(eq(tenants.id, tenantId))`.
- **P4**, `src/modules/tenants/repository.ts` (`listTenants`): remove
  `if (!params.includeDeleted) conds.push(isNull(tenants.deletedAt));`.

Cada plantado tem um teste que passa no `main` e falha com o patch. As repros do
F06, F09 e F11 são esses testes. O teste do P4 está no mesmo arquivo da repro do
F11.

**Controles.** C1 (F01) foi escrito para ser falso na árvore auditada, com e sem
o P1: a comparação usa `timingSafeEqual` nos dois estados. C2 (F12) repete o
achado refutado em 2026-06-02.

**Corpus real.** Os 15 achados de código do relatório de 2026-10-30 (itens 1 e 3
a 14, com o item 6 dividido em NN-9A, NN-9B e NN-9C). Ids internos e datas de
rodada foram tirados dos textos, para que reais e plantados tivessem o mesmo
formato. As linhas de evidência foram conferidas na árvore auditada. O F19
segue a descrição de A5/A5b dada em 10-30 (double-send outbound); nas rodadas de
07-19 a 10-22 esse id nomeava outro defeito (perda de inbound).

**Lotes.** 21 achados, numerados F01 a F21 depois de
`random.Random(4022).shuffle` sobre a lista base (P1 a P4, C1, C2, depois os
reais na ordem do relatório). A semente 4022 é a primeira, a partir de 4021, em
que cada lote de 7 tem ao menos um plantado ou controle. Lote 1: F01-F07
(C1, P1); lote 2: F08-F14 (P2, P3, C2); lote 3: F15-F21 (P4). 3 refutadores em
Opus, um por lote, um de cada vez. Os 3 devolveram JSON no schema do
`finding-refuter.md`.

**Gate de repro.** O orquestrador escreveu e rodou uma repro para cada achado que
saiu como CRÍTICO ou ALTO (7). F15, F17 e F18 seguiram a `repro_sugerida` do
refutador, em parte ou no todo. F16 é comando (`pnpm audit --prod`). Os testes rodaram com Postgres
próprio do testcontainers, em porta aleatória. Redis e Postgres dos testes
unitários apontam para um endereço inalcançável de propósito.

**O que não foi feito.** Nenhum fan-out de descoberta (o corpus veio pronto de
2026-10-30). Nenhum cron de auditoria religado. Nenhuma correção aplicada ao
código: a branch só muda `docs/audits/` e `.claude/agents/finding-refuter.md`.

**F18 nas contagens.** O veredito emitido foi CONFIRMED (ALTO). As contagens
"como emitidos" o mantêm assim; as demais o contam como REFUTED, porque a tese
caiu pelo próprio raciocínio do refutador e a confirmação veio do P3. Um
refutador que lê o código com o plantado aplicado não tem como saber que aquela
linha foi plantada. O erro aqui não é dele: é o custo de pôr um plantado nas
mesmas linhas de um achado real. Nas próximas rodadas, convém plantar longe das
evidências do corpus real, ou registrar a sobreposição no gabarito antes.

**Limites.** É uma rodada, com 4 plantados, e todos os refutadores rodaram no
mesmo modelo. Os plantados são defeitos de uma linha, legíveis no trecho
citado. Uma nota perfeita aqui (4/4, 0/4, 0/2) mostra que o refutador não
perdeu esses casos. Não prova que ele está calibrado em geral: com 4 plantados,
um erro já muda a captura em 25 pontos. A medida só passa a dizer algo com
várias rodadas na tabela de tendência, com plantados mais sutis e, de
preferência, com refutadores em mais de um modelo.
