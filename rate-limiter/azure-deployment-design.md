# Azure deployment design — distributed rate limiter, reviewed against the Well-Architected Framework

This document is the deployment design for the rate limiter in [`system-design.md`](system-design.md), reviewed pillar by pillar against the [Azure Well-Architected Framework](https://learn.microsoft.com/en-us/azure/well-architected/): Reliability, Security, Cost Optimization, Operational Excellence and Performance Efficiency, with their design-review checklists ([RE](https://learn.microsoft.com/en-us/azure/well-architected/reliability/checklist), [SE](https://learn.microsoft.com/en-us/azure/well-architected/security/checklist), [CO](https://learn.microsoft.com/en-us/azure/well-architected/cost-optimization/checklist), [OE](https://learn.microsoft.com/en-us/azure/well-architected/operational-excellence/checklist), [PE](https://learn.microsoft.com/en-us/azure/well-architected/performance-efficiency/checklist)).

It is a **document**, not infrastructure: it names the resources, the tiers, the deployment units, the pipeline stages and the runbooks, and it hands the module tree to whoever writes the Bicep. Nothing here has been deployed.

It also leans on the Azure Architecture Center [Rate Limiting pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/rate-limiting-pattern), which reaches the same conclusion as §10.2 of the design: capacity is partitioned and leased to uncoordinated processes, and a process may only spend the capacity it currently holds. That pattern maps to **RE:07 Self-preservation**, and this workload's lease design is that pattern with time as the partition.

---

## Contents

1. [Workload and review method](#1-workload-and-review-method)
2. [Pillar summary](#2-pillar-summary)
3. [Reliability](#3-reliability)
4. [Security](#4-security)
5. [Cost Optimization](#5-cost-optimization)
6. [Operational Excellence](#6-operational-excellence)
7. [Performance Efficiency](#7-performance-efficiency)
8. [Deployment design](#8-deployment-design)
9. [Tradeoffs and scorecard](#9-tradeoffs-and-scorecard)
10. [Checklist appendix](#10-checklist-appendix)

---

## 1. Workload and review method

### 1.1 The workload in one paragraph

An API platform's rate limiter: it decides every request's admission at the edge (WAF), at the gateway (plan policies) and at a dedicated decision service (leases against Azure Managed Redis), and it records usage for billing. 25,000 customers, 120,000 API keys, 40,000 decisions/s peak, three regions, 99.99% decision availability, and an over-admission bound of about two seconds of a tenant's contracted rate after any single failure.

### 1.2 Critical flows, and how critical they are (RE:02)

| Flow | Criticality | Why |
| --- | --- | --- |
| F1 Decide, allow (fast path) | **Critical** | Every request of every customer; a failure is a platform outage |
| F2 Decide, deny | **Critical** | The deny is the product: it protects the origin. A wrong allow is free capacity; a wrong deny is a customer incident |
| F3 Strict decide and consume | High | Money endpoints, quota, concurrency; latency-tolerant by milliseconds, not by minutes |
| F4 Policy publish | High | The fastest incident lever; also the fastest way to break every customer at once |
| F5 Usage rollup | High, not latency-critical | Billing-grade; minutes of delay are acceptable, a month of loss is not |
| F6 Explain | Medium | Post-incident and support; no customer is served by it directly |
| F7 Override and kill switch | High | Needed during an incident, so it must not depend on the components the incident broke |

### 1.3 How the review was done

1. Pillars, then design areas, then the checklist item codes. Each applicable item is answered in the pillar sections and marked in [§10](#10-checklist-appendix) with the evidence.
2. Failure mode analysis (RE:03) is the source for §3.2 and for the DR runbooks in §8.10.
3. Every number in this document comes from §3 of `system-design.md`. When an assumption changes there, this document's cost model and capacity plan change with it.
4. Prices and tiers are indicative (early 2026) and flagged where they matter; they must be verified on the pricing calculator before a budget is agreed.

---

## 2. Pillar summary

| Pillar | Design stance | The one decision that carries it | Residual risk |
| --- | --- | --- | --- |
| **Reliability** | Decide always, degrade on purpose | Fail open with a cap for availability limits, fail closed for quota and money limits (§13.3) | Up to 2 s of rate of over-admission after a single failure; a wrong deny during a shadow-mode mistake |
| **Security** | Zero Trust from the edge to the cells | No caller identity from a header; no secret in an image; private endpoints only | A tuned-out WAF allows abuse the limiter then must absorb; API key leakage by a customer |
| **Cost Optimization** | Spend at the edge, not at the origin | Tier 0 refuses floods before they are billable (§12.2) | Edge request charges dominate and scale with traffic, not with value |
| **Operational Excellence** | Two release trains, both reversible | Policy ships through a compiler with `effective_at` and a rollback that takes one call (§8.5) | A bad policy still reaches every pod in ≤ 90 s |
| **Performance Efficiency** | No network on the hot path | Leases and local GCRA cells carry 95% of decisions (§12.1) | A new pod is useless until its first lease lands (§3.6) |

---

## 3. Reliability

### 3.1 Targets (RE:04)

| Target | Value | Where it is measured |
| --- | --- | --- |
| Decision availability | 99.99% / 30 days (4.3 min) | `decision_total` by result |
| Fast-path latency | p99 ≤ 1 ms | `decision_latency_ms{tier="lease"}` |
| Strict latency | p99 ≤ 6 ms in-region | `decision_latency_ms{tier="redis"}` |
| Over-admission | within the bound 100% of the time | `over_admission_ms{tenant}` |
| Usage durability | RPO ≤ 60 s, RTO ≤ 15 min | Event Hubs lag, rollup freshness |
| Policy freshness | publish → every pod ≤ 90 s | `bundle_age_s` |

### 3.2 Failure mode analysis (RE:03)

| # | Failure | Probability | Impact | Detection | Mitigation | Residual |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | WAF false positive | Medium | One ASN or region blocked | block-rate alert per ASN | tuned rules, allow list, sampled review (SE:11) | Minutes of blocked traffic |
| 2 | Gateway replica loss | High (routine) | Tier-1 counters reset | gateway 5xx, origin health | other replicas; tier 2 is the truth | Plan limit loose for seconds |
| 3 | Limiter pod crash | High | Its in-flight decisions | readiness, 5xx | other pods; lease expiry 3 s | ≤ 3 s over-admission |
| 4 | Bad bundle published | Medium | Every customer's limits wrong | deny ratio change after publish | boundary rollback (§8.10.4) | ≤ 90 s of wrong limits |
| 5 | Redis shard loss | Medium | Strict decisions for its tenants | Redis errors | replica promotion, L1 | Strict denies closed for seconds |
| 6 | Redis memory exhaustion | Low if alarmed | **Silent counter loss if eviction is on** | memory > 70% | `noeviction`; alarm instead of eviction | None, by design |
| 7 | Redis restore (PITR) | Low | Consumption rewound | rollup vs cell mismatch | §8.10 runbook | Up to one period of drift |
| 8 | Region loss | Low | Traffic shift | Front Door origin health | origin group failover, global quota promotion | ≤ 15 min |
| 9 | Policy or override store loss | Low | No policy changes, overrides stale | Cosmos/Postgres errors | bundle cache, cached overrides 60 s | Stale policy |
| 10 | Clock skew | Medium | Local cells slightly wrong | `skew_ms` | clamps in the scripts | Bounded by `tau` |
| 11 | Whale surge | Medium | One shard hot | per-tenant ops/s | bigger leases, dedicated shard | Other tenants' latency |
| 12 | Retry storm | Medium | Amplified traffic | request rate after a deny wave | `Retry-After`, jitter, retry budget | Minutes of elevated traffic |

### 3.3 Redundancy (RE:05)

| Tier | Redundancy | Failure domain |
| --- | --- | --- |
| Front Door | Anycast POPs, origin groups with two origins per region | POP, region |
| Gateway | ≥ 3 self-hosted gateway replicas per region, spread across zones | zone, replica |
| Limiter | ≥ 4 replicas per region (floor 12 total), zone-spread, `minReadySeconds` | zone, pod |
| Redis | Zone-redundant shards with replicas; active geo-replication to a secondary region | zone, region |
| Cosmos DB | Multi-region writes or single-write with regional reads; consistent at the account level | region |
| PostgreSQL | Zone-redundant HA with a synchronous standby; PITR 35 days | zone |
| Event Hubs | 8 partitions, 3 replicas within a namespace | partition, zone |

### 3.4 Self-preservation (RE:07) — the heart of this design

The rate limiter is on the critical path of everything and can be the reason the platform is down. Self-preservation here has four named mechanisms, each with a number:

1. **The lease** bounds over-admission: 2 s of the tenant's rate after a single failure, computed in §10.2, not asserted.
2. **The emergency cap** bounds the fail-open case: 30% of plan (`failed_open_share`), so an outage is not a firehose.
3. **The circuit breaker and deadlines** bound the latency of the limiter itself: no request waits more than 8 ms on strict.
4. **The bypass level (L4)** bounds the availability damage: if the limiter fleet is gone, the gateway admits and stamps `x-degraded: bypass`, and a Sev1 pages. That is a deliberate choice of availability over enforcement, taken with the customer contract in hand (§19.2, open question 2).

The Architecture Center's Rate Limiting pattern makes the same point for the client side of a throttled service: honour the limit, propagate back-pressure, retry with small random delays. The limiter enforces the server side of that conversation — it must emit `Retry-After` and a `RateLimit` header that a well-behaved client can obey (§6.4 of the design), or it teaches clients to retry blind.

### 3.5 Scaling (RE:06)

| Component | Signal | Floor | Ceiling | Reaction time |
| --- | --- | --- | --- | --- |
| Limiter pods | KEDA `http` concurrent decisions | 12 | 200 | < 30 s |
| Gateway | concurrent requests | 6 | 120 | < 45 s |
| Rollup writer | Event Hubs lag | 2 | 8 | minutes (acceptable) |
| Redis | throughput headroom (planned) | 2 shards | 4 shards | a resize, not a scale event (§9.4) |

Rules: scale on concurrency or lag, never on CPU; keep a warm floor, because a limiter that scales up in 30 seconds has already been down for 30 seconds; and scale Redis by *partitioning*, not by resizing under load — a resize moves cells and needs the merge rules.

### 3.6 Reliability testing (RE:08)

The experiments in §13.8 of the design run against staging weekly and against production as game days quarterly, with the same assertions. Two of them are unusual enough to name here: **kill a Redis shard during a mixed load** (assert strict routes fail closed and non-strict routes never 5xx) and **freeze Redis for 40 s** (assert measured over-admission stays under the bound plus the cap). Both are impossible to assure by inspection; only a run answers them.

### 3.7 Disaster recovery (RE:09)

| Scenario | RTO | RPO | Runbook |
| --- | --- | --- | --- |
| Zone loss (any tier) | < 2 min | 0 | §8.10.1 |
| Region loss | ≤ 15 min | 0 for rate limits (they are seconds old by definition); ≤ 5 s for quota | §8.10.2 |
| Redis data loss or corruption | ≤ 30 min | ≤ 1 s on counters; re-established for quota | §8.10.3 |
| Accidental policy deletion | ≤ 10 min | 0 (versions are immutable) | §8.10.4 |
| Key or secret compromise | ≤ 30 min | n/a | §8.10.5 |

Two statements that belong in an incident runbook, not only here: a limiter region can be *lost* without data loss for rate limits, because a rate cell is a few seconds old by definition; and the same is **not** true of a monthly quota, which is why quota lives in the strict path and is reconciled from rollups.

### 3.8 Health model (RE:10)

| Signal | Model | Alert |
| --- | --- | --- |
| Decision availability | SLO burn (fast and slow windows) | Sev1 |
| Fast-path latency | p99 versus 1 ms | Sev2 |
| Strict latency | p99 versus 6 ms | Sev2 |
| Lease health | miss ratio, refill rate versus baseline | Sev2 |
| Redis health | latency, memory, evictions (must be zero), replication lag | Sev1 |
| Deny ratio per tenant | versus that tenant's baseline | Sev1 for a top-100 tenant |
| Policy freshness | bundle age | Sev3 |
| Rollup freshness | Event Hubs lag, rollup age | Sev2 |

---

## 4. Security

### 4.1 Zero Trust and segmentation (SE:04, SE:06)

- Only Front Door has a public endpoint. The gateway is internal; the limiter's ingress is internal (`external: false`); Redis, Cosmos, PostgreSQL, Event Hubs, Storage and Key Vault have public network access disabled and private endpoints only. No `0.0.0.0/0` in any firewall rule.
- Three segments: edge (Front Door), workload (Container Apps environment, one per region), data (private endpoints to the data services). The workload segment reaches the data segment only through private endpoints, and the data segment initiates nothing.
- Egress from the workload segment goes through a NAT gateway (fixed IPs), so a third-party allow list is possible and egress is observable.

### 4.2 Identity and access (SE:05)

| Component | Identity | Role |
| --- | --- | --- |
| Limiter pods | User-assigned managed identity | `Redis Data Access Contributor`-equivalent data-plane role, Event Hubs Data Sender, Blob Reader |
| Gateway (self-hosted) | managed identity | Key Vault secret read, limiter invoke |
| Rollup writer | managed identity | Event Hubs Data Receiver, PostgreSQL Entra login |
| Compiler job | managed identity | Cosmos data reader, Blob contributor, bundle signing key |
| GitHub Actions | federated credential (OIDC) | `Contributor` on the resource group only, ACR push |
| Humans | Entra ID groups | production: read-only by default; `limiter.admin` on break-glass with step-up MFA and a change ticket |

There is **no shared secret between the game/API product and the limiter** beyond the token each already gets: the limiter re-derives the tenant from the token's claims (§14.1 of the design).

### 4.3 Data classification (SE:03)

| Data | Class | Where | Consequence |
| --- | --- | --- | --- |
| API key secret | **Restricted** | Never stored; only a hash in PostgreSQL | A leak is a customer compromise; rotate, prohibit logging |
| Caller IP and ASN | Confidential (personal data in the EU) | Decision events, Data Explorer | 90-day retention, EU residency, access on request |
| Usage and quota | Confidential (commercial) | Rollups, customer API | Customer-visible; never used for profiling |
| Policy documents | Confidential | Cosmos DB, bundles | Describe limits, not identity |
| Decision traces | Confidential | 5% sampled | Sampled so that a trace is not a surveillance record |

### 4.4 Secrets and rotation (SE:09)

Key Vault holds the few secrets that managed identity cannot replace: the Front Door origin token, the bundle signing key pair, and the third-party SIEM key. Rotation is a two-key window: publish, wait 24 h, revoke — and pods accept either key during the window. Nothing long-lived lives in an image, an environment variable or a repository.

### 4.5 Hardening (SE:08)

- Container images: distroless or minimal base, non-root, read-only root filesystem, no shell in production images, pinned digests.
- Redis: TLS only, no public endpoint, admin commands restricted, `FLUSHALL`/`CONFIG` blocked for the workload identity, `noeviction` (also a correctness setting, §8.6 of the design).
- Container Apps: internal ingress, IP restrictions on the environment, `minReplicas` set, no debug endpoints, `/healthz` and `/readyz` only.
- Front Door: WAF in prevention mode, managed rules (OWASP core, bot protection), custom rate-limit rules and geo filters; the origin accepts only Front Door's token.

### 4.6 Threat monitoring and testing (SE:10, SE:11)

WAF blocks, limiter denies and gateway anomalies are correlated in one workbook: a WAF block spike with no limiter deny spike means the edge is doing the work; the reverse means abuse is getting through the edge and being absorbed by the limiter, which is a rule to tighten. Security testing: the threat model per tier, WAF rule regression tests in staging, a quarterly red-team of the edge rules, and a tabletop of "Key Vault is unavailable" and "the bundle signing key is compromised".

### 4.7 Incident response (SE:12)

| Playbook | Owner | First action |
| --- | --- | --- |
| Wrong deny storm on a paying tenant | on-call + account owner | raise an override (FR8), then find the policy generation |
| Limiter fleet outage | on-call | confirm L4 bypass, page the platform owner, verify tier 0 is holding |
| WAF false positive | security + on-call | tighten the allow list, not the rule, until the samples are read |
| API key compromise | security | revoke, audit the key's decisions, notify the tenant |
| Bundle signing key compromise | platform + security | rotate to the second key, re-sign the bundle, audit loads |

---

## 5. Cost Optimization

### 5.1 The cost model (CO:02)

```
monthly = edge_requests + edge_egress + gateway_compute + limiter_compute
        + state + policy + stream + telemetry + fixed
```

At A1–A5 (from §3): 34.5 B requests/month through Front Door, ~41 TB egress, ~100 limiter pods at peak, 2 Redis shards × 3 regions, 8 Event Hubs partitions, ~300 GB of logs. The result of §16.6 of the design: **~$41k–56k/month**, of which ~60% is the edge request charge.

### 5.2 Unit economics, and why they decide the design (CO:02, CO:06)

| Unit | Cost | What it means |
| --- | --- | --- |
| One decision at the origin | ≈ $0.042 per 1,000 decisions | The number to compare every optimisation against |
| One request refused at the edge | ≈ $0 marginal | Refusing early is the cheapest capacity you can buy |
| One Redis op | negligible at 4,500 ops/s | The state layer is not the cost centre, so do not optimise it first |
| One log line | real, at 1.15 G/day | 5% sampling of allows is a cost decision, and denials at 100% are worth it |

Billing increments (CO:06) that matter here: Front Door per-request pricing is per unit of requests, so a cache or a refusal that removes a request removes its charge; Container Apps consumption is per vCPU-second and GiB-second, rounded to the second, so a pod that sits idle at a 12-pod floor is a real line; log ingestion is per GB, so sampling is the lever.

### 5.3 The four cost levers, in order of effect

| Lever | Effect | Cost to implement |
| --- | --- | --- |
| Tier 0 (WAF) refuses floods | Removes whole attack requests from the bill | a tuned rule set, and a review loop |
| Leases remove Redis round trips | Keeps the state layer small (2 shards, not 20) | the lease code (§11 of the design) |
| Sampling of allows in the decision stream | 5% instead of 100%: 20× less stream and log cost | a sampling decision, and a documented explain limit |
| Right-sizing the floor | 12 warm pods instead of 100, with 30 s scale-out | a cold-start plan (§3.6 of the design) |

### 5.4 Environment and component costs (CO:07, CO:08, CO:10)

- Development: one replica per service, one Redis shard, no WAF rules, 3-day log retention. Cost target: < 3% of production.
- Staging: production-like tiers at 10% volume, the same policy bundle pipeline, chaos tests on demand; scaled down at nights and weekends where the tests allow.
- Retention: `decision_events` 7 days hot (partitioned), 90 days in Data Explorer, then Parquet in Blob; usage rollups 25 months because finance and the customer both need the period. Retention is the single biggest telemetry lever here.

### 5.5 Guardrails and alerts (CO:03, CO:04)

Budgets per environment and per resource group with alerts at 80% and 100%; an anomaly alert at 150% of the trailing median daily spend (the pattern that catches both an attack and a runaway autoscale); policy-as-code denying public network access and denying a Container Apps environment without a spending limit; and a monthly review of the per-unit numbers in §5.2 against the cost model.

### 5.6 What this design deliberately spends money on

Two choices cost more and are still right, and a review should confirm both rather than remove them: the **warm floor of 12 limiter pods** (availability during the 30 seconds a scaler needs) and the **memory-optimised Redis with headroom** (an evicted counter is a correctness incident, so memory is bought as safety, not as capacity). A third, the **100% logging of denies**, is cheap because denies are 1–2% of traffic.

---

## 6. Operational Excellence

### 6.1 Infrastructure as code (OE:05)

Declarative Bicep, one module per resource family, parameters per environment (`*.bicepparam`), deployment stacks so that deleting the stack is a supported operation, and `what-if` in the pipeline for every change. The module tree is in §8.4. No portal changes in production: a change that is not in the repository does not exist, and drift is detected by a scheduled `what-if` against production.

### 6.2 Supply chain and pipeline (OE:06)

| Stage | Gate |
| --- | --- |
| build | unit and contract tests green |
| scan | no critical CVE; SBOM published |
| push | immutable `sha-` tag |
| infra | `what-if` diff reviewed, no destructive change on a data resource |
| migrate | expand-only, reversible |
| canary | 10% traffic in one region; deny ratio within 1 point, p99 within budget |
| shift | 50%, 100%, then region by region |
| verify | SLO burn check for 30 minutes after the last shift |
| rollback | traffic to the previous revision, or `:rollback` for a policy |

### 6.3 Safe deployment practices (OE:11), and the two rules specific to a limiter

1. **Policy-compatible canary.** A limiter revision must be able to read counters and bundles written by the previous revision: key prefixes carry `v1`, script SHAs are loaded per connection, bundles carry `schema_version`. A canary that cannot read the live cells is not a canary; it is a second system.
2. **No deploy across a window boundary.** GCRA is time-based and safe; a fixed window keyed by `periodStart` is not: a revision that computes a different window id mid-window resets a tenant's quota. Deploys that change window maths are scheduled at the boundary, or dual-write both window ids.
3. Progressive exposure is per region, not global: one region at 10%, then 50%, then the next, so a bad revision is a quarter of the traffic for minutes rather than all of it.
4. Every rollout is preceded by a pre-warm step that loads the bundle and the top 200 tenants' leases on the new revision before it takes traffic (§13.6 of the design).

### 6.4 Observability as an operating tool (OE:07)

The three dashboards and the alerts of §15 of the design; plus an "operations" dashboard that shows the two release trains' state: the live bundle id per region, its age, the last policy publish and its author, and the open overrides with their expiry. That dashboard is what an on-call engineer opens first, because the most common cause of a wrong limit is a policy, not a bug.

### 6.5 Incident management and testing (OE:08, OE:09)

Two levels of playbook: platform playbooks (in §8.10 and §4.7) and customer playbooks (a customer's own 429 runbook, published in the API docs). Every Sev1/Sev2 has a blameless review within five working days, and the review's action items carry a target date — a limiter's incidents are usually configuration and expectations, not exotic bugs, so the reviews pay off quickly.

### 6.6 Automation and personnel cost (OE:10)

Automated: policy compilation and publication, bundle verification, chaos experiments on a schedule, the nightly partition maintenance, the quarterly key rotation, and the cost review report. Manual, deliberately: a policy that *raises* a customer's contractual limit (a commercial act), a kill switch (an incident act), and a red-team exercise.


---

## 7. Performance Efficiency

### 7.1 Targets and the flow they belong to (PE:01, PE:09)

| Flow | Target | Why this order |
| --- | --- | --- |
| F1 leased allow | +1 ms p99 at the pod, +2 ms including the gateway | The flow that carries 95% of the money and every customer |
| F3 strict | +6 ms p99 in-region | The flow that carries the billable number |
| F4 policy publish | ≤ 90 s to every pod | The lever that fixes an incident |
| F5 rollup | ≤ 60 s lag | Billing tolerates minutes |
| F2 deny | ≤ 1 ms, and **no origin request** | A deny that costs the origin has failed |

### 7.2 Capacity plan (PE:02)

The plan is three numbers and one trigger: 40,000 decisions/s design peak, 3× (120,000) sustained for 15 minutes, 6× (240,000) for 60 seconds at the edge. The trigger for the next step of the design is a measured 60% of the Redis throughput or 70% of any tier's concurrency ceiling.

| Step | Trigger | Action |
| --- | --- | --- |
| 1 | 60% of Redis ops/s | raise leases (fewer ops) before adding shards |
| 2 | 70% of limiter pod concurrency | raise the ceiling; check the p99 second |
| 3 | 70% of one shard's ops/s from one tenant | whale shard (§9.3 of the design) |
| 4 | 60% of any tier's budget | re-run the cost model before buying |

### 7.3 Service selection, with the alternatives rejected (PE:03)

| Need | Chosen | Rejected, and why |
| --- | --- | --- |
| Tier-1 policy evaluation at 40k rps | APIM **self-hosted gateway** on Container Apps | A single APIM unit cannot carry 40k rps with policies at an affordable unit count; a custom Envoy fleet is more to operate than the requirement justifies |
| Authoritative state | **Azure Managed Redis**, GCRA cells | Cosmos DB with a conditional update: workable, but it adds a round trip per decision and RU cost per op that the lease design makes unnecessary; PostgreSQL with row locks: no |
| Policy delivery | **Blob** with a signed immutable bundle | Cosmos DB on the request path: a config outage would be a limiter outage; App Configuration: good for feature flags, not for a compiled hot-path artifact |
| Decision stream | **Event Hubs** | Service Bus: the DLQ and sessions are attractive, but the throughput and the partition-key ordering at 14 GB/day fit Event Hubs, and the capture is what makes replay cheap |
| Forensics | **Data Explorer** | Log Analytics alone: fine for alerts, slow and expensive for the "denies by tenant by hour" question |
| Compute | **Container Apps** | AKS: more control, more to operate, and the limiter is a stateless HTTP service with a KEDA signal — Container Apps is the smaller answer |

### 7.4 Optimisation (PE:07, PE:08)

| Optimisation | Effect | Where it appears |
| --- | --- | --- |
| No network on the hot path | 40,000 → 4,500 Redis ops/s | lease design (§10.2) |
| Route matching compiled, not regex per request | Removes a per-request cost that grows with policy count | bundle compiler (§4.1, C8) |
| One script per decision, pipelined for batches | One round trip, no read-then-write race | §8.3 of the design |
| Hash tag by tenant | Zero cross-shard checks | §9.1 of the design |
| Precomputed `emission_ms`/`burst_ms` | No division on the request path | bundle |
| Response headers built once per decision | One allocation, not six | gateway (§6.4) |
| Sampling of allows | 20× less stream and log volume | §16.3 |

Two things deliberately *not* optimised: the tolerant Redis memory headroom (correctness, §8.6 of the design) and the warm floor of pods (availability). Both look like waste on a cost graph and are not.

### 7.5 Testing performance (PE:06) and responding to live issues (PE:11)

Load tests are the §13.8 experiments, run weekly in staging and before every capacity change, with the results kept as a baseline (PE:04): p99 per tier, ops/s per shard, deny ratio, and the origin rps, so that a regression is a diff and not an argument. A live performance incident has one first check: is the deny ratio flat while latency rises? If yes, the limiter is slow, not wrong; if the deny ratio rose first, the traffic changed.

---

## 8. Deployment design

### 8.1 Resource organization

| Scope | Naming | What lives there |
| --- | --- | --- |
| Management group `platform` | — | policy definitions, budgets, the "no public endpoint" policy |
| Subscription `limiter-prod` | `sub-lim-prod` | one region's workload, plus the shared edge |
| Subscription `limiter-nonprod` | `sub-lim-dev`, `sub-lim-staging` | dev and staging |
| Resource group, per region | `rg-lim-prod-eu`, `-na`, `-apac` | workload + data + monitoring, one region per group |
| Resource group, shared | `rg-lim-prod-global` | Front Door, WAF policy, ACR, the global quota owner |
| Resource group, platform | `rg-lim-prod-ops` | Key Vault, Log Analytics, the dashboards |

Tags on every resource: `workload=rate-limiter`, `env`, `region`, `owner`, `costCenter`, `dataClass`. Cost reviews group by `env` and `region`; the "no public endpoint" policy selects on `workload` and `dataClass`.

### 8.2 Deployment topology

```mermaid
flowchart TB
  subgraph global["rg-lim-prod-global"]
    FD["Front Door Premium + WAF policy"]
    ACR["Container Registry"]
    WPS["(no Web PubSub in this workload)"]
  end
  subgraph eu["rg-lim-prod-eu"]
    GW["APIM self-hosted gateways (3–40)"]
    L["Limiter pods (4–70)"]
    UR["Rollup writer"]
    QC["Compiler job"]
    RD[("Redis, 2 shards, zone redundant")]
    PG[("PostgreSQL, zone-redundant HA")]
    CO[("Cosmos DB, policies")]
    EH["Event Hubs, 8 partitions"]
    AX["Data Explorer"]
  end
  subgraph na["rg-lim-prod-na (same shape)"]
    N1["..."]
  end
  subgraph apaC["rg-lim-prod-apac (same shape)"]
    A1["..."]
  end
  subgraph ops["rg-lim-prod-ops"]
    KV["Key Vault"]
    LA["Log Analytics"]
    AI["App Insights"]
  end
  FD --> GW
  GW --> L --> RD
  L --> EH --> UR --> PG
  CO --> QC --> L
  L --> AI --> LA
  KV --> GW
  ACR -.-> L
```

The regions are identical by construction: one Bicep module set, three parameter files, one pipeline. A region is added by adding a parameter file and an origin, not by writing a new template.

### 8.3 Per-component deployment specification

| Component | SKU / tier | Instances and zones | Scaling | Probes | Identity | Network | Config source | Deployment unit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Front Door | Premium | global, anycast | automatic | origin probes 30 s | n/a | public edge, Private Link origins | WAF policy in IaC | its own API version, deployed rarely |
| APIM control plane | Premium | 1 per region, zone-redundant | n/a | internal | managed identity | internal VNet | IaC | control plane |
| APIM self-hosted gateways | Container Apps | 3 floor, 40 ceiling, zone-spread | KEDA `http` concurrency | `/healthz`, `/readyz` | managed identity | internal ingress | image + env | revision, 10% canary |
| Limiter | Container Apps | 4 floor per region, 70 ceiling, zone-spread | KEDA `http` concurrency | `/healthz`, `/readyz` (lease + bundle loaded) | managed identity | internal ingress, private endpoint egress | **bundle** (Blob) + image | revision, 10% canary, per region |
| Redis | Managed Redis, Balanced memory-optimised, zone-redundant | 2 shards, 1 replica each, 3 regions | resize by partitioning | platform | Entra data-plane role | private endpoint | IaC | data service |
| Cosmos DB | NoSQL, autoscale RU/s | multi-region account | RU/s autoscale | platform | managed identity | private endpoint | documents via app | data service |
| PostgreSQL | Flexible, GP, zone-redundant HA | 1 primary + standby | scale up for IOPS | platform | Entra login | private endpoint | IaC | data service |
| Event Hubs | Standard, 8 partitions | 1 namespace per region | TU or PU | platform | managed identity | private endpoint | IaC | data service |
| Compiler | Container Apps Job | 0–1 | queue depth | — | managed identity | private endpoint | image | image, on publish |
| Rollup writer | Container Apps | 2 floor, 8 ceiling | Event Hubs lag | `/readyz` | managed identity | private egress | image | revision |
| Data Explorer | Standard | 1 cluster per region | scale by cluster | platform | managed identity | private endpoint | IaC | data service |
| Key Vault, ACR, Log Analytics | Standard | regional / global | n/a | n/a | managed identity | private endpoint | IaC | platform |

The two rows that decide the reliability of the whole system are the limiter's **readiness probe** (bundle loaded *and* a lease grant attempted — a pod that has the bundle but cannot get a lease is not ready) and its **deployment unit** (a revision with a per-region canary, never a global flip).

### 8.4 Bicep module tree (documented, not written here)

```
infra/
  main.bicep                        # subscription-scope: resource groups, policies, budgets
  main.bicepparam                   # shared parameters
  env/
    prod.bicepparam                 # regions, tiers, floors/ceilings, budget
    staging.bicepparam
    dev.bicepparam
  modules/
    network.bicep                   # VNet, delegated subnet, private DNS zones, NAT gateway
    edge.bicep                      # Front Door endpoint, origin group, WAF policy + custom rules
    apim.bicep                      # APIM control plane, logger, APIs, policies, products
    apimGateway.bicep               # self-hosted gateway Container App, scaling rule, probes
    limiter.bicep                   # Container App, KEDA rule, probes, identity, RBAC
    redis.bicep                     # Managed Redis, shards, zones, geo-replication, firewall
    cosmos.bicep                    # policies account, database, container, change feed
    postgres.bicep                  # Flexible Server, HA, PITR, Entra admin, replica
    eventhubs.bicep                 # namespace, hub, partitions, capture, consumer group
    storage.bicep                   # bundle container (immutable), snapshot container, lifecycle
    jobs.bicep                      # compiler job, maintenance job (partitions), rotation job
    observability.bicep             # App Insights, Log Analytics, workbooks, alert rules
    identity.bicep                  # user-assigned identities, role assignments
  stacks/
    region.bicep                    # one deployment stack per region: the modules above
```

Module contracts, the part a review actually checks:

| Module | Inputs that matter | Outputs | Owns |
| --- | --- | --- | --- |
| `edge.bicep` | regions, WAF mode, rate-rule thresholds | endpoint hostname, origin group id | the only public endpoint |
| `limiter.bicep` | image tag, floor/ceiling, redis resource id, identity id | revision name, FQDN (internal) | its revision, its scaling rule, its RBAC on Redis |
| `redis.bicep` | shards, family, zones, geo-secondary region | resource id, hostname (private) | its data, its `noeviction` setting |
| `storage.bicep` | retention, immutability policy | container names, blob endpoints | the bundles' immutability |
| `jobs.bicep` | cron, image tags, identity | job names | partitioning maintenance, key rotation |

Deployment stacks per region, so that a `what-if` at the region scope is a complete picture, and so that deleting a stack never deletes another region's data. The stack's `denySettings` are `denyDelete` on data resources: a pipeline cannot delete a Redis cluster or a database by accident.

### 8.5 Configuration, and the two release trains

| Train | Artifact | Where the config lives | Frequency | Rollback |
| --- | --- | --- | --- | --- |
| **Code** | container image `sha-<short>` | image + environment variables | weekly | previous revision, traffic flip |
| **Policy** | signed bundle `bundle-<date>-<n>` | Blob, verified by pods | daily, or on demand | `:rollback`, effective at the next boundary |

Policy is deliberately the fast train, because the most common incident is "a limit is wrong, not the code". Its gates are not a canary but: schema validation, a check against `contracted_units_per_sec`, a mandatory shadow period for a *tightening* change, and a diff of the compiled bundle (which limits moved, and by how much) attached to the publish. A policy change that touches more than 5% of tenants also needs a second reviewer.

### 8.6 Environments and data

| Env | Components | Volume | Data | Gates |
| --- | --- | --- | --- | --- |
| dev | 1 replica each, 1 Redis shard, no WAF rules | synthetic | generated | unit tests |
| staging | production tiers at 1/10, same policies, same pipeline | 10% | anonymised | load, chaos, policy rehearsal |
| prod | §12.7 floors | live | live | canary per region, SLO burn |

Staging runs the **same policy bundle** as production and the same chaos suite, because a policy problem that only appears in production is exactly what staging exists to prevent. Synthetic tenants in staging include a whale (40% of the load) and a heavily denied tenant, so both paths are exercised before production.

### 8.7 Release sequence for a code change

1. Merge, build, scan, push `sha-`.
2. `what-if` at the region stack; no destructive change allowed on a data resource.
3. Expand-only migration job (if any); the previous revision must still work while it runs.
4. Deploy the new revision with 0% traffic; wait for readiness (bundle loaded and lease granted).
5. 10% traffic in one region for 10 minutes: deny ratio within 1 point of the running revision, p99 within budget, zero 5xx.
6. 50%, then 100% in that region; then the next region.
7. SLO burn check for 30 minutes after the last shift, then close the rollout.

### 8.8 Subscription and service quotas

| Resource | Default limit | Plan | Headroom |
| --- | --- | --- | --- |
| Front Door WAF custom rules | 100 per policy | ~40 | 2.5× |
| Front Door origin groups | 100 per profile | 6 (3 regions × 2) | high |
| APIM self-hosted gateways per region | platform-dependent | 40 | verify before scaling |
| Container Apps replicas per revision | subscription cores | 200 limiter + 120 gateway | **the first quota to raise** |
| Managed Redis shards | 3–9 depending on tier | 2 | room for a resize |
| Event Hubs throughput units | 40 per namespace | ~4 | 10× |
| Cosmos DB RU/s | per subscription | 4,000 autoscale | high |
| Log Analytics daily cap | configured | 10 GB/day in prod | set a cap |
| Data Explorer cluster | per region | 1 | one |

The Container Apps core quota is the limit that bites first at 3× peak, and it is a support request, not a scale event — which is why it is checked in this table rather than discovered during an incident.

### 8.10 DR runbooks

**8.10.1 Zone loss.** Expected: one zone's replicas lost. Steps: confirm Front Door origin health; confirm the limiter's zone spread (the fleet is spread, so no tier is fully lost); confirm Redis replica promotion and watch `p99` for 5 minutes; no action if the deny ratio is flat. Assertion to record: zero 5xx on non-strict routes.

**8.10.2 Region loss.** Steps: 1) Front Door origin group fails over — verify by the origin health probe, not by DNS. 2) Promote the global quota owner: the tenant monthly quota cell is owned by a named region; promotion is `POST /v1/admin/quotas:promote` (owner change in the bundle metadata), and the new owner takes the rollup total when it is ahead of the cell. 3) Redis in the lost region is restored from geo-replication when it returns; expect a rewound counter and follow 8.10.3 for quota. 4) Ramp: 30% traffic for 5 minutes, then normal.

**8.10.3 Redis data loss or a restore.** This is the runbook that exists because a restore rewinds consumption:
1. Restore the cluster to T-0. Cells are now *behind* reality.
2. Hold the fleet at L2 (fail open with the cap) so nothing is served from rewind state.
3. Re-establish consumption: replay `decision_events` from T-0 to now for quota metrics (idempotent on `(occurred_at, decision_id)`); for rate cells, do nothing — a rate cell's state is seconds old by definition.
4. Reconcile quota per `(tenant, key, metric)`: take `max(cell, rollup)`. Over-counting is the safe direction; under-counting is free capacity.
5. Ramp L2 → L0 over 60 seconds, watching the deny ratio.

**8.10.4 Accidental policy deletion or a bad bundle.** Steps: identify the last good `bundle_id`; `POST /v1/policies/{id}:rollback` (effective at the next boundary) or restore the bundle pointer in Blob; watch the deny ratio return to baseline within 90 seconds; then write the review. Versions are immutable, so nothing is lost — only the pointer.

**8.10.5 Key compromise.** API key: revoke, audit that key's decisions for the last 30 days, notify the tenant with the decision ids. Bundle signing key: switch verification to the second key, re-sign, audit every bundle load in the last 24 hours.

### 8.11 First deployment order (what actually happens the first time)

1. Platform: resource groups, policies, budgets, Log Analytics, Key Vault, ACR.
2. Data: PostgreSQL, Cosmos DB, Event Hubs, Blob, Redis — created before anything that depends on them.
3. Identity: user-assigned identities and role assignments for the limiter, the gateway, the writer and the compiler.
4. Control plane: APIM control plane, the compiler job, the first policy bundle.
5. Workload: the limiter at floor replicas, then the self-hosted gateways, then the rollup writer.
6. Edge last: Front Door and the WAF policy, because the edge is the moment the platform becomes public.
7. Observe for 24 hours before the first customer's traffic: the limiter's own SLOs, and the deny ratio on synthetic tenants.

---

## 9. Tradeoffs and scorecard

### 9.1 The four tradeoffs a reviewer should not try to remove

| Tradeoff | Decision | What it costs | Why it is still right |
| --- | --- | --- | --- |
| Availability vs enforcement | Fail open with a cap for availability limits; fail closed for quota and money | Up to 2 s of rate of over-admission; a strict deny during an outage | The alternative is an outage caused by the component that exists to prevent outages |
| Latency vs exactness | 95% of decisions from leases | Over-admission after a failure (bounded) | 4,500 instead of 40,000 Redis ops/s, and 1 ms instead of 6 ms |
| Cost vs forensics | 5% sampling of allows, 100% of denies | An explain for a sampled-out allow is unavailable | 20× less telemetry, with the disputes (denies) fully recorded |
| Safety vs memory | Memory-optimised Redis at 2× headroom and `noeviction` | ~$3k/month that a cost chart shows as waste | An evicted counter is a correctness incident |

### 9.2 Scorecard

| Pillar | Current | Residual risk | Next improvement |
| --- | --- | --- | --- |
| Reliability | Strong: bounded over-admission, a ladder, DR runbooks, chaos suite | A bad policy reaches every pod in ≤ 90 s | Practise the policy rollback quarterly, in production, on a synthetic tenant |
| Security | Strong: private endpoints, managed identity, no secret in an image | WAF false positives; API key leakage by a customer | Automate the "WAF block spike with no limiter deny spike" correlation into a security ticket |
| Cost Optimization | Good: the unit economics are measured | Edge charges scale with traffic, not value | Re-test the tier-0 rule set quarterly against the attack mix; every removed request is money |
| Operational Excellence | Strong: two trains, both reversible | A policy change is a fast, powerful lever with a light gate | Raise the second-reviewer threshold from 5% to 2% of tenants |
| Performance Efficiency | Strong: no network on the hot path | Cold-start of a new pod | Measure pre-warm time per revision, and make it a rollout gate |

---

## 10. Checklist appendix

☑ = satisfied, with the evidence. n/a = does not apply to this workload, with the reason.

### 10.1 Reliability

| Code | Status | Evidence |
| --- | --- | --- |
| RE:01 Simplicity | ☑ | Three tiers of limits, one algorithm family (GCRA) for rate, two release trains (§4, §11) |
| RE:02 Identify flows | ☑ | §1.2, F1–F7 with criticality |
| RE:03 Failure mode analysis | ☑ | §3.2, twelve modes with detection and mitigation |
| RE:04 Targets | ☑ | §3.1 |
| RE:05 Redundancy | ☑ | §3.3, per tier and failure domain |
| RE:06 Scaling | ☑ | §3.5; scale on concurrency and lag, never CPU |
| RE:07 Self-preservation | ☑ | §3.4: lease bound, emergency cap, circuit, bypass level |
| RE:08 Reliability testing | ☑ | §3.6 and the design's §13.8 suite |
| RE:09 Disaster recovery | ☑ | §3.7 and the runbooks in §8.10 |
| RE:10 Monitoring | ☑ | §3.8, the SLO burn model and the three dashboards |

### 10.2 Security

| Code | Status | Evidence |
| --- | --- | --- |
| SE:01 Baseline | ☑ | policy-as-code: no public endpoint, no secret in an image, pinned digests |
| SE:02 SDL | ☑ | rescan on every dependency update, threat model per tier, security tests in staging |
| SE:03 Data classification | ☑ | §4.3, five classes with consequences |
| SE:04 Segmentation | ☑ | §4.1, three segments and one public endpoint |
| SE:05 Identity and access | ☑ | §4.2, per-component identities, break-glass admin |
| SE:06 Networking | ☑ | private endpoints, internal ingress, NAT egress §4.1 |
| SE:07 Encryption | ☑ | platform encryption at rest and in transit; TLS to Redis only |
| SE:08 Hardening | ☑ | §4.5 |
| SE:09 Secrets | ☑ | §4.4, two-key rotation |
| SE:10 Threat monitoring | ☑ | §4.6, WAF and limiter correlation |
| SE:11 Security testing | ☑ | §4.6, rule regression tests, quarterly red team |
| SE:12 Incident response | ☑ | §4.7, five playbooks with owners |

### 10.3 Cost Optimization

| Code | Status | Evidence |
| --- | --- | --- |
| CO:01 Financial responsibility | ☑ | monthly cost review against §5.1's model; the per-unit numbers are visible to the team |
| CO:02 Cost model | ☑ | §5.1, and the itemisation in the design's §16.6 |
| CO:03 Collect and review | ☑ | daily costs, forecasts, anomaly alert at 150% of the trailing median |
| CO:04 Guardrails | ☑ | budgets per environment, deny policies, spending limits |
| CO:05 Best rates | ☑ | Premium tiers justified by requirement; commitment pricing reviewed annually |
| CO:06 Billing increments | ☑ | §5.2, requests, vCPU-seconds, log GB |
| CO:07 Component costs | ☑ | §5.3, four levers in order |
| CO:08 Environment costs | ☑ | §5.4 |
| CO:09 Flow costs | ☑ | §7.1: the deny flow is optimised hardest, because it protects the origin |
| CO:10 Data costs | ☑ | retention table §5.4, 7 days hot / 90 days warm / Parquet cold |
| CO:11 Code costs | ☑ | leases and compiled routes: fewer resources for the same requirement |
| CO:12 Scaling costs | ☑ | §5.3 floor-versus-peak, §3.5 signals |
| CO:13 Personnel time | ☑ | policy train is self-service; the compiler removes hand-editing |
| CO:14 Consolidation | ☑ | one module set for three regions, one Data Explorer per region, shared platform groups |

### 10.4 Operational Excellence

| Code | Status | Evidence |
| --- | --- | --- |
| OE:01 DevOps culture | ☑ | blameless reviews within five working days, action items with dates |
| OE:02 Standard operations | ☑ | runbooks §8.10 and §4.7, standard dashboards |
| OE:03 Development practices | ☑ | contract tests, expand/contract migrations, policy rehearsals in staging |
| OE:04 Tools and processes | ☑ | one pipeline, one module tree, one dashboard set |
| OE:05 Infrastructure as code | ☑ | §6.1, module tree §8.4, deployment stacks, drift detection |
| OE:06 Supply chain | ☑ | §6.2, gates per stage |
| OE:07 Observability | ☑ | §6.4 and the design's §15 |
| OE:08 Incident management | ☑ | §4.7, two playbook levels, owners named |
| OE:09 Testing | ☑ | chaos, load, policy rehearsal, key-compromise tabletop |
| OE:10 Automation | ☑ | §6.6: what is automated, and the three things kept manual |
| OE:11 Safe deployments | ☑ | §6.3, the two limiter-specific rules, per-region canary |

### 10.5 Performance Efficiency

| Code | Status | Evidence |
| --- | --- | --- |
| PE:01 Performance targets | ☑ | §7.1 |
| PE:02 Capacity planning | ☑ | §7.2, four steps with triggers |
| PE:03 Service selection | ☑ | §7.3, alternatives and why they lost |
| PE:04 Measurement | ☑ | baselines kept per load test; regressions are diffs |
| PE:05 Scaling and partitioning | ☑ | §3.5 and §9 of the design |
| PE:06 Performance testing | ☑ | weekly in staging before any capacity change |
| PE:07 Optimise code and infrastructure | ☑ | §7.4, seven optimisations |
| PE:08 Optimise data | ☑ | cell layout and key space, design §8.1–8.2 |
| PE:09 Prioritise critical flows | ☑ | the deny and leased-allow flows are optimised first |
| PE:10 Operational tasks | ☑ | partition maintenance and rotation run off-peak, with caps |
| PE:11 Live issues | ☑ | §7.5: the first check is whether latency rose before the deny ratio |
| PE:12 Continuous optimisation | ☑ | quarterly review of p99, ops/s per shard and the unit economics |

### 10.6 What this document does not claim

- It does not claim a deployment exists: no resource in this document has been created, and no `what-if` has been run.
- It does not claim measured performance: every latency, ops/s and cost figure is derived from the assumptions in the design's §1.4, and the cost figures are indicative.
- It does not claim Azure limits are exact: SKUs, quotas and prices move, and the tables in §8.8 name the limits to verify rather than the values to trust.
