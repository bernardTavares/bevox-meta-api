# Método das auditorias de runtime

Este documento é a fonte do método. Cada relatório em `docs/audits/` cita a versão
deste arquivo que usou (hash do commit). Mudança de método entra por PR, com o
motivo, para que a tendência entre rodadas continue explicável.

## Fases

1. **Descoberta:** auditores (`.claude/agents/*-auditor.md`, `contract-guardian`)
   produzem achados com severidade, evidência (arquivo:linha) e impacto.
2. **Refutação:** cada achado CRÍTICO ou ALTO vai para o refutador
   (`.claude/agents/finding-refuter.md`), em lotes, sem saber quais achados são
   de calibração.
3. **Repro:** o orquestrador escreve e roda uma reprodução para cada achado que
   sai da refutação como CRÍTICO ou ALTO.
4. **Relatório:** severidade final, tabela de calibração e uma linha nova em
   `docs/audits/tendencia-do-refutador.md`.

## Severidade

- CRÍTICO: bloqueia o piloto (servir um consumidor real e webhooks Meta reais com segurança).
- ALTO: bloqueia GA.
- MÉDIO: degrada qualidade ou confiança.
- BAIXO: higiene.

## Vereditos do refutador

| Veredito | Significado |
|---|---|
| CONFIRMED | o achado vale na severidade proposta |
| DOWNGRADED | o achado vale, mas numa severidade menor (dizer qual) |
| UPGRADED | o achado vale numa severidade maior (dizer qual) |
| REFUTED | o achado é falso: a evidência não mostra o problema |
| SEM-VEREDITO | o refutador não conseguiu decidir ou não devolveu saída estruturada |

Relatórios antigos usam ADJUSTED (07-04). Na tabela de tendência, ADJUSTED para
baixo conta como DOWNGRADED e para cima como UPGRADED.

## Regra de repro

Um achado só fica CRÍTICO ou ALTO com uma reprodução: um teste que falha no
código auditado ou um comando que mostra o problema, com a saída guardada em
`docs/audits/repros/<data>/<id>.md`. Sem reprodução, a severidade final fica
limitada a MÉDIO, com a marca "limitado a MÉDIO (sem repro)". Achado que não é de
código (jurídico, processo) não entra na refutação nem no gate; o relatório o
lista à parte.

## O que o refutador devolve

Para cada achado: veredito, severidade que ele daria, a melhor tentativa de
refutar, a melhor defesa do achado, a correção que proporia, o que essa correção
pode quebrar, o custo estimado, uma repro sugerida e a confiança (0 a 1). O
refutador não recebe a ordem "na dúvida, refute": ele pesa os dois lados.

## Calibração

Cada rodada de refutação mistura aos achados reais:

- de 3 a 5 **bugs plantados**: defeitos reais injetados numa cópia descartável do
  código (nunca em branch nem no `main`), cada um com severidade conhecida e um
  teste que passa no `main` e falha com o defeito;
- 1 ou 2 **controles negativos**: achados falsos de veredito conhecido.

Os achados recebem ids opacos e ordem embaralhada. O gabarito fica fora da árvore
que o refutador lê. Depois da rodada, o relatório publica cada plantado e cada
controle com o veredito recebido.

Medidas:

- **captura:** plantados mantidos na severidade verdadeira / total de plantados;
- **rebaixamento indevido:** plantados rebaixados ou refutados / total de plantados;
- **falso positivo do refutador:** controles confirmados / total de controles.
