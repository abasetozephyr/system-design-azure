# Notification internals — data structures and algorithms in Java

[`system-design.md`](system-design.md) defines the service. This document follows one delivery from idempotency through fan-out, policy, queueing, provider protection and receipt. The complete, dependency-free Java implementation is [`NotificationEngine.java`](NotificationEngine.java): Java 17+, one source file, compilable and runnable.

```bash
cd notification-system
javac --release 17 NotificationEngine.java
java NotificationEngine
```

The code is a teaching implementation of local data structures. A production service still needs durable storage, broker transactions/outbox, distributed quota coordination, provider adapters, authorization and operational controls. A process-local collection is never the system of record.

## 1. The data path and the identities

One event may create one delivery for each `(recipient, channel)` pair. Retries do not create new deliveries; they append attempts to the same delivery identity.

```text
(tenant, idempotency key) → Event
(event ID, recipient ID, channel) → Delivery
(delivery ID, attempt number) → DeliveryAttempt
```

Use a canonical structured key or a collision-resistant digest of a canonical encoding. Do not construct production keys with ambiguous string concatenation. Keep the original fields for diagnostics and authorization.

## 2. Structure selection

| Job | Java structure | Expected operation | Why |
| --- | --- | ---: | --- |
| Exact recent idempotency window | access-order `LinkedHashMap` | expected O(1) lookup/insert/evict | Bounded cache; touch duplicates and evict least-recently-used |
| Durable idempotency authority | unique database index | O(log N) / service-defined | Survives restart and cache eviction; the cache only reduces reads |
| Bloom prefilter | `BitSet` with double hashing | O(k) bit probes | Says “definitely absent” or “possibly present”; never decides uniqueness |
| User/gateway placement | `TreeMap<Long, Node>` consistent-hash ring | O(log V) lookup | Node add/removal moves a fraction of keys; virtual nodes reduce skew |
| Per-priority ready work | `ArrayDeque<Delivery>` per lane | amortized O(1) enqueue/dequeue | FIFO within class without array shifting |
| Delayed/retry work | min `PriorityQueue<Scheduled>` | O(log N) insert/remove, O(1) peek | Earliest due time is always at the head |
| Delivery state | durable keyed row + local cache | keyed lookup | State and attempts survive worker replacement |
| Provider budget | lazy-refill token bucket | O(1) | No refill timer; computes tokens from elapsed monotonic time |
| Retry delay | capped exponential full jitter | O(1) | Spreads clients after a shared outage |
| Counters | per-worker counters / `LongAdder` | amortized O(1) | Aggregate off the hot path; do not use metrics as ledger truth |

The Java sample focuses on structures whose operations are easy to get subtly wrong: hash ring, bounded dedup, priority/delay queue, quiet-hours decision and token bucket. The TypeScript lab adds the end-to-end pipeline, synthetic graph and provider breaker.

## 3. Idempotency: cache plus durable truth

### 3.1 Access-order LRU

The sample uses `LinkedHashMap<>(..., true)`. `get(key)` updates access order. When capacity is exceeded, `removeEldestEntry` evicts the least-recent key. Lookup and mutation are expected O(1), but each entry has object and pointer overhead, so a production cache needs an explicit memory budget.

A bounded LRU is only a **window**. A key that is evicted can appear new to the cache. The durable `(tenant_id, idempotency_key)` unique constraint and event ledger remain authoritative for the supported retry horizon. The request hash detects reuse of one key for a different body.

### 3.2 Bloom filter

A Bloom filter stores `m` bits and uses `k` hash probes. For `n` inserted keys, the approximate false-positive probability is `(1 − e^(−kn/m))^k`. A false positive costs an exact lookup; a false negative would incorrectly claim a known key is absent, so the filter implementation must be correct and every positive still goes to the exact store.

The filter may be rebuilt from a snapshot. It cannot be the source of truth, and it must not be used to reject a request by itself. In distributed deployment, partition filters by the same key owner as the exact ledger or treat a local filter miss only as a cache hint.

## 4. Consistent hashing

The sample ring maps each virtual-node hash to a physical node in a `TreeMap`. Lookup computes `ceilingEntry(hash(key))`; if there is no ceiling, it wraps to `firstEntry()`. With `V` virtual points, lookup is O(log V); adding a node adds V points and only keys in the new node's intervals move, approximately 1/N for N evenly placed nodes.

Consistent hashing minimizes movement; it does not guarantee perfect balance. Virtual points reduce variance, and production placement should monitor per-node load and support explicit hot-key overrides. Use a stable, well-distributed hash (not Java `String.hashCode()` as a long-term cross-language contract) and version the hash/ring configuration. Rebalancing must be a controlled migration, not an invisible hash change.

## 5. Fan-out algorithm

For each post, compare follower count `F` to a policy threshold:

```text
if ordinary author:  append one inbox row per follower         O(F) writes
if celebrity author: append one author-outbox row               O(1) write
                     merge recent outboxes when inbox is read   O(C × P) reads
```

`C` is the count of followed celebrity accounts, and `P` is the bounded number of recent posts considered per account. A heap-based k-way merge over already sorted outbox iterators is O(K log C) for K returned posts; a bounded scan-and-sort is simpler for small C and K. Always cap the number of sources and rows read. The selected strategy belongs to a versioned policy; readers deduplicate while strategy transitions are in progress.

A celebrity post does not imply push to all followers. Push an eligible engaged subset; keep the complete in-app feed available through outbox merge.

## 6. Priority lanes and delayed work

Ready messages live in one FIFO `ArrayDeque` per priority. The dispatcher checks P0, then P1, then P2. Enqueue and dequeue are amortized O(1); each delivery is promoted once from the delay heap. Production should add a minimum P1 share/aging policy to prevent starvation if P0 is continuously saturated.

Future work lives in a min-heap ordered by `(notBefore, sequence)`. Insert and removal are O(log N); inspecting the next due item is O(1). The monotonic sequence breaks equal-time ties deterministically. When due, promote into its priority lane. The sample is single-process and uses a local `PriorityQueue`; production schedule state must live in a durable broker or a recoverable scheduler, never only in heap memory.

`NotificationEngine.java` includes a small sift-up/sift-down priority queue. `java.util.concurrent.DelayQueue` is an alternative when each item implements `Delayed`; it blocks a consumer until the head is due but does not itself provide persistence, priority classes or distributed ownership.

## 7. Preference decision

The order matters:

1. A hard channel opt-out suppresses at every priority.
2. P0 may bypass quiet hours and the daily cap only when assigned by trusted template policy.
3. Non-P0 inside local quiet hours is scheduled for the window end.
4. Non-P0 at/over cap is suppressed.
5. Immediately before provider handoff, re-read or validate the relevant preference version.

The Java sample uses `ZoneId`/`ZonedDateTime` so quiet windows use timezone rules, including DST behavior. The browser lab instead uses fixed offsets for a compact deterministic model. Cap reservation must be atomic or serialized per user; a plain concurrent read/increment can overshoot when multiple workers race.

## 8. Token bucket and full-jitter retry

A lazy token bucket stores `(tokens, lastRefillNanos)`. On each attempt:

```text
elapsed = max(0, now - lastRefill)
tokens = min(burst, tokens + elapsed × refillRate)
if tokens < 1: reject locally; compute wait = (1 - tokens) / refillRate
else: tokens -= 1; call provider
```

This is O(1) and avoids a timer thread. Use monotonic time for elapsed intervals. A local bucket limits one process only; N independent workers can offer N times the intended rate. Use provider-side quotas, leases, a central limiter or partitioned budgets with a documented aggregate bound.

For attempt `a ≥ 1`, `ceiling = min(cap, base × 2^(a-1))`; sample a delay uniformly from `[0, ceiling]`. Full jitter avoids synchronized retry waves. Respect `Retry-After` as a lower bound, impose a maximum attempt/time budget, and distinguish a local throttle from a provider failure.

## 9. Concurrency and ownership

The sample structures are not thread-safe. That is deliberate: a partition owner (actor/single-threaded loop) serializes the mutations to a user's delivery state, cap reservation and queue sequence. Parallelism comes from many independent partitions, not from letting multiple threads mutate one user's ordering state without coordination.

If a collection crosses threads, choose one explicit model:

- single-writer ownership with message passing;
- a lock around the full invariant-preserving transaction; or
- a concurrent structure plus a separate atomic state machine.

Replacing `HashMap` with `ConcurrentHashMap` does not make a multi-step dedup + ledger + cap reservation atomic. Prefer a database unique constraint and transactional update for durable invariants.

## 10. Retry state machine

```text
QUEUED ──claim──► ATTEMPTING ──provider accepted──► HANDED_OFF
                       │                                │
                       ├─ retryable failure ─► SCHEDULED│ receipt / callback
                       ├─ permanent failure ─► SUPPRESSED / FAILED
                       └─ attempts exhausted ─► DLQ     └─► DELIVERED / BOUNCED
```

A timeout can mean “provider accepted but response was lost.” Record it as an unknown outcome, then use a stable provider idempotency key where supported. Do not label the retry as definitely safe. Every attempt has an idempotent attempt ID; callbacks are deduplicated and state transitions cannot regress a terminal status.

## 11. Invariants to test

- LRU capacity never exceeds its bound; touching an existing key changes eviction order.
- Bloom filter has no false negatives for inserted keys; exact store decides positives.
- A consistent-hash lookup is stable for a fixed ring; adding a node moves fewer than all keys.
- Queue order is FIFO within a lane, priority across lanes, due-time then sequence in the scheduler.
- A hard opt-out suppresses P0; P0 bypasses only quiet hours and caps.
- A cap is not double-reserved by retries; no more than the configured reservations are made.
- Local rate limiting does not increment provider failure attempts.
- Event and delivery duplicates do not create a second user-visible item.
- Replaying the same accepted event produces the same logical delivery keys.
- A crash between broker publish and outbox acknowledgement is safe to replay.

The TypeScript tests under [`lab/src/engine/engine.test.ts`](lab/src/engine/engine.test.ts) cover the lab model. The Java source's `main` prints a small deterministic walkthrough; production code needs tests against the actual database, broker and provider adapter as well.
