# Food delivery — Java internals

The data structures and algorithms behind `system-design.md`, in the terms a
Java engineer sizes them: what is stored, what each operation costs, and where
the same code lives in the lab (`lab/src/engine`, TypeScript) and in
[`FoodDeliveryEngine.java`](FoodDeliveryEngine.java) (Java 17, no dependencies —
`javac FoodDeliveryEngine.java && java FoodDeliveryEngine`).

## 1. Module map (hot paths only)

| Java type | Job | Lab twin |
| --- | --- | --- |
| `GridIndex` | courier candidates near a point | `engine/geo.ts` `GridIndex` |
| `OrderMachine` | legal transitions + optimistic version CAS | `engine/order.ts` |
| `KitchenQueue` | prep ETA from queue position (EWMA) | `engine/order.ts` |
| `Dispatch` (batched greedy + Hungarian reference) | match ready orders → couriers | `engine/dispatch.ts` |
| `RoadGraph` | Dijkstra/A* travel time | `engine/eta.ts` |
| `IdempotencyStore` | dedup `placeOrder` retries | `engine/order.ts` |
| `LatestFixStore` | newest courier fix per courier | `engine/sim.ts` |

## 2. The grid index — the dispatch workhorse

Uniform cells of ~250 m. `HashMap<CellKey, Set<Long>>` plus
`HashMap<Long, CellKey>` (reverse map so a moving courier leaves the old cell
in O(1)).

| Operation | Cost |
| --- | --- |
| upsert (location fix) | O(1) average |
| remove (courier goes offline) | O(1) |
| k-nearest query | ring expansion: visits cells until k candidates found; cost ∝ candidates scanned |
| radius query | cells intersecting the disc |

Why not a tree? A quadtree/geohash lookup is O(log n) *query* but every move
pays a delete+insert with rebalancing risk; at 88k fixes/s the grid's O(1)
upsert is the whole argument. Trees remain right for static points
(restaurants) — measured side-by-side in the lab's Geo chapter.

```java
// ring search: expand one cell at a time, stop when we have enough
List<Long> nearest(Point p, int k, double maxRadius) {
  for (double r = cellSize; r <= maxRadius; r += cellSize) {
    var found = query(p, r);
    if (found.size() >= k) return found;
  }
  return List.of();
}
```

## 3. Order state machine with optimistic concurrency

State lives in a DB row; every transition is:

```java
boolean transition(long orderId, long expectVersion, State next, Event e) {
  // UPDATE orders SET state=?, version=version+1
  // WHERE id=? AND version=?        -- CAS, one writer wins
  // + INSERT outbox(event) in the SAME transaction
}
```

Complexity: O(1). The version check is what makes restaurant-accept,
courier-pickup, payment-webhook and customer-cancel safe to race — exactly
one wins; losers re-read and either no-op (idempotent retry) or fail cleanly.
Illegal transitions (`DELIVERED → PREPARING`) throw before any SQL runs:
the transition table is data (`EnumMap<State, Set<State>>`), unit-tested
against §6 of the design.

## 4. Kitchen queue & prep ETA

Per restaurant: a FIFO `ArrayDeque<Ticket>` (or Redis list) of accepted,
not-ready orders. Prep ETA for the order at position *p*:

```
prepRemaining = p × ewmaSecondsPerTicket        // ewma ← 0.8·ewma + 0.2·observed
```

clamped to the restaurant's quoted prep time ± its historical error. O(1)
update per ticket completion; O(1) read per ETA publish. This is a
`PriorityQueue` in disguise only if you schedule by promise time — the
production scheduling variant orders the kitchen by promised slot, hence a
heap keyed on `readyBy`; the lab models the FIFO form.

## 5. Dispatch algorithms

Cost of assigning courier *c* to order *o* (all in seconds, weights tuned per market):

```
cost(o,c) = w1·eta(c→restaurant) + w2·wait(o) + w3·eta(restaurant→customer(c-zone))
          − w4·acceptance(c) − w5·fairness(c)
```

| Strategy | Cost | When |
| --- | --- | --- |
| Greedy nearest (arrival order) | O(orders × K) | never at rush hour — starves late orders |
| **Batched greedy** (production) | O(P log P), P = pairs | every 3–5 s per city cell; global cheapest pair first |
| Hungarian (Kuhn–Munkres) | O(n³) | small batches/reference; lab compares |
| Auction (offer top-3) | offers ≈ 1–3/match | contractor markets where declines are normal |

All four consume the *same* cost matrix — the lab's Dispatch chapter holds the
matrix fixed and varies only the strategy, so the difference is measured, not
argued. The Java file implements batched greedy + Hungarian (e-maxx potentials
formulation, verified against brute force in its self-test).

## 6. Road-graph ETA

City graph with per-edge live speed factors. Point-to-point travel time:
**Dijkstra with a binary heap** — O((V+E) log V) — or A* with a haversine
heuristic for the interactive path. Production adds contraction hierarchies;
the lab's graph is small enough for Dijkstra (measured in Geo & ETA).
Invariant the tests assert: routed ETA ≥ straight-line ETA always (any
shorter "route" is a bug, e.g. a negative or stale edge weight).

## 7. Idempotency & dedup stores

- `placeOrder`: Redis `SET idem:{userId}:{key} → orderId NX EX 86400`.
  First writer creates; retries read back the same `orderId`. Bounded memory
  via TTL — the 24 h window is a product decision, not a correctness one
  (after 24 h a replayed key is a new order; clients generate keys per checkout).
- Payment webhooks: provider event ID as the Redis key + unique constraint in
  the ledger — belt and braces, because money.
- Internally this is a bounded hash set with expiry: O(1) check-and-set.

## 8. Latest-fix store & the location stream

`HashMap<courierId, Fix>` in Redis (`courier:{id}:fix`, TTL 30 s): overwrite
per fix, O(1). The append-only full stream goes to Event Hubs → lake; replay
rebuilds aggregates but **the live map never reads history**. Sizing:
350k couriers × ~120 B ≈ 42 MB per region — trivially cacheable, which is
exactly why it must not live in the OLTP database.

## 9. Consistent hashing for the tracking gateway

Tracking nodes subscribe to city cells; clients connect to any node.
Courier fixes are published to the cell's topic; nodes owning that cell
fan out. Ownership via consistent hashing (ring + virtual nodes) so a node
loss remaps ~1/N of cells. The lab's Scale chapter counts these nodes from
the in-flight order rate; `internals` of the notification kit has the ring
implemented in Java if you want the twin.

## 10. Record layouts (byte budgets)

| Record | Fields | ≈ bytes |
| --- | --- | --- |
| Order row | ids, restaurant, customer, address ref, state, version, money, timestamps | 2 KB with lines |
| Courier fix | id, lat, lng, speed, heading, ts | 48 B binary / 200 B JSON |
| Dispatch offer | orderId, courierId, cost, lease expiry | 64 B |
| Kitchen ticket | orderId, promisedAt, items count | 48 B |

## 11. Redis key space (production sketch)

| Key | Type | TTL | Writer |
| --- | --- | --- | --- |
| `menu:{restaurantId}` | hash/string | 5 min | catalog warmer |
| `courier:{id}:fix` | string (packed) | 30 s | ingest |
| `cell:{city}:{cx}:{cy}` | set of courierIds | — | ingest (move = delete+add) |
| `lease:order:{id}` | string NX | 120 s | dispatch |
| `idem:{user}:{key}` | string | 24 h | order API |
| `kitchen:{restaurantId}` | list | — | restaurant service |
| `rate:{userId}:{minute}` | counter | 70 s | gateway |

## 12. Where to read next

`system-design.md` §8–§11 for why these choices; the Dispatch and Geo & ETA
lab chapters to measure them; `azure-deployment-design.md` §5 for how each
structure maps to a managed Azure service.
