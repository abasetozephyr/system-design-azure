# Notification system on Azure — deployment design

This deployment maps [`system-design.md`](system-design.md) to Azure services for the 150M-user design point. It is a reference architecture, not an infrastructure template or price quote. Confirm region availability, service limits, quotas, compliance and current pricing in the target subscription before implementation.

## 1. Deployment objectives

- Accept events durably before returning `202`.
- Keep campaign traffic from starving transactional delivery.
- Keep PII, device tokens and provider credentials behind explicit trust boundaries.
- Recover queued work after worker, zone or region loss with stable IDs and idempotent consumers.
- Make provider handoff, client display and inbox visibility distinct outcomes.
- Keep analytics and telemetry failure outside the send-path transaction.

## 2. Regional topology

Use two paired regions with zone redundancy where supported. Each region has edge ingress, API, dispatchers, queue namespace, workers, data access and telemetry. Decide per resource whether the secondary is hot, warm or pilot-light based on RTO, RPO, quota and cost. “Geo-redundant” is not itself a recovery plan: broker metadata, messages, databases, secrets, network rules, templates, DNS and deployment artifacts each have separate replication behavior.

```text
Clients / product services
        │
Azure Front Door + WAF (global health routing)
        ├── Region A: API Management → Container Apps / AKS workers
        │                 │          │
        │                 │          ├── Azure SQL or PostgreSQL (event ledger + outbox)
        │                 │          ├── Service Bus (priority/channel queues, schedule, DLQ)
        │                 │          ├── Cosmos DB (inbox/preferences projections)
        │                 │          └── Redis Enterprise (ephemeral presence/cache/budgets)
        └── Region B: equivalent recovery footprint / selected active services

Workers → APNs / FCM / Azure Communication Services / Web PubSub
Receipts → Event Hubs → ADLS Gen2 / analytics; never on the acceptance critical path
```

The choice between active-active and active-passive is per subsystem. Do not accept writes in two regions to the same idempotency key space unless the uniqueness and conflict behavior are explicitly designed. A simple safe start is one write home per tenant/partition with a routed failover owner and stable global IDs.

## 3. Service mapping

| Concern | Azure option | Why / implementation note | Failure boundary |
| --- | --- | --- | --- |
| Global edge and WAF | Front Door + WAF | Global routing, TLS edge and health-based origin selection | Edge policy/route errors can block all regions; keep tested rollback |
| API policy | API Management | JWT validation, product/tenant quotas, schema boundary and versioned APIs | Avoid making APIM quota state the only business rate limiter |
| Stateless workers | Container Apps or AKS | Container Apps for simpler autoscaled workers; AKS when custom networking/daemon/placement needs justify operations | Scale on queue age and provider allowance, not only CPU |
| Durable event ledger/outbox | Azure SQL Database or PostgreSQL Flexible Server | ACID transaction for event + outbox and unique idempotency constraint | Multi-region write latency/DR mode must match acceptance RPO |
| Asynchronous work | Service Bus Premium | Durable queues/topics, scheduled enqueue, DLQ and sessions when ordering is required | Namespace/partition capacity and regional replication are separate concerns |
| Inbox and preference projections | Cosmos DB | User-keyed point operations, TTL, change feed and elastic throughput | Hot logical partitions and RU throttling need cohort dashboards |
| Ephemeral presence/cache | Azure Managed Redis / Redis Enterprise (availability and product naming subject to current SKU) | Leases, hot preference cache, short dedup cache and local coordination | Never the only copy of accepted work or consent state |
| Realtime connections | Azure Web PubSub or SignalR Service | Managed WebSocket connection fan-out; test reconnect and message limits at target scale | Session state is ephemeral; recover from inbox cursor |
| Push | Direct APNs / FCM workers; evaluate Azure Notification Hubs if its feature/quota trade-off fits | Direct provider response detail and per-device token lifecycle; hub can simplify fan-out but changes control/diagnostics | Provider quotas and OS behavior remain outside Azure |
| Email and SMS | Azure Communication Services or selected specialist provider | Domain management, delivery callbacks and channel API | Throughput, deliverability, regional availability and sender registration vary |
| Template/assets | Blob Storage + Front Door CDN | Versioned immutable templates/assets; CDN for public or signed content | Never expose private message data through public cache keys |
| Secrets | Key Vault + managed identity | Rotate credentials without embedding them in images/config | Regional vault and access policy recovery must be tested |
| Runtime configuration | App Configuration | Versioned flags, fan-out threshold and policy rollout | Cache last-known-good config; prioritize emergency kill switches |
| Events/analytics | Event Hubs → ADLS Gen2 / Synapse or chosen analytics | Receipts and telemetry stream independently | Consumer lag must not back-pressure acceptance |
| Monitoring | Azure Monitor, Application Insights, Log Analytics | Traces, metrics, alerts and operational dashboards | Redact PII and cap cardinality/ingestion volume |
| Network | VNet integration, private endpoints, NSGs, Private DNS | Restrict data-plane access and egress | DNS/private endpoint changes are release-critical |

### 3.1 Explicit service trade-offs

| Choice | Selected direction | Alternative and when it may win |
| --- | --- | --- |
| Push adapter | Direct APNs/FCM calls from isolated workers | Azure Notification Hubs can simplify device registration, tags and broad fan-out. Prefer it when its platform support and diagnostics meet the product need; direct calls give finer control over token lifecycle, provider responses and per-device error classification, at the cost of owning that integration. |
| Realtime delivery | Managed Web PubSub or SignalR | Self-hosted gateways can offer lower unit cost or protocol control at very large stable scale, but the team then owns connection balancing, reconnect storms, TLS, deployment drain, backpressure and regional recovery. |
| Work distribution | Service Bus for commands/deliveries; Event Hubs for append-only receipt streams | Event Hubs is optimized for high-throughput partitioned streams, not a per-message command queue with the same settlement/DLQ semantics. Do not substitute one for the other solely because both are “messaging.” |
| Durable state | Relational ledger/outbox plus Cosmos inbox projection | One database for everything is simpler initially, but the access patterns and hot keys differ. Keep the acceptance transaction relational unless the selected data model can enforce uniqueness and atomically commit its outbox. |

The losing option is not universally wrong: benchmark it with the exact provider, callback, tenant and operational requirements. Select product names/SKUs carefully; Azure service branding and capabilities evolve. Validate that a service actually provides the required cross-region behavior in the selected tier before documenting it as an RPO guarantee.

## 4. Critical flows

### 4.1 Transactional event

1. Front Door routes to the healthy region; WAF applies common abuse rules.
2. APIM validates caller identity and tenant quota. Priority comes from an authorized template, not request body.
3. Send API validates idempotency and performs one database transaction: event row + outbox row.
4. Outbox relay publishes to a durable queue. Duplicate publish is expected and keyed by stable event ID.
5. Dispatcher resolves recipient, reads preference version, records delivery identity, and applies suppression/quiet/cap rules.
6. Channel worker checks provider-specific budget and breaker, then calls the provider using stable idempotency where available.
7. Attempt record commits. Callback is verified and appended asynchronously; latest projection updates idempotently.

### 4.2 Large campaign

1. Campaign service freezes audience query into a snapshot and stores count/checksum.
2. It creates deterministic shard jobs and delivery cursors; queue messages contain snapshot/shard/cursor IDs, not 30M user IDs.
3. P2 workers claim a bounded lease, expand a page, create stable delivery IDs, apply policy and schedule eligible deliveries.
4. A token budget paces each provider account. P0/P1 work retains reserved service and can pause campaign shards.
5. Progress derives from durable delivery state and snapshot count; retry/resume uses checkpoints and idempotency.

### 4.3 Provider outage

Provider adapter classifies 429, retryable 5xx, permanent endpoint errors and ambiguous timeouts. Local rate wait does not count as a provider failure. Breaker opens by provider account; scheduled work stays durable. After cooldown, a controlled probe decides whether to close. Resume at a bounded rate; monitor backlog age and never release all retries at once.

## 5. Data boundaries and security

### 5.1 Trust zones

- Public edge: TLS/WAF only; no direct database or provider-secret access.
- Product caller zone: workload identity, APIM policy and tenant authorization.
- Worker zone: managed identity with least-privilege access to its channel queue, relevant data projection and secret references.
- Data zone: private endpoints, private DNS, encryption and audited administrative access.
- Provider egress zone: allowlisted destinations where feasible, egress monitoring and credential rotation.
- Operations zone: separate privileged identity, just-in-time access and approval for P0 policy, redrive and failover.

### 5.2 Identity and secrets

Use managed identities for Azure-to-Azure calls. Store APNs signing keys, FCM credentials, email/SMS credentials and webhook secrets in Key Vault. Prefer per-channel identities and separate provider accounts by environment/region. Rotate by deploying dual-valid credentials, switching references, verifying traffic, then revoking old credentials. Never place secret values in source, container images, application logs or deployment outputs.

### 5.3 Data protection

Encrypt data at rest and in transit; consider customer-managed keys only with a documented key-loss recovery plan. Keep message content separate from queue envelopes and telemetry. Redact recipients and content from traces. Define retention and deletion separately for inbox, delivery attempts, consent evidence, provider callbacks and legally required audit. Use private endpoints for stores where appropriate and test DNS failover.

## 6. Reliability and scale controls

- Autoscale API on request concurrency/latency with hard tenant quotas.
- Autoscale dispatchers on oldest queue age and throughput, capped by database and downstream budgets.
- Scale each channel pool independently; an SMS worker incident must not consume push memory or concurrency.
- Set maximum outstanding campaign jobs, maximum retries per time window and outbox storage alarms.
- Use a bulkhead per provider account; never let worker replica count multiply a local token bucket into an unbounded fleet quota.
- Use Service Bus sessions only when required for per-key ordering; avoid a single session/global FIFO.
- Use Cosmos autoscale/throughput with partition-key distribution measurement; a celebrity user/author is a hot-key scenario, not solved by raising account-wide RU alone.
- Redis is ephemeral for presence/cache. For rate limits, use a lease/partitioned budget design with a documented maximum aggregate overshoot.
- Web PubSub connection limits, messages/second, regions and reconnection fan-in require a quota request and load test before the 8M target is accepted.

## 7. Failure mode analysis

| Failure mode | Likely signal | Safe action | Recovery proof |
| --- | --- | --- | --- |
| Front Door routes to unhealthy origin | Synthetic send/read fails | Remove origin, retain secondary health threshold; revert route after test | Synthetic journey succeeds from external region |
| APIM policy/config error | Sudden 401/429 by tenant | Roll back policy revision; preserve auth requirements | Known-good service identity can submit and unauthorized identity is denied |
| SQL/outbox unavailable | API commit errors, outbox age | Return retryable failure; do not claim accepted; restore DB/route | Same idempotency key yields one event after recovery |
| Service Bus throttling | Queue send 429, age rises | Bound outbox; pause P2; scale within tier/partition limits | Replay relay and queue can drain without duplicate logical delivery |
| Consumer crash after provider call | Attempt is unknown | Retry with provider idempotency or record duplicate-risk policy | Provider sandbox proves retry semantics |
| Cosmos RU throttling/hot key | 429 by logical partition | isolate/salt workload; reduce fanout write; retry with backoff | Hot cohort p99 returns to target, no missing inbox row |
| Redis loss | Cache/presence miss surge | rebuild leases; fall back to durable preference/ledger; clients reconnect | Inbox resume cursor recovers messages |
| Provider outage | 5xx/429/breaker open | preserve durable backlog; pause campaign; use only approved fallback | Bounded probe succeeds; backlog age declines safely |
| Key Vault unavailable | Secret retrieval error | use cached in-memory secret only for bounded lifetime; stop new worker starts if expired | Rotation/retrieval test succeeds in both regions |
| Region loss | synthetic critical flow and health probes fail | route ingress to secondary; follow data-specific RPO playbook | Accepted-event reconciliation and no-duplicate audit pass |
| Analytics lag | Event Hubs consumer lag | scale/retain stream; do not block delivery | replay from checkpoint and reconcile counts |

## 8. Regional recovery and runbooks

RTO/RPO below are **objectives to validate**, not Azure guarantees. Exact values depend on selected tiers, replication mode, provider behavior and data residency.

| Runbook | First actions | Target objective | Data/duplicate considerations |
| --- | --- | --- | --- |
| RB-01 Push provider outage | Open provider breaker, pause P2, check account quota/status, preserve P0/P1 | Contain in 5 min | Unknown provider outcomes can duplicate; use stable provider keys |
| RB-02 Queue saturation | Stop campaign admission, preserve outbox, inspect partition/namespace throttles | Restore queue drain in 15 min | Outbox remains acceptance source; do not mass-redrive |
| RB-03 Region evacuation | Freeze new writes on old owner, shift edge, activate secondary leases, reconcile outbox | RTO 30 min; RPO per DB/broker mode | Stable IDs make replay safe but not necessarily exactly once externally |
| RB-04 DLQ/poison payload | Quarantine schema/template, inspect sample and blast radius, approve bounded redrive | Resolve in 20 min | Redrive by delivery ID and rate limit; completed channels stay terminal |
| RB-05 Hot celebrity/campaign | Switch fan-out policy, cap author reads, isolate shard, pause affected push | Contain in 10 min | Verify outbox/inbox transition dedup and campaign snapshot integrity |
| RB-06 Consent propagation | Stop affected channel sends, invalidate cache, reconcile preference versions | Meet defined privacy propagation objective | Prefer fail-closed; audit any queued send after opt-out |

### 8.1 Region failover checklist

1. Confirm failure scope using external synthetic checks, not only Azure control-plane status.
2. Stop or fence old-region writers to avoid split-brain idempotency ownership.
3. Route new traffic and activate the documented secondary writer/lease owner.
4. Verify database, queue, template, config, secrets, private DNS and provider egress are available.
5. Reconcile accepted events against outbox, broker and delivery ledger for the declared RPO window.
6. Replay with stable event/delivery IDs and provider idempotency where supported; throttle replay below normal traffic.
7. Validate opt-out versions, P0 authorization, queue age, provider errors and inbox continuity.
8. Communicate whether any accepted events may be missing or duplicated; preserve evidence.
9. Do not fail back until the original region is clean, synchronized and fenced into a controlled restore plan.

## 9. Well-Architected review

### Reliability

Outbox, durable broker, independent channel workers, idempotent consumers, DLQ, multi-zone deployment and rehearsed region recovery. Remaining risks: provider ambiguity, active-active uniqueness and service-specific geo replication. Validate by fault injection and reconciliation.

### Security

Zero Trust identities, tenant authorization, private data paths, managed secrets, PII redaction, callback verification and audited administration. Remaining risks: broad worker permissions and message content copied to logs; review role assignments and telemetry fields.

### Cost optimization

Campaign pacing, hybrid fan-out, inbox TTL, provider-specific routing, queue retention and telemetry sampling. Model real provider charges and cross-region egress; SMS and high-cardinality logs can dominate. Cost reduction never overrides consent or accepted-work durability.

### Operational excellence

Infrastructure as code, versioned policies, per-channel dashboards, burn-rate alerts, canaries, pause switches, redrive preview/approval and regional exercises. Every service should have an owner, SLO, runbook, restore test and quota watch.

### Performance efficiency

Separate hot paths by channel and priority, cache immutable templates, keep queue envelopes small, partition by stable identifiers, use bounded inbox reads and backpressure realtime sessions. Load-test 4.8× peaks, campaign launch, hot celebrities, retries and failover at realistic provider limits.

## 10. Indicative cost model

No dollar figure is asserted without region, SKU, commit discounts and current price sheets. Build the estimate as:

```text
monthly = API + compute + queue operations/retention + SQL capacity/backup
        + Cosmos RU/storage/replicas + Redis + realtime connections/messages
        + Event Hubs/analytics + logs/traces + cross-region transfer
        + (push/email/SMS provider charges)
```

Measure the following separately: average and peak queue operations, bytes retained per delivery, index/replica multiplier, inbox read/write ratio, connected minutes and messages, callback volume, telemetry sampled bytes, failover reserve and provider charge per accepted/handoff. The 119.8 TB raw 90-day inbox estimate excludes indexes and replication; price the full physical footprint.

## 11. Delivery and deployment plan

1. Provision network, identities, Key Vault, telemetry and policy first through reviewed infrastructure as code.
2. Deploy ledger/outbox and queues with private access; verify backup/restore and uniqueness constraints.
3. Deploy inbox/presence projections and an inbox-only worker; validate consent and deletion paths.
4. Add one provider in sandbox, test signatures, retries, quotas, unknown outcomes and token invalidation.
5. Canary one tenant/channel with shadow policy comparisons and a kill switch.
6. Increase traffic in measured cohorts; retain a separate P2 admission limit and provider budget.
7. Enable secondary-region recovery only after reconciliation and failover exercises pass.

Each release has a versioned template/policy migration, backward-compatible message schema, health gate, rollback target and queue compatibility window. Drain or support old message versions before removing a consumer. Never rotate a signing key or queue schema without a tested overlap.

## 12. Quota and design validation checklist

Before production, verify in the target subscription and region: Service Bus throughput/partition/session/scheduled-message limits; SQL connections/IO/replication; Cosmos throughput and hot partition behavior; Redis connection and throughput limits; Container Apps/AKS replica limits; Web PubSub connection/message quota; Front Door/APIM rate limits; Key Vault request rate; Event Hubs throughput; provider quotas, sender verification and callback limits; regional service availability; and support escalation paths.

Run load tests with the intended message size, encryption, retries, callbacks, index policy, autoscale delay and realistic tenant skew. Recompute the design when any baseline input, provider budget or retention changes.
