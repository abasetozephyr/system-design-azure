# Distributed rate limiter — system design and Azure deployment

A worked design for a rate limiter that sits on every request of a public API platform: 25,000 paying customers, 120,000 API keys, 40,000 decisions/s at peak, three regions. The running example is an API platform, but §1–§15 are the general discipline: requirements, estimation, contracts, the state layer, partitioning, clocks, the bound on over-admission, algorithms, failure. §16 maps it to concrete Azure services.

Companions: [`azure-request-flow.html`](azure-rate-limiter-flow.html) animates every path described here; [`azure-deployment-design.md`](azure-deployment-design.md) reviews the same workload against the five Azure Well-Architected Framework pillars and lays out the deployment; [`simulator/`](simulator) is a runnable model of the full request path.

---

## Contents

1. [Problem and scope](#1-problem-and-scope)
2. [Requirements](#2-requirements)
3. [Estimation](#3-estimation-back-of-the-envelope)
4. [High-level architecture](#4-high-level-architecture)
5. [Request paths](#5-request-paths)
6. [API design](#6-api-design)
7. [Data model](#7-data-model)
8. [The state layer](#8-the-state-layer)
9. [Partitioning, whales and resize](#9-partitioning-whales-and-resize)
10. [Clocks, consistency, and the bound on over-admission](#10-clocks-consistency-and-the-bound-on-over-admission)
11. [Algorithms, with code](#11-algorithms-with-code)
12. [Handling huge traffic](#12-handling-huge-traffic)
13. [Reliability and degradation](#13-reliability-and-degradation)
14. [Security and abuse](#14-security-and-abuse)
15. [Observability](#15-observability)
16. [Azure mapping and deployment](#16-azure-mapping-and-deployment)
17. [Failure modes and bottlenecks](#17-failure-modes-and-bottlenecks)
18. [The same architecture for other systems](#18-the-same-architecture-for-other-systems)
19. [Decisions log and open questions](#19-decisions-log-and-open-questions)

---

## 1. Problem and scope

### 1.1 What we are building

An API platform sells metered access: a customer signs up, gets API keys, and each plan has a rate and a monthly volume. The platform must answer, on every request, "may this caller do this, now?" — cheaply, correctly enough to bill on, identically in three regions, and never as the reason the platform is down.

So the limiter is not a feature beside the product. It is on the critical path of 100% of traffic, in front of every service, and it is the one component whose outage either takes the platform down (if it fails closed) or hands out free capacity (if it silently fails open). Everything below follows from that tension.

Callers are SDKs and server-to-server integrations (~60%), browser and mobile clients (~30%), internal services calling each other (~9%), and bots and scrapers (1% by population, 40%+ of traffic during an attack). The decision is exposed as HTTP in front of the internet-facing gateway and as an in-process or sidecar call for internal services.

### 1.2 In scope

- A decision contract: allow or deny, with the headers a client needs to back off correctly.
- Limits by dimension: global, tenant, API key, user identity, route and endpoint class.
- Limits by shape: rate per second, burst, daily and calendar-month quota, concurrency.
- Weighted cost: one request may cost more than one unit (bytes, LLM tokens, batch size).
- Counter algorithms, their state in Redis, and leases that keep 95% of decisions off the network.
- Fairness: one tenant cannot starve the rest, and a whale cannot melt a shard.
- The policy control plane: author, validate, compile, publish with `effective_at`, roll back.
- Overrides and a kill switch, with reasons, expiry and audit.
- Multi-region behaviour and a computed bound on over-admission.
- Degradation, operations, cost, the Azure mapping, and a Well-Architected review.

### 1.3 Out of scope

Authentication and authorization themselves (the limiter consumes a verified identity; it does not issue tokens), invoicing and payments, WAF signature maintenance, ML-based abuse scoring, bot fingerprinting (a separate product), customer-facing API analytics beyond usage rollups, and routing of the traffic the limiter protects.

### 1.4 Assumptions (change these first)

| # | Assumption | Value | If it is wrong |
| --- | --- | --- | --- |
| A1 | Decisions at the edge | 40,000/s peak, 13,333/s average (peak = 3× average) | Scales §3 linearly |
| A2 | Customers / API keys / user identities | 25,000 / 120,000 / 1,500,000 | Drives policy size (§7) and cell count |
| A3 | Limits evaluated per request | 3.2 on average (tenant, key, route, occasionally user and global) | Drives §12 tiering |
| A4 | Counter cells in Redis at peak | 2,000,000 hot limit keys across all dimensions | Drives §8.7 memory |
| A5 | Share of decisions that must be strict | 5% (money endpoints, monthly quota, concurrency) | Drives §3 Redis ops |
| A6 | Share served from a pod-local lease | 95% | Drives pod count (§12.7) |
| A7 | Latency added to a request | p99 1 ms lease, 6 ms strict in-region, 25 ms cross-region | §6.4 and §13.1 |
| A8 | Windows | burst ≤ 10 s, sustained 60 s, daily and calendar-month quota | Drives §11 |
| A9 | Regions | 3 (EU, NA, APAC), each with its own state, plus one global budget | §9, §10.3 |
| A10 | Failure stance | Fail open with an emergency cap for availability limits; fail closed for quota and money limits | §13.3 |

### 1.5 Why a limiter is not a cache — the asymmetry that shapes everything

This is the idea that makes a rate limiter a different design from any cache-backed read service, including the leaderboard kit next to this one.

| Property | Leaderboard (derived state) | Rate limiter (authoritative state) |
| --- | --- | --- |
| Where the truth lives | Postgres; Redis is derived and rebuildable | **The counter is the truth.** There is no history to rebuild from |
| Losing the cache | Rebuild in ~40 ms from a covering index | **Hands out free capacity.** Lost tokens are granted again |
| Eviction under memory pressure | A quiet cache miss | **A correctness bug:** an evicted counter resets a limit |
| Restoring from backup | Consistent at any age | Point-in-time restore *rewinds* consumption: a tenant gets yesterday's budget back |
| The safe failure mode | Serve a stale page | Fail open with a cap, or fail closed on purpose |
| What a duplicate means | Max-wins is idempotent | A double-count denies a legitimate request; a dropped count gives free capacity |

Every consequence below traces back here: `noeviction` and a memory alarm instead of a cache policy (§8.6), a **conservative** merge rule during resize where the leaderboard's max-wins would be wrong (§9.4), over-admission as a *computed bound* rather than "eventually consistent" (§10.2), and a restore procedure that re-establishes consumption instead of trusting the snapshot (§13.4).

---

## 2. Requirements

### 2.1 Functional requirements

| ID | Requirement | Acceptance |
| --- | --- | --- |
| FR1 | Fast-path decision | `POST /v1/decisions` answers without a Redis round trip while a lease is valid; p99 ≤ 1 ms at the pod |
| FR2 | Strict decision | The same call with `strict: true` (or on a strict route) consults Redis; p99 ≤ 6 ms in-region |
| FR3 | Tell the client what happened | Every allowed response carries `RateLimit-Policy` and `RateLimit`; a deny is `429` with `Retry-After` and the limit that denied |
| FR4 | Quota windows | Daily and calendar-month quota per key, with a documented rollover instant and no midnight "catch-up" burst |
| FR5 | Weighted cost | A decision carries `cost` in units: 1 unit is one request, a large upload or a 5,000-token LLM call costs many |
| FR6 | Policy control plane | Author, validate, compile, publish with `effective_at`, roll back to any version, every change audited |
| FR7 | Fairness | A tenant cannot consume another tenant's capacity; a whale tenant is isolated from the fleet |
| FR8 | Override and kill switch | An operator can raise, shadow or block one key or tenant, with a reason, an expiry and an audit trail |
| FR9 | Explain | Given a decision id, return the limits evaluated, the bundle generation, the counter state and the reason |
| FR10 | Bulk decisions | Internal callers batch up to 64 checks in one call, one Redis round trip for the batch |

### 2.2 Non-functional requirements

| ID | Requirement | Target | How it is met / measured |
| --- | --- | --- | --- |
| NF1 | Fast-path latency | p99 ≤ 1 ms, p99.9 ≤ 3 ms at the pod | No network on the lease path (§11.6); measured in-process |
| NF2 | Strict latency | p99 ≤ 6 ms in-region, ≤ 25 ms cross-region | One `EVALSHA`, zone-local Redis, §13.1 deadlines |
| NF3 | Availability | 99.99% of decisions answered (≤ 4.3 min/month), and a limiter outage must never become a platform outage | ≥ 3 replicas per region, leases, fail-open with a cap (§13.3) |
| NF4 | Accuracy | Over-admission ≤ 2 s of a tenant's contracted rate after any single failure (§10.2) | Lease size and TTL are computed, not guessed; asserted by chaos tests |
| NF5 | Accounting durability | Usage rollups are billing-grade: RPO ≤ 60 s, RTO ≤ 15 min | Event Hubs plus an idempotent rollup writer (§16.3) |
| NF6 | Elasticity | Survive 3× peak for 15 minutes, and a 6× spike for 60 s at the edge | Tier 0 stops the 6× before it is billed (§12.2) |
| NF7 | Security | Caller identity never comes from a header; no secret in an image | Token chain (§14.1), Key Vault, managed identity, private endpoints |
| NF8 | Data residency | EU callers' usage data stored and served from the EU | Region-scoped Redis and rollups (§9.1) |
| NF9 | Cost | ≤ ~$55k/month at A1–A5, dominated by edge request charges | §16.6 |
| NF10 | Observability | Deny ratio, headroom and lease health are live SLOs with alerts | §15 |

---

## 3. Estimation (back of the envelope)

Every number here is used later. Redo the block if an assumption in §1.4 changes.

### 3.1 Formulas

```
avg_rps        = peak_rps / 3
requests/day   = avg_rps × 86,400
strict/s       = peak_rps × strict_share              (A5)
lease/s        = peak_rps × (1 − strict_share)         (A6)
pods           = ceil(peak_rps / 400)                 (400 decisions/s per pod at p99 1 ms)
lease_refills  = pods × active_tenants_per_pod / refill_interval
claims/s       = peak_rps × claim_rate                (escalation rate, measured in §12.4)
redis_ops/s    = strict/s + lease_refills + claims/s
cells_memory   = cells × bytes_per_cell × overhead × replicas
```

### 3.2 Results

| Quantity | Working | Result |
| --- | --- | --- |
| Average decisions/s | 40,000 / 3 | 13,333 |
| Decisions/day | 13,333 × 86,400 | 1.15 G |
| Strict decisions/s at peak | 40,000 × 5% | **2,000** |
| Lease-served decisions/s at peak | 40,000 × 95% | **38,000** |
| Limiter pods at peak | 40,000 / 400 | **100** (3 regions, floor 12 warm) |
| Lease refills/s | 100 pods × 20 active tenants / 2 s | 1,000 |
| Claim escalations/s | measured 3.75% of peak | 1,500 |
| Redis ops/s at peak | 2,000 + 1,000 + 1,500 | **≈ 4,500**; sized for 3× → 13,500 |
| Redis shards | 40,000 ops/s each, floor of 2 for blast radius | **2 shards**, ~11% utilised at peak |
| Redis cells | A4 | 2,000,000 |
| Redis cell memory | 2M × 96 B × 1.6 overhead | ≈ 300 MB |
| Redis total memory | × 2 replicas × 3 regions | ≈ 2.7 GB → 2.5 GB memory-optimised per region |
| Eviction headroom | `noeviction`, alarm at 70% | ≈ 1.75 GB usable |
| Edge egress | 1.15 G/day × 1.2 KB | 1.4 TB/day ≈ 41 TB/month |
| Sampled decisions to Event Hubs | 5% of peak × 250 B | ≈ 14 GB/day |
| Policy documents | 25k tenants × ~6 policies × 4 KB | 600 MB in Cosmos DB |
| Usage rollups | 25k tenants × keys × 4 dimensions, hourly | 12M rows/day → aggregated monthly |
| Decision log retention | 100% of denies (~1–2%) + 5% of allows | 7 days hot, 90 days in Data Explorer |

### 3.3 What the numbers decide

- **4,500 Redis ops/s at 40,000 decisions/s is not a throughput problem, and that is the point of §12.** 95% of decisions never touch shared state, so the cluster is sized for blast radius, not for throughput. Any "a rate limiter needs a large Redis cluster" claim describes a design without a local fast path.
- **The bill is the edge request charge, not the limiter.** 1.15 G decisions/day cross Front Door, and the limiter's compute is a small fraction of that. The highest-leverage optimisation in the whole document is therefore tier 0 (§12.2): a request refused at the POP costs one WAF evaluation instead of a gateway hop, a limiter hop and a logged decision.
- **5% strict is what makes the answer billable.** Monthly quota and money endpoints must be exact, so they are allowed 6 ms. Everything else may be 2 s of a tenant's rate wrong *after a failure* and is exactly right in steady state, which is what a lease gives.
- **2M cells is 300 MB: memory is not the constraint, eviction is the risk.** A `volatile-lru` policy would silently reset counters, so `noeviction` plus a memory alarm is a correctness requirement (§8.6), and it is why a memory-optimised family is bought while the cluster is throughput-idle.
- **100 pods at peak, 12 warm, is a four-second scaling problem** — but cold-starting a limiter is unlike cold-starting a database: a new pod has an empty lease map and every decision misses until its first grant lands. Pre-warming and jittered refill (§13.6) are what keep a deploy from looking like an outage.

---

## 4. High-level architecture

### 4.1 Components and why each exists

| # | Component | Exists to | Without it |
| --- | --- | --- | --- |
| C1 | Edge (Front Door Premium, WAF, DDoS) | Terminate TLS near the caller, stop floods per IP and per ASN, deny at the cheapest point | Every flood is a billable request and reaches the origin |
| C2 | API gateway (APIM, self-hosted gateways) | Validate tokens, apply plan and per-key tier-1 limits, route, emit headers | Tier-1 limits and auth duplicated in every service |
| C3 | Identity (Entra External ID) | Issue short-lived tokens carrying the tenant claim | No trustworthy caller identity to limit |
| C4 | Limiter decision API (Container Apps) | Evaluate the composed limit set, hold leases, produce the decision and headers | Every gateway replica counts alone: over-admission × replicas |
| C5 | Lease manager (inside C4) | Buy tenant budget in chunks and spend it locally | A Redis round trip on 100% of requests |
| C6 | State layer (Azure Managed Redis) | Hold the authoritative counters: GCRA cells, quota windows, concurrency | Nothing to lease, nothing exact, no quota |
| C7 | Policy store (Cosmos DB) | Hold versioned policy documents with `effective_at` and audit | Limits change by deploying code |
| C8 | Quota compiler (Container Apps Job) | Validate and compile policies into a signed bundle with precomputed rates | Every pod parses and resolves policy on the hot path |
| C9 | Policy bundle (Blob Storage) | Deliver one signed, immutable artifact pods load without Cosmos | Cosmos on the request path, and a config outage becomes an outage |
| C10 | Override store (PostgreSQL) | Temporary raises, shadow rules and blocks — audited, expiring | Incident response means editing production config |
| C11 | Decision event stream (Event Hubs) | Carry sampled decisions and all denials for abuse analysis and metering | No explain, no abuse analysis, no usage |
| C12 | Usage rollup writer (Container Apps) | Turn consumed units into billing-grade monthly usage | Billing computed by scanning logs at month end |
| C13 | Analytics (Azure Data Explorer) | Deny forensics, abuse hunting, customer usage charts | "Who is being limited" is answered by grepping logs |
| C14 | Platform: Key Vault, ACR, GitHub Actions, Log Analytics, App Insights | Secrets, images, deploys, SLOs, alerts | Secrets in code, no rollback, and you learn from customers |

### 4.2 Diagram

```mermaid
flowchart LR
  C["Callers<br/>SDK · browser · internal"] --> FD["Front Door Premium<br/>WAF per-IP rate rules"]
  FD --> GW["API Management<br/>self-hosted gateways<br/>plan + per-key tier 1"]
  ENTRA["Entra External ID"] -.token.-> GW
  GW --> L["Limiter decision API<br/>Container Apps<br/>leases · local GCRA"]
  L -->|"EVALSHA on strict"| RD[("Azure Managed Redis<br/>GCRA cells · quota windows")]
  L -->|"lease grant"| RD
  L -.sampled.-> EH["Event Hubs<br/>tenantId partition key"]
  EH --> UR["Usage rollup writer"]
  UR --> PG[("PostgreSQL<br/>usage · overrides")]
  CO[("Cosmos DB<br/>policy documents")] --> QC["Quota compiler job"]
  QC --> BLOB[("Blob<br/>signed bundle")]
  BLOB -.config.-> L
  EH --> AX["Data Explorer<br/>deny forensics"]
  GW -.telemetry.-> OBS["App Insights<br/>+ Log Analytics"]
  L -.telemetry.-> OBS
  KV["Key Vault"] -.secrets.-> GW
```

### 4.3 Why not just WAF rules and gateway policies

The honest alternative is "Front Door plus APIM `rate-limit-by-key`, no custom service". It is the right answer for a smaller platform, and it is the first tier here. What it cannot do:

| Need | WAF and gateway policies alone | This design |
| --- | --- | --- |
| Global exactness | Counters are per gateway replica; 100 replicas of a 100 rps limit admit 10,000 rps | Redis authority plus leases, with a computed bound (§10.2) |
| Billable quota | No durable monthly consumption with rollover and audit | Strict path plus rollup writer (§6.2, §16.3) |
| Weighted cost | No notion of a request costing 1,000 tokens | `cost` in units against one GCRA cell (§11.6) |
| Fairness | Per-key only; a whale's keys flood the gateway | Tenant budgets, reserved capacity, whale shards (§9.3, §12.6) |
| Policy lifecycle | Config edited in place, no version, no dry run | Versioned, compiled, `effective_at`, rollback (§7, §16.4) |
| Explain | No record of which rule denied | Bundle generation and cell state per decision (§6.2, §15.6) |
| Multi-region | Each region counts alone | Regional budget plus a global budget, watermark sync (§10.3) |

---

## 5. Request paths

### 5.1 Leased allow (the 95% path)

1. Caller sends a request with `Authorization: Bearer …` and, on a retry, the same `Idempotency-Key`.
2. Front Door terminates TLS at the nearest POP, runs WAF managed and custom rules and the per-IP rate rule (1,000 requests / 5 minutes, 15-minute block). Floods end here.
3. The gateway validates the JWT (issuer, audience, `exp`, scope `api.invoke`), reads the `tenant` and `keyId` claims and applies its own tier-1 counter (per plan, per gateway replica — approximate by construction).
4. The gateway calls the limiter with `{tenantId, keyId, route, cost}` over a private endpoint with a 2 ms deadline (§13.1).
5. The limiter resolves the applicable limits from the **loaded bundle** (no I/O), spends from the **tenant lease** in memory and from the **local GCRA cells** for the key and route.
6. Allow: `{allowed: true, limit, remaining, resetAfterMs, policyGeneration}`, and the gateway copies `RateLimit-Policy` and `RateLimit` onto the response.
7. Every 2 s, and whenever a lease drops below 25% of its grant, the lease manager buys budget from Redis in one `EVALSHA` (§8.4), off the request path.

Total added latency: ~1.3 ms p99 at the pod, ~2 ms including the gateway hop. **No network call to shared state on this path** — that is the design.

### 5.2 Strict path (money endpoints, monthly quota, concurrency)

1–4 as above, with the route marked `strict` in the bundle, or `strict: true` on the call.
5. The limiter sends one `EVALSHA` to the Redis cell of that limit, hash-tagged to the tenant so all of a tenant's cells share a slot (§9.1). The script reads, decides, writes and returns the new state atomically.
6. A deny is still `200` from the limiter — the decision is data; only the gateway turns it into a `429`.
7. Quota consumption is also published to Event Hubs for the rollup writer, so billing does not depend on Redis surviving the month.

p99 ≈ 6 ms in-region: 1.3 ms limiter, ~1.5 ms Redis p99, ~1 ms serialisation and scheduler jitter. Cross-region strict is 25 ms and is used only where the product accepts it (§10.3).

### 5.3 Deny

1. The deny can happen at any tier: WAF (403), gateway plan limit (429), limiter lease (429), limiter strict (429), or an override block (403).
2. A limiter deny names the limit that denied: `RateLimit-Policy: "key_rate";q=120;w=1`, `RateLimit: "limit=120, remaining=0, reset=1"`, `Retry-After: 1`.
3. The gateway returns `429` with `application/problem+json` (§6.5) and the same headers, so a client that reads only `Retry-After` still backs off correctly.
4. Denials are logged at 100% (they are 1–2% of traffic) with the bundle generation and cell state, so "why was I limited" is answerable from a request id.
5. **A denied request never reaches the origin.** A deny that still costs a service the thing the limit exists to protect is a deny that has already failed.

### 5.4 Policy publish

1. An operator (or a customer admin, for their own keys) writes a policy in the control plane. It is validated against the schema and against the tenant's `contracted_units_per_sec`; a policy that grants more than the contract is rejected, not clamped.
2. The change is stored as a new immutable version with `effective_at` (default: the next minute boundary, never "immediately"), an author, a reason and a ticket.
3. The quota compiler picks it up and compiles every active policy into one bundle: precomputed `emission_ms` and `burst_ms`, window ids, route matchers, plus a `bundle_id`, a SHA-256 and a signature.
4. The bundle is written to Blob as an immutable object. Pods poll a manifest with `ETag` (30 s) or receive an Event Grid notification, verify the signature and swap the bundle pointer atomically.
5. During a transition both limits are enforced: `min(old, new)` for a shrink, `max(old, new)` for a raise, so a policy change cannot instantly 429 a tenant mid-minute (§10.6).

### 5.5 Sequence: leased allow and strict decision

```mermaid
sequenceDiagram
  autonumber
  participant P as Caller
  participant FD as Front Door (WAF)
  participant GW as Gateway (APIM self-hosted)
  participant L as Limiter pod
  participant RD as Redis
  participant EH as Event Hubs
  P->>FD: GET /v1/orders (Bearer, Idempotency-Key)
  FD->>FD: WAF managed + per-IP rate rule
  FD->>GW: forward over Private Link
  GW->>GW: JWT, scope, plan tier-1 counter
  GW->>L: decide {tenant, key, route, cost}
  alt lease valid (95%)
    L->>L: spend lease + local GCRA cells
    L-->>GW: allow (1.3 ms, no network)
  else strict or lease empty
    L->>RD: EVALSHA gcra (hash tag = tenant)
    RD-->>L: {allowed, retryAfterMs, state}
    L-->>GW: decision
  end
  GW-->>P: 200 with RateLimit-Policy / RateLimit
  L-->>EH: sampled decision event (tenantId key)
  Note over L,RD: lease refill every 2 s, off the request path
```

### 5.6 Lease lifecycle

```mermaid
stateDiagram-v2
  [*] --> Empty: pod starts, no bundle
  Empty --> Loading: bundle verified
  Loading --> Idle: no lease for this tenant
  Idle --> Refilling: first request for the tenant
  Refilling --> Spending: grant received
  Spending --> Spending: request spends units, no I/O
  Spending --> Refilling: credit below 25% or interval elapsed
  Spending --> Expired: TTL reached with credit unspent
  Expired --> Refilling: next request
  Refilling --> Capped: Redis unreachable
  Capped --> Spending: emergency cap (30% of plan)
  Capped --> Refilling: Redis returns, ramp over 60 s
```

---

## 6. API design

### 6.1 Conventions

| Topic | Convention |
| --- | --- |
| Versioning | Path segment `/v1`; the bundle carries `schema_version`, so a policy shape change is a bundle change, not an API break |
| Base URL | `https://api.example.com` (Front Door). Internal limiter: private endpoint only, `https://limiter.internal.example.com` |
| Auth, callers | `Authorization: Bearer <JWT>`, scope `api.invoke`, claims `tenant`, `keyId`, `sub` |
| Auth, internal | Service-to-service token with scope `limiter.decide`; the tenant asserted by the caller is re-checked against the token |
| Auth, admin | Scope `limiter.admin` with step-up MFA, and every write carries `X-Change-Ticket` |
| IDs | `tenantId`, `keyId`, `policyId` are opaque, ≤ 64 chars, `[a-z0-9-]`; clients must not parse them |
| Content type | `application/json; charset=utf-8`; errors `application/problem+json` |
| Tracing | `X-Request-Id` accepted and echoed; `traceparent` propagated; each decision returns an id that resolves to the explain record |
| Idempotency | `Idempotency-Key` required on consume, ≤ 128 chars, 24 h, scoped per key |
| Caching | An allow is never cached at the edge; `GET /v1/limits/{keyId}` is cacheable for 60 s |
| Deadlines | `X-Decision-Deadline-Ms`; the limiter will not start a Redis call it cannot finish in time (§13.1) |
| Time | Instants are RFC 3339 UTC; durations are milliseconds in `*Ms` fields |

### 6.2 Endpoints

| Method | Path | Scope | Purpose |
| --- | --- | --- | --- |
| POST | `/v1/decisions` | `api.invoke` | One decision: fast path, or strict |
| POST | `/v1/decisions:batch` | `limiter.decide` | Up to 64 checks, one round trip |
| POST | `/v1/quotas/{keyId}:consume` | `api.invoke` | Strict consume of N units, idempotent |
| GET | `/v1/limits/{keyId}` | `api.invoke` | Current limits and remaining, no side effect, cacheable 60 s |
| GET | `/v1/decisions/{decisionId}` | `api.invoke` | Explain: limits evaluated, generation, state |
| PUT | `/v1/policies/{policyId}` | `limiter.admin` | Create a new draft version |
| POST | `/v1/policies/{policyId}:publish` | `limiter.admin` | Publish with `effective_at`, compile, roll out |
| POST | `/v1/policies/{policyId}:rollback` | `limiter.admin` | Roll back to a version |
| PUT | `/v1/overrides/{scope}` | `limiter.admin` | Raise, block or shadow temporarily, with expiry |
| GET | `/v1/usage/{tenantId}` | `api.invoke` | Current period usage and quota |

### 6.3 Contracts

**POST /v1/decisions**

```http
POST /v1/decisions HTTP/1.1
Authorization: Bearer eyJhbGciOi...
X-Request-Id: 6f2c1c8a-0f31-4a8e-9f0f-2b7c1f9a11d3
X-Decision-Deadline-Ms: 5
Content-Type: application/json

{
  "tenantId": "t-acme",
  "keyId": "k-live-04",
  "route": "GET /v1/orders",
  "cost": 1,
  "strict": false,
  "subject": { "userId": "u-88213", "ip": "203.0.113.7" }
}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json
RateLimit-Policy: "tenant_rate";q=1000;w=1, "key_rate";q=120;w=1
RateLimit: "limit=120, remaining=87, reset=1"

{
  "decisionId": "d-01HX8Z3Q9K",
  "allowed": true,
  "decidedBy": "lease",
  "policyGeneration": "bundle-20260209-3",
  "limits": [
    { "id": "tenant_rate", "limit": 1000, "remaining": 731, "resetAfterMs": 1000 },
    { "id": "key_rate",    "limit": 120,  "remaining": 87,  "resetAfterMs": 1000 },
    { "id": "route_write", "limit": 40,   "remaining": 34,  "resetAfterMs": 60000 }
  ]
}
```

`decidedBy` is one of `lease`, `local`, `redis`, `override`, `failopen` — the first field an operator reads during an incident.

**A deny is the same 200 with `allowed: false`**

```json
{
  "decisionId": "d-01HX8Z4A2M",
  "allowed": false,
  "decidedBy": "lease",
  "policyGeneration": "bundle-20260209-3",
  "deniedBy": "key_rate",
  "retryAfterMs": 640,
  "limits": [
    { "id": "tenant_rate", "limit": 1000, "remaining": 731, "resetAfterMs": 1000 },
    { "id": "key_rate",    "limit": 120,  "remaining": 0,   "resetAfterMs": 640 }
  ]
}
```

Answering `200` on a deny is deliberate: the limiter's health is not the caller's health, and a `429` from the limiter itself is reserved for the limiter refusing work (§12.7). The **gateway** translates `allowed: false` into the customer-facing `429`.

**POST /v1/quotas/{keyId}:consume**

```http
POST /v1/quotas/k-live-04:consume HTTP/1.1
Idempotency-Key: 9d1e7c22-3f0a-11ee-be56-0242ac120002

{ "tenantId": "t-acme", "metric": "orders", "units": 1, "period": "month" }
```

```json
{ "consumed": 184203, "granted": 1000000, "remaining": 815797,
  "periodStart": "2026-02-01T00:00:00Z", "periodEnd": "2026-03-01T00:00:00Z",
  "replayed": false }
```

**GET /v1/limits/{keyId}**

```json
{
  "keyId": "k-live-04",
  "plan": "pro",
  "policyGeneration": "bundle-20260209-3",
  "effectiveAt": "2026-02-09T18:00:00Z",
  "limits": [
    { "id": "tenant_rate", "algorithm": "gcra", "rate": 1000, "burst": 2000, "windowMs": 1000 },
    { "id": "key_rate",    "algorithm": "gcra", "rate": 120,  "burst": 240,  "windowMs": 1000 },
    { "id": "month_units", "algorithm": "fixed_window", "granted": 1000000, "period": "month" }
  ]
}
```

**PUT /v1/policies/{policyId}** — a change is a new version, never an edit in place:

```json
{
  "tenantId": "t-acme",
  "effectiveAt": "2026-02-10T00:00:00Z",
  "reason": "raise pro tier to 120 rps after contract amendment",
  "ticket": "OPS-4412",
  "limits": [
    { "id": "key_rate",    "algorithm": "gcra", "rate": 120, "burst": 240, "dimension": "api_key" },
    { "id": "route_write", "algorithm": "gcra", "rate": 40,  "burst": 80,
      "dimension": "route", "match": "POST /v1/orders", "strict": true }
  ]
}
```

### 6.4 Response headers

| Header | Example | Notes |
| --- | --- | --- |
| `RateLimit-Policy` | `"tenant_rate";q=1000;w=1` | IETF RateLimit fields; one entry per evaluated limit, comma separated |
| `RateLimit` | `"limit=120, remaining=87, reset=1"` | `reset` is seconds until the window resets |
| `Retry-After` | `1` | On `429`: integer seconds, rounded up, **minimum 1** |
| `X-RateLimit-Limit` / `-Remaining` / `-Reset` | `120` / `87` / `1` | Legacy compatibility for existing SDKs, kept for one major version |
| `X-Request-Id`, `traceparent` | — | Always present, so a customer ticket resolves to a decision |

Two rules that are easy to get wrong and that customers notice: a `429` must carry **both** `RateLimit` and `Retry-After`, and `Retry-After` must be at least 1 second even when `retryAfterMs` is 40 — a client that rounds 0.04 s to 0 retries immediately, and the limiter has taught it nothing.

### 6.5 Error model (RFC 9457)

```json
{
  "type": "https://api.example.com/problems/rate-limited",
  "title": "Rate limit exceeded for this API key",
  "status": 429,
  "detail": "The key_rate limit of 120 requests per second was exhausted at 18:03:11.512Z.",
  "instance": "/v1/orders",
  "requestId": "6f2c...",
  "retryable": true,
  "deniedBy": "key_rate",
  "policyGeneration": "bundle-20260209-3",
  "limits": [ { "id": "key_rate", "limit": 120, "remaining": 0, "reset": 1 } ]
}
```

| Code | HTTP | Retryable | Meaning |
| --- | --- | --- | --- |
| `invalid_token` | 401 | no | Missing or invalid JWT |
| `insufficient_scope` | 403 | no | Token lacks `api.invoke` |
| `tenant_blocked` | 403 | no | An override blocked this tenant or key |
| `unknown_key` | 404 | no | Key unknown, revoked or expired |
| `rate_limited` | 429 | yes | A rate or burst limit denied |
| `quota_exhausted` | 429 | no (until the period rolls) | Daily or monthly quota |
| `concurrency_limited` | 503 | yes | In-flight limit; `Retry-After` carries a hint |
| `idempotency_conflict` | 422 | no | Same key, different body hash |
| `deadline_exceeded` | 503 | yes | The caller's deadline did not allow a strict check |
| `limiter_overloaded` | 429/503 | yes | The limiter is shedding; the gateway then fails open with a cap |
| `dependency_degraded` | 503 | yes | A strict limit cannot be evaluated and must not fail open |

### 6.6 Consume and idempotency contract

- A consume is **reserve-then-commit**: units are deducted atomically in one script; if the downstream fails with a server-side error and the caller sends `refund`, the units return exactly once, keyed by the idempotency key.
- The same `Idempotency-Key` with the same body hash replays the stored response (`replayed: true`) and **must not deduct twice**. Same key, different body hash → `422`.
- Client retries without an idempotency key are over-counted, by design and documented: per-request server-side dedupe costs state the platform cannot afford at 40k rps.
- Refunds are bounded: at most 5% of a key's monthly grant per day, otherwise a customer's retry bug becomes free capacity. Above that, a refund needs an override with a reason.

### 6.7 Bulk contract

`POST /v1/decisions:batch` accepts up to 64 entries and returns decisions in order. If any entry is strict, the batch takes the strict path with one pipelined `EVALSHA` per entry — a single round trip — so an internal job touching 200 tenants does not make 200 calls.

---

## 7. Data model

### 7.1 DDL (PostgreSQL 16, Flexible Server — control plane and accounting only)

```sql
create extension if not exists pgcrypto;

create table tenants (
  tenant_id     text primary key,
  name          text not null,
  region        text not null check (region in ('eu','na','apac')),
  plan          text not null,
  contracted_units_per_sec int not null,           -- ceiling no policy may exceed
  failed_open_share numeric(4,3) not null default 0.3,
  state         text not null default 'active'
                check (state in ('active','suspended','closed')),
  created_at    timestamptz not null default now()
);

create table api_keys (
  key_id        text primary key,
  tenant_id     text not null references tenants(tenant_id),
  prefix        text not null unique,               -- what the caller presents, e.g. ak_live_9f2
  hashed_secret bytea not null,                     -- never the secret itself
  region        text not null,
  state         text not null default 'active'
                check (state in ('active','revoked','expired')),
  created_at    timestamptz not null default now(),
  revoked_at    timestamptz
);

-- One immutable row per authored version. Never updated in place.
create table policy_versions (
  policy_id     text not null,
  version       int not null,
  tenant_id     text not null references tenants(tenant_id),
  status        text not null check (status in ('draft','published','retired','rejected')),
  effective_at  timestamptz,
  author        text not null,
  ticket        text not null,
  reason        text not null,
  document      jsonb not null,
  validates     boolean not null default false,
  validation_errors jsonb,
  created_at    timestamptz not null default now(),
  primary key (policy_id, version)
);
create unique index policy_versions_one_published_idx
  on policy_versions (tenant_id, policy_id) where status = 'published';

-- Compiled, signed artifacts. Pods load these and nothing else.
create table policy_bundles (
  bundle_id     text primary key,
  schema_version int not null,
  sha256        bytea not null,
  signature     bytea not null,
  blob_path     text not null,
  compiled_at   timestamptz not null,
  published_at  timestamptz not null,
  policy_count  int not null,
  state         text not null check (state in ('live','superseded','rolled_back'))
);

-- Temporary overrides: raise, shadow, block, fail-open. Always expiring, always audited.
create table overrides (
  override_id  uuid primary key default gen_random_uuid(),
  scope_kind   text not null check (scope_kind in ('tenant','api_key','ip','route')),
  scope_id     text not null,
  kind         text not null check (kind in ('raise','shadow','block','failopen')),
  multiplier   numeric,
  limit_ids    text[],
  reason       text not null,
  ticket       text not null,
  author       text not null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  revoked_at   timestamptz
);
create index overrides_live_idx on overrides (scope_kind, scope_id, expires_at)
  where revoked_at is null;

-- Billing-grade consumption: the one place a counter is allowed a durable copy.
create table usage_rollups (
  tenant_id    text not null,
  key_id       text not null,
  metric       text not null,
  period_kind  text not null check (period_kind in ('day','month')),
  period_start date not null,
  units        bigint not null,
  updated_at   timestamptz not null,
  primary key (tenant_id, key_id, metric, period_kind, period_start)
);
create index usage_rollups_month_idx
  on usage_rollups (tenant_id, period_start) where period_kind = 'month';

-- 100% of denies, ~5% of allows. Partitioned by day.
create table decision_events (
  occurred_at    timestamptz not null,
  decision_id    text not null,
  tenant_id      text not null,
  key_id         text,
  route          text not null,
  allowed        boolean not null,
  decided_by     text not null,
  denied_by      text,
  cost_units     int not null,
  retry_after_ms int,
  bundle_id      text not null,
  region         text not null,
  explain        jsonb,
  primary key (occurred_at, decision_id)
) partition by range (occurred_at);
```

### 7.2 Notes that matter in review

- **Policy documents are immutable; only status changes.** A fix is a new version, so the audit trail is the table itself, and a rollback flips which version is `published` — it never deletes rows.
- **`contracted_units_per_sec` constrains policy, not runtime.** Validation rejects a policy above it, and the runtime never clamps, because a clamp hides a contract error until an incident.
- **No counter state in Postgres.** Rate cells, quota windows and leases live only in Redis (§8). `usage_rollups` is *accounting*, deliberately a second copy, so billing does not depend on Redis surviving the month — the one exception, reconciled in §16.3.
- **`decision_events` has no unique index on `decision_id` alone**, because a unique index on a partitioned table must include the partition key. The idempotent write is `on conflict (occurred_at, decision_id) do nothing`, which is why the writer truncates `occurred_at` to the partition's granularity instead of using the raw timestamp.
- **Overrides expire.** A "temporary" raise without `expires_at` is a permanent contract change made from an incident channel; the API rejects a null expiry, and the table's index assumes one.
- **`validates` is a column, not a process step.** A policy is usable only when it is true, and the compiler refuses a bundle containing an invalid version, so a bad document cannot reach a pod.

### 7.3 Partitioning and retention

| Table | Strategy | Retention | Archive |
| --- | --- | --- | --- |
| `decision_events` | Daily range partitions, pre-created 3 days ahead | 7 days hot | Parquet to Blob, then Data Explorer for 90 days |
| `usage_rollups` | Not partitioned (12M rows/day, aggregated) | 25 months | Monthly snapshot to Blob for finance |
| `policy_versions` | Not partitioned | Forever (this is the audit) | none |
| `overrides` | Not partitioned, swept by `expires_at` | 13 months | none |
| `policy_bundles` | Not partitioned | Live plus the last 10 | Blob keeps every bundle immutably |

```sql
select create_partition_for('decision_events', now() + interval '3 days');
alter table decision_events detach partition decision_events_p20260207;
-- COPY to Blob as Parquet, drop the detached table, vacuum
```

### 7.4 Entity relationships

```mermaid
erDiagram
  TENANTS ||--o{ API_KEYS : "issues"
  TENANTS ||--o{ POLICY_VERSIONS : "owns"
  POLICY_VERSIONS }o--|| POLICY_BUNDLES : "compiled into"
  TENANTS ||--o{ USAGE_ROLLUPS : "billed from"
  TENANTS ||--o{ DECISION_EVENTS : "produces"
  TENANTS ||--o{ OVERRIDES : "raised on"
  TENANTS {
    text tenant_id PK
    text region
    text plan
    int contracted_units_per_sec
    numeric failed_open_share
  }
  API_KEYS {
    text key_id PK
    text tenant_id FK
    text prefix
    bytea hashed_secret
    text state
  }
  POLICY_VERSIONS {
    text policy_id PK
    int version PK
    text tenant_id FK
    text status
    timestamptz effective_at
    jsonb document
  }
  POLICY_BUNDLES {
    text bundle_id PK
    bytea sha256
    timestamptz published_at
    text state
  }
  USAGE_ROLLUPS {
    text tenant_id PK
    text key_id PK
    text metric PK
    date period_start PK
    bigint units
  }
  DECISION_EVENTS {
    timestamptz occurred_at PK
    text decision_id PK
    boolean allowed
    text decided_by
    text denied_by
  }
```

### 7.5 Migrations

Expand/contract only, never on the request path. A bundle schema change follows the same discipline as a database change: publish a bundle that carries both schema versions, let pods read either, then retire the old one after the last pod is on the new revision (§16.4). Redis cells migrate by **dual-writing** new keys under a new prefix while reads still come from the old ones, then flipping (§9.4) — never by rewriting a live cell, because rewriting a cell is resetting a limit.


---

## 8. The state layer

### 8.1 Key space

Every key of one tenant shares a hash tag, so all of a tenant's cells land on one shard and a hierarchical check can run in one script on one slot:

```
rl:v1:{t-acme}:cell:<limitId>                STRING  GCRA theoretical arrival time (ms, float in a string)
rl:v1:{t-acme}:tb:<limitId>                  HASH    token bucket: t (last refill), tok (tokens)
rl:v1:{t-acme}:sw:<limitId>                  HASH    sliding window: w<windowId> -> count
rl:v1:{t-acme}:fw:<limitId>:<periodStart>    STRING  fixed window / quota: consumed units
rl:v1:{t-acme}:claims:<limitId>              HASH    per-pod claims, coalesced (over-admission guard)
rl:v1:{t-acme}:inflight                   STRING  concurrency limiter: current in-flight
rl:v1:ip:{203.0.113.7}:waf                 STRING  per-IP WAF window (tier 0, separate namespace)
rl:v1:lease:{t-acme}:<epoch>                STRING  lease ledger: granted units, guarded by TTL
```

Rules: a `v1` prefix so a schema change is a rolling swap; one `{hashTag}` per tenant; never `KEYS`, only `SCAN` in the admin path; every key carries a TTL so a dead tenant does not hold memory forever.

### 8.2 Cell layout and memory

| Algorithm | Type | Fields | Bytes per cell | Notes |
| --- | --- | --- | --- | --- |
| GCRA | STRING | 1 float | ~56 | Smallest and the default; one `GET`+`SET` |
| Token bucket | HASH | 2 | ~120 | Needs two fields, two commands in one script |
| Sliding window counter | HASH | 2–3 | ~150 | Two windows plus the window id |
| Fixed window / quota | STRING | 1 int | ~60 | Cheapest, but has the boundary burst |
| Sliding window log | ZSET | N members | 56 + ~50 per request in the window | Only for low limits (10/min), never for 1k/s |
| Concurrency | STRING | 1 int | ~56 | Needs a release path (`DECR` on completion) |

At 2M cells, mixed: 70% GCRA (56 B), 20% token bucket (120 B), 10% windows (150–200 B) → ~1.4M × 56 + 400k × 120 + 200k × 200 ≈ 78 + 48 + 40 = **166 MB of payload**, ~300 MB with jemalloc and key overhead — the number in §3.2.

### 8.3 Commands and complexity

| Operation | Call | Complexity | Used by |
| --- | --- | --- | --- |
| GCRA decide | `EVALSHA` (script 1) | O(1) | Strict rate limits |
| Token bucket decide | `EVALSHA` (script 2) | O(1) | Bursty plans |
| Sliding window counter | `EVALSHA` (script 3) | O(1) | Smooth metering without GCRA |
| Fixed window / quota | `EVALSHA` (script 4) | O(1) | Daily and monthly quota |
| Sliding window log | `EVALSHA` (script 5) | O(log N + K) | Low limits only |
| Lease grant | `EVALSHA` (script 6) | O(1) | The 95% path |
| Claim escalation | `EVALSHA` (script 7) | O(1) | Detail limits under skew |
| Batch | pipeline of scripts | O(batch) | `:batch` and internal fan-out |
| Read usage | `GET`/`HGETALL` | O(1) | `GET /v1/usage` (read replica) |

Scripts are loaded once per connection with `SCRIPT LOAD` and called by SHA; a `NOSCRIPT` reply triggers one reload and one retry, never a fallback to `EVAL` on every request (that would send the script body on every call and multiply egress).

### 8.4 Lua

**Script 1 — GCRA decide** (the default; `cost` scales the emission interval, so weighted requests need no second cell):

```lua
-- KEYS[1] rl:v1:{<tenant>}:cell:<limitId>
-- ARGV[1] now_ms   [2] emission_ms   [3] burst_ms (tau)   [4] cost units   [5] ttl_ms
local now  = tonumber(ARGV[1])
local T    = tonumber(ARGV[2]) * tonumber(ARGV[4])
local tau  = tonumber(ARGV[3])
local ttl  = tonumber(ARGV[5])

local tat = tonumber(redis.call('GET', KEYS[1]))
if not tat or tat < now then tat = now end        -- an idle or rewound cell is refilled, not trusted

local next_allow = tat + T - tau
if next_allow <= now then
  redis.call('SET', KEYS[1], tostring(tat + T), 'PX', ttl)
  return {1, 0, math.max(0, next_allow - now)}    -- allowed, retryAfterMs, slackMs
end
return {0, next_allow - now, 0}                   -- denied, retryAfterMs
```

Properties that matter: idempotent per decision, order-insensitive for the same cost, one round trip, one key, and the burst tolerance is a *time* (`tau`) rather than a separate token counter, so there is no arithmetic that can drift.

**Script 2 — token bucket decide**:

```lua
-- KEYS[1] rl:v1:{<tenant>}:tb:<limitId>
-- ARGV[1] now_ms  [2] rate_per_s  [3] capacity  [4] cost  [5] ttl_ms
local now, rate = tonumber(ARGV[1]), tonumber(ARGV[2])
local cap, cost, ttl = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])

local s = redis.call('HMGET', KEYS[1], 't', 'tok')
local t, tok = tonumber(s[1]), tonumber(s[2])
if not t then t, tok = now, cap end

tok = math.min(cap, tok + math.max(0, now - t) / 1000 * rate)
local allowed = tok >= cost
if allowed then tok = tok - cost end

redis.call('HSET', KEYS[1], 't', now, 'tok', tostring(tok))
redis.call('PEXPIRE', KEYS[1], ttl)
local retry = allowed and 0 or math.ceil((cost - tok) / rate * 1000)
return {allowed and 1 or 0, retry, math.floor(tok)}
```

The `math.max(0, now - t)` is not decorative: a caller with a fast clock would otherwise mint tokens, so a negative elapsed time is clamped to zero and the bucket simply does not refill.

**Script 3 — weighted sliding window counter**:

```lua
-- KEYS[1] rl:v1:{<tenant>}:sw:<limitId>   HASH w<windowId> -> count
-- ARGV[1] now_ms  [2] window_ms  [3] limit  [4] cost
local now, win = tonumber(ARGV[1]), tonumber(ARGV[2])
local limit, cost = tonumber(ARGV[3]), tonumber(ARGV[4])

local cur  = math.floor(now / win)
local frac = (now - cur * win) / win              -- 0 .. 1 into the current window
local prev = tonumber(redis.call('HGET', KEYS[1], 'w' .. (cur - 1))) or 0
local here = tonumber(redis.call('HGET', KEYS[1], 'w' .. cur)) or 0

local estimate = prev * (1 - frac) + here          -- the whole point: decay the previous window
if estimate + cost <= limit then
  redis.call('HINCRBY', KEYS[1], 'w' .. cur, cost)
  redis.call('PEXPIRE', KEYS[1], win * 2)
  return {1, 0, math.floor(limit - estimate - cost)}
end
local wait = math.ceil(((estimate + cost - limit) / limit) * win)
return {0, wait, 0}
```

The estimate is an approximation with a known error: with a uniform arrival rate it is exact at the window edges and slightly conservative mid-window; for adversarial traffic it can still admit up to the limit in each of two adjacent windows, which is why a burst-sensitive plan uses GCRA instead.

**Script 4 — fixed window / quota consume**:

```lua
-- KEYS[1] rl:v1:{<tenant>}:fw:<limitId>:<periodStart>
-- ARGV[1] grant  [2] cost  [3] ttl_ms
local grant, cost, ttl = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local used = tonumber(redis.call('GET', KEYS[1])) or 0
if used + cost > grant then
  return {0, tonumber(redis.call('PTTL', KEYS[1])), used}
end
used = redis.call('INCRBY', KEYS[1], cost)
if used == cost then redis.call('PEXPIRE', KEYS[1], ttl) end   -- TTL set once, at creation
return {1, 0, used}
```

The TTL is set **only on creation**, never refreshed: a refreshed TTL turns a daily window into an infinite one, which is a classic quota bug.

**Script 5 — sliding window log** (low limits only):

```lua
-- KEYS[1] rl:v1:{<tenant>}:log:<limitId>   ZSET member -> timestamp
-- ARGV[1] now_ms  [2] window_ms  [3] limit  [4] ttl_ms
local now, win, limit, ttl = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - win)
local used = redis.call('ZCARD', KEYS[1])
if used >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {0, math.max(1, tonumber(oldest[2] or now) + win - now), used}
end
redis.call('ZADD', KEYS[1], now, tostring(now) .. ':' .. tostring(math.random(1, 1000000)))
redis.call('PEXPIRE', KEYS[1], win + ttl)
return {1, 0, used + 1}
```

The random suffix is what keeps two requests in the same millisecond from overwriting each other's member. Cost: at 1,000 rps and a 60 s window this is 60,000 members — 3.3 MB for one key. That is why §11.3 says *never for a 1k/s limit*.

**Script 6 — lease grant** (the 95% path; the Azure Architecture Center Rate Limiting pattern's "partition lease", with time as the partition):

```lua
-- KEYS[1] rl:v1:{<tenant>}:cell:tenant_rate
-- KEYS[2] rl:v1:{<tenant>}:lease:<epoch>
-- ARGV[1] now_ms  [2] emission_ms  [3] burst_ms  [4] requested units  [5] ttl_ms  [6] quota_ms
local now  = tonumber(ARGV[1])
local T    = tonumber(ARGV[2])
local tau  = tonumber(ARGV[3])
local want = tonumber(ARGV[4])
local ttl  = tonumber(ARGV[5])
local quota = tonumber(ARGV[6])          -- never lease more than this per grant

want = math.min(want, quota)

local tat = tonumber(redis.call('GET', KEYS[1]))
if not tat or tat < now then tat = now end

-- units available right now, capped by the burst window and by the request
local available = math.floor((now - tat + tau) / T) + 1
local grant = math.max(0, math.min(want, available))
if grant > 0 then
  redis.call('SET', KEYS[1], tostring(tat + grant * T), 'PX', ttl * 4)
  redis.call('SET', KEYS[2], tostring(grant), 'PX', ttl)  -- the ledger entry dies with the lease
end
return {grant, math.max(0, math.floor((now - (tat + grant * T) + tau) / T) + 1)}
```

The lease ledger key (`KEYS[2]`) is what makes the over-admission bound *computable* rather than hopeful: the units a pod holds are visible in Redis until the TTL expires, so an operator can sum the live leases for one tenant and see the exact worst case (§10.2).

**Script 7 — claim escalation** (detail limits under skew):

```lua
-- KEYS[1] rl:v1:{<tenant>}:claims:<limitId>
-- ARGV[1] now_ms  [2] window_ms  [3] limit  [4] claim units  [5] podId
local now, win, limit = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local claim, pod = tonumber(ARGV[4]), ARGV[5]

local w = math.floor(now / win)
local field = 'w' .. w .. ':' .. pod
local mine = tonumber(redis.call('HGET', KEYS[1], field)) or 0
local total = tonumber(redis.call('HGET', KEYS[1], 'total')) or 0
if tonumber(redis.call('HGET', KEYS[1], 'w')) ~= w then
  redis.call('DEL', KEYS[1])                      -- a new window resets the ledger
  total = 0
  redis.call('HSET', KEYS[1], 'w', w)
end

if total >= limit then return {0, total} end
local ok = math.min(claim, limit - total)
redis.call('HINCRBY', KEYS[1], field, ok)
redis.call('HINCRBY', KEYS[1], 'total', ok)
redis.call('PEXPIRE', KEYS[1], win * 2)
return {ok, total + ok}
```

This script exists for the case a lease cannot cover: a per-key limit whose traffic is spread over too many pods for a local counter to be right. A pod that has spent more than half of a key's limit asks for a claim; Redis answers with units while the tenant total is under the limit and with zero after — so the key's limit holds fleet-wide, at the cost of one escalation per (pod, key) per window rather than one per request.

### 8.5 Clock source

Three clocks exist and only one is authority:

| Clock | Used for | Never used for |
| --- | --- | --- |
| `Redis TIME` | Any cross-process decision: GCRA `now`, window ids at strict checks | — |
| Pod monotonic (`performance.now()` + boot wall clock) | Local lease spending, local GCRA cells | Cross-pod comparisons |
| Caller `submittedAt` | Refund ordering and audit only | Any decision |

Because the scripts take `now` as an argument, the pod's clock is used for local cells and Redis's clock for strict ones. That is deliberate: it keeps the number of `TIME` calls at zero (a `TIME` inside every script doubles the command count) at the price of a drift the next subsection bounds.

### 8.6 Durability and eviction are correctness

| Risk | Mitigation | Why it is not optional |
| --- | --- | --- |
| Eviction under memory pressure | `noeviction`, memory alarm at 70%, 2× headroom | An evicted GCRA cell resets a limit: free capacity |
| Host loss | Zone-redundant replica, automatic failover in seconds | Cells are not rebuildable from Postgres (§1.5) |
| Region loss | Active geo-replication (verify the current regional support) with a read-write secondary | RTO ≤ 15 min (§13.7) |
| Accidental flush | Persistence (AOF everysec), restricted admin commands, no `FLUSHALL` in any pipeline | RPO ≤ 1 s on counters is enough; a flush is not |
| Point-in-time restore | Restore, then **re-establish consumption** before serving allows (§13.4) | A restore rewinds the month: a tenant gets its quota back |

The last row is the one that surprises people: restoring a limiter is not like restoring a database, because the restored state is *behind* reality, and "behind reality" means previously consumed units are available again. §13.4 gives the runbook.

### 8.7 Sizing

From §3.2: ~4,500 ops/s at peak, 13,500 with 3× headroom, ~300 MB of payload and ~2.5 GB per region with replicas. That is a small cluster: **two shards**, zone-redundant, memory-optimised family, sized on blast radius and headroom rather than throughput. The constraint to check on the service's own sizing page is ops/s per shard and the memory floor, never a blog post's benchmark.

---

## 9. Partitioning, whales and resize

### 9.1 Key space dimensions

- **Tenant dimension** (the hash tag, free): everything for `t-acme` is one slot, so tenant + key + route checks are one script and one round trip.
- **Limit dimension**: `cell:<limitId>` inside the tenant tag. No extra routing.
- **IP dimension** (tier 0): separate namespace, `rl:v1:ip:{<ip>}:waf`, kept out of the tenant tags on purpose, because IP keys are the highest-cardinality and the least valuable.

That single decision — hash tag by tenant — is what removes cross-shard checks from the request path, and it is also what creates the whale problem: a tenant's throughput ceiling becomes one shard's throughput ceiling.

### 9.2 Routing and rendezvous hashing

- The slot → shard map is Redis Cluster's; the client library routes. There is no application-level shard map to keep.
- For the *lease ledger* keys and the per-IP namespace (not hash-tagged by tenant), the pod uses rendezvous hashing so a shard removal remaps only its share of keys instead of all of them.
- Sticky routing is deliberate: a pod holds leases per tenant and prefers the same shard, so its lease ledger and its cells stay co-located.

### 9.3 Whales

A tenant at 40% of platform traffic is a real customer, not a bug, and it must not melt a shard:

| Degree | Mechanism | Cost |
| --- | --- | --- |
| 1 | A reserved-capacity budget: the tenant's own GCRA cell, hash-tagged, so its keys cannot borrow another tenant's capacity | free — it is the default |
| 2 | Bigger leases to its own pods, so the tenant rarely touches Redis at all | free, and the first thing to try |
| 3 | A dedicated shard ("shard per whale"), with its cells moved by dual-write | one shard's cost, for one tenant |
| 4 | Split sub-counters: `cell:<limitId>:<i>` for i in 0..K, with the rule *allow only if the hashed sub-counter allows*, and reconcile to the tenant budget | K× cells; a client that hashes to a busy sub-counter is denied early — documented skew |

The order matters: option 1 is always on, option 2 solves most whales at 40k rps, and options 3 and 4 exist for the 0.1% of tenants that are larger than a shard.

### 9.4 Resize merge rules

The function of a resize is to move cells from old keys to new keys without handing out capacity. Two rules, both conservative:

| Algorithm | Merge on write to the new key | Why not the alternative |
| --- | --- | --- |
| GCRA | `TAT_new = max(TAT_old, TAT_new)` | `min` would move the arrival time backwards and mint capacity |
| Token bucket | `tokens_new = min(tokens_old, tokens_new)`, `t_new = max(t_old, t_new)` | Taking the max of tokens hands out a free refill |
| Fixed window | `used_new = max(used_old, used_new)` | Summing double-counts; min gives free units |
| Sliding window | Per-window `max` of counts | Same reasoning |

Sequence of a resize: raise the shard count in `meta`, dual-write to the new keys while reads still come from the old (§7.5), run a background copier that applies the merge rule, flip reads, then delete the old keys after a full window has passed — never sooner, because a window that has not closed is state you would lose.

---

## 10. Clocks, consistency, and the bound on over-admission

### 10.1 What a caller may assume

1. An `allowed: true` is honoured by this pod for at least its lease's lifetime; nothing later revokes it.
2. An `allowed: false` is final for that request; a retry before `retryAfterMs` will also be denied, by design.
3. Denials are accurate in steady state, and after a single failure the fleet may over-admit by at most the bound in §10.2 — never more.
4. A `strict` decision is exact at the moment Redis answered, within one Redis round trip.
5. Two identical decisions with the same decision id are the same decision; a retried consume with the same idempotency key never deducts twice.

### 10.2 Leases, and the arithmetic that bounds over-admission

A lease is a grant of `L` units to one pod for `ttl` milliseconds. Worst case: every pod holding a live lease has spent nothing, Redis dies, and every pod then serves its full lease.

```
worst_case_units  = pods × L
worst_case_time   = pods × L / tenant_rate        (how many seconds of the tenant's rate)

L    = clamp(2 × tenant_rate / pods, 1, 2000)      (2 seconds of rate, spread over the fleet)
ttl  = 3000 ms
```

Worked example for a 10,000 rps tenant with 100 limiter pods:

| Quantity | Value | Note |
| --- | --- | --- |
| Lease size `L` | `2 × 10,000 / 100 = 200` | two seconds of the tenant's rate, split |
| Simultaneous leases | 100 | every pod |
| Worst-case burst after Redis loss | 100 × 200 = 20,000 units | 2 s of the tenant's rate, all at once |
| Additional exposure from a lost pod's unspent lease | ≤ 200 units | bounded by the lease, released by TTL in 3 s |
| Worst case with the emergency cap (§13.4) | ≤ 30% of plan, cumulative | the cap is the second bound |

That is the whole promise, and it is a *number*: "a fleet that loses Redis can deliver 2 seconds of the tenant's contracted rate, then it stops". Anything weaker than that is not a bound, and anything stronger needs synchronous Redis on every request.

### 10.3 Region and global budgets

- Each region holds the tenant's rate cell for its own traffic, sized `tenant_rate × region_share` (default 100%/3 ≈ 33%, configurable per tenant).
- The global budget is the tenant's monthly quota and any cross-region cap. It is enforced **strictly** at the owning region for money endpoints, and otherwise by a watermark: each region publishes consumption to Event Hubs every 5 s and the owner returns a watermark every 5 s, so a region may spend its lease plus up to 5 s of rate against the global cap.
- Consequence, documented: global caps can be exceeded by up to one watermark interval for non-money metrics; monthly quota and money endpoints are exact because they are strict.

### 10.4 Clock skew

Skew exists between pods (NTP bounds, VM migration, suspend/resume) and is the classic correctness hole:

| Source | Bound | Defence |
| --- | --- | --- |
| Pod vs Redis | < 50 ms in a region with healthy NTP | Strict checks use `Redis TIME`; local cells use the pod clock |
| Region vs region | < 500 ms | Cross-region checks are strict and use the owner's clock |
| A suspended VM resuming | unbounded jump forward | Clamp: a pod whose wall clock jumps > 5 s resets its lease map and refills |
| A caller's clock | arbitrary | Never used for a decision |

Two clamps in the scripts make a skewed clock harmless rather than generous: `if tat < now then tat = now end` (a rewound cell refills instead of granting a backlog) and `math.max(0, now - t)` in the token bucket (a fast clock does not mint tokens).

### 10.5 Idempotency, retries and refunds

- A retried decision without an idempotency key spends twice. That is documented and deliberate: per-request dedupe state costs more than the over-count at 40k rps.
- A strict consume takes an `Idempotency-Key`; a replay returns the stored response and deducts nothing.
- A refund (`POST ...:consume` with `refund: true`) returns units exactly once, is bounded to 5% of the monthly grant per day, and above that needs an override — otherwise a retry bug becomes free capacity.

### 10.6 Policy change consistency

- `effective_at` is a boundary: a policy is applied at a minute boundary or a window boundary, never mid-window, because a mid-window shrink retroactively denies a tenant that was within its limit.
- During a transition, both are enforced: `min(old, new)` for a shrink, `max(old, new)` for a raise. The transition ends when the old version's last window has closed.
- A request carries the `policyGeneration` it was decided with, so an explain after a rollout shows which policy actually applied — otherwise every post-incident review argues about a configuration that no longer exists.

---

## 11. Algorithms, with code

### 11.1 Comparison

| Algorithm | State per key | Ops per decision | Accuracy | Boundary behaviour | When to use |
| --- | --- | --- | --- | --- | --- |
| Fixed window | 1 int | 1 (`INCRBY`) | Exact per window, wrong at the edge | **Up to 2× the limit** across a boundary | Daily/monthly quota, coarse counting |
| Sliding window log | N timestamps | 1 script, O(log N) | Exact | None | Low limits (≤ 10/min) where exactness is contractual |
| Sliding window counter | 2–3 ints | 1 script | Approximate (~6% error at 33 windows) | Bounded by the limit in each of two windows | Smooth metering without a burst guarantee |
| Token bucket | 2 (time, tokens) | 1 script | Exact | Burst up to capacity, refills smoothly | Plans sold as "100 rps with bursts of 200" |
| GCRA | 1 float | 1 script | Exact | Burst up to `tau`, refills smoothly, no boundary | **The default** for rate and burst |
| Concurrency | 1 int | 2 (acquire, release) | Exact while releases are honest | n/a | Protecting a downstream with n in-flight |
| Adaptive (AIMD / gradient) | few ints | 0 network | Approximate, self-tuning | n/a | A limiter whose correct rate is unknown |

### 11.2 Fixed window, and the burst it permits

```ts
// A fixed window is one counter per window id, and that is its flaw.
const windowId = Math.floor(nowMs / windowMs);
const key = `${prefix}:fw:${limitId}:${windowId}`;
const used = await redis.incrby(key, cost);
if (used === cost) await redis.pexpire(key, windowMs);   // TTL once, at creation
const allowed = used <= limit;
```

With a limit of **100 per minute**, a client that sends 100 requests at 59.9 s and 100 at 60.1 s is entirely within "100 per minute" by the counter's own arithmetic and has sent **200 requests in 200 ms**. That is not a bug in the code; it is the algorithm. Anything a customer can measure will find it, so a fixed window is only acceptable where nobody measures bursts: quota, not rate.

### 11.3 Sliding window log

```ts
// Exact: every accepted request is a member. Memory is the price.
const key = `${prefix}:log:${limitId}`;
const now = nowMs;
await redis.zremrangebyscore(key, 0, now - windowMs);
const used = await redis.zcard(key);
if (used >= limit) {
  const [oldest] = await redis.zrange(key, 0, 0, 'WITHSCORES');
  return { allowed: false, retryAfterMs: Number(oldest[1]) + windowMs - now };
}
await redis.zadd(key, now, `${now}:${seq()}`);
await redis.pexpire(key, windowMs * 2);
```

At 1,000 rps this is 60,000 members and ~3.3 MB per key — the reason it is reserved for low limits and never used for a tenant's main rate limit.

### 11.4 Sliding window counter

```
estimate = previous_window_count × (1 − elapsed_fraction_of_current_window)
         + current_window_count
```

Two counters and the fraction of the current window elapsed. It removes the fixed window's worst edge (the previous window is decayed rather than forgotten) at the cost of an approximation: for uniformly distributed traffic the error is small; for adversarial traffic, two adjacent windows can still each reach the limit. Published analyses put the error around 6% with 33+ windows per period; the exact error depends on the arrival distribution, so this document does not claim a universal bound.

### 11.5 Token bucket

```
tokens = min(capacity, tokens + elapsed × rate)
allow  = tokens ≥ cost
```

Two fields and one script. It is what customers expect when a plan says "100 requests per second, bursts up to 200" — `rate = 100`, `capacity = 200`.

### 11.6 GCRA — the default

GCRA (generic cell rate algorithm) is a leaky bucket expressed as a single number: the theoretical arrival time (`TAT`) of the next request.

```
T    = emission interval = 1000 / rate        ms per unit
tau  = burst tolerance   = (burst − 1) × T
allow when: TAT + T − tau ≤ now
then:       TAT = max(TAT, now) + T
retryAfter = (TAT + T − tau) − now
```

```ts
// Local, in-memory GCRA cell: the same arithmetic as script 1, no I/O.
type Cell = { tatMs: number };

export function gcraDecide(cell: Cell, nowMs: number, emissionMs: number, tauMs: number, cost: number) {
  const T = emissionMs * cost;                 // weighted cost is one multiplication
  let tat = cell.tatMs;
  if (!Number.isFinite(tat) || tat < nowMs) tat = nowMs;
  const nextAllow = tat + T - tauMs;
  if (nextAllow <= nowMs) {
    cell.tatMs = tat + T;
    return { allowed: true, retryAfterMs: 0, slackMs: nextAllow - nowMs };
  }
  return { allowed: false, retryAfterMs: nextAllow - nowMs, slackMs: 0 };
}
```

Why it is the default, in four properties:

- **One cell.** A single number holds the whole state; there is no second field to get out of step.
- **No boundary.** There is no window id, so there is no edge at which a limit doubles.
- **Weighted cost is free.** `cost` multiplies the emission interval, so a 5,000-token LLM call and a 1-byte upload share one cell and one script.
- **The burst is a time, not a counter.** `tau` cannot drift, and it converts directly into the retry hint a client needs.

```mermaid
stateDiagram-v2
  state "Empty cell (TAT <= now)" as E
  state "Reserved (now < TAT <= now + tau)" as R
  state "Burst exhausted (TAT > now + tau)" as X
  [*] --> E
  E --> E: request, TAT = now + T
  E --> R: many requests in a burst
  R --> R: request, TAT += T
  R --> X: TAT passes now + tau
  X --> X: deny, return TAT - tau - now
  X --> R: time passes, TAT falls back to now + tau
  R --> E: idle longer than tau
```

### 11.7 Concurrency and adaptive limiters

A rate limit protects throughput; a **concurrency limit** protects a downstream from too many in-flight requests, which is a different failure (a slow dependency makes a rate limit useless: 10 rps against a 5-second dependency is still 50 in flight).

```ts
// Acquire on the way in, release on the way out. The release is the contract.
const slot = await concurrency.tryAcquire(key, limit, 2000);   // TTL = the pod's liveness bound
if (!slot.ok) return { status: 503, retryAfterMs: 1000 };
try { return await downstream(); } finally { await slot.release(); }
```

Two traps: a pod that crashes with slots held leaks them (the TTL reclaims them in 2 s), and a release that is skipped on an error path turns the limit into a slow leak — the reason the release is in a `finally`.

An **adaptive** limiter is for the case where the right limit is unknown (a new dependency, a shared database): AIMD adds one on success and multiplies down on a timeout, or a gradient limiter keeps `concurrency ≈ rtt_min / rtt_actual × concurrency`. Both are per-pod, both are approximate, both are better than a guessed constant.

### 11.8 Composition and order

A request is checked against several limits, and the order is a cost decision:

| Order | Check | Cost | Rationale |
| --- | --- | --- | --- |
| 1 | Override block | in-memory | A blocked tenant must not spend anything |
| 2 | Tenant budget (lease) | in-memory | The fairness guarantee runs before the details |
| 3 | Per-key rate (local cell) | in-memory | Cheap, and the most likely deny |
| 4 | Per-route rate (local cell) | in-memory | Cheap |
| 5 | Strict limit (quota, money) | one Redis call | Only after everything free has passed |
| 6 | Concurrency acquire | one Redis call | Last, because it is only relevant for admitted work |

All limits of one tenant are in one slot, so a strict check of several limits is one script with several keys — the reason the hash tag is by tenant and not by limit. §12.4 shows what happens when a request passes five checks and is denied by the last one: the first four were wasted work, which is why cheap denials come first.

### 11.9 Choosing, by dimension

| Dimension | Default algorithm | Why |
| --- | --- | --- |
| Tenant rate | GCRA, leased | Burst tolerance is contractual, and the lease is what keeps it off the network |
| API key rate | GCRA, local cell plus claims | Spread across pods, so claims keep it fleet-wide |
| User rate | GCRA or sliding window counter | High cardinality, low value per hit: prefer the cheaper state |
| Route rate | GCRA | Often `strict` for writes |
| Daily/monthly quota | Fixed window keyed by period start | Quota is not burst-sensitive; `min` arithmetic at resize |
| Concurrency | Semaphore with TTL release | Different failure mode from rate |
| Cost in tokens or bytes | GCRA with weighted `cost` | One cell serves every weight |

---

## 12. Handling huge traffic

### 12.1 Four tiers, cheapest first

| Tier | Mechanism | Absorbs | Marginal cost per request |
| --- | --- | --- | --- |
| 0 | Front Door WAF per-IP rate rules, ASN and geo blocks | Floods, scans, a botnet; ~95–99% of an HTTP attack | ~$0 (no origin request) |
| 1 | Gateway plan and per-key counters (APIM self-hosted) | Slows a single key; per replica, so approximate | one gateway hop |
| 2 | Limiter lease (tenant budget) + local GCRA cells | The 95% of legitimate decisions; exact per tenant | one limiter hop, no network |
| 3 | Limiter strict (Redis `EVALSHA`) | Quota, money endpoints, concurrency | one Redis round trip |

Only after all four do you add replicas (§12.7). The trap is inverted: teams add Redis capacity first, because that is the component they can see.

### 12.2 Tier 0 is where an attack dies

- WAF managed rules (OWASP core, bot protection) plus a per-IP rule of 1,000 requests / 5 minutes with a 15-minute block, and per-ASN aggregation so a distributed botnet is not invisible per IP.
- A request refused at the POP costs a WAF evaluation and no origin request. At 3× peak for a minute, tier 0 is the difference between a blip and a bill.
- A false positive here is the most expensive mistake in the design (it blocks real customers at the edge): every block is logged with the rule id, and the block rate per ASN is alerted (§15.5).

### 12.3 Tier 1 is convenience, not correctness

APIM's per-representation counters are **local to the gateway replica**, so `rate-limit-by-key` with N replicas admits up to N× the configured limit. That is fine for "slow a noisy key down", and wrong for "bill a plan". The document says so explicitly, and §4.3 lists what tier 1 cannot do; the simulator demonstrates the `N×` over-admission live.

### 12.4 Leases and claims, with the escalation rate

- Leases carry the tenant budget: one grant per (pod, tenant) per 2 s, or when credit falls below 25% — ~1,000 refills/s at peak.
- Local cells carry per-key and per-route limits. A pod that has spent more than half of a key's local allowance asks for a claim (script 7), which is ~1,500/s at peak — deliberately a fraction of the request rate, and the difference between 4,500 and 40,000 Redis ops/s.
- Sync-on-threshold rather than sync-everything is the whole trick: a pod that is nowhere near a limit must not consume shared state.

### 12.5 Fairness between tenants

| Mechanism | Effect | Cost |
| --- | --- | --- |
| Reserved capacity per tenant (own cell) | A whale cannot borrow a small tenant's capacity | free |
| Region share (`tenant_rate × region_share`) | A hot region cannot drain the tenant's global budget | free |
| Burst credits (`tau` sized to the plan) | A legitimate batch passes; a loop is denied | free |
| Weighted fair share across tenants on one shard | Shard throughput is divided by contracted rate, not by arrival order | one counter per shard |

Without the first row, a limiter becomes a denial-of-service tool: a whale's traffic pushes every small tenant's cells out of the shard's CPU and they are denied for a reason that has nothing to do with their own usage.

### 12.6 Admission control and shedding

- The limiter itself has a bounded queue: 400 in-flight per pod at p99 1 ms; above that it sheds with `limiter_overloaded` (§6.5) rather than growing latency; the gateway's reaction is defined in §13.3.
- Shedding order inside the platform: abuse suspects → deep pagination and analytics → non-mutating reads for over-quota tenants → mutating writes → auth and payment. The order is a product decision, written down, tested.
- Every shed is counted by class, because a shed that nobody counts becomes an incident nobody explains.

### 12.7 Autoscaling

| Component | Signal | Floor | Ceiling | Notes |
| --- | --- | --- | --- | --- |
| Limiter pods | concurrent decisions (KEDA `http`) | 12 (4 per region) | 200 | 400 decisions/s per pod; scale-out in < 30 s |
| Gateway (self-hosted) | concurrent requests | 6 | 120 | APIM policy evaluation is the cost |
| Rollup writer | Event Hubs lag | 2 | 8 | Lag-based, never CPU |
| Compiler job | queue depth | 0 | 1 | Runs to completion; concurrency group in CI prevents a race |

Rules of thumb: scale on the signal closest to user-visible latency (concurrency, lag), never on CPU; keep a warm floor so a 3× spike is absorbed in the seconds before the scaler reacts; and remember that a new pod is useless until its first lease lands (§13.6).

---

## 13. Reliability and degradation

### 13.1 Timeouts, retries and budgets per hop

| Hop | Timeout | Retry | Notes |
| --- | --- | --- | --- |
| Caller → Front Door | 10 s | caller's | connection reuse expected |
| Front Door → gateway | 10 s | 1 on connection failure | second origin in the group |
| Gateway → limiter | 2 ms (lease) / 8 ms (strict) | 0 | the timeouts are the design: a limiter that answers late is a limiter that denies |
| Limiter → Redis | 5 ms (p99 1.5 + margin) | 1 with jitter, then circuit | never blocks a request on a retry |
| Limiter → Event Hubs | 500 ms | exponential, 5 attempts, buffered | telemetry loss is survivable |
| Rollup writer → Event Hubs | 30 s | exponential | lag is acceptable |
| Policy loader → Blob | 5 s | 3 | the current bundle keeps serving |

Retries must be jittered (`base × 2^n × random()`), and a retry must respect the caller's deadline: a strict check that cannot finish in the deadline is `deadline_exceeded` (§6.5), not a slow allow.

### 13.2 Circuit breakers

Per dependency, per pod: open after 5 consecutive failures or > 50% errors in a 10 s window; half-open after 5 s with one trial.

| Breaker | Open means | Request outcome |
| --- | --- | --- |
| Redis | A strict limit cannot be evaluated | Fail closed for quota and money limits; fail open with the emergency cap for availability limits |
| Event Hubs | Telemetry is buffered locally (bounded 50 MB, then dropped old events) | No effect on decisions |
| Blob (bundle) | The current bundle stays loaded | No effect until the process restarts |
| Postgres (overrides) | Overrides are unavailable; cached overrides keep working for 60 s | No effect on the steady state |

### 13.3 The degradation ladder

| Level | Trigger | Behaviour | Client sees |
| --- | --- | --- | --- |
| L0 normal | — | Lease and strict paths as designed | `200`, correct headers |
| L1 lease-only | Redis slow (> 5 ms p99) or circuit open | Only leases and local cells; strict routes fail closed | `429` on strict routes, `200` elsewhere, `x-degraded: lease-only` |
| L2 capped | Redis unavailable for > 30 s | Fail open with the **emergency cap**: `failed_open_share` (default 30%) of the tenant's plan | `200` with `x-degraded: capped`, volume limited |
| L3 shadow | Policy or bundle failure | Limits are computed and logged but not enforced (no 429 from the limiter) | `200`, and a deny is recorded as `would_deny` |
| L4 bypass | Limiter fleet unavailable | The gateway admits everything, tier 0 only | `200`, `x-degraded: bypass`, a Sev1 alert |

Every level has a named owner and an alert that fires on entry. L3 and L4 are last resorts for availability, and both are visible in the response headers so a customer can see that they were not being limited.

### 13.4 Redis loss and the restore that rewinds consumption

Redis loss, in order:

1. The breaker opens (5 failures). L1: leases and local cells keep working; strict routes return `429` only when they would deny, otherwise `dependency_degraded` if they cannot be evaluated at all — a fail-closed class never fails open.
2. If the outage passes 30 s, L2: fail open with the emergency cap. Each pod allows at most `failed_open_share × plan` per second, so the tenant gets 30% of its plan instead of an unlimited firehose.
3. Recovery is a ramp, not a switch: 30 s at the cap, then 60 s ramping to 100% while watching the deny ratio, because the first minute after recovery is when a backlog arrives all at once.

Point-in-time restore needs its own runbook because the restored counters are *behind* reality:

```
1. Restore the cluster to T-0 (the last snapshot)      -> cells now under-count consumption
2. Hold the fleet at L2 (capped) so nothing is served from rewind state
3. Re-establish consumption:
     a. replay decision_events from T-0 to now for quota metrics (idempotent by decision_id)
     b. for rate cells, do nothing: a rate cell's state is a few seconds old by definition
     c. for monthly quota, prefer the usage_rollups total when it is ahead of the cell
4. Take the larger of (cell, rollup) per quota metric      <- over-count, never under-count
5. Ramp L2 -> L0 over 60 s, watching denies
```

Step 4 is the rule that matters: when two copies disagree, a limiter rounds *against the customer* on quota and *against the platform* on rate, and the reason is written down so the next review does not "fix" it.

### 13.5 A pod that dies holding a lease

A lease is `ttl`-bound (3 s), so a crashed pod's unspent units return within 3 s. That is the cost of the design: **a crash is a 3-second over-admission window**, not a lost budget. A long lease for a whale tenant is the trade: fewer refills, a larger crash window, so a whale's lease TTL is 1 s, not 3.

### 13.6 Cold start and deploy stampede

- A new pod with an empty lease map denies service to nobody: its first decision triggers a grant. But 40 new pods starting at once against one tenant is 40 simultaneous grants, and against 25,000 tenants it is a refill spike.
- Defences: pre-warm a new revision with the top 200 tenants' leases before it takes traffic; jitter every refill by ±300 ms; ramp a new revision at 10% traffic; and never deploy across a window boundary (§16.4).
- A lease-grant storm is visible as a spike in Redis ops/s with no matching request spike — an alert in §15.4, because the usual cause is a rollout, not a customer.

### 13.7 Zone and region failure, and the availability arithmetic

- Zone loss: Redis replica promotion (seconds), limiter pods in the surviving zones (the fleet is zone-spread), the leases already held keep serving. Composite: a zone loss is a partial L1 at worst, not an outage.
- Region loss: Front Door origin group fails over (health probes), each region is independent for rate limits, and the global quota is owned by one region with a documented promotion step (§16.3 DR).
- Arithmetic worth writing down: `FrontDoor 99.99 × gateway 99.95 × limiter 99.95 × Redis 99.9 ≈ 99.79%`, which is *below* the 99.99% decision SLO — so the SLO is only reachable **because** the limiter degrades instead of failing (leases at L1, the cap at L2). That is not a marketing claim; it is why §13.3 exists.

### 13.8 Chaos and load tests

Run against staging, weekly, in the simulator too (the app's failure buttons are the same experiments):

| Experiment | Expected | Assertion |
| --- | --- | --- |
| Steady 3× peak for 15 min | no queuing, p99 within budget | deny ratio matches the planned limit |
| 6× spike for 60 s | tier 0 absorbs; origin untouched | origin rps does not rise |
| Kill a Redis shard | leases serve; strict closed; L1 | zero 5xx on non-strict; over-admission within bound |
| Kill the Redis primary only | failover < 15 s | refill spike < 3× baseline |
| Kill 20% of limiter pods mid-run | survivors absorb | no decision errors, p99 ≤ 2 ms |
| Freeze Redis for 40 s (no failover) | L2 cap | over-admission ≤ cap × 40 s |
| Publish a shrunken policy mid-window | dual limit | no 429 in the first minute |
| Replay 10k deny events into the rollup writer | idempotent | usage unchanged after replay |
| Restore from PITR with a tenant mid-month | re-establish consumption | remainder never above the true remainder |

---

## 14. Security and abuse

### 14.1 Identity, and why a header is never the identity

- Entra External ID issues 15-minute access tokens with `sub`, `tenant`, `keyId` and scopes. The gateway validates signature, issuer, audience, `exp` and scope, and the limiter re-checks that the asserted `tenant`/`keyId` belong to the token — a caller cannot limit or unlimit someone else by sending their id.
- The API key secret is presented once and stored as a hash; the key's *prefix* identifies the key for logging and never authorises anything.
- IP is taken from the connection; `X-Forwarded-For` is read only from the trusted hop count Front Door sets, and never trusted from a caller. Per-IP limits keyed on a spoofable header are worse than no per-IP limit, because they let an attacker get an innocent IP blocked.

### 14.2 The trust boundary

| Hop | Authenticates | Limits keyed on |
| --- | --- | --- |
| Caller → Front Door | TLS, WAF rules | IP, ASN, path (coarse) |
| Front Door → gateway | origin token (private path) | nothing (the edge already did) |
| Gateway → limiter | service token, mTLS | tenant, key, route |
| Limiter → Redis | Entra data-plane token or TLS + key | nothing (it holds the cells) |
| Limiter → Event Hubs | managed identity | tenantId partition key |

### 14.3 Botnets, and why two dimensions are needed

A botnet with 50,000 IPs defeats a per-IP limit and has no API key. That traffic is stopped at tier 0 by reputation, ASN aggregation and bot protection, and at tier 1 by "unauthenticated allowance": an anonymous IP may make a small number of requests per minute, which is far below its per-IP burst — so the cost of a distributed attack is amortised instead of being free.

The two dimensions (per identity and per IP) are both required and neither is sufficient: per-IP alone blocks a whole NAT'd office; per-identity alone gives the botnet free capacity.

### 14.4 Shadow mode, and the rule about new limits

A new or tightened limit ships in **shadow** first: the limiter computes and logs it and returns `would_deny` without emitting a `429`. Shadow mode is a first-class policy field (`kind: 'shadow'` in the override store), because the alternative — tuning a limit in production on paying customers — is how a platform loses a customer in an afternoon.

### 14.5 The limiter as an amplifier

The limiter is itself a target: a decision endpoint that costs more than the request it guards is a DoS amplifier.

| Attack | Defence |
| --- | --- |
| Decision endpoint flooded with random keys | Per-caller quota on the decision API itself; keys unknown → 404 before any state is touched |
| Cache-busting headers to defeat edge caching | The decision path is never cached; the header-only GET is keyed on the canonical key id only |
| One tenant's keys cycling to exhaust policy matching | Route matching is compiled and hashed at compile time, not matched with regexes on the hot path |
| A retry loop that amplifies | `Retry-After` plus a per-key retry budget (retries beyond 5% of the allow rate are charged double) |
| Deny storms triggered deliberately | Deny ratio per tenant is monitored; a 30 percentage-point jump in 10 minutes pages a human (§15.5) |

---

## 15. Observability

### 15.1 Pipeline

OpenTelemetry from the gateway and the limiter into Application Insights (workspace-based) for requests, dependencies and exceptions; custom metrics for decisions; Front Door and APIM diagnostics into Log Analytics; decisions (5% sampled allows, 100% denies) into Event Hubs and then Data Explorer; one `traceparent` from the POP through the gateway, the limiter, the Redis command, the Event Hubs send and the rollup writer.

### 15.2 SLIs and SLOs

| SLI | Definition | SLO (30 days) | Error budget |
| --- | --- | --- | --- |
| Decision availability | `200` from `POST /v1/decisions` | 99.99% | 4.3 min |
| Fast-path latency | p99 ≤ 1 ms at the pod | 99% of 5-minute windows | — |
| Strict latency | p99 ≤ 6 ms in-region | 99% of windows | — |
| Over-admission | measured vs the computed bound (§10.2) | 100% of windows within bound | 0 tolerated |
| Quota accuracy | rollup total vs cell total ≤ 0.1% | 99.9% of tenants | 0.1% |
| Policy freshness | publish → loaded in every pod ≤ 90 s | 99.9% | — |
| Lease health | lease miss rate < 5% | 99% of windows | — |

### 15.3 Metrics

`decision_total{result, tier, reason}`, `decision_latency_ms{tier}`, `deny_ratio{tenant_class}`, `headroom_ratio{limit_class}`, `lease_refills_total`, `lease_miss_ratio`, `redis_ops_total{script}`, `redis_latency_ms`, `claim_escalations_total`, `skew_ms{pod}`, `bundle_age_s`, `origin_queue_depth`, `failed_open_units_total`, `over_admission_ms{tenant}`.

### 15.4 KQL

```kusto
// p50/p95/p99 decision latency by tier, last 30 minutes
AppMetrics
| where TimeGenerated > ago(30m) and Name == "decision_latency_ms"
| extend tier = tostring(customDimensions.tier)
| summarize p50 = percentile(value, 50), p95 = percentile(value, 95), p99 = percentile(value, 99)
          by tier, bin(TimeGenerated, 1m)
| render timechart
```

```kusto
// deny ratio by tenant class, and the limits that deny
AppMetrics
| where TimeGenerated > ago(1h) and Name == "decision_total"
| extend result = tostring(customDimensions.result), reason = tostring(customDimensions.reason)
| summarize allows = countif(result == "allow"), denies = countif(result == "deny") by reason, bin(TimeGenerated, 5m)
| extend deny_pct = round(100.0 * denies / (allows + denies), 2)
| where deny_pct > 5
| order by deny_pct desc
```

```kusto
// lease misses and refill storms: the signature of a bad rollout
AppMetrics
| where TimeGenerated > ago(2h) and Name in ("lease_miss_ratio", "lease_refills_total", "redis_ops_total")
| summarize avg(value) by Name, bin(TimeGenerated, 1m)
| render timechart
```

```kusto
// a customer's question: why was this request denied?
let id = "d-01HX8Z4A2M";
DecisionEvents
| where DecisionId == id
| project occurred_at, tenant_id, key_id, route, allowed, decided_by, denied_by,
          cost_units, retry_after_ms, bundle_id, explain
```

### 15.5 Alerts

| Alert | Condition | Action group | Severity |
| --- | --- | --- | --- |
| Wrong-deny on a top tenant | deny ratio for any tenant in the top 100 rises > 10 points in 10 min | on-call + account owner | Sev1 |
| Decision errors | 5xx from the limiter > 0.1% for 5 min | on-call | Sev1 |
| Fast-path latency | p99 > 1 ms for 10 min | on-call | Sev2 |
| Strict latency | p99 > 6 ms for 10 min | on-call | Sev2 |
| Lease miss storm | miss ratio > 20% or refills > 5× baseline | on-call | Sev2 |
| Redis memory | > 70% of maxmemory (eviction is correctness) | on-call | Sev1 |
| Over-admission | measured > bound for 5 min | on-call | Sev2 |
| Degraded mode | any `x-degraded` response for 5 min | on-call | Sev2 |
| Policy freshness | bundle age > 10 min, or a publish not visible in 90 s | engineer | Sev3 |
| WAF block spike | block rate > 10% of requests for 5 min | security | Sev3 |

### 15.6 The three dashboards and the runbook

1. **Decisions**: allow/deny, reasons, latency by tier, `decidedBy` mix (`lease`/`local`/`redis`/`override`/`failopen`).
2. **State**: Redis ops/s by script, latency, memory, lease inventory, refills, claims, skew.
3. **Business**: usage per tenant, quota burn versus the month, over-admission, top tenants by deny ratio.

The runbook for "why is this customer being limited", in order: decision id → `GET /v1/decisions/{id}` → the bundle generation → the cell state at that instant → the override that was live → the policy version that generation compiled. Every step is a lookup, which is why the decision record carries all of it.


---

## 16. Azure mapping and deployment

`azure-deployment-design.md` reviews this same workload against the five Azure Well-Architected Framework pillars. This section is the mapping itself.

### 16.1 Services and tiers

| Role | Azure service | Suggested tier | Why |
| --- | --- | --- | --- |
| Edge, WAF rate rules, TLS | **Azure Front Door Premium** | Premium | WAF custom rate-limit rules, bot protection, Private Link origins, origin groups |
| Tier-1 policies, JWT, products | **API Management** | Premium control plane + **self-hosted gateways** on Container Apps | Self-hosted gateways scale to the 40k rps hot path; `rate-limit-by-key`, `quota-by-key`, `llm-token-limit` |
| Caller identity | **Microsoft Entra External ID** | pay-as-you-go | Short-lived tokens with tenant and key claims |
| Limiter decision API | **Azure Container Apps** | Consumption/Dedicated, 12–200 replicas | KEDA on concurrency, revisions for canary, no cluster to run |
| Authoritative counters | **Azure Managed Redis** | Balanced, memory-optimised, zone-redundant, 2 shards | Entra data-plane auth, clustering, geo-replication |
| Policy documents | **Azure Cosmos DB for NoSQL** | serverless or autoscale RU/s | Global reads, change feed to the compiler, versioned documents |
| Compiled bundle | **Storage (Blob)** | Standard GPv2, immutable blobs | One signed artifact, `ETag` polling, no Cosmos on the hot path |
| Compiler | **Container Apps Job** | Consumption | Runs on a change notification, exits |
| Overrides and accounting | **Azure Database for PostgreSQL — Flexible Server** | General Purpose, zone-redundant HA | Transactions, PITR 35 d, read replica for reporting |
| Decision stream | **Event Hubs** | Standard, 8 partitions (tenantId key) | Buffers denials and sampled allows; capture to Blob |
| Rollups and forensics | **Container Apps** + **Azure Data Explorer** | small clusters | Billing-grade aggregation; deny forensics over 90 days |
| Secrets | **Key Vault** | Standard, private endpoint | Signing keys, origin token, rotation |
| Images | **Azure Container Registry** | Standard, private endpoint | Immutable `sha-` tags, scanning |
| Telemetry | **Application Insights + Log Analytics + Azure Monitor** | workspace-based, 90 d | SLOs, alerts, workbooks |
| Deploys | **GitHub Actions** with OIDC | federated credential | No stored secrets; `what-if` gate |

### 16.2 Topology

```mermaid
flowchart TB
  subgraph edge["Global edge"]
    FD["Front Door Premium<br/>WAF rate rules · Private Link"]
  end
  subgraph region["Region (EU / NA / APAC)"]
    subgraph cae["Container Apps environment"]
      GW["APIM self-hosted gateways"]
      L["Limiter pods"]
      UR["Rollup writer"]
      QC["Quota compiler job"]
    end
    PE["Private endpoints"]
    RD[("Azure Managed Redis<br/>2 shards · zone redundant")]
    CO[("Cosmos DB<br/>policies")]
    PG[("PostgreSQL<br/>usage · overrides")]
    EH["Event Hubs"]
  end
  FD --> GW
  GW --> PE --> L
  L --> PE
  PE --> RD
  PE --> PG
  L --> EH
  EH --> UR --> PG
  CO --> QC --> PE
  L -.bundle.-> PE
```

### 16.3 Deployment specifics that are easy to get wrong

- **Self-hosted gateways, not one APIM unit, carry the hot path.** A single APIM unit's documented throughput is orders of magnitude below 40k rps with policies; the self-hosted gateway on Container Apps is the scale unit, and it keeps `rate-limit-by-key` counters per replica (hence tier 1's over-admission, §12.3).
- **Lua scripts and bundles are versioned with the image.** A revision must never read a counter written by an incompatible script: key names carry `v1`, script SHAs are loaded per connection, and a bundle carries `schema_version` — a canary reads either version and writes only its own.
- **Redis `noeviction`, memory alarm at 70%, persistence on.** An eviction policy that evicts a rate cell is a correctness incident, and a memory alarm is cheaper than a wrong limit (§8.6).
- **Container Apps ingress is internal.** Only the gateway and the private endpoints reach the limiter; there is no public data-plane endpoint.
- **Local bundle cache survives a Blob outage.** Never resolve policy from Cosmos on the request path (§4.1, C9).
- **The rollup writer is idempotent** (`on conflict (occurred_at rounded to the hour, decision_id) do nothing`), so a replayed batch never double-bills.
- **Signing keys rotate with a two-key window.** Publish the new key, wait 24 h, revoke the old — and the pod's verification accepts either during the window.
- **Deploy at a window boundary if the change is a shrink.** A rollout that changes rate maths mid-window is safe for GCRA (it is time-based) and unsafe for a fixed window: a new window id created mid-window resets consumption. Deploys that change window ids are scheduled on the boundary, or dual-write both ids.

### 16.4 CI/CD

| Stage | What happens | Gate |
| --- | --- | --- |
| build | test, typecheck, image build with cache | unit + contract tests |
| scan | Trivy, dependency audit | no critical CVE |
| push | `az acr login` via OIDC, push `sha-<short>` | |
| infra | `bicep build` + what-if, changes reviewed | what-if diff approved |
| migrate | expand-only migrations as a Container Apps Job | migration success |
| canary | new revision at 10% traffic in one region | deny ratio within 1 point of the old revision, p99 within budget |
| shift | 10% → 50% → 100%, then the next region | per-region gates |
| rollback | traffic to the previous revision | one command |

Two release trains, and the difference matters: **code** ships through this pipeline; **policy** ships through the compiler, faster, and is gated by validation (schema, contract ceiling, shadow period) rather than by a canary. A policy rollback is one `:rollback` call and takes effect at the next boundary — that is the fastest incident lever in the system, and it is the one to practise.

### 16.5 Environments

| Env | Scale | Data | Purpose |
| --- | --- | --- | --- |
| dev | 1 replica per service, 1 Redis shard, no WAF rules | synthetic | feature work |
| staging | prod-like tiers, 10% volume, same policies | anonymised | load, chaos, policy rehearsal |
| prod | floors from §12.7 | live | |

### 16.6 Indicative monthly cost (A1–A5)

| Item | Assumption | Indicative $/mo |
| --- | --- | --- |
| Front Door Premium + egress | 34.5 B requests/month, ~41 TB egress, WAF | 24,000–30,000 |
| API Management | 1 control-plane instance + self-hosted gateways (Container Apps, ~100 pods) | 4,000–7,000 |
| Limiter pods | 100 at peak, 12 floor | 3,000–5,000 |
| Azure Managed Redis | 2 shards, memory-optimised, zone-redundant, 3 regions | 6,000–10,000 |
| Cosmos DB | 600 MB policies, change feed | 150–300 |
| PostgreSQL Flexible | 4 vCores, zone-redundant HA, 1 TB | 1,500–2,500 |
| Event Hubs | 8 partitions, ~14 GB/day | 500–1,000 |
| Data Explorer + Blob + Log Analytics | ~300 GB/month logs, 90 d | 1,200–2,000 |
| Key Vault, ACR, misc | | ~250 |
| **Total** | | **~$41k–56k/month** |

Sanity check: 1.15 G decisions/day at ~$48k is ≈ **$0.042 per 1,000 decisions**, and roughly 60% of it is edge request charges. The cheapest request in the system is the one the edge refuses, which is why §12.2 is a cost section as much as a security one. Verify every line on the Azure pricing calculator: SKUs and prices move.

### 16.7 Verification checklist before going live

- [ ] Load test at 3× peak through the gateway: deny ratio matches the policy, p99 within budget.
- [ ] Kill a Redis shard during a mixed test: zero 5xx on non-strict routes, strict routes fail closed, L1 reached and left.
- [ ] Freeze Redis for 40 s: measure over-admission and assert it is under the §10.2 bound plus the cap.
- [ ] Roll 20% of limiter pods mid-run: no decision errors, no refill storm above 3× baseline.
- [ ] Publish a shrunken policy mid-window: no 429 in the first minute, both generations visible in explain.
- [ ] Restore from PITR with a tenant mid-month: the runbook's step 4 yields consumption ≥ the true value.
- [ ] Replay 10k deny events into the rollup writer: usage unchanged (idempotent).
- [ ] Confirm no public endpoint except Front Door, and that the limiter's ingress is internal.

---

## 17. Failure modes and bottlenecks

### 17.1 Failure modes

| Failure | Blast radius | Detection | Handled by | Residual risk |
| --- | --- | --- | --- | --- |
| WAF false positive | one ASN or region blocked | block-rate alert, sampled blocks | tune the rule, allow list | minutes of blocked traffic |
| Gateway replica loss | tier-1 counters reset for that replica | gateway 5xx, origin group health | another replica, tier 2 holds the truth | a plan limit momentarily loose |
| Limiter pod crash | decisions it was serving | readiness failures, 5xx | other pods; leases of that pod expire in 3 s | ≤ 3 s over-admission |
| Limiter deploy with a bad bundle | every pod that loads it | bundle age/deny ratio after rollout | rollback the bundle at the next boundary | minutes of wrong limits |
| Redis shard loss | strict decisions for those tenants | Redis errors, latency | replica promotion; L1 | strict denies fail closed for seconds |
| Redis memory pressure | **silent counter loss if eviction** | memory > 70% alarm | `noeviction` alarms instead of evicting | none, by design |
| Redis flush or restore | consumption rewound | usage vs rollup mismatch | §13.4 runbook | up to one billing period of drift |
| Clock skew between pods | local cells slightly wrong | `skew_ms` | clamps in the scripts | bounded by `tau` |
| Policy publish failure | limits not updated | bundle age | pods keep the current bundle | limits stale until a fix |
| Whale tenant surge | one shard hot | per-tenant ops/s | bigger leases, dedicated shard | other tenants' latency |
| Retry storm after a deny | amplification | request rate after a 429 wave | `Retry-After`, jitter, retry budget | minutes of elevated traffic |
| Rollup writer outage | billing lag | Event Hubs lag | replay with idempotent writes | usage delayed, never lost |

### 17.2 Bottlenecks, in the order they bite

1. **The edge request charge** — the first cost to grow and the reason tier 0 comes first.
2. **Tenant hash tag concentration** — one shard, one whale; scale per tenant, never per system (§9.3).
3. **Lease granularity** — too small means Redis ops climb; too large means over-admission grows. It is a single knob with two failure modes, which is why §10.2 computes it.
4. **Gateway tier-1 over-admission** — the first thing a customer notices ("my limit says 100 but I sent 400").
5. **Policy freshness** — a bundle that takes minutes to reach every pod makes the fastest incident lever slow.
6. **Amount of state in Postgres** — `decision_events` grows 14 GB/day; retention and partitioning are a design element, not housekeeping.

---

## 18. The same architecture for other systems

The skeleton — edge tier → gateway tier → local fast path with a lease → shared authoritative state → an event stream for accounting and forensics — holds. What changes is the key space and what a "unit" is.

### 18.1 Login and OTP brute force

- **Changes**: the unit is an attempt, the key space is `(account, IP, ASN)`, and the important limit is not rate but **lockout**: N failures per account per 15 minutes, then a challenge, then a lock.
- **New concern**: a limiter here is a security control, so it favours fail-closed and needs a human override path (support can lift a lockout with a reason). Shadow mode is essential: a too-tight OTP limit is a support-ticket generator.
- **Trade**: per-account limits reward an attacker who sprays one attempt across many accounts — so the account dimension must be paired with per-IP and per-ASN aggregation, or the limit protects nothing.

### 18.2 LLM tokens and cost

- **Changes**: the unit is tokens (input + output), which are only known *after* the call, so the decision is a reservation with a settle: reserve a maximum, allow, settle the actual, refund the difference. This is the same reserve-then-commit contract as §6.6, used on every call rather than on a retry.
- **New concern**: the cost of one request varies by three orders of magnitude, so a weighted GCRA (one cell, `cost` = tokens) is the only algorithm that does not need a second structure.
- **Trade**: reserving the maximum under-admits (a 200-token prompt reserves 4,000); settling after the call is the compromise, and the over-count during the call is bounded by the reservation.

### 18.3 Service-to-service concurrency

- **Changes**: there is no tenant and no key; the identity is the caller service, and the limit is **in-flight requests** against a dependency, not a rate.
- **New concern**: the correct limit is unknown and changes with the dependency's latency, so an adaptive (AIMD or gradient) limiter per pod is the tool; a static rate limit is the wrong shape.
- **Trade**: a concurrency limit needs its release path to be exact, so a crash leaks slots until the TTL — the same 1–3-second bound as a lease.

### 18.4 Payments and fraud velocity

- **Changes**: limits are per card, per account, per device and per merchant, and a denial has a real cost, so everything is strict and the latency budget is higher (25 ms is fine for a payment).
- **New concern**: a limit that denies a legitimate payment is worse than the fraud it prevents, so the design prioritises false negatives and puts a review queue behind suspicious activity rather than a hard deny.
- **Trade**: exactness buys a Redis round trip on every payment, which is acceptable at 100 payments/s and unacceptable at 40k decisions/s.

### 18.5 What does not change from the leaderboard kit

Same edge, same gateway, same stateless compute, same "one dependency owns the truth", same outbox-plus-stream for derived work, same degradation ladder discipline. What flips is the role of the store: the leaderboard's Redis is a derived index, and this design's Redis is the ledger. If you carry one sentence between the two designs, carry that one: **derived state can be lost, authoritative state cannot**.

---

## 19. Decisions log and open questions

### 19.1 Decisions

| # | Decision | Alternative | Why |
| --- | --- | --- | --- |
| D1 | GCRA as the default algorithm | Token bucket, sliding window counter | One cell, no window boundary, weighted cost for free (§11.6) |
| D2 | Tenant hash tag so all of a tenant's cells share one slot | Shard by limit id | Hierarchical checks in one script; removes cross-shard reads (§9.1) |
| D3 | Lease 95% of decisions, strict 5% | Redis on every decision | 4,500 ops/s instead of 40,000, and p99 1 ms instead of 6 ms (§3) |
| D4 | Over-admission as a computed bound | "Eventually consistent" | A number a contract can promise: ≤ 2 s of the tenant's rate (§10.2) |
| D5 | `noeviction` plus a memory alarm | `volatile-lru` | An evicted counter is a correctness incident, not a miss (§8.6) |
| D6 | Deny returns `200` from the limiter | `429` from the limiter | The limiter's health is not the caller's health; the gateway maps it (§6.3) |
| D7 | Fail open with an emergency cap for availability limits; fail closed for quota and money | One policy for all | Both extremes are outages; the class decides (§13.3) |
| D8 | Bundles in Blob, not Cosmos on the request path | Resolve policies from Cosmos | A config outage must not be a limiter outage (§4.1) |
| D9 | `effective_at` at a boundary, dual limit during a transition | Apply immediately | A shrink must never 429 a tenant mid-minute (§10.6) |
| D10 | Shadow mode as a policy field | Tune in production | A tightened limit ships without hurting paying customers (§14.4) |
| D11 | Conservative merge rules at resize | Last-writer-wins | `max(TAT)`; the alternative mints capacity (§9.4) |
| D12 | Rollups as a second copy for billing | Bill from Redis | A month-long counter is the one thing Redis must not be trusted with (§1.5) |

### 19.2 Open questions to settle before build

1. **Is the per-key limit in the contract, or advisory?** If it is contractual, every key becomes strict and the 5% assumption (A5) fails: strict would be ~60% and Redis ops/s 25× larger. Recommendation: per-key and per-route limits are advisory; the tenant rate and the monthly quota are contractual, and both are strict.
2. **What is the emergency cap per plan?** `failed_open_share` is 30% in this document. A 0% cap is a fail-closed platform; a 100% cap is no limiter. It is a commercial decision, not a technical one, and it should be in the customer contract.
3. **Do customers see per-route limits in the API, or only the tenant rate?** Exposing more is more support; exposing less means a customer's first surprise is a 429.
4. **Is the monthly quota calendar-month or rolling 30 days?** Calendar is what invoices expect; rolling is what fairness expects. This document picks calendar and says so in the headers.
5. **Which limits may over-admit after a failure, and by how much?** A payment API that can burst 2 s of rate is fine; a stock-trading API is not. The class list needs a sign-off per product.
6. **How long do denies stay queryable?** 90 days in Data Explorer is a cost and a privacy decision, and it is the only record of why a customer was limited.
