# Food delivery on Azure — deployment design

The same system as `system-design.md`, deployed so a request can arrive in
any region, an order survives its region dying, and one global dashboard
shows the whole planet's dinner rush. Reviewed against the five
Well-Architected pillars; prices/SKUs indicative (early 2026) — verify before budgeting.

## 1. Topology: geo-pods, paired regions

```
                    ┌── Azure Front Door (global, WAF) ──┐
                    │   geo-routing → nearest healthy pod │
        ┌───────────┴───────────┐            ┌────────────┴──────────┐
        │ Pod: EU West (primary)│  paired    │ Pod: EU North (pair)  │
        │  AKS: gateway/order/… │◄──────────►│  AKS: hot standby     │
        │  Postgres/Cosmos zone │  repl.     │  data replica         │
        │  Redis cluster        │            │  Redis (cold)         │
        │  Event Hubs           │            │  Event Hubs           │
        └──────────┬────────────┘            └───────────────────────┘
                   │ 1 s aggregates only
        ┌──────────▼─────────────────────────────────────┐
        │ Global telemetry (separate subscription)        │
        │ Event Hubs → Stream Analytics → Cosmos counters │
        │ → ops dashboard (Web PubSub live)               │
        └─────────────────────────────────────────────────┘
```

- **Pod = region · AZs.** Every service runs in every primary region; pairs
  (e.g. West Europe ↔ North Europe, East US ↔ Central US, Southeast Asia ↔
  East Asia) replicate data with a declared RPO.
- **Front Door** terminates TLS at the edge, applies WAF policy, and routes
  each user to their nearest healthy pod by latency + health probes.
- **Residency first:** order PII stays in its home region pair. Only
  *aggregates* (§9) leave the region — that constraint drives the whole
  telemetry design.

## 2. Component → Azure service mapping

| Capability | Azure service | Why / trade-off |
| --- | --- | --- |
| Global routing + WAF | **Front Door Premium + WAF** | latency-based routing, edge bot rules; origin shift in <60 s |
| API contract / keys / quotas | **API Management** | per-consumer rate limits, developer portal for restaurants |
| Compute (Java services) | **AKS** (primary) / Container Apps (small pods) | AKS for the dispatch/geo hot tiers; Container Apps where scale-to-zero helps |
| Order ledger + outbox | **Azure PostgreSQL Flexible Server** (zone-redundant HA) per pod, or **Cosmos DB** if you want multi-region writes | ACID transaction for order+outbox is the requirement; Cosmos multi-master is possible but the CAS discipline in `internals.md §3` is cheaper on Postgres |
| Menus, fixes, leases, queues | **Azure Cache for Redis (clustered)** per pod | `GEOADD`/sorted sets, TTLs, pub/sub for tracking fan-out |
| Order/location events | **Event Hubs** (partitions per city cell) | replayable, consumer groups per downstream |
| Durable commands (accept lease, payment) | **Service Bus** queues | scheduled delivery, DLQ, PeekLock semantics fit |
| Tracking fan-out | **Web PubSub** or self-hosted WS on AKS behind Front Door | Web PubSub if you want managed subjects/groups; AKS if you need cell-topic control |
| Push notifications | **Azure Notification Hubs** → FCM/APNs | per-order targeting, device churn handled |
| Maps/routing | **Azure Maps** (routes matrix) + self-hosted graph for hot cells | managed for tail; own graph where qps justify |
| Search | **Azure AI Search** | geo-filtered restaurant/dish search |
| Lake (location stream, archives) | **ADLS Gen2** via Event Hubs capture | cheap immutable history, ML features |
| Secrets / identity | **Key Vault + Managed Identity**, **Entra ID** | no connection strings in env; workload identity on AKS |
| Media (menu photos) | **Blob Storage + Front Door caching** | CDN-fronted, imaged on the edge |

## 3. Reliability

- **Order path budget:** Front Door health → pod AZ failover → paired-region
  promotion. RPO 0 inside a region (Postgres synchronous HA), RPO ≤ 5 s
  cross-region (async replication lag is monitored as a dashboard signal).
- **Idempotent everything:** placement keys (§7 of design), payment webhook
  dedup, outbox relay — retries are safe by construction, so consumers may
  use at-least-once everywhere.
- **Load shedding order** (automated by pod autoscaler signals): browse
  personalization → tracking update frequency 2 s→15 s → non-order pushes.
  Placement is shed last, into a 202 + queue with a status page.
- **Chaos drills:** kill an AZ quarterly; kill a pod (region) twice a year;
  the runbook is §8.

## 4. Security (Zero Trust)

- Public surface = Front Door + WAF only; pods accept traffic only from the
  gateway identity (private endpoints / NSG rules), mTLS between services.
- Per-actor JWT scopes: customer / restaurant / courier tokens cannot cross
  roles; courier tokens carry order-scoped claims for address visibility.
- PCI: payment service in its own subnet/subscription slice; PAN never
  touches our DBs (provider tokenization).
- Addresses: column-level encryption for the delivery address PII fields;
  support tooling shows masked addresses by default.

## 5. Performance budget per hop (placement path)

| Hop | Budget |
| --- | --- |
| Front Door + WAF → pod | ≤ 30 ms |
| APIM (auth, quota) | ≤ 15 ms |
| Gateway → order svc | ≤ 10 ms |
| Postgres txn (order + outbox) | ≤ 120 ms p95 |
| Relay → restaurant push visible | ≤ 2 s |
| **Total sync accept** | **≤ 800 ms p95** (design §2.2) |

## 6. Cost shape (indicative)

The bill is dominated by: AKS node pools (autoscaling is the cost control),
Postgres HA per pod, Redis clusters per city pod, Front Door requests, and
Event Hubs throughput units. Unit economics to watch: **infra cost per
delivered order** — if it rises while orders flatline, the usual culprits
are uncached menu reads and tracking fan-out without throttling. Verify all
SKUs in the pricing calculator; numbers here are intentionally not quoted as
dollars because they move.

## 7. IaC module tree (Bicep, per pod)

```
infra/
  network/        vnet, subnets, private endpoints, NSGs
  edge/           frontdoor profile, waf policy, custom domains
  data/           postgres zones, redis clusters, eventhub namespaces
  compute/        aks clusters, node pools, container apps env
  messaging/      servicebus queues, notification hub
  observability/  log analytics, app insights, dashboards
  global-telemetry/  (once, central subscription) §9
```

## 8. Runbooks (top entries)

| Incident | RTO target | First moves |
| --- | --- | --- |
| Pod/region loss | ≤ 15 min traffic shifted | Front Door origin health → promote pair → fence old writers (ledger lease) → watch replication lag → replay |
| Redis cell loss | ≤ 5 min | rebuild grid from courier re-registrations + last Event Hubs fixes; menus fall back to Postgres read replica |
| Payment provider outage | degrade: authorize-later mode | holds only; capture when provider returns; never block *placement* |
| Dinner-rush saturation | shedding per §3 | throttle tracking/browsing; scale dispatch shards; open status page |
| Poison order event | isolate | DLQ + replay tool with rate limit; ledger unchanged |

## 9. The one global dashboard (telemetry design)

Requirement: *collect from all data centres, aggregate into one dashboard,
live.* Production shape:

1. **Per-pod emitters** (sidecars/Fluent Bit + in-app metrics) export 1 s
   aggregates — counters and histograms, **never raw order rows**:
   sessions, placements/s, orders by state, couriers online/delivering,
   ETA-error buckets, payment outcomes, replication lag, shed counts.
2. **Transport:** each pod's Event Hubs namespace → the central telemetry
   Event Hubs (cross-region ingress). Aggregates are additive, so the merge
   is exact: global = Σ regions, no sampling error.
3. **Stream aggregation:** Azure Stream Analytics (or Functions on a 1 s
   tumbling window) rolls region → global, writes materialized counters to
   Cosmos DB (TTL'd raw seconds, kept minute/hour rollups).
4. **Serving:** the ops dashboard reads Cosmos counters for history and
   subscribes via Web PubSub for the live tick; per-region drill-down reads
   the same counters filtered by `region`.
5. **Alerts:** burn-rate alerts on the same aggregates (placement success,
   replication lag, ETA error) — dashboard and pager share one source of truth.

The lab's **Live dashboard** chapter simulates exactly this shape in the
browser: regional emitters tick, aggregates roll up, and injecting a dinner
rush / rain / region outage moves the global numbers the way the pipeline above would.

## 10. Scorecard

| Pillar | Verdict | Note |
| --- | --- | --- |
| Reliability | Strong | RPO 0 in-region; tested region promotion; shedding order protects placement |
| Security | Strong | single public edge, scoped tokens, PCI isolation, residency by construction |
| Cost | Watch | per-pod HA duplicates spend; autoscaler + per-order unit metric are the controls |
| Operational excellence | Strong | one telemetry source of truth; runbooks tied to dashboard signals |
| Performance efficiency | Strong | cache-first reads; geo-cell sharding keeps hot paths local |

## 11. Rollout

1. One pod (one metro pair) behind Front Door; simulated + shadow traffic.
2. Add regions by residency demand; each new pod joins §9 aggregation before
   taking real orders.
3. Chaos drills (§8) gate every region promotion path before it is needed in anger.
