# MA-016: meta-api exposes analytics endpoints (conversation + template)

**Status:** Proposed
**Date:** 2026-06-02
**Decision maker(s):** Bernard Tavares (founder), Bevox team
**Reviewer(s):** —
**Blocks:** the **Cleanup** sub-project of the bevox-direct → meta-api migration
(the "zero `graph.facebook.com`" criterion). It does **not** block Foundation/Dispatch.

---

> **Intent/backlog ADR.** It records the *direction* decision (meta-api gains
> analytics) to unblock planning of the bevox-direct migration. The
> **concrete design is left to the spec**: see "Scope left to the spec".

## Context

ADR-012 (bevox-knowledge) establishes meta-api as the **single gateway** to Meta:
no Bevox consumer talks to `graph.facebook.com` directly. Today meta-api
**exposes no analytics**: zero insights/metrics endpoints.

The **bevox-direct** consumer still reads **directly from the Graph API**, in a daily job, from two
endpoints: `conversation_analytics` (cost/conversations) and `template_analytics`
(template quality/usage), in `apps/api/src/services/metrics.service.ts` +
`jobs/metrics-sync.job.ts`.

The migration of bevox-direct to meta-api (PRD `2026-05-07-bevox-meta-api-migration-prd.md`)
has a **Cleanup** sub-project that **drops the Meta token** from bevox-direct and
requires "zero `graph.facebook.com`". Without analytics in meta-api, bevox-direct either
(a) loses its analytics reads (no token), or (b) keeps a token just for
that, violating ADR-012 and re-introducing token custody. Neither is
acceptable.

## Alternatives considered

### Option A: meta-api exposes read-only analytics (chosen)

meta-api gains read-only, multi-tenant endpoints that pass through the
Graph API Analytics (conversation + template), scoped by tenant/WABA and
using the WABA's encrypted token (MA-008). The consumer calls meta-api, not Meta.

**Pros:**
- Closes the Cleanup's "zero `graph.facebook.com`" criterion without losing analytics.
- Preserves token non-custody in bevox-direct (the core gain of the migration).
- Keeps the ADR-012 boundary (single gateway) consistent.

**Cons:**
- A new module in meta-api: non-trivial work.

### Option B: bevox-direct keeps a Meta token for analytics only

Keep a read-only Meta token in bevox-direct, used only for the two
analytics endpoints, and don't migrate that part.

**Pros:**
- Zero work in meta-api.

**Cons:**
- Violates ADR-012 (a consumer talking directly to the Graph API).
- Re-introduces token custody/rotation in bevox-direct, exactly what the
  migration eliminates.
- Leaves the Cleanup's "zero `graph.facebook.com`" criterion permanently open.

## Decision

**meta-api will expose read-only, multi-tenant analytics endpoints,
scoped by tenant/WABA, passing through the Graph API Analytics
(conversation analytics + template analytics) and using the WABA's encrypted token
(MA-008), replacing direct Graph consumption by the consumers.**

The exact shape of the endpoints, parameters and caching strategy are left to the spec.

### Scope left to the spec (not decided here)

- Pure passthrough vs. persistence/cache with a TTL: Meta analytics has latency and cost.
- Endpoint shape (e.g. `GET /v1/tenants/{id}/wabas/{waba_id}/analytics/conversations`
  and `.../analytics/templates`) + parameters (range, granularity, metrics/dimensions).
- Rate limiting and scoping; reuse of the WABA's encrypted token (MA-008).
- Redaction/PII in the returned metrics.

## Consequences

### Positive

- Closes the "zero `graph.facebook.com`" criterion of the bevox-direct Cleanup.
- Keeps the token non-custody gain in the consumer.
- Reinforces the single-gateway boundary (ADR-012).

### Negative / accepted risks

- **A new read surface on Meta**: build + maintenance cost, and it
  exposes meta-api to Meta Analytics quotas/latency (which differ from the
  messaging hot path). Accepted: it's the price of honouring ADR-012; mitigation (cache/TTL)
  is left to the spec.
- **Decrypts the WABA token outside the messaging hot path** (MA-008): analytics
  becomes one more path that decrypts `access_token` in memory. It must be checked against the
  CLAUDE.md §4.4 invariant (token never in logs/responses/Sentry): the token must
  remain a function-scoped local variable and the Meta call must go through
  `serializeErrorRedacted`. A check against `.claude/rules/secrets-never-log.md`
  is mandatory in the spec/implementation PR.
- **PII in the metrics**: Meta analytics may carry sensitive dimensions; payload
  redaction/allowlisting is an explicit requirement for the spec (never
  return a raw dimension without an allowlist).

### Neutral

- It gates the **Cleanup** (the last sub-project of the migration), not Foundation/Dispatch,
  so it can be built in parallel without blocking the early phases.

## Implementation plan

1. Write the design spec (endpoints, parameters, cache/TTL, rate limiting,
   redaction): this settles the questions "left to the spec".
2. Implement the (read-only) `analytics` module following the spec.
3. Migrate bevox-direct's `metrics-sync.job.ts` to consume meta-api.
4. Close the "zero `graph.facebook.com`" criterion in the Cleanup + drop the Meta token
   from bevox-direct.

## References

- ADR-012 (gateway boundary, bevox-knowledge).
- bevox-direct → meta-api migration PRD
  (`bevox-knowledge/35_specs/bevox-direct/2026-05-07-bevox-meta-api-migration-prd.md`).
- ADR MA-008: Meta token encryption (reuse of the WABA's encrypted token to call
  Graph analytics).
- ADR MA-004: Multi-WABA per tenant (tenant/WABA scoping).
- `.claude/rules/secrets-never-log.md` (§4.4 check: token + PII redaction).
