# Azure deployment design — high-frequency matching engine

The [system design](system-design.md) decides what the venue does. This document
decides how the same design is deployed on Azure, and it is written the way a
review board reads it: the five Well-Architected pillars one at a time, then the
critical flows, the failure analysis, the runbooks, the security model, the cost,
the two release trains, the per-component deployment specification, the Bicep
module tree, the quotas and a scorecard.

It is a companion, not a summary. Where a number appears in both documents, it is
the same number: 500M daily users, 1.5B orders/day, 222k commands/s, 8,000
symbols, 32 shards, 2M live sessions, 42 Gbps of market data, 1.84 TB of journal
a day.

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
11. Zero Trust segmentation
12. The two release trains
13. Per-component deployment specification
14. The Bicep module tree
15. Quotas, limits and the checklist
16. Scorecard
17. Assumptions and open questions

---

## 1. The workload in deployment terms

| Property | Value | Deployment consequence |
| --- | --- | --- |
| Daily active users | 500M | The edge and the session tier scale with users |
| Orders per day | 1.5B | 139k/s at the open, 222k commands/s with cancels |
| Symbols | 8,000 | 32 engine shards of 250 symbols |
| Engine hosts | 64 (32 shards × 2 replicas) | Dedicated Host, proximity placement group |
| Live sessions | 2M | 50 gateway pods, Web PubSub premium |
| Market data | 24M msgs/s, 42 Gbps | 17 distributors, conflation at the edge |
| Journal | 21.3 MB/s, 1.84 TB/day | Local NVMe, Event Hubs, ADLS Gen2 |
| Regions | 2 active + paired standbys | Zone redundancy inside, async between |
| Availability target | 99.99% during the session | About 4 s of unplanned downtime a month |
| RPO / RTO, in-region | 0 / 60–300 ms | Hot-hot command replication |
| RPO / RTO, region | ≤5 s / 5–15 min | Async journal shipping, routing change |

Two deployment facts follow from the table and shape everything after it:

1. **The stateful core is small and dedicated.** 64 engine hosts, 16 GB of book,
   one process per shard. It is not a Kubernetes workload and it is not shared.
2. **Everything else is elastic and replaceable.** Gateways, distributors,
   sockets, capture and analytics scale out and are allowed to be slower.

---

## 2. Pillar 1 — Reliability

### 2.1 The reliability target, decomposed

| Component | Target | Error budget/month | What it means |
| --- | --- | --- | --- |
| Trading core | 99.99% during the session | ~2 minutes of session time | A promotion, not a rebuild |
| Market data | 99.99% | ~2 minutes | A gap fill, not a reconnect storm |
| Order entry edge | 99.99% | ~2 minutes | Front Door plus two regions |
| Post-trade | 99.9% | ~45 minutes | A lag, not a lost trade |
| Analytics | 99% | ~7 hours | A delay, not an incident |

The error budget is per session hour, not per calendar hour: a venue that is down
at 03:00 has lost nothing, and a venue that is down at 09:31 has lost the open.

### 2.2 The reliability mechanisms, in order

| Mechanism | What it protects | RTO | RPO | Evidence |
| --- | --- | --- | --- | --- |
| Single writer per symbol | Ordering correctness | n/a | 0 | Digest equality |
| Hot standby in another zone | Engine and host failure | 60–300 ms | 0 | Promotion drill, weekly |
| Zone-redundant stateless tiers | AZ loss | < 1 s | 0 | Zone drill, monthly |
| Journal replication | Sequencer and disk failure | < 1 s | 0 | Write failure injection |
| Async journal shipping | Region loss | 5–15 min | ≤5 s | Region drill, quarterly |
| Front Door health routing | Region and PoP loss | 10 s | n/a | Probe failure injection |
| Primary/secondary SQL | Trade capture failure | Minutes | 0 | Failover group test |
| Immutable archive | Record loss | Hours | 0 | Restore, twice a year |

### 2.3 What "99.99%" does not mean here

- It does not mean **zero rejected orders**. A rejection is a correct answer to a
  bad request, and it is not downtime.
- It does not mean **zero latency spikes**. It means the spikes are bounded and
  measured, and that a spike does not become a lost order.
- It does not mean **zero incidents**. It means every incident has a written
  runbook, a tested promotion and a bounded RPO.

### 2.4 Reliability anti-patterns this design refuses

| Anti-pattern | Why it is refused |
| --- | --- |
| A shared database for the book | A database is a lock with a network in front of it |
| A rolling restart of the stateful fleet | The state is the market; a restart is an outage |
| An unbounded queue in front of the engine | Turns a throughput problem into a latency problem |
| A single global routing table that can be written | A global writable dependency is a global outage |
| Retrying an order without a dedup key | A retry becomes a second order |
| A backup that has never been restored | A backup is a hope until it is a restore |

---

## 3. Pillar 2 — Security

### 3.1 Zero Trust, applied

| Principle | In this design |
| --- | --- |
| Verify explicitly | mTLS on every session, short-lived certificates, no network trust |
| Least privilege | Per-service managed identity, no static secrets, per-symbol entitlements |
| Assume breach | The engine has no network and no identity; the record is immutable |

### 3.2 Segmentation

```text
Internet
  │
  ├─ Front Door + WAF (public) ─────► gateway pods (private, zone-redundant)
  │                                      │
  │                                      ├─ risk (in-process)
  │                                      └─ sequencer (private, allow-list)
  │                                             │
  │                                             ├─ engine hosts (no internet)
  │                                             ├─ journal (local + Event Hubs)
  │                                             └─ standby (same allow-list)
  │
  ├─ ExpressRoute Direct (colo) ─────► gateway pods (private circuit)
  │
  └─ Bastion (operators) ────────────► operations console
                                          │
                                          └─ controls (dual control)
```

| Zone | Contents | Allowed ingress | Allowed egress |
| --- | --- | --- | --- |
| Public edge | Front Door, WAF | Internet | Gateway pods only |
| Session tier | Gateway pods | Front Door, ExpressRoute | Risk, sequencer, Redis |
| Trading core | Sequencer, engines, standby | Session tier, allow-list | Event Hubs, archive, monitor |
| Post-trade | Capture, SQL, clearing | Trading core, batch | Archive, ADX |
| Operations | Console, Bastion | Operators via Entra ID | Controls, read-only telemetry |

The engine host has **no internet egress and no public IP**. It is reachable only
from the sequencer, on a private subnet, from an allow-listed set of addresses.
A matching engine with an exposed API is a matching engine with an attack surface.

### 3.3 Identity and keys

| Principal | Identity | Credential lifetime | Rotation |
| --- | --- | --- | --- |
| Firm session | mTLS certificate issued by Managed HSM | 24 h | Automatic |
| Retail user | Entra External ID, MFA | Session | Standard |
| Gateway pod | Workload identity | Token | Automatic |
| Engine host | Managed identity, no secret | Token | Automatic |
| Operator | Entra ID, phishing-resistant MFA | Session | Conditional access |
| Vendor | Federated identity, named owner | Time-bound | Reviewed |

No static secret is stored in a file, a pipeline variable or a container image.
That is a deployment requirement, not a preference: a secret in an image is a
secret in a registry.

### 3.4 Threat model

| Threat | Control | Residual risk |
| --- | --- | --- |
| Credential theft | Short-lived certificates, mTLS, per-session binding | Hours, not years |
| Order injection | Entitlement, signature, session sequence | Accepted as client risk |
| Spoofing and layering | Surveillance over the record | Detection, not prevention |
| DDoS | Front Door and WAF absorption, gateway shedding | Degraded, not down |
| Insider operator | Dual control, audit, immutable operator journal | Detected after the fact |
| Supply chain | Signed images, digest pinning, SBOM, admission control | A bad image is refused |
| Data exfiltration | Private endpoints, no egress from the core, immutable archive | Audited |
| Ransomware on the record | Immutability policy, versioning, second region | Restore, not pay |

---

## 4. Pillar 3 — Cost optimisation

### 4.1 The shape of the bill

| Item | Monthly | Share | Note |
| --- | --- | --- | --- |
| Engine hosts (64 Dedicated Hosts) | $249,600 | 63% | The price of determinism |
| Web PubSub (2M sessions) | $72,000 | 18% | The price of holding sockets |
| Front Door + WAF | $11,300 | 3% | Metered requests |
| Market data distributors | $20,400 | 5% | 17 × 2.5 Gbps |
| Event Hubs (journal shipping) | $13,200 | 3% | 11 PTU |
| Azure SQL (2 regions) | $9,600 | 2% | Off the hot path |
| ADLS Gen2 archive | $9,700 | 2% | Cheapest important item |
| Everything else | $12,200 | 3% | Redis, ADX, monitoring, AKS nodes |
| **Total** | **~$398,000** | 100% | Before commitments |

### 4.2 Levers, and what they cost in design

| Lever | Saving | Design cost | Verdict |
| --- | --- | --- | --- |
| Reserved instances on Dedicated Hosts (3-year) | 30–40% of engine hosts | A commitment to the SKU | Use for the base fleet |
| Spot for distributors and gateways | 20–40% of the stateless tier | Interruptions, which are fine | Use, with graceful drain |
| Autoscale gateways by sessions | 15% of the gateway tier | A cold start on a burst | Use, with a warm minimum |
| Conflate harder for retail | 20% of PubSub | Fresher data for professionals only | Use, it is a product decision |
| Cool tier the archive after 30 days | 25% of storage | A retrieval delay | Use, the record is read rarely |
| One replica per quiet shard | 25% of engine hosts | RPO 0 becomes a rebuild | Do not use |
| Shared tenancy for the engine | 40% of engine hosts | The tail, which is the product | Do not use |
| Public cloud for the match at a colo venue | 50% of engine hosts | 50–200 µs of network | Do not use |

The first four are real savings. The last four are not savings; they are a
different design with a worse product and a smaller bill.

### 4.3 Unit economics

| Unit | Cost | Derivation |
| --- | --- | --- |
| Order | ~$0.000009 | $398k / 45B orders a month |
| Command | ~$0.000006 | Orders × 1.6 |
| Market data message | ~$0.0000006 | 24M/s × 2.6M s/month |
| Engine host | $3,900/month | The unit that matters |
| Session | ~$0.036/month | PubSub plus gateway share |

The per-order cost is a fraction of a cent because the engine is efficient. The
per-engine-host cost is large because it is dedicated. A design that reduces the
first and increases the second is not cheaper; it is a different trade, and it is
usually the wrong one for a venue.

---

## 5. Pillar 4 — Operational excellence

### 5.1 What an operator can do, and how

| Action | Path | Authorisation | Audit |
| --- | --- | --- | --- |
| Read live state | Dashboard, read-only | Role | Access log |
| Change a throttle | Operations console | Dual control for venue-wide | Operator journal |
| Change a firm limit | Risk console | Firm plus venue approval | Operator journal |
| Halt a symbol | Operations console | Dual control | Operator journal |
| Kill switch | Operations console | Dual control, or automatic | Operator journal |
| Roll back a release | Release console | Change approval | Deployment record |
| Fail over a region | Runbook, Front Door + DNS | Incident commander | Incident record |
| Read the archive | Query console, read-only | Compliance role | Access log per query |

Everything is a command with an identity, a reason and a record. There is no
shell, no direct database write and no manual file edit.

### 5.2 Runbooks

| Runbook | Trigger | First action | Success criterion |
| --- | --- | --- | --- |
| Engine host failure | Heartbeat missed | Watch the promotion; do not intervene | Digest equal, latency normal |
| Zone loss | Zone health red | Confirm two zones carry peak | Reject rate < 0.1% |
| Region loss | Front Door probe red | Confirm routing to region B | Sessions reconnect, RPO stated |
| Journal lag | Ship lag > 5 s | Throttle the noisiest sessions | Lag < 1 s |
| Digest mismatch | Any mismatch | Stop the release, page | Digest equal or rollback |
| Reconnect storm | Session count drop and rise | Enable stricter conflation | Reconnects spread over 30 s |
| Certificate expiry | 30 days before expiry | Rotate with overlap | Old and new both accepted |
| Bad reference data | Bad version detected | Roll back by version | Engine digest matches |
| Clock drift | Offset > 100 µs | Check the source, alert | Offset < 100 µs |
| Fat finger | Band or size reject | Confirm the reject worked | Book unchanged |

### 5.3 Observability, as deployed

| Layer | Signal | Store | Retention |
| --- | --- | --- | --- |
| Infrastructure | Node, pod, disk, network | Azure Monitor | 30 days |
| Engine | Per-symbol latency, ring depth, digest | Managed Prometheus | 13 months |
| Business | Volume, rejects, halts, spread | ADX | 7 years |
| Record | Journal, trades, operator actions | ADLS Gen2, SQL | 7 years |
| Security | Sign-ins, WAF, key use | Sentinel | 1 year |

The alert that pages is a digest mismatch, a ring above 50%, a per-symbol p99
above budget, or a region probe failure. Everything else is a ticket.

### 5.4 The on-call rotation

| Tier | Who | Response | Escalation |
| --- | --- | --- | --- |
| First | Platform on-call | 5 minutes | To the trading on-call |
| Second | Trading on-call | 5 minutes | To the incident commander |
| Third | Engine owner | 15 minutes | To the CTO |
| Communications | Incident commander | Immediate | To clients and the regulator |

The engine owner is on the rotation because the engine is the component that
cannot be debugged by a platform generalist. That is a staffing cost of the
design, and it is not optional.

---

## 6. Pillar 5 — Performance efficiency

### 6.1 The budget, per hop

| Hop | p99 budget | Deployment choice that makes it possible |
| --- | --- | --- |
| NIC to user space | 4 µs | Accelerated networking, kernel bypass in the colo |
| Gateway | 18 µs | Zone-redundant AKS, no cross-zone hop on the hot path |
| Risk | 9 µs | In-process, limits cached |
| Sequencer | 6 µs | Dedicated Host, local NVMe, no shared disk |
| Engine | 12 µs | Pinned core, preallocated slots, no GC |
| Publish | 2.5 µs | A ring push, no serialisation on the engine thread |
| **Internal total** | **90 µs** | Before the internet |

### 6.2 What the deployment must not do

| Forbidden | Why |
| --- | --- |
| Cross-zone call on the hot path | A zone is ~1 ms away, and it is a different failure domain |
| Shared storage for the journal | A network round trip per append |
| A database lookup in the match | Milliseconds |
| Autoscaling the engine hosts | A stateful host cannot be created in a second |
| A service mesh sidecar on the engine | Every packet gets a proxy |
| A log line per order | A lock and a syscall |
| A retry with exponential backoff on the hot path | The client should get a rejection it can act on |

### 6.3 Verification

| Check | Method | Frequency |
| --- | --- | --- |
| Internal latency | Histogram per hop, per symbol | Continuous |
| Tail latency | p99.9 per hop, coordinated-omission-free | Continuous |
| Ring depth | Gauge and alert | Continuous |
| Engine replay speed | Nightly replay of yesterday | Daily |
| Market data egress | Gbps per distributor | Continuous |
| Capacity headroom | Commands/s against shard capacity | Weekly |

---

## 7. Critical flows

### 7.1 Order entry

```mermaid
sequenceDiagram
    participant C as Client
    participant FD as Front Door + WAF
    participant GW as Gateway (AKS)
    participant R as Pre-trade risk
    participant SQ as Sequencer (Dedicated Host)
    participant E as Engine (Dedicated Host)
    participant SB as Standby (another zone)
    participant TC as Trade capture (Azure SQL)
    participant MD as Market data

    C->>FD: order (TLS)
    FD->>GW: route to the symbol's home region
    GW->>GW: session, entitlement, dedup
    GW->>R: check size, notional, band, throttle
    R-->>GW: pass
    GW->>SQ: command
    SQ->>SQ: assign seq, append journal
    SQ->>E: seq
    SQ->>SB: seq (same order)
    E->>E: match
    E-->>GW: fill, ack
    GW-->>C: execution report
    E->>TC: trade (async, idempotent)
    E->>MD: delta (async)
    MD-->>C: market data
```

### 7.2 Market data fan-out

```mermaid
sequenceDiagram
    participant E as Engine
    participant D as Distributor (AKS)
    participant P as Web PubSub
    participant S as Session
    participant A as Archive

    E->>D: delta(symbol, seq, price, qty, orders)
    E->>A: journal append (already durable)
    D->>D: keep the latest, conflate per subscriber
    D->>P: conflated delta at 250 ms
    P-->>S: WebSocket frame
    S->>S: apply if seq == last + 1
    S->>D: request gap fill if seq > last + 1
    D-->>S: retransmit or snapshot
```

### 7.3 Engine failover

```mermaid
sequenceDiagram
    participant S as Supervisor
    participant A as Primary engine
    participant B as Standby engine
    participant GW as Gateways
    participant C as Client

    A--xB: heartbeat stops
    S->>B: promote (fence the old primary)
    B->>B: continue from the next sequence
    GW->>B: reconnect
    C->>B: resume from my last sequence
    B-->>C: gap fill for the missed range
    S->>A: rebuild from the journal
    A->>B: apply the same commands
    A->>S: digest equal
```

### 7.4 Release

```mermaid
sequenceDiagram
    participant CI as GitHub Actions
    participant R as Replay gate
    participant O as Operator
    participant GW as Gateway
    participant E as Engine (old)
    participant N as Engine (new)

    CI->>R: new image, replay yesterday's journal
    R-->>CI: digest equal
    CI->>O: ready for a symbol batch
    O->>GW: halt the symbol, drain
    GW->>E: no new orders
    E-->>O: book empty, snapshot taken
    O->>N: start on the snapshot, replay the tail
    N-->>O: digest equal at the same sequence
    O->>GW: rejoin the symbol
    N->>N: serve
    O->>O: watch latency and digest for one session
```

---

## 8. Failure mode analysis

| # | Failure | Detection | Response | Blast radius | RTO | RPO |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Gateway pod crash | Probe | Pod replaced, sessions rebalanced | One pod | Seconds | 0 |
| 2 | Gateway zone loss | Zone health | Two zones carry the sessions | One zone | < 1 s | 0 |
| 3 | Redis failover | Connection error | Cache miss, re-read from the replica | Session tier | Seconds | 0 |
| 4 | Risk limits unreadable | Version mismatch | Fail closed, reject new orders | One firm or symbol | Until fixed | 0 |
| 5 | Sequencer crash | Heartbeat | Promote the standby, replay | One shard | < 1 s | 0 |
| 6 | Engine crash | Heartbeat | Promote the standby | One shard | 60 ms | 0 |
| 7 | Engine host loss | Host health | Standby in another zone | One shard | 300 ms | 0 |
| 8 | Journal write failure | Latency, CRC | Fail over to the journal replica | One shard | < 1 s | 0 |
| 9 | Journal link lag | Ship lag alarm | Throttle, shed, accept a larger RPO | Region's RPO | Minutes | Grows |
| 10 | Trade capture lag | Queue depth | Back-pressure at the publisher | Post-trade | Minutes | 0 |
| 11 | SQL failover | Connection failure | Idempotent retry on trade id | Post-trade | Minutes | 0 |
| 12 | Reference data bug | Start-up digest | Roll back by version | Symbols using it | Minutes | 0 |
| 13 | Clock drift | Offset monitor | Alert, stop at 1 ms | Venue-wide | Until sync | 0 |
| 14 | Market data gap | Sequence hole | Retransmit or snapshot | Subscribers | Seconds | 0 |
| 15 | Reconnect storm | Session count | Jitter, stricter conflation | Data tier | 30 s | 0 |
| 16 | Colo circuit loss | BFD | Diverse circuit | One circuit | < 1 s | 0 |
| 17 | Front Door PoP loss | Probe | Anycast reroutes | One PoP | Seconds | 0 |
| 18 | Region loss | Probe | Route to region B, promote | Half the symbols | 5–15 min | ≤5 s |
| 19 | Bad release | Replay digest | Roll back symbol by symbol | Released symbols | 2–5 min | 0 |
| 20 | Certificate expiry | 30-day warning | Rotate with overlap, break-glass if missed | Affected sessions | 30 min | 0 |
| 21 | Fat finger | Band, size | Reject before the sequencer | One order | 0 | 0 |
| 22 | Runaway client | Throttle counters | Throttle the session, then the firm | One firm | Seconds | 0 |
| 23 | DDoS | WAF, edge metrics | Absorb at the edge, shed at the gateway | Public edge | Minutes | 0 |
| 24 | Split brain risk | Fencing token | Refuse the old primary | One symbol | 0 | 0 |
| 25 | Archive unreadable | Restore test | Restore from the second region | Compliance | Hours | 0 |

### 8.1 FMA summary

| Blast radius | Count | Note |
| --- | --- | --- |
| One order | 2 | Rejected before the market |
| One session or firm | 4 | Throttled or rejected |
| One shard or zone | 6 | Promoted or rebalanced |
| One region | 1 | Routed and promoted |
| Venue-wide | 2 | Clock and a bad routing rule |
| Post-trade only | 3 | Lag, never a lost trade |
| Compliance only | 1 | Restore, not incident |

The design has exactly **two venue-wide failure modes** and both are prevented by
process, not by infrastructure: a clock source and a routing rule change. Every
other failure is scoped to a shard, a firm, a zone or a region.

---

## 9. Self-preservation

A venue under stress must protect the market before it protects the individual
client. The mechanisms, in the order they act:

| Mechanism | Trigger | Action | Bounds |
| --- | --- | --- | --- |
| Session throttle | Commands/s above the session limit | Reject with `THROTTLE` | One session |
| Firm throttle | Commands/s above the firm limit | Reject with `THROTTLE` | One firm |
| Gateway shedding | Ring above 50% for 1 s | Reject with `RING_FULL` | New orders only |
| Risk fail-closed | Limits unreadable | Reject all new orders | Firm or symbol |
| Conflation increase | Data tier saturated | Fewer updates for retail | Freshness |
| Subscriber shedding | Publisher behind | Drop analytics first | Off-path consumers |
| Symbol halt | Book cannot be kept consistent | Stop continuous, auction to reopen | One symbol |
| Venue kill switch | A control failure is suspected | Reject new orders, accept cancels | Venue |

### 9.1 The rules that make self-preservation work

- **A rejection is a first-class answer.** It is better than a late fill, and it
  is better than a market that is up but wrong.
- **Cancels are never throttled to zero.** A client must always be able to get
  out. That is a product rule and a regulatory expectation.
- **The engine never sheds.** Shedding happens at the gateway, before the
  sequencer, so the engine's sequence has no gaps and its journal is complete.
- **The record is never traded for availability.** If the journal cannot be
  written, the venue rejects; it does not continue without a record.

### 9.2 Poison messages and retry storms

| Failure | Control |
| --- | --- |
| A command that crashes the engine | Validation before sequencing; a replay isolates it |
| A command that loops | A step limit in the matcher, with an alarm |
| A client retrying a rejected order | Exponential backoff with jitter, and a dedup key |
| A reconnect storm | Jitter, snapshot cache, admission control |
| A market data retransmit storm | Rate-limited retransmit, snapshot preferred |
| A log flood | Sampling and rate limits, never blocking |

---

## 10. Redundancy and disaster recovery

### 10.1 The topology

| Level | Copies | Synchronous? | RPO | RTO |
| --- | --- | --- | --- | --- |
| Process | 2 (primary, standby) | Yes, in-memory | 0 | 60 ms |
| Zone | 3 (engine in zone A, standby in B, SQL in C) | Yes | 0 | < 1 s |
| Region | 2 (active pair) | No, async journal | ≤5 s | 5–15 min |
| Archive | 2 regions, RA-GZRS | Async | 0 for the record | Hours |
| Backup | Immutable, versioned | Async | Point in time | Hours |

### 10.2 Runbooks

**Engine host failure**

1. Confirm the heartbeat has stopped (3 intervals).
2. Confirm the promotion happened (digest equal, sequence continued).
3. Confirm clients reconnected and the reject rate is normal.
4. Do not restart the failed host in place; rebuild it from the journal.
5. Record the incident with the sequence numbers and the promotion time.

**Availability zone loss**

1. Confirm the zone is the failure, not one host (several heartbeats at once).
2. Confirm every shard promoted a standby in a surviving zone.
3. Confirm the market data distributors rebalanced.
4. Confirm two zones still carry peak; if not, shed early.
5. Jitter the reconnects; do not allow a storm to finish the job.

**Region loss**

1. Confirm Front Door and Traffic Manager agree on the failure.
2. Route new sessions to region B; confirm the promotion of A's symbols.
3. Publish the last certain sequence per symbol.
4. Tell clients the range is lost and that a re-submit is a new order.
5. Reconcile trade capture at the boundary before settlement.
6. Record the RPO and the sequence numbers as part of the incident.

**Failback**

1. Region A returns isolated: no traffic, journal replay only.
2. Its digest matches region B at the last sequence.
3. Wait for a maintenance window; halt and move symbols in batches.
4. Confirm each batch with a digest and a latency check.
5. Keep region B as the standby for the moved symbols.

### 10.3 Drills and evidence

| Drill | Frequency | Evidence |
| --- | --- | --- |
| Engine process kill | Weekly, one symbol | Promotion time, digest equality |
| Zone kill | Monthly, full environment | RTO, two-zone capacity |
| Region kill | Quarterly, with clients | RTO, RPO, client re-submits |
| Journal lag injection | Monthly | Alarm fires, shed works |
| Clock jump | Monthly | Risk and sequencing react |
| Restore from archive | Twice a year | The record is complete |
| Certificate expiry rehearsal | Yearly | Break-glass works |

A drill without a recorded number is a rehearsal, not a test. Each drill writes
its RTO and RPO into the scorecard, and a missed target is a finding, not a
rounding error.

---

## 11. Zero Trust segmentation

### 11.1 The network

| Segment | CIDR | Ingress | Egress |
| --- | --- | --- | --- |
| Public edge | Front Door managed | Internet | Gateway only |
| Session tier | 10.10.0.0/22 | Front Door, ExpressRoute | Risk, sequencer, Redis |
| Trading core | 10.20.0.0/23 | Session tier (allow-list) | Event Hubs, archive, monitor |
| Post-trade | 10.30.0.0/22 | Trading core, batch | SQL, archive, ADX |
| Operations | 10.40.0.0/24 | Bastion only | Controls, read-only telemetry |
| Management | 10.50.0.0/24 | Automation only | Everything, via policy |

### 11.2 The controls

| Control | Where |
| --- | --- |
| Private endpoints for every PaaS service | Everywhere |
| No public IP on the engine hosts | Trading core |
| NSG allow-list by service tag | Every subnet |
| Azure Firewall for egress | Session and post-trade |
| Bastion for operator access | Operations |
| Just-in-time access, dual control | Controls |
| Policy as code, deny by default | Subscription |
| Signed images and admission control | AKS |

---

## 12. The two release trains

| Train | What it changes | Cadence | Blast radius | Rollback |
| --- | --- | --- | --- | --- |
| **Engine** | Matching rules, book structures, order types | Weekly, per symbol | One symbol batch | Digest-verified replay |
| **Platform** | Gateways, data, capture, analytics, infrastructure | Daily | Stateless tiers | Image digest |

### 12.1 Engine release gates

| Gate | Check | Blocking |
| --- | --- | --- |
| Unit and invariant tests | All pass | Yes |
| Model-based tests | No divergence | Yes |
| Golden master | Digest unchanged | Yes, unless the rule changed |
| Replay of yesterday | Digest equal | Yes |
| Shadow run on live commands | Digest equal | Yes |
| Canary symbol | Latency and digest | Yes |
| Batch of ten | Latency and digest | Yes |
| Full rollout | Latency and digest | Watch |

### 12.2 Platform release gates

| Gate | Check |
| --- | --- |
| Build and scan | Signed image, no critical vulnerability |
| Integration tests | Gateway, risk, data |
| Canary zone | Error rate and latency |
| Rollout | Zone by zone, with a drain |
| Post-deploy | Error budget burn rate |

The two trains are separate because they fail differently. A platform release
that breaks a gateway is a reconnect storm; an engine release that breaks a
matching rule is a lost market. The gates, the cadence and the rollback are
different because the risk is different.

---

## 13. Per-component deployment specification

| Component | Hosting | SKU / tier | Instances | Zones | Scaling unit | Release |
| --- | --- | --- | --- | --- | --- | --- |
| Front Door + WAF | Managed | Premium | 1 profile, all regions | Anycast | Requests | Config |
| Gateway | AKS | System + user pools | 50 pods on 6 nodes | 3 | Pods (sessions) | Platform, daily |
| Session and entitlement | Managed Redis | Enterprise E10, geo-replicated | 2 | 3 | Throughput | Platform |
| Pre-trade risk | In-process | n/a | In the gateway | 3 | Same as the gateway | Engine and config |
| Sequencer | Dedicated Host | Fsv2, single tenant | 32 + 32 standby | 3 | One per shard | Engine, weekly |
| Matching engine | Dedicated Host | Fsv2/HBv4, pinned cores | 32 + 32 standby | 3 | One per shard | Engine, weekly |
| Auction controller | In-process | n/a | In the sequencer | 3 | One per symbol | Engine |
| Market data distributor | AKS | Compute-optimised | 17 + 9 for zone loss | 3 | Gbps | Platform, daily |
| Web PubSub | Managed | Premium units | Multiple | 3 | Connections | Config |
| Event Hubs | Managed | Premium PTU | 11 | 3 | Ingress | Config |
| Trade capture | Azure SQL | Business Critical | 2 regions | 3 | vCores | Platform |
| Archive | ADLS Gen2 | RA-GZRS, immutable | 1 account, 2 regions | 3 | Storage | Config |
| Surveillance | ADX | 2 clusters, 4 nodes each | 2 | 3 | Nodes | Platform |
| Observability | Azure Monitor, Prometheus | Workspace per region | 2 | 3 | Metrics | Platform |
| Identity | Entra ID, Managed HSM | FIPS 140-2 level 3 | 2 regions | 3 | Requests | Process |
| Release pipeline | GitHub Actions, ACR | OIDC, digest-pinned | 1 | n/a | Runs | Process |

---

## 14. The Bicep module tree

```text
infra/
├── main.bicep                          # subscription scope, both regions
├── parameters/
│   ├── dev.bicepparam
│   ├── staging.bicepparam
│   └── prod.bicepparam
├── modules/
│   ├── network/
│   │   ├── hub.bicep                   # firewall, Bastion, private DNS
│   │   ├── region.bicep                # VNet, subnets, NSGs, allow-lists
│   │   └── peering.bicep
│   ├── entry/
│   │   ├── frontdoor.bicep             # profile, endpoints, WAF policy
│   │   ├── dns.bicep                   # zones, records, Traffic Manager
│   │   └── expressroute.bicep          # Direct circuits, peerings
│   ├── gateway/
│   │   ├── aks.bicep                   # cluster, node pools, zones
│   │   ├── workload.bicep              # deployments, HPA, PDB, probes
│   │   └── redis.bicep                 # Managed Redis, geo-replication
│   ├── trading-core/
│   │   ├── dedicatedHost.bicep          # host group, hosts, proximity group
│   │   ├── engineVm.bicep              # engine VMs, disks, extensions
│   │   └── journal.bicep               # local disks, Event Hubs namespace
│   ├── data/
│   │   ├── eventhubs.bicep             # namespace, hub, PTU, capture
│   │   ├── webpubsub.bicep             # units, hubs, event handlers
│   │   ├── storage.bicep               # ADLS Gen2, immutability, RA-GZRS
│   │   ├── sql.bicep                   # server, database, failover group
│   │   └── adx.bicep                   # cluster, database, tables
│   ├── security/
│   │   ├── keyvault.bicep              # Key Vault, Managed HSM
│   │   ├── identities.bicep            # managed identities, federated creds
│   │   └── policy.bicep                # deny-by-default assignments
│   └── observability/
│       ├── monitor.bicep               # workspace, diagnostics
│       ├── prometheus.bicep             # managed Prometheus, Grafana
│       └── alerts.bicep                # the three alarms and their actions
└── scripts/
    ├── replay-gate.sh                  # digest gate before an engine release
    ├── failover-drill.sh               # zone and region drills
    └── restore-record.sh               # archive restore, timed
```

| Module | Depends on | Outputs used by |
| --- | --- | --- |
| `network/region` | `network/hub` | Everything |
| `entry/frontdoor` | `gateway/workload` health endpoint | Operators |
| `gateway/aks` | `network/region`, `security/identities` | `gateway/workload` |
| `trading-core/dedicatedHost` | `network/region` | `engineVm` |
| `trading-core/journal` | `data/eventhubs`, `trading-core/dedicatedHost` | The engine |
| `data/sql` | `network/region`, `security/keyvault` | `entry` (read-only) |
| `observability/alerts` | Every module's resource ids | On-call |

The module tree is a deployment artefact, not a diagram: the same order is the
dependency order, and a module that needs another's output cannot be deployed
before it.

---

## 15. Quotas, limits and the checklist

### 15.1 Quotas that bind this design

| Resource | Quota | Design value | Headroom |
| --- | --- | --- | --- |
| Dedicated Hosts per region | Check the subscription | 32 + 32 standby | Verify before the build |
| AKS pods per node | 110 (default) | ~10 per node | Fine |
| Front Door origin groups | 100 | 2 regions × 2 paths | Fine |
| Event Hubs PTU per namespace | Check the tier | 11 | Verify |
| Web PubSub units per instance | Check the tier | Multiple | Verify |
| SQL failover groups | 1 per server | 1 | Fine |
| Private endpoints per VNet | Check the limit | ~15 | Verify |
| ExpressRoute circuits per subscription | 10 | 2 per region | Fine |
| ADX clusters per subscription | Check the limit | 2 | Fine |

### 15.2 The checklist, before the first order

- [ ] Two regions, three zones, and the paired region chosen for the jurisdiction
- [ ] Dedicated Host quota approved in both regions, for both replicas
- [ ] ExpressRoute Direct circuits in two locations, with diverse paths
- [ ] Front Door Premium with WAF in prevention mode, rules staged first
- [ ] Private endpoints for every PaaS service, no public access
- [ ] Engine hosts with no public IP, no internet egress, allow-list only
- [ ] Journal on local NVMe, replicated to Event Hubs, captured to ADLS
- [ ] Archive with an immutability policy and a second-region copy
- [ ] Digest gate in the release pipeline, blocking
- [ ] Promotion drill executed in production, weekly
- [ ] Zone drill executed in the full environment, monthly
- [ ] Region drill executed with clients, quarterly
- [ ] Restore from the archive, timed, twice a year
- [ ] Kill switch reachable during a gateway outage (out of band)
- [ ] Certificates short-lived, rotated automatically, expiry alerted
- [ ] The three alarms wired: digest, ring depth, per-symbol p99
- [ ] On-call rotation with an engine owner, 5-minute response
- [ ] Runbooks written, owned and read by the on-call before the open

---

## 16. Scorecard

| Pillar | Area | Score | Evidence | Gap |
| --- | --- | --- | --- | --- |
| Reliability | In-region redundancy | 5/5 | Hot-hot, zone-redundant, RPO 0 | — |
| Reliability | Cross-region | 4/5 | Warm region, RPO ≤5 s, RTO 15 min | Client re-submit cost |
| Reliability | Failure injection | 4/5 | Weekly, monthly, quarterly drills | The region drill is expensive |
| Security | Identity | 5/5 | mTLS, short-lived certs, no static secrets | — |
| Security | Segmentation | 4/5 | Private endpoints, no egress from the core | Operator path depends on Bastion |
| Security | Supply chain | 4/5 | Signed images, digests, SBOM | A dependency review is manual |
| Cost | Unit economics | 4/5 | $0.000009 per order | Engine hosts dominate |
| Cost | Reserved capacity | 3/5 | Planned for the base fleet | Not yet committed |
| Operational excellence | Runbooks | 4/5 | Written and drilled | Failback needs a second rehearsal |
| Operational excellence | Observability | 5/5 | The three alarms plus per-symbol SLIs | — |
| Performance | Internal latency | 4/5 | 90 µs p99 budget | Depends on the colo path |
| Performance | Tail | 4/5 | GC-free, pinned, no allocation | PTP accuracy is the risk |
| Sustainability | Efficiency per order | 4/5 | The engine is efficient | Dedicated hosts are not shared |

### 16.1 What the scorecard is for

The score is not a grade for the design; it is a list of the four gaps that a
review should challenge:

1. **Cross-region RPO** — the client re-submit is a product decision, and a
   venue that does not document it will discover it during an incident.
2. **The region drill** — it is expensive because it needs clients, and a drill
   that is never run is a plan that has never been tested.
3. **Reserved capacity** — the base fleet should be committed; the number in
   §4 is list price, not the bill.
4. **PTP accuracy** — the clock is the one dependency the venue does not
   control, and it is the cause of a venue-wide failure mode.

---

## 17. Assumptions and open questions

### 17.1 Assumptions

- The venue is a **public lit venue**, not a dark pool and not a crypto venue.
- The **matching core is colocated** where the members are; Azure carries the
  edge, the data, the record and the disaster recovery (§23 of the system design).
- **500M daily users** is a retail-broker scale; **2M live sessions at peak**
  is the concurrency assumption that sizes the data tier.
- **8,000 symbols** and **32 shards**; a venue with 80,000 symbols needs a
  different symbol-to-shard map, not a different engine.
- Prices and SKUs are **indicative**, captured around the writing date.
- The **jurisdiction determines** retention, residency and clock rules; the
  design is written to be adapted, not adopted.

### 17.2 Open questions a review should answer

| Question | Why it changes the design |
| --- | --- |
| Does the venue have colocated members? | It decides whether the core is in Azure or not |
| What is the regulatory retention and residency rule? | It decides the region topology |
| Is a closing auction required? | It adds the auction capacity line |
| Is pro-rata required for any instrument? | It is a flag, but the fairness rule changes |
| What is the RPO the business accepts for a region? | It decides the shipping interval |
| Is the record allowed to be in the cloud? | It decides the archive's home |
| How many symbols will there be in three years? | It decides the shard count, not the engine |
| What is the client's own latency budget? | It decides whether colo is required |
