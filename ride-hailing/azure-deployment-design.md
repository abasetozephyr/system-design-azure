# Azure deployment design — global ride-hailing

The [system design](system-design.md) decides what the platform does: the cell as
the unit of scale, the location firehose, batched dispatch, the trip state
machine and the market. This document decides how that same design is deployed on
Azure, and it is written the way a review board reads it: the workload in
deployment terms, the five Well-Architected pillars one at a time, the four
critical flows, the failure analysis with RTO and RPO, self-preservation, the
geo-pod topology, Zero Trust segmentation, the release trains, the per-component
specification, the Bicep module tree, quotas, a checklist and a scorecard.

It is a companion, not a summary. Where a number appears in both documents it is
the same number: 25M trips/day, 8M drivers online, 6M sessions, 3,000 requests/s,
2.5M location writes/s, 1B trip events/day, ~1 GB of live state, 68 TB of trip
records over three years.

---

## Contents

1. The workload in deployment terms
2. Pillar 1 — Reliability
3. Pillar 2 — Security
4. Pillar 3 — Cost optimisation
5. Pillar 4 — Operational excellence
6. Pillar 5 — Performance efficiency
7. Critical flows
8. Failure mode analysis
9. Self-preservation
10. Redundancy and disaster recovery
11. The geo-pod topology
12. Zero Trust segmentation
13. The two release trains
14. Per-component deployment specification
15. The Bicep module tree
16. Quotas, limits and the checklist
17. Scorecard
18. Assumptions and open questions

---

## 1. The workload in deployment terms

| Property | Value | Deployment consequence |
| --- | --- | --- |
| Trips per day | 25M | 289/s mean, 3,000/s design peak, 12,000/s burst |
| Drivers online at peak | 8M | 2M location writes/s, 8,000 dispatch-eligible per city |
| Rider sessions at peak | 6M | WebSocket gateways, sticky, scale by sessions |
| Location writes | 2.5M/s, 120 B | 300 MB/s ingress, coalesced to 25k batch writes/s |
| Dispatch decisions | 3,000/s, ~40 candidates each | 15,000 routed ETA calls/s |
| Trip events | 1B/day, 46k/s peak | Event Hubs partitioned by city |
| Breadcrumbs | 170k/s sampled, 48 GB/day | Data Explorer hot, Parquet cold |
| Live state | ~1 GB per global fleet | Redis Enterprise, zone redundant, per city ring |
| Trip records | 62 GB/day, 68 TB over 3 years | Cosmos DB partitioned by city and trip |
| Money | 25M fares/day, 25M captures/day | Azure SQL Business Critical, ledger first |
| Cities | 12,000 | Configuration is a first-class object |
| Geo-pods | NA, EU, LATAM, APAC, MEA | Residency, latency, blast radius |
| Availability target | 99.99% request path, 99.9% receipts | ~4 minutes of unplanned downtime a month |
| RPO / RTO in-region | 0 / < 30 s | Zone redundancy, quorum writes |
| RPO / RTO a region | ≤ 5 min / 15 min | Async replication, routing change |

Two deployment facts follow from the table and shape everything after it:

1. **The real-time plane is small, stateful and latency-critical.** ~1 GB of
   live state, 2.5M writes/s, 40 ms budgets. It is the part that must not share
   anything with the rest of the platform.
2. **The record plane is enormous, durable and allowed to lag.** 68 TB of trips,
   52 TB of breadcrumbs, a billion events a day. It is the part that must not be
   on the ride path.

The deployment's single most important job is to keep those two planes apart
while they share one Kubernetes cluster: namespaces, node pools, network
policies, quotas and separate managed data services.

---

## 2. Pillar 1 — Reliability

### 2.1 The target, decomposed

| Component | Target | Error budget/month | What it means |
| --- | --- | --- | --- |
| Request acceptance | 99.99% | ~4 minutes | Front Door plus three regions |
| Dispatch per city | 99.95% | ~22 minutes | Warm standby, lease expiry |
| Trip state durability | 99.999% | ~26 seconds | Quorum writes, zone-redundant |
| Position freshness | 99.9% within 2 s | ~43 minutes | Ingest, coalescing |
| Realtime delivery | 99.9% within 2 s | ~43 minutes | Gateways, polling fallback |
| Payments | 99.95% within 5 min | ~22 minutes | Provider retries, queue |
| Receipts and history | 99.9% | ~43 minutes | Async, allowed to lag |
| Analytics and ops map | 99% | ~7 hours | A delay, not an incident |

The error budget is that of a *city's marketplace*, not of the global platform.
A metro that cannot match rides is an outage even if the other 11,999 cities are
fine — and the SLO must say so, or the global number hides it.

### 2.2 The mechanisms, in order

| Mechanism | What it protects | RTO | RPO | Evidence |
| --- | --- | --- | --- | --- |
| Front Door health probes | POP and region loss | 60 s | n/a | Probe failure injection, monthly |
| AKS zone-redundant node pools | Availability-zone loss | < 1 s | 0 | Zone drill, monthly |
| Dispatch warm standby | Shard process failure | 30 s | 0 (rebuilt from stream) | Kill a shard, weekly |
| Driver lease expiry | Orphaned driver state | 45 s | 0 | Lease drill, weekly |
| Cosmos DB multi-region write | Region loss for trips | 30 s | 0 inside the region's quorum | Failover test, monthly |
| Async geo-replication | Geo-pod loss | 15 min | ≤ 5 min of events | Region drill, quarterly |
| Azure SQL failover group | Ledger loss | 60 s | 0 | Failover test, quarterly |
| Event Hubs geo-DR alias | Stream loss | 15 min | ≤ 5 min | Alias promotion, quarterly |
| Redis zone redundancy | Cache node loss | < 30 s | 0 (rebuild from stream) | Node kill, monthly |
| Trip reconciler | Partial failure | 30 s | 0 | Chaos test, weekly |

### 2.3 What 99.99% does not mean here

- It does not mean **zero `no_driver`**. A city with no cars is a market
  outcome, not downtime; the SLO measures the platform's *ability* to answer.
- It does not mean **zero latency in the match**. It means an honest ETA and
  an eventual match, and that the p95 is measured per city.
- It does not mean **zero cancellations**. It means a cancellation is a correct
  state with a policy and a fee, not a stuck trip.
- It does not mean **no degraded mode**. Degraded is the design (§9): geometric
  ETA, coarser surge, sequential offers.

### 2.4 Anti-patterns this deployment refuses

| Anti-pattern | Why it is refused |
| --- | --- |
| Dispatch reading the location stream | Makes the ride path depend on the analytics stack |
| Trip state in a shared multi-writer table | Two writers is two truths; one actor per trip |
| A global Redis for all cities | A single failure domain for the whole planet |
| Autoscaling the dispatch shards on CPU | The state must move; replicas are pre-placed |
| Recreating a stateful set to "fix" it | Rebuild from the stream, then move traffic |
| One region with a global database | Residency, latency and blast radius, all at once |
| Retrying a capture without a key | A retry becomes a second charge |
| A surge multiplier written by one team's cron | Pricing is a service with a version and an audit |
| A release into every city at once | The city is the canary unit |

---

## 3. Pillar 2 — Security

### 3.1 Zero Trust, applied

| Principle | In this deployment |
| --- | --- |
| Verify explicitly | Entra External ID for riders, attested devices for driving, mTLS inside the mesh |
| Least privilege | Per-workload managed identity; a dispatch shard can read its city and nothing else |
| Assume breach | Tenant-per-geo-pod keys, per-city data isolation, no shared secrets |
| Just-in-time | Break-glass for position access, two-person approval, full audit |
| Encrypt everything | TLS 1.3 at the edge, mTLS inside, TDE and CMK at rest |
| Network segmentation | The real-time plane in its own namespace, its own node pool, its own policies |

### 3.2 The five security boundaries

1. **Rider ↔ platform.** OAuth with PKCE, passkeys, phone verification, a token
   that can request a ride but not accept one.
2. **Driver ↔ platform.** Documented identity, background check, device
   attestation, a token that can accept offers for its own driver only.
3. **Real-time plane ↔ record plane.** Dispatch and ingest can write to the
   stream; they cannot read the ledger. Payments can read trips; they cannot
   read positions.
4. **Geo-pod ↔ geo-pod.** No east-west traffic except replication; a geo-pod's
   keys never leave it; the global router is read-only configuration.
5. **Operator ↔ customer data.** No standing access. Break-glass sessions are
   recorded, time-boxed and alerted to the privacy officer.

### 3.3 Secrets and keys

```
Key Vault (per geo-pod)     provider credentials, DB connection strings
Managed HSM (per geo-pod)   CMK for trips, ledger, positions
Workload identity           no secret in a pod, ever
Rotation                    two-key, publish, wait 24 h, revoke
Break-glass                sealed, audited, quarterly-tested
```

### 3.4 The data-protection map

| Data | Encrypted with | Access | Retention |
| --- | --- | --- | --- |
| Trip records | CMK per geo-pod | trip service, support (break-glass) | 7 years |
| Ledger | CMK per geo-pod, separate key | payments, finance | 7 years |
| Positions | CMK per geo-pod | safety, disputes (break-glass) | 90 days + 1 year cold |
| Identity documents | CMK, separate vault | onboarding, compliance | as required by law |
| Recordings | CMK | safety only | 90 days |
| Analytics | platform key | internal, aggregated | 13 months |

---

## 4. Pillar 3 — Cost optimisation

### 4.1 Where the money goes

| Line | Monthly (indicative) | Lever |
| --- | --- | --- |
| AKS compute (real-time + domain) | $1.5M | right-size node pools, spot for batch, reserved for baseline |
| Managed Redis (live state) | $0.3M | cell packing, TTL, one shard per city ring |
| Cosmos DB (trips) | $0.7M | autoscale RU, partition by city, TTL for hot rows |
| Azure SQL (ledger) | $0.3M | Business Critical only where money needs it |
| Event Hubs | $0.2M | retention 7 days, not 30 |
| Data Explorer + Blob/Fabric | $1.1M | sample breadcrumbs, tier to Parquet at 30 days |
| Azure Maps / routing | $0.6M | cache tiles, batch ETA calls, own the graph |
| Front Door + egress | $0.5M | cache static, compress, keep push payloads small |
| Monitoring | $0.2M | sample successes, keep all errors |
| **Total** | **~$5.4M** | **~$0.0072 per trip** |

### 4.2 The four levers that matter

1. **Sample the successes.** Position history at 1/15 s, traces at 1/100 for
   successes and 100% for failures: the biggest single saving in the estate.
2. **Tier the cold data.** Hot 30 days in Data Explorer, then Parquet in Blob
   with lifecycle rules: 10× cheaper per terabyte.
3. **Buy the baseline.** The request path's floor is predictable (evening peaks
   every day); reserved instances and savings plans cover 65–70% of it.
4. **Keep the live state small.** 1 GB is a design constraint, not a coincidence:
   it is what makes the real-time plane cheap and its failover fast.

### 4.3 The cost anti-patterns

| Anti-pattern | Cost | Fix |
| --- | --- | --- |
| Every position a durable row | 21 TB/day | latest-value in memory, sampled history |
| A database read per dispatch | 40 ms and a replica fan-out | in-memory index |
| One global Redis | premium at planet scale | per-city ring |
| Logging every position at debug | more than the compute | sampling, structured events |
| Retaining trip events forever in the hot store | 3× storage | tier to cold, keep 3 years |
| A separate cluster per microservice | 3× idle | shared node pools with namespaces and quotas |

---

## 5. Pillar 4 — Operational excellence

### 5.1 The city as the operational unit

Everything an operator does, they do per city: dashboards, alerts, canaries,
kill switches, quotas, incident command. That is not a reporting choice; it is
how the platform's ownership is structured in the deployment.

```
city: { id, name, country, geoPod, region, currency, taxRules, products,
        cellResolution, surgePolicy, quotas, featureFlags, onCall }
```

A city is a configuration record with a version, deployed like code, reviewed
like code and rolled back like code.

### 5.2 Runbooks (each one tested)

| Runbook | Trigger | First action | Then |
| --- | --- | --- | --- |
| R1 Dispatch shard wedged | no round for 10 s | move cells to standby | restart the shard, replay stream |
| R2 City match rate collapse | < 80% for 3 min | open the city dashboard | check supply, ingest, ETA, then surge |
| R3 Location lag | ingest p99 > 5 s | scale ingest, shed sampling | flag `eta_degraded`, tell support |
| R4 Region failover | region unhealthy 60 s | Front Door shifts traffic | promote standby, verify RPO, replay |
| R5 Double assignment | any | freeze the affected shard | audit leases, re-offer riders |
| R6 Fare mismatch | > 0.5% | freeze the fare rule set | recompute, refund, audit the version |
| R7 Payment provider down | capture failures > 2% | queue captures | extend authorisations, message riders |
| R8 Surge runaway | multiplier > cap | clamp and alert pricing | check the cell's inputs, audit |
| R9 Bad release | error budget burn | kill switch per feature | roll back the city, then the geo-pod |
| R10 Data-subject deletion | request | verify identity | run the deletion job, prove it, log it |

### 5.3 The two release trains

| Train | Cadence | Contents | Blast radius |
| --- | --- | --- | --- |
| Platform train | daily | stateless services, gateways, pricing rules engine, dispatch binary | canary city → 1% → 10% → all |
| Data train | weekly | index format, stream schema, routing graph, forecast models | shadow → replay → one city → all |

The stateful dispatch binary is released the way a database migration is: a new
version starts on a warm standby, catches up from the stream, and is promoted
when its own output matches the leader's on a sample of cells (§13.3).

### 5.4 The golden signals per plane

```
real-time plane   dispatch round latency, offer→accept, lease conflicts,
                  ingest p99, index size, cell supply/demand ratio
domain plane      request p99, match rate, ETA error, fare mismatch,
                  payment failure rate, quote expiry rate
record plane      stream lag, event age, projection lag, reconciliation delta
edge              POP latency, WAF blocks, 429 rate, connection churn
```

---

## 6. Pillar 5 — Performance efficiency

### 6.1 The budgets

| Path | p50 | p99 | Where it is spent |
| --- | --- | --- | --- |
| Request accepted | 64 ms | 180 ms | edge 22, auth 8, trip write 12, dispatch 2, ETA 12 |
| First offer out | +8 ms | +30 ms | push fan-out |
| Offer → accept | — | 12 s TTL | a human |
| Position → visible | 140 ms | 2 s | ingest, coalesce, cache |
| Trip event → stored | 60 ms | 500 ms | stream, projection |
| Fare → captured | 1.2 s | 5 s | rules, provider |

### 6.2 The scaling signals

| Tier | Scales on | Why not CPU |
| --- | --- | --- |
| Realtime gateways | sessions, egress bytes | CPU is idle on an idle socket |
| Location ingest | updates/s, bytes/s | it is a write amplifier |
| Dispatch shards | **not autoscaled** | state must move; scale by adding shards |
| Ride API | requests/s, latency | it is stateless |
| Routing | queries/s | a cache of a nightly artefact |
| Payments | captures/s, provider latency | provider-bound |
| Analytics | bytes, query load | not on the ride path |

### 6.3 The performance anti-patterns

| Anti-pattern | Effect | Fix |
| --- | --- | --- |
| A synchronous ETA call per candidate | 50 × 5 ms before any logic | geometric prefilter, route 5 |
| One database round trip per offer | 10 ms per offer | in-memory offer book |
| Serialising the whole trip on every position | a lock per second per trip | conflate positions in the gateway |
| A shared cache keyed by city | one hot key | per-cell keys, sharded |
| A single global lock for the driver pool | 2.5M/s through one mutex | lease per driver |
| Chatty push per event per subscriber | 92k/s of tiny frames | batch per 100 ms |

---

## 7. Critical flows

### 7.1 Flow A — a ride request, resource by resource

```mermaid
flowchart LR
    RA["Rider app"] -->|"HTTPS 1.3"| FD["Front Door Premium<br/>WAF, anycast, city routing"]
    FD --> APIM["API Management<br/>JWT, per-rider quota"]
    APIM --> API["Ride API<br/>AKS, 3 zones"]
    API --> TR["Trip service<br/>actor per trip"]
    TR --> COSMOS["Cosmos DB<br/>partition cityId/tripId"]
    TR --> BUS["Service Bus<br/>dispatch request"]
    BUS --> DIS["Dispatch shard<br/>per city ring"]
    DIS --> REDIS["Managed Redis<br/>driver state, leases"]
    DIS --> ETA["Routing + ETA<br/>AKS"]
    DIS --> NB["Notification Hubs<br/>driver push"]
    NB --> DA["Driver app"]
    DA -->|"accept"| DIS
    DIS --> TR
    TR --> NB2["Notification Hubs"]
    NB2 --> RA
    TR --> EH["Event Hubs<br/>trip events"]
```

Step by step:

| # | Resource | What it does | Budget | Failure behaviour |
| --- | --- | --- | --- | --- |
| 1 | Front Door | TLS, WAF, route by city | 22 ms | retry at the next POP |
| 2 | API Management | JWT, quota, request shaping | 8 ms | 401/429 with `Retry-After` |
| 3 | Ride API | validate quote, create trip | 15 ms | 503, client retries with key |
| 4 | Trip actor | `requested`, quorum write | 12 ms | retry, then 503 |
| 5 | Service Bus | dispatch request, at-least-once | 2 ms | reconciler re-drives |
| 6 | Dispatch shard | candidates, cost, assignment | 15 ms | standby takes the cells |
| 7 | Managed Redis | driver state, lease CAS | 1 ms | retry once, then degrade |
| 8 | Routing | ETA for the top 5 | 12 ms | geometric fallback |
| 9 | Notification Hubs | offer to the driver | 5 ms | poll fallback |
| 10 | Trip actor | `accepted` | 12 ms | lease holds, retry |
| 11 | Notification Hubs | rider sees the driver | 20 ms | poll fallback |

### 7.2 Flow B — the location firehose

```mermaid
flowchart LR
    D["Driver app<br/>batched samples"] --> FD["Front Door"]
    FD --> ING["Location ingest<br/>AKS, zone redundant"]
    ING --> VAL["Sanity + spoof check"]
    VAL --> BUF["Cell buffer<br/>100 ms window"]
    BUF --> REDIS["Managed Redis<br/>cell → drivers, driver → pos"]
    BUF --> EH["Event Hubs<br/>partition by city"]
    REDIS --> DIS["Dispatch"]
    EH --> ADX["Data Explorer<br/>live ops"]
    EH --> BLOB["Blob / Fabric<br/>breadcrumbs"]
    EH --> REBUILD["Shard rebuild<br/>last 5 min replay"]
```

The detail that matters: **ingest is stateless and can be scaled on bytes/s**;
the buffer is the only writer to Redis, and it coalesces by driver; the stream
is written from the buffer, not by ingest, so a stream outage backs up the
buffer and not the ride path.

### 7.3 Flow C — the money path

```mermaid
sequenceDiagram
    participant T as Trip actor
    participant P as Payment service
    participant SQL as Azure SQL ledger
    participant PSP as Payment provider
    participant Q as Service Bus

    T->>P: settle(tripId, version, fare)
    P->>SQL: insert ledger entry (idempotent by tripId:version)
    P->>PSP: capture(authorisation, amount, key)
    PSP-->>P: captured or declined
    P->>SQL: ledger state CAPTURED, provider ref
    P-->>T: settled
    T->>Q: receipt, email, earnings
    Note over P,PSP: a declined capture is retried with the same key,<br/>then reconciled daily against the provider's file
```

### 7.4 Flow D — a dispatcher's worst minute

```
T+0    a city's dispatch shard stops emitting rounds
T+2    the leasing service expires its lease
T+2    the standby takes the cells, replays 2 s of offers
T+4    riders' offers expire; escalation ladder re-offers
T+30   the wedged process is drained and killed
T+60   the shard is back as a warm standby
```

The rider-visible cost of the whole incident is one offer TTL. That is what a
30-second RTO buys, and it is the number to have ready in a review.

---

## 8. Failure mode analysis

| # | Failure | Detection | Blast radius | Mechanism | RTO | RPO |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Ride API pod dies | readiness, 5xx | none | 3 replicas, retries | 0 | 0 |
| 2 | Dispatch shard dies | no round, lease | its cells | warm standby | 30 s | 0 |
| 3 | Dispatch process wedged | round latency | its cells | drain, kill, stand by | 60 s | 0 |
| 4 | Redis shard lost | errors, latency | a city ring | zone-redundant replica, rebuild | 30 s | 0 |
| 5 | Redis fully lost | connection errors | a city | rebuild from stream | 5 min | 5 min |
| 6 | Location ingest lag | p99 age | ETA accuracy | shed sampling, geometric ETA | minutes | 0 |
| 7 | Event Hubs partition unavailable | producer errors | analytics, rebuild | buffer, then catch up | 15 min | 5 min |
| 8 | Cosmos DB region write fails | SDK retries | trip writes | multi-region write, quorum | 30 s | 0 |
| 9 | Cosmos DB partition hot | 429s | one busy city | synthetic partition key, split | minutes | 0 |
| 10 | Azure SQL failover | connection errors | money writes | failover group | 60 s | 0 |
| 11 | Payment provider down | capture errors | money | queue captures, extend auth | 1 h | 0 |
| 12 | Routing service down | errors | ETA | geometric fallback | 0 (degraded) | n/a |
| 13 | Notification Hubs down | failures | live updates | polling fallback | 0 | n/a |
| 14 | Front Door POP loss | probe | a region | anycast to the next POP | 60 s | n/a |
| 15 | Zone loss | infra health | a zone | zone-redundant everything | 30 s | 0 |
| 16 | Region loss | health | a city set | paired-region promotion | 15 min | 5 min |
| 17 | Geo-pod loss | health | many cities | other pods take over routing | hours | 5 min |
| 18 | Bad dispatch release | canary error rate | a city | kill switch, roll back | 5 min | 0 |
| 19 | Surge rule runaway | multiplier alert | a city | clamp at cap, alert | 1 min | 0 |
| 20 | Data-subject deletion job error | nightly audit | compliance | re-run, prove | 24 h | n/a |

### 8.1 The cascading failures worth naming

- **The retry storm at a POP outage.** 6M sessions reconnect at once. The
  gateway must refuse with jittered backoff and the client must honour it;
  otherwise a 60-second POP incident becomes a ten-minute one.
- **The trip-store hot partition.** One metro on New Year's writes 30× its
  normal trip rate into partitions keyed by city. The synthetic key
  (`cityId + time bucket`) is what stops one city from writing to one RU/s
  ceiling.
- **The dispatch thundering herd of offers.** A shard that recovers replays its
  offers; without offer ids and idempotent accepts, every replayed offer is a
  duplicate push and a duplicate decline.
- **The analytics backfill on the ride path.** A stream lag must not cause the
  ingest tier to block; the buffer is allowed to drop samples, never writes.

### 8.2 What the design refuses to do under failure

| Temptation | Why it is refused |
| --- | --- |
| Fail over the whole geo-pod for one city | The blast radius is the city, not the continent |
| Accept a ride with no durable trip | A car driving to a ghost |
| Use "last known" positions indefinitely | A stale index is worse than an empty one |
| Charge without a ledger entry | Money must exist before it moves |
| Disable the fare rules to keep the ride path up | A wrong fare is a regulatory event |
| Turn off surge to be "nice" during a crisis | Then the market cannot clear, and the queue explodes |

---

## 9. Self-preservation

The platform must protect itself from its own success. Four mechanisms, in the
order they engage:

1. **Admission control at the edge.** Per-rider, per-device, per-IP quotas;
   per-city request ceilings during a spike; a queue page instead of an error.
2. **Load shedding by class.** When a city is saturated: analytics first, then
   position history, then non-critical pushes, then pooled products, then new
   requests in the worst cells, never an ongoing trip.
3. **Bulkheads per city.** A city's dispatch ring has its own node pool share,
   its own Redis, its own quotas. One city's stadium is not another's incident.
4. **Circuit breakers with honest fallbacks.** Routing → geometric; pricing →
   last multiplier with decay; push → polling; fare rules → last known rule set
   with a flag.

The self-preservation rule to state in a review: **an ongoing trip is never
shed.** Everything else has a degradation path.

---

## 10. Redundancy and disaster recovery

### 10.1 The levels

```
zone      three zones in a region        RPO 0   RTO 30 s
region    paired region, async           RPO 5 min  RTO 15 min
geo-pod   another pod for the same city  RPO 5 min  RTO hours
```

### 10.2 What is replicated, and how

| Data | Method | RPO | Restore path |
| --- | --- | --- | --- |
| Trip records | Cosmos DB multi-region write, per-region account | 0 in-region, ≤5 min cross | read replica, then promote |
| Ledger | SQL failover group | 0 in-region | failover, reconcile |
| Trip events | Event Hubs geo-DR alias | ≤5 min | alias promotion |
| Positions | stream + Redis rebuild | ≤5 min (sampled) | replay into the index |
| Driver state | rebuilt from presence + stream | minutes | drivers reconnect |
| Config | Git, deployed per city | 0 | redeploy |

### 10.3 The two drills

- **The region drill (quarterly).** Take a secondary region's Front Door origin
  out, promote the paired region, measure RTO and RPO against §10.1, and
  reconcile the trip and ledger deltas afterwards.
- **The city drill (monthly).** Kill one city's dispatch ring at 18:00 on a
  weekday, verify the standby takes over, and measure the riders' visible cost
  in offer TTLs.

A disaster recovery plan that has not been drilled is a hypothesis. The scorecard
in §17 scores the drill, not the document.

---

## 11. The geo-pod topology

```mermaid
flowchart TB
    subgraph Edge["Global edge"]
        FD["Front Door Premium<br/>city → geo-pod → region"]
        WAF["WAF, bot rules, rate limits"]
    end

    subgraph NA["Geo-pod: North America"]
        subgraph NAE["Region: east (primary)"]
            AKS1["AKS: real-time + domain"]
            RDS1["Managed Redis: city rings"]
            COS1["Cosmos DB: NA trips"]
            SQL1["Azure SQL: ledger"]
            EH1["Event Hubs: NA"]
        end
        subgraph NAW["Region: west (paired)"]
            AKS2["AKS: warm"]
            RDS2["Redis: replica"]
            COS2["Cosmos: replica"]
        end
    end

    subgraph EU["Geo-pod: Europe"]
        subgraph EUW["Region: westeurope (primary)"]
            AKS3["AKS"]
            RDS3["Redis"]
            COS3["Cosmos DB: EU trips"]
            EH3["Event Hubs: EU"]
        end
        subgraph EUN["Region: northeurope (paired)"]
            AKS4["AKS: warm"]
        end
    end

    FD --> AKS1
    FD --> AKS3
    NAE -.->|"async, 5 min"| NAW
    EUW -.->|"async, 5 min"| EUN
```

### 11.1 The rules that make it operable

- **A city belongs to exactly one geo-pod** and, inside it, to one region.
  Moving a city between pods is a migration project with a plan, not a routing
  tweak.
- **A geo-pod is self-sufficient.** It has its own keys, its own data, its own
  on-call. The global layer is read-only configuration plus the router.
- **The router is a small, boring service.** A city id to a region id, cached
  at the edge for 60 s, versioned in Git, deployed with a canary. It is on the
  critical path of every request, so it must have no dependencies of its own.
- **Cross-pod traffic is only replication and reporting.** Nothing a rider does
  waits on another continent.

---

## 12. Zero Trust segmentation

### 12.1 Namespaces and node pools

| Namespace | Workload | Node pool | Ingress | Egress |
| --- | --- | --- | --- | --- |
| `edge` | gateways, realtime | general, zone redundant | Front Door only | real-time services |
| `realtime` | ingest, dispatch | memory-optimised, dedicated | internal only | Redis, stream, domain |
| `domain` | ride, trip, pricing, routing | general | internal only | own data stores |
| `money` | payments, ledger | general, separate identity | internal only | SQL, provider |
| `async` | reconciler, receipts, incentives | spot + general | none | everything read-only |
| `obs` | agents, exporters | system | none | monitoring |

### 12.2 The network policies that matter

- The `realtime` namespace can reach Redis and the stream, and **cannot reach
  the ledger**.
- The `money` namespace can read trips and write the ledger, and **cannot read
  positions**.
- Nothing outside `edge` accepts a connection from the internet.
- The real-time plane's egress is allow-listed by FQDN; a compromised ingest
  pod cannot reach the world.
- Private endpoints for Cosmos DB, SQL, Redis, Event Hubs and Storage; no
  public data-plane endpoints exist.

---

## 13. The two release trains

### 13.1 The platform train (daily)

```
build → unit + contract tests → image scan → canary city (1 city, 2% traffic)
     → 1% of cities → 10% → all → watch error budget for 1 h
```

Rollback is a flag flip per city plus a redeploy of the previous image; the
kill switch is per feature, not per platform.

### 13.2 The data train (weekly)

```
schema change → backwards compatible add → dual write → backfill → shadow read
             → switch reads → drop old column a week later
```

Nothing on the data train may require a coordinated deploy of the real-time
plane. If it does, it is two trains.

### 13.3 The dispatch binary's own train

Dispatch is stateful, so its release is a promotion, not a restart:

1. Start the new version as a warm standby, catching up from the cell stream.
2. Run it in shadow: same inputs, compare its decisions with the leader's on
   a sample of cells, at a tolerance of "the same driver for 90% of requests".
3. Move one city's cells to the new leader at 03:00 local time.
4. If the city's match rate and p95 hold for 30 minutes, continue ring by ring.
5. The old leader becomes the standby.

This is the only way to release a stateful dispatcher without a city noticing,
and it is the same shape as a database's online migration.

---

## 14. Per-component deployment specification

| Component | Azure service | SKU / shape | Scale unit | Zones | Failure mode |
| --- | --- | --- | --- | --- | --- |
| Global entry | Front Door Premium | anycast, WAF | POP | global | next POP |
| API gateway | API Management | Premium + self-hosted gateway on AKS | 1 per 3k req/s | 3 | gateway replica |
| Ride API | AKS deployment | 12–120 pods, 1 vCPU, 1 GB | requests/s | 3 | pod |
| Trip service | AKS stateful set | 24 pods, 4 vCPU, 8 GB | trips per partition | 3 | actor moves |
| Dispatch shard | AKS stateful set | 40 pods, 8 vCPU, 16 GB | 300 cells | 3 | standby |
| Location ingest | AKS deployment | 10–100 pods, 2 vCPU | updates/s | 3 | pod |
| Realtime gateway | AKS + WebSocket | 20–200 pods, 2 vCPU, 4 GB | sessions | 3 | reconnect |
| Supply cache | Azure Managed Redis | Enterprise, 3 shards, zone redundant | city ring | 3 | replica |
| Routing and ETA | AKS deployment | 4–40 pods, 4 vCPU, 8 GB | queries/s | 3 | replica |
| Trip store | Cosmos DB | NoSQL, autoscale, multi-region | partitions | 3 | region write |
| Ledger | Azure SQL | Business Critical, 8 vCores, failover group | writes/s | 3 | failover |
| Event stream | Event Hubs | Premium, 32 PUs, geo-DR alias | throughput | 3 | alias |
| Async work | Service Bus + Container Apps jobs | Premium, sessions | messages/s | 3 | retry |
| Push | Notification Hubs | Standard | devices | global | poll |
| Masked calls | Communication Services | pay-as-you-go | calls | global | in-app |
| Analytics | Data Explorer + Blob/Fabric | small cluster per pod | queries/s | 3 | delayed |
| Secrets | Key Vault + Managed HSM | per geo-pod | — | 3 | cache |
| Registry | Container Registry | Premium, geo-replicated | pulls | global | cached |
| Monitoring | Azure Monitor + Managed Grafana | workspace per pod | — | 3 | local buffer |

### 14.1 The numbers in that table

- **40 dispatch pods at 8 vCPU** is 40 shards per region, each 300 cells and
  ~10k drivers, which matches §3.5's 1,500 rounds/s at a 2 s cadence with room.
- **100 ingest pods at 2 vCPU** carries 2.5M writes/s at 25k/s per pod, all
  batched, with 2× headroom for a city's spike.
- **200 realtime gateway pods** carries 6M sessions at 30k sessions per pod
  with headroom for reconnect storms.
- **32 Event Hubs PUs** carries 30 MB/s with 4× headroom, because New Year's is
  the design case and it lasts ten minutes.

---

## 15. The Bicep module tree

```
infra/
  main.bicep                         subscription-level, per geo-pod
  modules/
    platform/
      logAnalytics.bicep             workspace, retention, tables
      keyVault.bicep                 vault, HSM, access policies, rotation
      acr.bicep                      registry, geo-replication, scan policy
      identities.bicep               workload identities per namespace
      monitor.bicep                  alerts, action groups, dashboards
    network/
      hub.bicep                      hub VNet, firewall, private DNS
      spokeRealtime.bicep            real-time plane spoke, NSGs, policies
      spokeDomain.bicep              domain plane spoke
      spokeMoney.bicep               money plane spoke, isolated egress
      privateEndpoints.bicep         Cosmos, SQL, Redis, EH, Storage
    data/
      cosmosTrips.bicep              database, containers, partitioning, RU
      sqlLedger.bicep                server, database, failover group
      redis.bicep                    enterprise cluster, shards, zones
      eventHubs.bicep                namespace, hubs, partitions, geo-DR
      storage.bicep                  data lake, lifecycle, immutability
      adx.bicep                      cluster, database, retention
    compute/
      aks.bicep                      cluster, node pools, policy, OIDC
      nodePools.bicep                realtime, domain, money, spot
      containerApps.bicep            async jobs, expiry, receipts
      serviceBus.bicep               namespace, queues, sessions
    edge/
      frontDoor.bicep                profile, origins, WAF, routes
      apim.bicep                     gateway, policies, products, quotas
      router.bicep                   city → region map, versioned
    realtime/
      dispatch.bicep                 stateful set, PDB, placement, leases
      ingest.bicep                   deployment, HPA on bytes/s
      gateway.bicep                  deployment, sessions, sticky
    city/
      cityConfig.bicep               products, currency, tax, surge, quotas
      cityCanary.bicep              canary ring, feature flags, kill switch
  environments/
    prod-na.bicepparam
    prod-eu.bicepparam
    staging.bicepparam
```

The tree's shape follows the failure domains: **platform** is per geo-pod,
**network** is per plane, **data** is per store, **compute** is per workload
class, **edge** is global, **realtime** is per city ring, and **city** is the
configuration unit.

### 15.1 Parameters that are policy, not tuning

| Parameter | Value | Who owns it |
| --- | --- | --- |
| `cityCellResolution` | 8 | platform |
| `dispatchCadenceSec` | 2 | platform |
| `offerTtlSec` | 12 | product |
| `maxPickupEtaMin` | 12 | product per city |
| `surgeCap` | 2.5 (varies by law) | legal and product |
| `surgeHysteresisMin` | 3 | pricing |
| `tripRetentionYears` | 7 | legal |
| `positionRetentionDays` | 90 hot, 365 cold | legal |
| `rpoMinutes` | 5 | reliability |
| `rtoMinutes` | 15 | reliability |

---

## 16. Quotas, limits and the checklist

### 16.1 Azure limits this design touches

| Limit | Value | Design number | Headroom |
| --- | --- | --- | --- |
| Front Door origins per origin group | 50 | 6 | 8× |
| API Management requests per unit | ~1,000/s | 3,000/s across 12 gateways | fine |
| Cosmos DB RU/s per container | 1,000,000 | ~40,000 peak per city container | 25× |
| Cosmos DB partitions | unbounded with a hot key at 10 GB | city + time bucket | fine |
| Azure SQL vCores | 128 per database | 8 | 16× |
| Event Hubs throughput units | 40 per namespace (Premium) | 32 | 1.25× |
| Event Hubs retention | 90 days (Premium) | 7 days | fine |
| Redis Enterprise shards | 30 per cluster | 3 per city ring | fine |
| AKS pods per node (with networking) | 110 | 30 | 3.6× |
| Notification Hubs devices | 1M per namespace (Standard) | 14M registered | needs 15 namespaces |
| Key Vault transactions | 4,000/s per vault | 200/s cached | 20× |
| App Insights ingestion | 1,000 GB/day per workspace | ~200 GB/day sampled | 5× |

The Notification Hubs row is the one to notice: the device registry is the
constraint, so push is sharded per geo-pod by device range, and that is a
deployment decision the design's 14M devices force.

### 16.2 The pre-production checklist

- [ ] A city drill has been run and its RTO measured.
- [ ] A region drill has been run and its RPO measured and reconciled.
- [ ] The trip reconciler has been chaos-tested with a dead shard.
- [ ] The dispatch promotion has been rehearsed with a shadow comparison.
- [ ] A capture retry has been proven idempotent against the provider's sandbox.
- [ ] The surge cap has been verified against every jurisdiction's rule.
- [ ] Data-subject deletion has been proven end to end, including backups.
- [ ] The kill switch has been tested per feature and per city.
- [ ] Front Door failover has been tested from three geographies.
- [ ] The load shed order has been tested at 3× the design peak.
- [ ] The fare rule set is versioned, and an old version can recompute a fare.
- [ ] Support can see one trip end to end with a trace id and an audit record.
- [ ] The cost of a trip has been computed from the actual meters for a month.

### 16.3 The post-incident checklist

- [ ] Which invariant in §13.1 of the system design was at risk?
- [ ] Which degradation rung did the system stop at, and was that the design?
- [ ] What was the rider-visible cost in minutes and in offer TTLs?
- [ ] Did any trip in progress lose an event? Prove it from the log.
- [ ] Did any rider get charged twice? Prove it from the ledger and provider file.
- [ ] Which alert paged, and how long after the cause?
- [ ] What would have made this a non-event, and what does it cost?

---

## 17. Scorecard

| Pillar | Question | Score | Evidence |
| --- | --- | --- | --- |
| Reliability | Is every failure's RTO measured, not asserted? | 4/5 | drills in §10.3; region RTO still an estimate |
| Reliability | Is a trip in progress safe from every platform failure? | 5/5 | trip actor, log, driver app |
| Reliability | Is the real-time plane isolated from the record plane? | 5/5 | §12 segmentation, §8.1 |
| Security | Is there standing access to positions? | 5/5 | break-glass only |
| Security | Are keys per geo-pod? | 5/5 | HSM per pod |
| Security | Is fraud scoring allowed to block the product? | 4/5 | allow-with-flag; model timeout is a gap |
| Cost | Is the largest storage line sampled and tiered? | 5/5 | §4.2 |
| Cost | Is the baseline bought at a discount? | 4/5 | 65–70% coverage target |
| Cost | Is the real-time plane's footprint a design constraint? | 5/5 | 1 GB |
| Operational excellence | Is a city the canary unit? | 5/5 | §5.1, §13 |
| Operational excellence | Is the stateful release a promotion? | 5/5 | §13.3 |
| Operational excellence | Is every runbook tested? | 4/5 | R10 and R6 are tested less often |
| Performance | Is the request path inside 300 ms p99 by design? | 5/5 | §6.1 budget |
| Performance | Is the ETA path optional? | 5/5 | geometric fallback |
| Performance | Is dispatch scaling horizontal by state movement? | 4/5 | rebalancing is manual today |
| **Overall** | | **4.6/5** | two and a half gaps, each with an owner |

The two gaps worth naming: **region RTO is modelled, not yet measured under a
real traffic shift**, and **dispatch rebalancing is still an operator action**.
Both are in the plan; neither is a design flaw.

---

## 18. Assumptions and open questions

### Assumptions

- 25M trips/day, 8M drivers online, 3,000 requests/s peak, 6M sessions. Change
  these and §3 of the system design plus §14 here change with them.
- One geo-pod can hold a metro's live state in a single Redis ring set.
- The routing graph is a nightly artefact small enough to hold per replica.
- Cosmos DB's per-partition throughput is sufficient for one city on New Year's
  with a synthetic partition key.
- Prices and SKUs are indicative, captured around the writing date.

### Open questions a review board should ask

1. **Is a city's dispatch worth its own AKS node pool in the largest metros?**
   The answer is probably yes above ~200k drivers online, and it is a cost
   decision, not a correctness one.
2. **Should the trip store be one Cosmos account per geo-pod or per region?**
   Per pod is simpler and matches residency; per region is cheaper and risks a
   cross-region read.
3. **How long can position data be kept?** The legal answer varies; the design
   answers with tiers and deletion jobs, and the policy is the operator's.
4. **Does surge belong in the request path or in the quote?** Here: in the
   quote, and the request validates the quote — never a second pricing read.
5. **What is the fallback if the routing graph is stale by hours?** Geometric
   ETA with a larger safety factor, flagged to support, and a fare computed
   from the trip's actual path afterwards.

---

## Appendix: what this document is and is not

- It is the **same design** as `system-design.md`, expressed as deployment: the
  2.5M location writes/s, 1 GB of live state, 40 dispatch shards and 32 Event
  Hubs PUs are the numbers from its §3 and §17.
- Its **costs and SKUs are indicative**, not a quote. Verify on Microsoft Learn
  and the Azure pricing calculator before a budget review.
- Its **RTOs and RPOs are targets** with a drill attached; the scorecard says
  which ones have actually been measured.
- Its **regulatory statements** (residency, retention, recording, surge caps)
  are jurisdiction-dependent and shape the deployment; they are not legal advice.
