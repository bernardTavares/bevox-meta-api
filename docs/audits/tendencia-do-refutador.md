# Tendência do refutador

Uma linha por rodada de auditoria. Vocabulário e medidas: `docs/audits/METODO.md`.
As rodadas anteriores a 2026-12-27 não tinham bugs plantados
nem controles: as colunas de calibração ficam "—" nelas.

| Rodada | Verificados | CONFIRMED | DOWNGRADED | UPGRADED | REFUTED | SEM-VEREDITO | Captura dos plantados | Rebaixamento indevido | Controles confirmados | Instrução do refutador |
|---|---|---|---|---|---|---|---|---|---|---|
| 2026-06-02 | 51 | 33 | 17 | 0 | 1 | 0 | — | — | — | cada verificador instruído a refutar |
| 2026-06-04 | ~33 | 15 | 5 | 0 | 0 | 13 | — | — | — | cada verificador instruído a refutar |
| 2026-07-04 | 87 | 17 (anotados) | 12 (anotados) | não registrado | 0 | não registrado | — | — | — | cético instruído a refutar |
| 2026-07-17 | 12 | 9 | 1 | 0 | 2 | 0 | — | — | — | cético instruído a refutar, "default REFUTED" |
| 2026-07-19 | não registrado | não registrado | não registrado | não registrado | 0 | não registrado | — | — | — | auditores re-derivam do código, default-céticos; net-new verificado pelo orquestrador |
| 2026-07-20 | não registrado | não registrado | não registrado | não registrado | 0 | não registrado | — | — | — | auditores re-derivam do código, default-céticos; net-new verificado pelo orquestrador |
| 2026-07-21 | não registrado | não registrado | não registrado | não registrado | 0 | não registrado | — | — | — | auditores re-derivam do código, default-céticos, e propõem rebaixamentos |
| 2026-07-22 | não registrado | não registrado | não registrado | não registrado | 0 | não registrado | — | — | — | auditores re-derivam do código e tentam refutar os anchors da rodada anterior |
| 2026-10-21 | não registrado | não registrado | não registrado | não registrado | 0 | não registrado | — | — | — | 6 agentes com mandato de refutar os anchors |
| 2026-10-22 | não registrado | não registrado | não registrado | não registrado | 0 | não registrado | — | — | — | 2 agentes com mandato de refutar os anchors |
| 2026-10-23 | sem passe de refutação | — | — | — | — | — | — | — | — | nenhuma: fan-out não executado |
| 2026-10-24 | sem passe de refutação | — | — | — | — | — | — | — | — | nenhuma: fan-out não executado |
| 2026-10-25 | sem passe de refutação | — | — | — | — | — | — | — | — | nenhuma: fan-out não executado |
| 2026-10-26 | sem passe de refutação | — | — | — | — | — | — | — | — | nenhuma: fan-out não executado |
| 2026-10-27 | sem passe de refutação | — | — | — | — | — | — | — | — | nenhuma: fan-out não executado |
| 2026-10-28 | sem passe de refutação | — | — | — | — | — | — | — | — | nenhuma: fan-out não executado |
| 2026-10-29 | sem passe de refutação | — | — | — | — | — | — | — | — | nenhuma: fan-out não executado |
| 2026-10-30 | sem passe de refutação | — | — | — | — | — | — | — | — | nenhuma: agentes não invocados |
| 2026-12-27 | 15 reais (+4 plantados, +2 controles) | 4 | 6 | 0 | 4 (inclui F18, ver nota) | 1 | 4/4 | 0/4 | 0/2 | `finding-refuter.md` (`552b331`): pesa refutação e defesa, sem "default REFUTED"; lotes cegos com plantados e controles |

## Como ler a tabela

- **não registrado:** o relatório não traz esse número. Nenhum valor foi estimado.
- **sem passe de refutação:** nenhum agente separado do orquestrador verificou os
  achados; nessas linhas as contagens ficam "—" porque não houve o que contar.
- **0 por soma:** quando o relatório dá o total e as outras contagens, a célula
  que fecha a soma vale 0 (ex.: 06-02, 33 + 17 + 1 = 51).
- De 07-19 a 10-22 não houve um passe de refutação com contagem por veredito: os
  auditores re-derivaram o corpus do código e o relatório registra só "0
  refutado" nos anchors CRÍTICO/ALTO. As mudanças de severidade dessas rodadas
  foram decididas pelo orquestrador e estão nas notas abaixo, fora das colunas.

## Notas por rodada

Linhas citadas como `arquivo:linha` em `docs/audits/runtime-gap-audit-<rodada>.md`.

- **2026-06-02** (`:25`, `:260`, `:262`): 51 achados CRÍTICO/ALTO verificados,
  33 CONFIRMED, 17 DOWNGRADED, 1 REFUTED. UPGRADED e SEM-VEREDITO por soma. O
  refutado (HMAC com segredo global) é o controle negativo histórico.
- **2026-06-04** (`:55`, `:345-346`, `:348-353`): o relatório diz "~33"
  CRÍTICO/ALTO abertos; 20 vereditos completaram (15 CONFIRMED, 5 DOWNGRADED, 0
  REFUTED) e 13 verificadores não emitiram saída estruturada. Esses 13 ficaram na
  severidade do auditor. UPGRADED por soma dos 20.
- **2026-07-04** (`:15`, `:21`, `:211`, corpo `:25-131`): o resumo diz que os 87
  achados passaram pelo verify, com 0 refutados; as notas de método dizem verify
  "por achado CRÍTICO/ALTO". O relatório não dá total por veredito. As contagens
  da tabela são das anotações `verify` no corpo: 17 CONFIRMED e 12 ADJUSTED, todos
  para baixo (coex-1 recebeu as duas, uma por finder). Os demais achados não têm
  veredito anotado.
- **2026-07-17** (`:16`, `:72`, `:93`, `:100`, `:186`): 12 candidatos net-new. O
  relatório diz "10 confirmados, 2 refutados", mas um dos 10 (net-new #8) foi
  "ajustado de MÉDIO→BAIXO no verify" (`:93`): aqui conta como DOWNGRADED. Um
  refutado vem como "REFUTED/ADJUSTED (não-real)" (`:100`) e conta como REFUTED.
  A re-verificação do corpus por 5 auditores (37 achados, todos confirmados,
  `:111`) não foi passe de refutação e fica fora da linha.
- **2026-07-19** (`:19`, `:114-116`, `:187-188`, `:200`): "0 refutados, 0 drift"
  nos anchors do corpus. A verificação adversarial do net-new foi feita pelo
  orquestrador, não delegada: ~17 net-new confirmados (+2 menores) e 2
  candidatos descartados. Um agente falhou e foi relançado (`:190`).
- **2026-07-20** (`:176`, `:223`, `:225`, `:236`): "0 anchor refutado". Duas
  divergências de severidade entre auditor e orquestrador ficaram registradas: em
  es-1 o orquestrador manteve ALTO onde o auditor dava CRÍTICO; em phone_numbers,
  MÉDIO no piloto e ALTO em GA onde o auditor dava ALTO. Uma correção ao corpus
  (F9).
- **2026-07-21** (`:51`, `:245-248`, `:257`): "0 refutado". O orquestrador
  rejeitou um rebaixamento de A5 proposto por um auditor e elevou es-1 de ALTO a
  CRÍTICO. Três correções ao corpus: uma para LATENTE e duas para não-gap.
- **2026-07-22** (`:24`, `:306-309`, `:318`): "0 refutado"; o rebaixamento de A5
  foi rejeitado de novo. es-1 foi rebalanceado: segue CRÍTICO no código, mas
  provavelmente inerte em produção. Quatro correções ao corpus.
- **2026-10-21** (`:7`, `:17`, `:321-322`, `:333`): "0 anchor refutado" nos
  CRÍTICO/ALTO. Três correções ao corpus, todas refutações (NN2, NN6 e CVEs por
  alcançabilidade). Dois achados de tenancy foram rebaixados de ALTO para
  defense-in-depth.
- **2026-10-22** (`:29`, `:259-260`, `:271`): 2 agentes, "0 refutado, 0 drift".
  Três correções ao corpus, entre elas a liveness de um CRÍTICO rebaixada (o
  defeito segue CRÍTICO).
- **2026-10-23 a 2026-10-29** (10-23 `:53`; 10-24 `:56`; 10-25 `:58`; 10-26
  `:88`; 10-27 `:224`; 10-28 `:227`; 10-29 `:232`): "Fan-out NÃO executado — por
  desenho". A verificação foi só do orquestrador, em primeira mão.
- **2026-10-30** (`:113`, `:257`): agentes locais não invocados; achados carregados das
  rodadas anteriores, sem re-derivação.
- **2026-12-27** (`runtime-gap-audit-2026-12-27.md`, seções "Calibração do
  refutador" e "Contagens comparáveis"): rodada de calibração, só da etapa de
  refutação, sobre os 15 achados de código de 10-30 misturados a 4 plantados e 2
  controles, em 3 lotes de 7. As colunas de veredito contam só os 15 reais; os 21
  achados, como emitidos, dão 9 CONFIRMED, 6 DOWNGRADED, 0 UPGRADED, 5 REFUTED e
  1 SEM-VEREDITO. O F18 saiu CONFIRMED (ALTO), mas por um defeito que é o
  plantado P3, nas mesmas linhas; a tese do próprio F18 caiu pelo raciocínio do
  refutador. Aqui ele conta como REFUTED; como emitido, a linha seria 5
  CONFIRMED e 3 REFUTED. Entre os 15 reais, 4 já estavam corrigidos no código
  público (3 REFUTED, 1 DOWNGRADED para BAIXO), o que é o resultado certo. O
  SEM-VEREDITO (F16, CVEs) é do refutador que pediu o `pnpm audit`, não de saída
  ausente como em 06-04. Para comparar com 06-02 e 06-04, que só verificavam
  CRÍTICO/ALTO: os 8 reais propostos CRÍTICO/ALTO dão 1 CONFIRMED, 5 DOWNGRADED,
  1 REFUTED (F18) e 1 SEM-VEREDITO.
