# Food delivery at global scale — system design

A DoorDash / Swiggy / Zomato-class platform: a customer browses restaurants
near them, places an order, a kitchen prepares it, a courier collects it and
the customer watches that courier move on a live map until the bag is at the
door. Sized for **500M registered users, 40M orders on a peak day, and a
dinner-minute burst of ~4,500 order placements/s** — with requests landing
in any region on Earth.

```mermaid
flowchart LR
  C[Customer app] --> FD[Front Door + WAF]
  R[Restaurant tablet] --> FD
  D[Courier app] --> FD
  FD --> APIM[API Management]
  APIM --> GW[Edge gateway<br/>auth · rate limit · idempotency]
  GW --> CAT[Catalog / Browse]
  GW --> ORD[Order service]
  GW --> TRK[Tracking gateway<br/>WebSocket]
  ORD --> DB[(PostgreSQL / Cosmos<br/>order ledger)]
  ORD --> REDIS[(Redis<br/>menus · live orders · geo)]
  ORD --> BUS{{Event Hubs / Service Bus}}
  BUS --> KDS[Kitchen / restaurant service]
  BUS --> DSP[Dispatch service]
  DSP --> GEO[Geo index<br/>courier grid]
  DSP --> BUS
  D -. location 4s .-> INGEST[Location ingest]
  INGEST --> REDIS
  INGEST --> BUS
  BUS --> NOTIF[Notifications<br/>push · SMS]
  BUS --> PAY[Payment service]
  PAY --> DB
  BUS --> TELE[Telemetry aggregator]
  TELE --> DASH[Global ops dashboard]
```

## 1. Actors and the one sentence that matters

Three apps, one order: **customer** (browse, order, track), **restaurant**
(accept, prepare, hand over), **courier** (bid/accept, collect, deliver).
The business promise is not the order — it is a *predicted door time the
customer can watch converge*. Everything below serves that sentence.

## 2. Requirements

### 2.1 Functional

- Browse restaurants/menus near a location; search; filters (cuisine, rating, ETA, veg, offers).
- Cart → checkout with address, payment method, promo; idempotent *Place order*.
- Restaurant accepts/rejects, quotes prep time, marks ready.
- Courier discovery, assignment, pickup, drop-off; live location shared with customer + restaurant.
- Order tracking states visible to all three parties; notifications at each transition.
- Payments, refunds on cancellation/failure; ratings, support, re-order.

### 2.2 Non-functional targets (production budgets)

| Signal | Target |
| --- | --- |
| Browse p95 (cached menu near me) | < 300 ms |
| Place-order p95 (sync accept) | < 800 ms — durable commit, then async fan-out |
| Order status / tracking freshness | ≤ 5 s end-to-end (courier GPS every 4 s) |
| Dispatch decision after food-ready | ≤ 10 s to first courier offer |
| Availability (order path) | 99.95% per region; no single-region dependency for *new* orders |
| Durability | Zero loss of *accepted* orders (RPO 0 in-region) |
| ETA accuracy | Median absolute error < 3 min at placement |

## 3. Estimation — and what “500M concurrent” really means

### 3.1 The honest reading

500M people cannot hold 500M simultaneous sockets in one system — that is
not a design target, it is a self-inflicted outage. Every platform at this
scale reads the number as enginering tiers:

| Tier | Number | Basis |
| --- | --- | --- |
| Registered users | 500M | the brief |
| Monthly active | ~120M | 60M DAU × ~2 active days/mo |
| Daily active | 60M | peak-day lunch+dinner overlap |
| Peak concurrent sessions | ~12M | DAU × 20% in-app at dinner peak |
| Orders / peak day | 40M | 60M DAU × 0.67 orders, rain uplift |
| Restaurants | 2.5M | ~60k per metro × 40 metros + long tail |
| Couriers online at peak | 350k | ~1 per 115 orders/day-active… see §3.2 |
| Orders in flight at dinner peak | ~2.4M | 4,500/s × ~9 min avg cycle |

### 3.2 Arithmetic (peak dinner hour)

- **Placement rate.** 40M orders/day; dinner hour = 18% of the day →
  7.2M/hr = **2,000/s average**, ×2.2 minute-burst (19:30 spike, rain) →
  **~4,500 placements/s**. Each placement is small (~2 KB) → ~9 MB/s ingress.
- **Read fan-out.** Browse:view ratio ~30:1. Peak browse ≈ 135k menu reads/s —
  served >98% from CDN/Redis cache (menus change rarely; price every 5 min).
- **Courier location firehose.** 350k couriers × 1 fix / 4 s = **~88k writes/s**,
  ~200 B each ≈ 18 MB/s. Throttle when stationary (adaptive: 4 s moving, 60 s parked).
- **Order state events.** ~7 transitions/order × 4,500/s ≈ **32k events/s** on the bus.
- **Tracking reads.** 2.4M in-flight orders; customer polls/pushes ~1 per 5 s per
  order while watching, but only ~15% watch continuously → ~70k reads/s via
  WebSocket fan-out from Redis, not the DB.
- **Storage.** Order row ~2 KB × 40M/day ≈ 80 GB/day hot → archive to lake after 90 days.
  Location points: 88k/s × 86,400 s ≈ 7.6B pts/day — **never store raw in the OLTP DB**;
  stream to Event Hubs → ADLS, keep only latest-fix in Redis (TTL 30 s).

These numbers are the ones the lab's **Scale** chapter and §17 use. Change
one, change them everywhere.

## 4. Domain model

```
Customer 1—* Address        Restaurant 1—* MenuItem   1—* KitchenTicket
Order ── belongs to Customer, Restaurant, DeliveryAddress
Order 1—* OrderLine (item, qty, price snapshot)
Order 1—1 Payment           Order 1—0..1 CourierAssignment (lease)
Courier 1—* LocationFix     Restaurant 1—* CourierZone (service polygon)
```

Every aggregate carries a **monotonic `version`** for optimistic concurrency
and a **globally unique, time-ordered ID** (UUIDv7 / snowflake) — shard key
and sort key in one.

## 5. Component map (the backend software)

| Component | Responsibility | Scales by |
| --- | --- | --- |
| **Edge: Front Door + WAF** | TLS, geo-routing to nearest healthy region, bot/WAF rules | Azure-managed |
| **API gateway / APIM** | AuthN (Entra/JWT), per-user rate limit, request idempotency keys, schema validation | Stateless replicas |
| **Catalog / Browse** | Geo-search restaurants, menus, ranking; reads from cache | Read replicas + CDN |
| **Pricing & promos** | Fare/delivery fee, surge/rain uplift, promo validation | Stateless; Redis counters |
| **Order service** | *PlaceOrder* transaction: ledger row + outbox event, state machine owner | Sharded by order/geo cell |
| **Restaurant service** | Accept/reject, prep-time quote, kitchen queue, menu/stock | Per-restaurant partition |
| **Dispatch service** | Candidate couriers, cost matrix, batched assignment/offers | Per-city shard |
| **Geo / location service** | Courier grid index, latest-fix store, ETA routing | Per-city shard, Redis |
| **Tracking gateway** | WebSocket fan-out of order state + courier position to watchers | Stateless nodes + Redis pub/sub |
| **Payment service** | Authorize/capture/refund, payment ledger, idempotent webhooks | Per-region, PCI-scoped |
| **Notifications** | Push/SMS/email per transition, batched & deduped | Consumer groups |
| **Search** | Restaurant/dish search (inverted index) | Replicas |
| **Telemetry / Ops** | Aggregate per-region metrics → one global dashboard (§15) | Stream aggregation |

## 6. The order state machine

```
placed ──► accepted ──► preparing ──► ready ──► picked_up ──► delivered
  │           │             │           │
  └─► rejected/cancelled    └───────────┴─► reassigned (courier loss)
```

Rules that make it safe at 4,500 writes/s:

- **Single writer per order.** The order shard owns its row; transitions are
  compare-and-swap on `(order_id, version)` — no distributed locks.
- **Illegal transitions are rejected**, not repaired (e.g. `delivered → preparing`).
- **Every transition emits exactly one outbox event** in the same DB transaction
  (transactional outbox pattern) — notifications, dispatch and payments can
  retry forever without duplicating the state change.
- **Restaurant acceptance is a lease with a timer**: no answer in 90 s →
  auto-reject path prompts the customer *before* money moves, with the
  pre-authorization released.

## 7. Placing an order, second by second

1. Client sends `POST /orders` with an **`Idempotency-Key`** (UUID per checkout attempt).
2. Gateway authenticates, rate-limits, and forwards. A retry with the same key
   returns the *same* order — double-taps cannot double-charge.
3. Order service validates cart against the cached menu snapshot (prices are
   snapshotted into `OrderLine`s — a menu edit mid-checkout never changes a placed bill).
4. **One transaction:** order row (`placed`, v1) + payment intent + outbox event.
   Commit ≈ the 800 ms p95 budget. Nothing else is awaited.
5. Outbox relay → Event Hubs. Consumers fan out *asynchronously*: restaurant
   tablet push (target < 2 s), pricing finalization, analytics.
6. Restaurant accepts → state `accepted`; its kitchen queue position updates
   the prep ETA (§10).
7. Food `ready` → a dispatch round opens (§8). Courier assigned → `picked_up`
   on arrival scan → live tracking (§9) → `delivered` → payment capture, rating prompt.

## 8. Dispatch: matching food-ready orders to couriers

The naive “nearest courier” fails at rush hour: couriers cluster at popular
restaurants, and the first order steals the only nearby courier. Production
winners (and this design) use **batched rounds**:

- Every 3–5 s (or on `ready` events), take the pending orders in a city cell.
- Geo-grid query (§11) → top-K candidate couriers per order (K≈8), filtered to
  `available`, within service polygon, not already leased.
- Cost per pair = `w₁·ETA-to-restaurant + w₂·ETA-to-customer − w₃·acceptance − w₄·fairness`
  (fairness prevents starving low-tip/low-value zones — a real marketplace constraint).
- Assign with **batched greedy** (production default) — repeatedly take the
  globally cheapest feasible pair; the Hungarian optimum is available for
  small batches and is in the lab for comparison, but O(n³) loses at city scale.
  Alternative: **auction** (offer to top-3, first accept wins) where couriers
  are independent contractors who may decline.
- Assignment is a **lease** (120 s, renewable): one courier, one active order,
  enforced by a Redis `SET NX` + DB unique constraint. Courier no-show →
  lease expires → order returns to the pool automatically.

## 9. Live tracking

- Courier app posts GPS every ~4 s while on-delivery (batched, compressed).
- Location ingest upserts **latest fix only** into Redis
  (`courier:{id}:fix`, TTL 30 s) and appends the full fix stream to Event Hubs
  for ETA-model training and disputes.
- The customer's tracking screen subscribes (WebSocket via the tracking
  gateway) to `order:{id}`; the gateway fans out courier fixes + order-state
  changes with ≤1 s lag, throttled to 1 update/2 s per watcher.
- Dropouts degrade gracefully: “courier last seen 40 s ago, near X” beats a spinner.
- Privacy: fixes are shared only with parties to that order, and raw trails
  are retained 90 days then aggregated/deleted.

## 10. ETA: prep + travel, honestly combined

```
ETA-to-door = prepRemaining(order's kitchen position) + travel(restaurant→courier)
            + travel(restaurant→customer)
```

- **Prep ETA** from the restaurant's queue: position in queue × observed
  per-ticket seconds (EWMA), bounded by the restaurant's quoted time.
- **Travel ETA** from the road graph (Dijkstra/A* over the city graph;
  contraction hierarchies at production scale), live traffic factor per cell.
- Recomputed on every state change and every courier fix; published error
  budget < 3 min median (§2.2). When rain doubles travel time, the ETA moves
  *before* the courier is late — that is the feature.

## 11. Geo index

Dinner-rush candidate queries are the hottest read in the system. Options,
measured in the lab (**Geo & ETA** chapter):

| Index | Query | Chosen for |
| --- | --- | --- |
| **Uniform grid** (cell ≈ 250 m) | ring expansion until K found | **courier dispatch — O(1) upsert**, the 88k/s firehose demands it |
| Quadtree | adaptive depth | static place datasets (restaurant locations) |
| Hex (H3-style) | true distance rings | pricing surge zones, demand forecasting |

Production identity: grid in Redis (`GEOADD`/sorted sets per cell) shards by
city; the Java/TS reference implementations in `internals.md` are the same
algorithm without the datastore.

## 12. Data model (stores and why)

| Store | Holds | Why |
| --- | --- | --- |
| PostgreSQL sharded (or Cosmos DB) | orders, payments, users, ledger | ACID + outbox for the order transaction; shard by `(region, city)` |
| Redis (cluster) | menus cache, latest fixes, courier leases, kitchen queues, idempotency keys (24 h) | sub-ms reads on the hot path; TTLs self-clean |
| Event Hubs / Service Bus | order events, location stream, notifications | durable fan-out, replay, back-pressure |
| Blob / ADLS lake | raw location stream, archived orders, ML features | cheap, immutable, replayable |
| Search index | restaurants, dishes | inverted index, geo-filtered |

**Sharding key decision:** orders shard by geography first (city cell →
region), because every hot query (dispatch, tracking, kitchen) is geographic.
User-history reads cross shards rarely and are served from a read model.

## 13. Payments, refunds, trust

- Authorize at placement (hold), capture at delivery, void on rejection —
  the customer is never charged for food that was never accepted.
- Payment webhooks are idempotent (provider event ID dedup in Redis + ledger unique constraint).
- Refund/cancellation races resolve through the same order-version CAS as §6:
  whichever transition wins the version, the money follows the state.
- Fraud/abuse: velocity rules at the gateway, device/account signals, courier
  GPS spoof checks (speed/teleport), restaurant order-padding detection.

## 14. Failure catalogue (selected)

| Failure | Behaviour |
| --- | --- |
| Restaurant never accepts | 90 s lease → auto-cancel with instant re-order prompt; auth released |
| Courier declines / no-show | Lease expiry → re-dispatch round; food-held timer escalates to support at +10 min |
| Courier app dies mid-delivery | Fix stream stops → order flagged; customer sees last-known + support can reassign a *second* pickup only with restaurant confirmation (food safety) |
| Payment webhook lost | Reconciler replays provider events by ID; ledger is the truth |
| City shard down | Neighbouring cell serves dispatch read-only; orders queue durably; no accepted order is lost |
| Region down | Front Door shifts to paired region; in-flight orders resume from replicated ledger (§16); tracking rebuilds from courier apps re-registering |
| Dinner-rush overload | Shed browse personalization first, then tracking frequency (5 s→15 s); **never shed order placement** — queue with 202 + status page |

## 15. The global operations dashboard

One screen for the planet (§9 of the Azure design has the pipeline):

- **Live counters:** sessions online, placements/s, orders by status
  (placed/preparing/on-the-way/delivered), couriers online & delivering,
  median ETA error, payment success rate — **per region and rolled up globally**.
- **How:** each region emits 1 s aggregates (not raw events) to a global
  Event Hubs → stream aggregation (e.g. Azure Stream Analytics / Functions) →
  Cosmos DB materialized counters → dashboard over WebSocket. Aggregation is
  count-preserving (sum of shards), so the global view is exact, not sampled.
- The lab's **Live dashboard** chapter is this screen over simulated traffic,
  including injecting a dinner rush, rain, and a region outage.

## 16. Scaling axes

1. **Stateless tiers** (gateway, catalog, order API) scale horizontally behind
   the load balancer — capacity is an autoscaler policy, not a purchase.
2. **Geographic cells:** a city is the unit of dispatch/tracking; a region is
   a bundle of cities. Failure blast radius = cell, then city, then region.
3. **Shard the ledger** by city within region; split hot cities (a capital at
   final whistle) before they hurt.
4. **Cache everything readable:** menus, restaurant cards, surge zones.
5. **Back-pressure:** durable queues between every async hop; load-shed order
   of sacrifices in §14.

## 17. Capacity summary

| Signal | Peak | Headroom rule |
| --- | --- | --- |
| Placements | 4,500/s | provision 2× dinner-minute burst |
| Browse reads | 135k/s | ≥98% cache hit or alert |
| Location writes | 88k/s | Redis cluster cells per city |
| Order events | 32k/s | bus partitions ≥ 3× peak consumers |
| Tracking fan-out | 70k reads/s | gateway nodes stateless, Redis pub/sub |
| Active orders at peak | 2.4M | fits in Redis live set (~2.4 GB) |

## 18. Security & compliance

OAuth2/OIDC + short-lived JWTs; per-actor scopes (courier sees only their
order's addresses); addresses encrypted at rest, masked in support tools;
PCI scope isolated to the payment service; data-residency pins order PII to
its home region (GDPR/DPDP-style), with only aggregates leaving the region.

## 19. Decisions log (the interview-ready version)

1. **Outbox over dual-writes** — accept-then-publish can duplicate a *notification*, never an *order*.
2. **Geo-first sharding** — the hot paths are geographic; user history is the cold path.
3. **Grid over trees for moving points** — O(1) upsert beats query elegance at 88k writes/s.
4. **Batched greedy over Hungarian at city scale** — near-optimal, O(pairs log pairs), explainable.
5. **Latest-fix-only in Redis, full stream in the lake** — tracking needs now; disputes need history; never confuse them.
6. **Authorize-then-capture** — rejection refunds become a non-event.
7. **Aggregates, not raw events, leave the region** — one exact global dashboard, residency intact.
