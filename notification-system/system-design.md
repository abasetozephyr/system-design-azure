# Notification system at scale — system design

A multi-channel notification platform for 150 million registered users. It accepts product events, resolves recipients, enforces preferences and policy, schedules work by urgency, hands messages to external providers, and records outcomes without letting a provider outage take down the product that generated the event.

This design is tied to the runnable lab in [`lab/`](lab). The lab is a small seeded model of the same gates; its numbers are not a benchmark. [`internals.md`](internals.md) explains the structures and algorithms in Java, and [`azure-deployment-design.md`](azure-deployment-design.md) maps the design to Azure.

## Contents

1. [Problem and boundaries](#1-problem-and-boundaries)
2. [Requirements and service objectives](#2-requirements-and-service-objectives)
3. [Capacity model](#3-capacity-model)
4. [Architecture](#4-architecture)
5. [Data model and partitioning](#5-data-model-and-partitioning)
6. [Contracts](#6-contracts)
7. [Write path](#7-write-path)
8. [Fan-out: write, read and hybrid](#8-fan-out-write-read-and-hybrid)
9. [Preferences, policy and scheduling](#9-preferences-policy-and-scheduling)
10. [Queues, retries and provider protection](#10-queues-retries-and-provider-protection)
11. [Delivery semantics and correctness](#11-delivery-semantics-and-correctness)
12. [Realtime and inbox reads](#12-realtime-and-inbox-reads)
13. [Failure handling and recovery](#13-failure-handling-and-recovery)
14. [Security, privacy and abuse](#14-security-privacy-and-abuse)
15. [Observability and operations](#15-observability-and-operations)
16. [Scaling and cost controls](#16-scaling-and-cost-controls)
17. [Alternatives and decisions](#17-alternatives-and-decisions)
18. [Rollout and validation](#18-rollout-and-validation)
19. [Glossary](#19-glossary)

---

## 1. Problem and boundaries

A notification is a user-visible consequence of a product event. A payment service emits “payment received”; the platform decides whether the recipient can be contacted, on which channel, at what time, and whether the provider accepted the handoff. The platform does **not** claim that an accepted push was read by a person.

### 1.1 In scope

- Triggered transactional and security notifications, scheduled campaigns, and social activity.
- Push (APNs and FCM), in-app inbox, email, SMS, and connected real-time sessions.
- Idempotent API acceptance, audience expansion, per-user/channel policy, priority scheduling, retries, provider callbacks, an audit ledger, and user-visible inbox state.
- Multi-tenant quotas, regional isolation, privacy controls, observability and recovery.

### 1.2 Out of scope

- Product teams' decision that an event is true; the event source remains authoritative.
- Guaranteeing that a carrier, email provider, operating system or device displays a message.
- Rendering arbitrary client HTML, storing large media blobs in queue messages, or using SMS as a bulk channel.
- A globally ordered feed. Ordering is per user, channel and policy partition, not across the entire 150M-user population.

### 1.3 Terms

An **event** is one logical business intent. A **delivery** is one event × recipient × channel attempt history. A **handoff** is the provider accepting a request. A **receipt** is later evidence from a provider, client or inbox read. These are separate states and metrics.

---

## 2. Requirements and service objectives

### 2.1 Functional requirements

| ID | Requirement | Design response |
| --- | --- | --- |
| F1 | Accept a send once despite caller retries | Tenant-scoped idempotency key, request fingerprint and durable event ledger |
| F2 | Send to one recipient, a bounded list, a segment or a broadcast | Validated audience reference; snapshot large campaign membership |
| F3 | Support push, inbox, email, SMS and real-time | Channel-specific workers and provider adapters |
| F4 | Respect hard channel opt-outs, quiet hours and daily caps | Versioned preferences checked before enqueue and rechecked before handoff |
| F5 | Preserve urgent work during growth/campaign load | Separate P0/P1/P2 queues with reserved capacity and weighted service |
| F6 | Retry transient failures without a synchronized retry storm | Exponential full jitter, provider token buckets, circuit breakers and DLQ |
| F7 | Support fan-out for social posts | Write path for ordinary authors; outbox/read merge for celebrity authors |
| F8 | Record accepted, attempted, handed-off, bounced, read and suppressed states | Append-only delivery attempts plus materialized latest state |
| F9 | Stop or replay a campaign safely | Campaign state machine, cancellation token and idempotent shard cursors |
| F10 | Operate across a regional failure | Paired-region routing, durable source of truth and idempotent replay |

### 2.2 Non-functional targets

Targets are design objectives, not measured results. The SLO clock and denominator must be agreed with product and provider owners before launch.

| Property | Initial objective | Measurement boundary |
| --- | --- | --- |
| API acceptance | 99.95% monthly availability; p99 under 250 ms | Authenticated request to durable acceptance response |
| Transactional queue latency | p95 under 1 s, p99 under 5 s while providers are healthy | Accepted event to worker eligibility |
| Push handoff | p95 under 2 s for eligible P0/P1 | Accepted event to APNs/FCM acceptance; excludes OS display |
| Inbox visibility | p95 under 2 s | Accepted event to committed inbox row |
| Campaign completion | 30M eligible recipients within 1 hour at baseline | Includes policy suppressions; provider acceptance is separately reported |
| Durability | No loss after successful API acceptance | Event/outbox commit; excludes a declared regional RPO during a catastrophe |
| Duplicate user-visible delivery | Minimize; never claim universal exactly-once | Providers and devices can duplicate after ambiguous timeouts |
| Realtime connections | 8M concurrent sessions at the design point | Managed gateway connection metric and reconnect test |
| Regional recovery | RTO 30 min target; queue RPO determined by replication mode | Regional DNS/edge shift through healthy critical-path probe |

A provider outage may make the handoff SLO impossible. During such an incident, acceptance and durable queueing remain healthy; the dashboard must show backlog age and provider health rather than label queued work as delivered.

### 2.3 Priority policy

- **P0 — critical:** account security and narrowly defined payment-critical alerts. Bypasses quiet hours and daily caps, but never a hard channel opt-out, legal suppression, invalid destination, or tenant/provider safety limit. Use sparingly and audit every P0 sender.
- **P1 — transactional:** receipts, workflow state and account activity. Respects quiet hours and caps; reserves a cap slot only once.
- **P2 — growth:** campaigns and non-urgent engagement. Respects all user policy and uses only residual provider capacity.

Priority labels are not authorization. A caller cannot raise its own priority: the template/tenant policy assigns it.

---

## 3. Capacity model

The baseline lives in one place in [`lab/src/engine/capacity.ts`](lab/src/engine/capacity.ts), and the **Scale** page runs the same arithmetic. All daily rates below use 86,400 seconds/day and a 4.8× peak-to-average factor.

### 3.1 Inputs and arithmetic

| Quantity | Baseline | Derivation / use |
| --- | ---: | --- |
| Registered users | 150M | Account population, not an online rate |
| Daily active users | 40M | About 26.7% of registered |
| Concurrent real-time connections | 8M | Gateway/presence dimension |
| Logical events | 4.0B/day | 4,000,000,000 ÷ 86,400 = 46,296/s average; ×4.8 = 222,222/s peak |
| Push handoffs | 1.2B/day | 13,889/s average; 66,667/s at peak |
| Inbox writes | 2.6B/day | 30,093/s average; 144,444/s at peak |
| Email | 150M/day | 1,736/s average; 8,333/s at peak |
| SMS | 20M/day | 231/s average; 1,111/s at peak |
| Largest broadcast | 30M recipients / 1 hour | 30,000,000 ÷ 3,600 = 8,333 recipients/s sustained |
| Inbox row payload | 512 bytes | Payload estimate before indexes, replication and storage overhead |
| Inbox retention | 90 days | 2.6B × 512 B × 90 = 119.8 TB decimal, before indexes/replicas |

One logical event can produce many deliveries. Do not multiply the 222k event rate by every recipient and then treat that as ingress: fan-out, delivery rows, provider handoffs and inbox writes are different work units with different bottlenecks.

### 3.2 Queue and worker sizing

If a worker pool sustains `μ` successful handoffs/second and receives `λ`, stable operation requires `λ < μ` over the sustained window. Headroom must cover burst, retries and a failure domain; do not plan to run at 100% utilization. At the peak push model, 66.7k/s is below the design's 350k/s provider-budget ceiling, but provider quotas are not a single global pool: APNs, FCM, tenants, projects, senders and destinations can each impose limits. Partition budgets and calibrate with the actual provider accounts.

A 30M campaign drained at 8,333/s is a pacing requirement, not a promise that any one provider can deliver that rate. If transactional traffic consumes capacity, P2 completion time extends. Make campaign deadline and provider acceptance semantics explicit to the caller.

### 3.3 Storage and retention

At 512 bytes per inbox row, raw payload is 1.331 TB/day and 119.8 TB for 90 days. A real estimate must add primary-key/index overhead, replication factor, tombstones, change feed, backups, receipts, templates, and compaction/TTL headroom. Keep immutable audit records and user-facing inbox items under distinct retention policies; deletion requests may require payload erasure while retaining a legally required pseudonymous audit record.

### 3.4 Partition count is a measured parameter

The lab illustrates 32 logical delivery shards in architecture scenarios, but this is not a quota or a hard production answer. Choose partition count from measured throughput per partition, ordering needs, provider quotas and rebalance cost. Logical shards should be stable and independent from physical queue partitions so hot users/campaigns can be isolated without changing public IDs.

---

## 4. Architecture

```text
Product services / campaign control plane
                 │ HTTPS + service identity + idempotency key
                 ▼
       Edge WAF → API gateway → Send API
                                  │
                      transactional outbox + event ledger
                                  │ committed event / outbox relay
                                  ▼
            audience resolver → preference / policy gate
                       │                         │
             ordinary fan-out                 celebrity outbox
                       └──────────────┬──────────┘
                                      ▼
          durable P0 / P1 / P2 queues + scheduled work + DLQ
                   │          │          │          │
              push workers  inbox workers  email/SMS  realtime
                   │          │          │          │
              APNs / FCM   inbox store   ACS/other  Web PubSub
                   └──────────┴──────────┴──────────┘
                                      │ receipts / client events
                                      ▼
                     event stream → analytics / SLOs / audit
```

### 4.1 Control plane vs data plane

The **control plane** manages tenants, templates, priority permissions, campaign definitions, schedules, provider credentials, quiet-hour policy, rate budgets and rollout flags. Its writes are low volume and strongly authorized. The **data plane** accepts and dispatches notification work; it must keep operating on a cached, versioned policy snapshot during a control-plane outage.

### 4.2 Components

1. **Edge and API gateway:** TLS, WAF, OIDC/service identity, request-size limits, tenant quotas and regional routing. The gateway rejects malformed or unauthorized traffic before it reaches the core.
2. **Send API:** validates schema and idempotency, resolves the template version, commits an event record and an outbox row. Return `202 Accepted` only after durable commit.
3. **Outbox relay:** reads committed outbox records and publishes queue messages. The relay may publish more than once; consumers deduplicate by event/delivery key.
4. **Audience resolver:** expands small explicit audiences inline and large campaigns from a frozen segment snapshot. It emits deterministic shard work, not a 30M-recipient request body.
5. **Policy gate:** checks channel opt-out, quiet hours, frequency cap, suppression list, tenant policy and template eligibility. Record the policy version and decision reason.
6. **Durable queues:** split priority and channel (or route to bounded channel subscriptions), use scheduled delivery for defer/retry, and retain poison messages in a DLQ.
7. **Workers/providers:** per-channel adapters own provider credentials, quotas, circuit breakers, retry classification and callback verification.
8. **Inbox/presence:** user-keyed inbox and read state; presence leases route real-time attempts to current connections.
9. **Receipt pipeline:** provider callbacks and client receipts are normalized and appended asynchronously; analytics lag never blocks acceptance.

### 4.3 Bounded work at the API

The API does not synchronously fan out to millions of recipients. It authenticates, validates, writes the event/outbox, and returns an event ID. A campaign controller creates bounded shard jobs. This keeps request latency independent of audience size and gives operators pause/resume/cancel controls.

---

## 5. Data model and partitioning

The records below are logical. Physical services may split or denormalize them; the invariants should remain the same.

### 5.1 Event and delivery records

```text
Event
  tenant_id, event_id, idempotency_key, request_hash, template_id/version
  event_type, assigned_priority, audience_ref, created_at, accepted_at
  schedule_at?, expires_at?, policy_version, state

Delivery (latest state projection)
  tenant_id, event_id, recipient_id, channel, delivery_id
  priority, state, attempt_count, next_attempt_at, provider_message_id?
  preference_version, suppression_reason?, created_at, updated_at

DeliveryAttempt (append-only)
  delivery_id, attempt_no, started_at, completed_at, provider
  outcome, provider_status, provider_message_id?, error_class?, trace_id

Outbox
  outbox_id, aggregate_id, payload_ref, created_at, published_at?, lease_until?
```

Logical delivery identity: `delivery_id = H(tenant_id, event_id, recipient_id, channel)`. Do not use a concatenated unescaped string as a production primary key. Store a canonical tuple or a collision-resistant hash plus the original columns for diagnosis.

### 5.2 User and preference records

A user preference document is keyed by `user_id`; it contains a version, per-channel consent/opt-out, IANA timezone, quiet window, frequency cap, locale, verified endpoints and suppression state. Keep provider tokens encrypted and separate from the profile; never put them in event payloads or logs.

### 5.3 Inbox rows

Partition by `user_id` (or a deterministic user bucket if the chosen store requires it). A row has `recipient_id`, `created_at`, `event_id`, small rendered content or a versioned template reference, read/deleted state, expiry and idempotency key. Query newest-first with a continuation token; avoid unbounded offset scans. A celebrity post's outbox is keyed by `author_id` and time; merge only the bounded recent range required for one inbox page.

### 5.4 Queue message envelope

Queue only identifiers and immutable routing metadata: `event_id`, `delivery_id`, `recipient_id`, channel, assigned priority, template version, policy version, attempt, not-before time, expiration and trace context. Keep large bodies and PII in encrypted stores referenced by ID. Validate message schema/version at the consumer and route unsupported or poison payloads to a quarantine/DLQ.

### 5.5 Partition keys and hot keys

- Delivery ledger and inbox: user locality is useful for preference/inbox access, but partitioning solely by user can make a campaign or celebrity hot. Salt campaign work by stable shard ID and cap concurrent work per user.
- Queue: separate by priority/channel or a partition key that preserves only the ordering actually promised. Global FIFO would serialize the platform and is not required.
- Idempotency: scope to tenant and caller; never allow one tenant to claim another's key.
- Celebrity outbox: shard by author and time bucket; cache recent immutable post references, not mutable unread counts.

---

## 6. Contracts

### 6.1 Create an event

```http
POST /v1/notifications
Authorization: Bearer <service-token>
Idempotency-Key: order-8841-receipt-v2
Content-Type: application/json
```

```json
{
  "template": { "id": "payment.received", "version": 4 },
  "priorityClass": "transactional",
  "recipient": { "userId": "u-731" },
  "channels": ["push", "inbox"],
  "data": { "amountMinor": 2599, "currency": "USD" },
  "expiresAt": "2026-06-01T00:00:00Z"
}
```

The caller supplies a stable idempotency key; the service assigns P0/P1/P2 from the registered template policy. Response:

```json
{
  "eventId": "evt_01J...",
  "acceptedAt": "2026-05-01T12:00:00Z",
  "state": "accepted",
  "duplicate": false
}
```

Same key and same canonical request returns the original event ID and state. Same key with a different request hash returns `409 IdempotencyConflict`. A replay does not create new deliveries. Retain key→event mapping for at least the caller's maximum retry horizon and business deduplication window; the durable ledger, not a short-lived cache, is authoritative.

### 6.2 Campaign API

Campaign creation stores a versioned audience definition, template and planned window. The audience is materialized into a snapshot with a count and checksum before dispatch. `pause`, `resume` and `cancel` are idempotent state transitions. Resume uses shard cursors and delivery IDs; it does not restart at recipient zero and re-send an untracked prefix.

### 6.3 Status and receipts

`GET /v1/notifications/{eventId}` returns aggregate counts and acceptance state, not a synchronous enumeration of every recipient. `GET /v1/deliveries/{deliveryId}` returns the latest state plus paginated attempt history subject to authorization. Webhooks are authenticated, signature-checked, timestamp-windowed, deduplicated and acknowledged quickly; downstream normalization is asynchronous.

### 6.4 Status vocabulary

`accepted → eligible → queued/scheduled → attempting → handed_off → delivered/read` is not a single guaranteed linear chain. A delivery may instead become `suppressed`, `expired`, `failed_permanent` or `dead_lettered`. “Delivered” must be defined per channel: APNs acceptance is not device display; inbox `visible` is committed data; email delivery may later bounce; real-time send may have no client acknowledgement.

---

## 7. Write path

1. Authenticate the caller, derive tenant and permitted priority from identity and template policy.
2. Validate the schema, channels, size, expiration and recipient/audience permissions. Normalize data and compute a canonical request hash.
3. Claim `(tenant_id, idempotency_key)` in the durable event ledger. If present, compare request hash and return the existing result or conflict.
4. In the same database transaction, write the event row and outbox row. The response is not successful before commit.
5. Relay the outbox to the event/queue fabric with bounded leases. Duplicate publishes are expected.
6. Resolve recipients. For an explicit small list, deduplicate and cap list size. For a campaign, use its immutable snapshot and shard cursor.
7. Compute each stable delivery ID. Consumer-side insert-if-absent on the delivery ledger prevents duplicated work from making a new logical delivery.
8. Check current user policy; write a suppression decision, schedule time, inbox record or queue task as appropriate. Recheck mutable policy immediately before external handoff.
9. Worker obtains a provider token, invokes the provider with a provider idempotency key where supported, and writes the attempt result.
10. Normalize provider callback/client receipt separately. Update the latest projection idempotently while retaining the append-only attempt record.

### 7.1 The transactional outbox boundary

A database commit and a broker publish cannot generally be made one atomic operation. The outbox makes the **database** the acceptance authority: the event and a publishable record commit together. A relay claims rows, publishes at least once, and marks progress. A crash after publish but before marking causes republish; stable event/delivery keys make that safe. Never mark published before the broker has durably accepted the message.

### 7.2 Audience expansion isolation

Large audiences are processed by campaign workers, not API workers. Each shard job records snapshot ID, cursor, lease owner, lease expiry and counters. A lease may be taken over after worker loss. Checkpoint only after delivery work is durably represented; at-least-once shard replay is safer than losing the tail.

---

## 8. Fan-out: write, read and hybrid

Let `F` be an author's follower count, `R` the number of inbox opens in the accounting interval, and `P` the number of recent author posts merged per open. Fan-out-on-write pays roughly `F` inbox writes per post. Fan-out-on-read pays one author-outbox append plus approximately `R × P` extra rows read across those opens. The rough crossover is `F ≈ 1 + R × P`, adjusted for different read/write unit costs and cache hit rates.

| Strategy | Post path | Inbox-open path | Good fit | Main risk |
| --- | --- | --- | --- | --- |
| Write | Copy to each follower inbox | Read one inbox | Ordinary authors; predictable reads | Celebrity write amplification and hot partitions |
| Read | Append once to author outbox | Merge followed outboxes | Very high-follower authors with sparse readers | Expensive reads, merge fan-in and stale caches |
| Hybrid | Write ordinary; outbox for celebrity | Merge celebrity outboxes | Skewed social graph | Threshold and migration complexity |

Use a threshold on follower count plus an operational override. The lab uses 150 followers only as a visual threshold in its 400-user seeded graph; production should derive the threshold from measured read/write costs and protect hot authors individually.

A post's push notifications are not the same as its inbox fan-out. Notify only an eligible, engaged subset on push; store the in-app post for the rest. This prevents one celebrity post from turning 12M followers into 12M provider calls. Inbox merge must be bounded (e.g. fetch a small recent window per followed celebrity, then k-way merge by timestamp) and must not fetch complete histories.

Correctness rules:

- Use stable post ID and `(recipient, post)` uniqueness for any eager inbox copy.
- Outbox append is idempotent. Read merge deduplicates against the user's materialized inbox.
- Cursor pagination has a deterministic `(created_at, post_id)` tie-break.
- A change in an author's strategy is versioned; readers consult both sources for a bounded transition window and deduplicate.

---

## 9. Preferences, policy and scheduling

### 9.1 Decision order

1. Verify legal/tenant suppression and valid endpoint; a hard opt-out always wins.
2. Apply template-to-channel eligibility and the user's channel choice.
3. For P1/P2, calculate local quiet hours with an IANA timezone and defer until the next valid end instant.
4. Apply a frequency cap using an atomic reservation or a per-user serialized policy partition.
5. Apply campaign/tenant/provider budget and expiration.
6. Persist the decision and policy version for audit.

P0 bypasses quiet hours and user frequency caps only where approved, but not explicit opt-out, invalid destination, legal suppression or provider safety. A cap must count reserved eligible sends, not only successful handoffs, or many concurrent workers can all observe the last available slot and exceed it. Release a reservation only under a defined terminal outcome; retry attempts do not consume extra cap slots.

### 9.2 Timezones and daylight saving

Store an IANA zone such as `America/Los_Angeles`, not a fixed UTC offset. Quiet hours are wall-clock local times. Resolve the end of a quiet window with timezone rules; daylight-saving gaps and overlaps need a documented policy. Re-evaluate if user settings change while a notification is scheduled. A scheduled item carries the preference version and is checked again at send time.

The TypeScript lab intentionally uses a fixed minute offset and a simulated clock to keep its model inspectable. It does not model DST or calendar-day cap rollover; production must.

### 9.3 Consent and preference consistency

Updates are versioned. A worker that reads a stale cache can race with an opt-out; mitigate with short cache TTL plus a strongly consistent, low-latency suppression check at dispatch, and stop queued work when a preference-change event arrives. Define an explicit maximum propagation delay and expose it in the privacy SLO. For high-risk channels, favor a synchronous suppression read before sending.

---

## 10. Queues, retries and provider protection

### 10.1 Priority lanes

Use independent P0/P1/P2 lanes per channel or bounded channel subscription. Drain P0 first, preserve FIFO within the same priority/partition, and give P1 a minimum share so a continuous P0 stream cannot starve all transactional work. P2 receives the residual rate and campaign deadlines are adjusted from observed service rate. Global strict priority without a reserved P1 share can starve lower classes indefinitely.

### 10.2 Scheduled work

Quiet-hour deferrals, provider `Retry-After`, rate-limit waits and retry backoff are scheduled work. A min-heap is suitable inside one process; a durable broker's scheduled-message facility or a sharded time wheel is more appropriate across workers. Store `not_before` durably and promote due work into its priority lane. Do not keep millions of future messages only in process memory.

### 10.3 Retry classification

| Result | Action | Counts as an attempt? |
| --- | --- | --- |
| Provider accepted | Record handoff; await later receipt | Yes |
| 429 / local token bucket empty | Schedule at provider retry time or token refill | No provider attempt if not sent |
| Retryable 5xx / network failure | Exponential full-jitter retry | Yes, once request may have reached provider |
| Permanent invalid token/address | Suppress endpoint; do not retry blindly | Yes |
| Timeout with unknown provider result | Retry only with stable provider idempotency key or accept duplicate risk | Yes |
| Expired event | Mark expired; no retry | No |

For retry number `n ≥ 1`, `ceiling = min(cap, base × 2^(n-1))`, then `delay ~ Uniform(0, ceiling)`. Add an absolute retry budget, event expiration, per-provider concurrency limit and per-tenant budget. Avoid retrying a provider 429 earlier than its `Retry-After` even if jitter is shorter.

### 10.4 Token bucket and circuit breaker

For refill rate `r` tokens/s and burst `B`, the lazy-refill bucket is `tokens = min(B, tokens + r × elapsed)`. Sending requires one token. Use independent budgets by provider account, channel and (where needed) tenant. A fleet-wide limit needs coordination or leases; identical independent local buckets multiply the allowed rate by worker count.

A breaker opens after a rolling error threshold, rejects or delays new provider calls, waits a cooldown, permits a limited half-open probe, and closes only after healthy probes. Exclude local quota waits from provider-failure counts. A breaker is not a queue: preserve work durably while it is open.

### 10.5 Dead-letter queue

DLQ records retain delivery/event IDs, schema version, original error class, attempt history, first/last failure and trace IDs. Redrive is an audited operation with a rate limit and dedup key; it must not re-run already completed channels. Alert on oldest age and growth rate, not just message count. Poison payloads go to a quarantine path rather than an infinite retry loop.

---

## 11. Delivery semantics and correctness

### 11.1 The honest guarantee

The platform can provide **durable acceptance and at-least-once processing**. It cannot promise exactly-once display across an external provider, a mobile OS and a device: the provider may accept a request and the client may time out before receiving the response. Retrying can duplicate; not retrying can lose. Prefer provider idempotency keys, stable notification IDs, client-side deduplication and clear product semantics.

### 11.2 Invariants

1. An idempotency key maps to at most one canonical event per tenant during its retained horizon.
2. A logical delivery key maps to one delivery ledger row; worker retries append attempts to that row.
3. A successful API response means event and outbox are durable.
4. A delivery marked `handed_off` has an attempt record and provider response/ID or an explicitly unknown outcome.
5. User-visible inbox uniqueness is enforced by `(recipient_id, event_id)` or equivalent.
6. A hard opt-out cannot be bypassed by priority or retry.
7. Quiet hours and cap rules are checked at eligibility and again at send time.
8. P0/P1/P2 work is never mixed into a single unbounded FIFO that lets a campaign hide urgent work.
9. Every state transition is idempotent and versioned; out-of-order callbacks cannot regress terminal state.
10. Every decision can be traced to event, policy version, delivery, attempt and trace ID.

### 11.3 Callback ordering

Provider callbacks can be delayed, duplicated and reordered. Deduplicate callback IDs, then apply a transition function that allows only valid state progress. For example, a late “accepted” callback must not overwrite a later “bounced” state. Keep raw callback evidence in append-only storage for audit and reprocessing.

---

## 12. Realtime and inbox reads

### 12.1 Realtime sessions

A presence record maps `(user_id, session_id)` to gateway, lease expiry, device metadata and last acknowledged sequence. Heartbeats extend a bounded TTL. On gateway loss, clients reconnect and obtain a resume cursor; the server replays a bounded inbox delta. Presence is a routing hint, not the durable source of truth. Avoid a single connection per account assumption: one user may have multiple devices and sessions.

### 12.2 Backpressure

A slow socket must not make a worker wait forever. Bound per-session buffers, coalesce replaceable state updates, drop only explicitly ephemeral events, and fall back to durable inbox delivery. Disconnect clients that exceed buffer limits; reconnect/replay restores durable messages.

### 12.3 Inbox pagination and read state

Use a per-user key and descending `(created_at, event_id)` cursor. Mark-read operations are idempotent and batched. Do not store a mutable per-user unread counter as the sole truth; it can be rebuilt from inbox rows or maintained as a repairable projection. TTL deletion should be asynchronous and must not delete audit evidence required for legal retention.

---

## 13. Failure handling and recovery

| Failure | Detection | Containment / recovery | User-visible consequence |
| --- | --- | --- | --- |
| Send API instance lost | Health probe / request timeout | Retry same idempotency key; outbox commit determines acceptance | Caller may not know if accepted until lookup/retry |
| Outbox relay crash | Oldest unpublished age | Lease expires; another relay republishes; consumer dedup | Queue latency rises, no accepted event lost |
| Queue partition full | Broker throttle / lag | Shed P2 first, keep accepting only if durable outbox can absorb bounded backlog; apply admission controls | Campaign delayed; transactional path protected |
| Preference store unavailable | Read errors / stale version | Fail closed for prohibited/high-risk channels; use bounded cached version for low-risk where policy allows | Suppress/defer rather than violate consent |
| APNs/FCM outage | 5xx, timeout and callback rates | Breaker, provider-specific queue, backoff, alternate channel only by approved policy | Push delayed; no false “delivered” claim |
| Email/SMS provider quota | 429, `Retry-After` | Token bucket and scheduled retry; pace campaigns | Delayed handoff |
| Cosmos hot partition | RU throttle / p99 by partition key | Isolate hot author/campaign, autoscale, split work, use outbox/read merge | Inbox freshness degrades for hot cohort |
| Region unavailable | Synthetic probe and dependency health | Shift new ingress; recover queue from chosen replication mode; idempotent replay | In-flight items may be delayed or duplicated |
| Poison template/message | Repeated deterministic error | Quarantine + DLQ; halt affected template version | Only affected template delayed |
| Redis/presence loss | Cache health and reconnect rate | Rebuild ephemeral state; client reconnects; durable inbox remains | Realtime gap, recovered from inbox |

### 13.1 Admission and overload

Acceptance capacity is finite even with durable queues. Use per-tenant quotas, maximum outstanding campaign work, outbox-age thresholds and explicit `429`/`503` responses with retry guidance. Prioritize P0/P1, pause P2 campaigns, and reject before the outbox grows beyond its storage/replication budget. Never silently discard accepted work to preserve a green latency chart.

### 13.2 Regional failover semantics

Decide per data class whether replication is synchronous or asynchronous. Strongly replicated event ledger/outbox minimizes accepted-event loss but can add write latency. Async queue replication reduces cost/latency but means a declared regional RPO. Store event IDs and delivery IDs globally stable; after failover, replay can be at-least-once and deduplicated. Presence is rebuilt; it should never hold the only copy of a notification.

---

## 14. Security, privacy and abuse

- Authenticate service-to-service calls with workload identity and audience-restricted tokens; authorize tenant, template, recipient scope and priority separately.
- Validate caller-controlled values and use template IDs rather than arbitrary HTML/text where possible. Escape rendered values; rate-limit template preview and test endpoints.
- Encrypt PII and device tokens in transit and at rest. Keep provider credentials in a secret manager; rotate without redeploying workers.
- Use least-privilege identities per worker/channel and private network paths to data stores where supported.
- Redact message body, email, phone and push token from logs/traces. Use keyed hashes for correlation where identifiers are needed.
- Verify callback signatures, timestamp windows and replay IDs. Do not trust a callback URL or provider message ID supplied by a caller.
- Set payload-size limits, dedup keys and event expiration. Protect campaign APIs from recipient enumeration and cost-exhaustion attacks.
- Audit P0 use, opt-out changes, audience exports, template edits, redrive and region failover.
- Provide data access/deletion workflows and document legal retention exceptions. Apply consent rules by jurisdiction and channel; this is a design, not legal advice.

---

## 15. Observability and operations

### 15.1 Metrics

Track acceptance rate/latency, outbox age, queue depth and oldest age by priority/channel/region, fan-out work, eligible/suppressed/deferred counts, provider calls and outcomes, token wait, breaker state, retries, DLQ age, inbox write/read latency, active sessions, reconnects, callback lag and cap/opt-out propagation delay.

A queue depth alone is not enough: a stable 10M-item campaign queue can be healthy if age is within deadline; a small P0 queue with a five-minute-old head is not. Use histograms and cohorts by tenant/provider/region, not high-cardinality labels for every user or event ID.

### 15.2 Tracing and logs

Propagate a trace context from caller through event, outbox, audience shard, delivery and attempt. Persist trace ID and event/delivery IDs as structured fields. Sample routine success traces; retain all P0 failures, DLQ transitions and policy decisions under a privacy-safe policy. Avoid message body and endpoint identifiers.

### 15.3 Alert examples

- Acceptance p99 or 5xx burn rate exceeds the error budget.
- Oldest P0/P1 queue age crosses its target; P2 uses campaign deadline.
- Outbox unpublished age grows or database log/storage forecast crosses the safety reserve.
- Provider errors/429s, circuit-open duration or token wait rises by provider account.
- DLQ oldest age/growth, callback lag or unknown-outcome rate exceeds threshold.
- Consent propagation delay, endpoint suppression lag or P0 authorization anomaly.
- Region synthetic journey fails; failover is rehearsed, not inferred from a green control plane.

### 15.4 Runbook discipline

Every runbook states the trigger, blast radius, first safe action, rollback, owner, verification query, data-loss/duplicate risk and communications channel. Rehearse with synthetic tenant and provider sandbox. A manual “redrive all” button without rate limit, preview and approval is not an operational plan.

---

## 16. Scaling and cost controls

Scale by independent dimensions: API acceptance, audience resolution, queue partitions, each channel's workers, inbox throughput, provider accounts and real-time connections. Autoscaling on CPU alone misses queue age and provider throttling; combine queue age/lag with maximum replicas and external quota budgets.

Use bulkheads: separate provider pools and credentials, bounded concurrency and independent breaker state. Reserve capacity for P0/P1; campaign workers can be paused without stopping transactional sends. Avoid cross-channel fallback storms: if push fails and policy allows SMS fallback, apply a separate SMS budget and prevent repeated fallback on every retry.

The highest variable costs are external sends, inbox storage/replication, queue operations, realtime connection capacity, telemetry ingestion and cross-region transfer. Reduce cost by expiring inbox payloads under explicit retention, storing templates once, sending push only to eligible devices, merging celebrity activity on read and sampling low-value success telemetry. Do not economize by weakening consent, deleting accepted work, or dropping audit records.

A cost estimate requires actual region, SKU, throughput units, replication, indexing, read/write mix, retention, provider account discounts and traffic schedule. `azure-deployment-design.md` gives a model and items to price, not a quote.

---

## 17. Alternatives and decisions

| Decision | Chosen | Alternative rejected | Reason / revisit condition |
| --- | --- | --- | --- |
| Acceptance | Durable outbox before 202 | Publish directly then write DB | A DB/broker dual-write can lose or duplicate inconsistently; outbox keeps DB acceptance authoritative |
| Delivery | At-least-once processing + idempotent ledger | “Exactly once” across providers | External side effects make universal exactly-once impossible |
| Fan-out | Hybrid | Always copy every follower | Celebrity write amplification is unbounded and hot |
| Priority | Separate lanes + reserved service | One FIFO | Urgent work must not sit behind campaigns |
| Scheduled work | Durable broker schedule / sharded scheduler | Process-local heap as source of truth | Memory loss cannot lose future work |
| Provider quota | Token bucket + breaker | Retry on every 429/5xx | Protects provider and platform from retry feedback loops |
| Inbox | User partition + cursor | Global feed scan / offset pagination | Keeps reads bounded and partitions predictable |
| Realtime | Managed WebSocket gateway + durable inbox replay | Socket as sole delivery store | Connections are ephemeral and can disappear |
| Dedup | Durable key ledger plus bounded cache | Bloom filter as authority | Bloom false positives can suppress valid work; cache expires |

---

## 18. Rollout and validation

1. **Contract and policy review:** agree event schema, template priority, consent semantics, idempotency horizon, channel status vocabulary and SLO boundary.
2. **Single-region shadow:** accept a synthetic subset, calculate policy and fan-out decisions without sending; compare counts against product sources.
3. **Inbox-only canary:** validate event/delivery IDs, preferences, pagination, deletion and read state before external providers are enabled.
4. **Provider sandbox:** verify credentials, callbacks, quota behavior, invalid token handling and ambiguous timeout semantics.
5. **Small production cohort:** progressive tenant and recipient rollout with a hard kill switch per channel/template/campaign.
6. **Load and chaos tests:** 222k logical events/s model, 66.7k/s push design point, 8M connection target, 30M campaign pacing, hot celebrity, queue partition loss, provider 429/5xx, callback replay, region failover and DLQ redrive.
7. **Operational acceptance:** prove dashboards, alert routing, on-call access, restore, failover, consent propagation and campaign pause/resume before increasing traffic.

### 18.1 What the simulator validates

The TypeScript engine exercises consistent hashing, bounded dedup, a Bloom prefilter, simple hybrid fan-out, preference decisions, priority/delay queue ordering, token buckets, a breaker, retries, a fake clock and baseline capacity arithmetic. Tests assert those model-level invariants.

It intentionally does **not** validate Azure service quotas, durable broker behavior, database transactions, real timezone/DST handling, true provider delivery, millions of objects, multi-region consistency or production latency. Those require integration, load and failure tests in a real deployment.

---

## 19. Glossary

- **Audience snapshot:** immutable set/version of eligible campaign recipients.
- **DLQ:** dead-letter queue for work that cannot safely proceed automatically.
- **Event:** one business intent; can create multiple channel deliveries.
- **Fan-out:** expansion of one event/post into recipient work.
- **Handoff:** provider accepts a request; not proof of display or reading.
- **Idempotency key:** caller-chosen key that makes retries of one request refer to one event.
- **Outbox:** database rows that bridge a committed transaction to an at-least-once broker publish.
- **P0/P1/P2:** critical, transactional and growth priority classes.
- **Receipt:** provider or client evidence after handoff.
- **Suppression:** a deliberate no-send decision, such as opt-out or invalid endpoint.
