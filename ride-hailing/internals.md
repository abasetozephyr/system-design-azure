# Ride-hailing internals — data structures, algorithms, schemas and code

[`system-design.md`](system-design.md) says what the platform does and why.
This document says **how you would write it**: the record layouts, the indexes,
the algorithms with their complexities, the schemas, the Redis key space, the
write paths, and the exact place where each idea lives in the lab's code.

It is written for the moment after the whiteboard: you have agreed on cells,
leases and idempotency, and now someone has to write the code.

---

## Contents

1. The module map
2. Data structures, record by record
3. The indexes, and what one query costs
4. Algorithms, with pseudocode and complexity
5. Database schemas
6. The Redis key space
7. The stream and the lake
8. The hot path, function by function
9. The reconciler and exactly-once effects
10. What the lab implements, file by file
11. How to test it
12. Extending the lab

---

## 1. The module map

A production service is about twenty modules. This is the smallest set that is
still the design:

```
geo-service/            ingest, validate, index, expose candidates
  src/ingest.ts         the position endpoint and its validation
  src/index.ts          the cell index (upsert, query)
  src/cells.ts          cell registry, supply and demand aggregates
dispatch-service/       the batched assignment
  src/round.ts          one round: candidates → matrix → solve → offers
  src/lease.ts          the driver lease, compare-and-set, fencing
  src/offer.ts          offers with a TTL, declines, escalation
trip-service/           the single-writer state machine
  src/actor.ts          one actor per partition, mailbox, timers
  src/machine.ts        states, guards, transitions, version
  src/journal.ts        append, replay, snapshot
pricing-service/        surge and quotes
  src/market.ts         the clearing price per cell
  src/hysteresis.ts     enter, exit, hold, smoothing
  src/quote.ts          quotes with a TTL and a version
routing-service/        ETA and routes
  src/graph.ts          the road graph artifact
  src/search.ts         Dijkstra / A* / contraction hierarchy
  src/correct.ts        traffic and the correction model
payment-service/        authorise, capture, ledger, outbox
  src/settle.ts         the fare and the capture
  src/ledger.ts         double-entry rows
reconciler/             the repair loop, not a component of the request path
```

The rule that makes the module list useful: **every module above owns exactly
one of the three state machines** (§4.2 of the design) — the driver lease, the
cell aggregate, or the trip. A module that owns two of them is two modules.

---

## 2. Data structures, record by record

### 2.1 The driver record

```
DriverState (96 bytes, one cache line and a half)
  offset  size  field
  0       8     driverId            u64, dense, from a sequence
  8       4     latE7               i32: lat × 1e7 (37.7749 → 377749000)
  12      4     lngE7               i32: lng × 1e7
  16      2     heading             u16, degrees × 100
  18      2     speedKph            u16, km/h × 100
  20      2     accuracyM           u16, metres
  22      1     product             enum { economy, comfort, xl }
  23      1     status              enum { offline, online, offered, enroute, on_trip }
  24      8     lastPositionAt      epoch ms
  32      8     leaseTripId         u64, 0 when free
  40      8     leaseToken          u64, the fencing token
  48      8     leaseExpiresAt      epoch ms
  56      4     version             u32, bumped by every write
  60      4     cellId              u32, index into the cell registry
  64      2     acceptanceE3        u16, 0.000–1.000 × 1000
  66      2     ratingE2            u16
  68      4     reserved            padding to 72 — see below
```

Two decisions worth defending in a review:

- **Integers, not floats.** A coordinate as `i32 × 1e7` is exact to 1.1 cm and
  costs 4 bytes; a `double` is 8 bytes and cannot be compared for equality
  after a round trip. The same argument as integer ticks in the matching engine.
- **The lease lives in the record.** A separate lease table adds a second write
  and a second consistency problem on the 40 ms path. One record, one
  compare-and-set, one version.

The lab's `Driver` in `lab/src/engine/types.ts` is the same shape with readable
field names; `pos` is `{ x, y }` in metres instead of `latE7/lngE7`.

### 2.2 The cell registry

```
cells: Map<cellKey, Cell>
  cellKey   string "cx:cy" (production: the H3 index as a u64)
  Cell {
    supply      u32   idle drivers in the cell
    demand      u32   open requests in the cell
    etaP50      u16   seconds, an aggregate
    surgeE2     u16   multiplier × 100
    updatedAt   u64
  }

members: Map<cellKey, Set<driverId>>
```

Why a `Set` and not a linked list: a driver moves between cells, and the
operation that must be O(1) is **remove from the old cell**, not iterate. A set
with a hash of a 64-bit id gives insert O(1), remove O(1), iterate O(n).

Why the index holds the **latest** position and not a queue: dispatch asks
"who is near", never "where were you". A queue would let a replay dispatch a
car from where it was forty seconds ago.

The lab: `GridIndex` in `lab/src/engine/geo.ts` — `places: Map<id, {pos, cell}>`
plus `cells: Map<key, Set<id>>`, and `upsert` that moves a point between cells
without leaving a ghost. The test `moves a point between cells without leaving a
ghost` pins exactly that.

### 2.3 The top-k candidate heap

Ring search returns a set; dispatch needs the best 20 by a cost that is not the
sort key of any index. So the last step is a **bounded max-heap**:

```
keep the k best of n:
  for each candidate:
    if heap.size < k: push (cost, id)
    else if cost < heap.max: replace the max
  → O(n log k) time, O(k) memory
```

`n` is 40–60 and `k` is 20, so the difference from a full sort is small — but
the bounded heap is the reason the candidate set can grow without the cost
growing, which matters when a suburb expands to ring 6.

The lab sorts and slices (`scored.sort(...).slice(0, 20)`) because 60 items do
not justify a heap; the comment in `candidatesFor` says what a production path
would do instead.

### 2.4 The offer book

```
offers: Map<offerId, Offer>
Offer {
  offerId, tripId, driverId      u64 each
  costE3                          the cost the offer was ranked by
  expiresAt                       epoch ms, 10–15 s away
  state                           outstanding | accepted | declined | expired
}

byExpiry: MinHeap<(expiresAt, offerId)>     // the TTL sweeper
byTrip:   Map<tripId, offerId[]>            // the escalation ladder's history
```

Two structures for two questions: "what expired" is a heap, "what happened to
this trip" is a map. A single sorted set in Redis does both (`ZADD` by expiry,
`ZRANGEBYSCORE` to sweep), which is why the production shape is a sorted set —
the lab keeps a plain array because a cell's offers are tens.

### 2.5 The lease table

```
lease(driverId, expectedVersion, { tripId, token, expiresAt }) → ok | taken | stale
```

The operation is one compare-and-set:

```
if current.version != expectedVersion: return stale
if current.status not in {online}:     return taken
current = { ...current, status: 'enroute', leaseTripId, token: nextToken(),
            leaseExpiresAt: now + 45_000, version: current.version + 1 }
return ok
```

`nextToken()` is a monotonic counter, **not random**, so a later writer's token
is provably larger and a late message can be rejected by comparison:

```
apply(driverId, token, change):
  if token < current.leaseToken: reject  // a stale writer
  if driverId != current.leaseTripId: reject
  apply the change
```

A random token cannot be ordered; a counter can. That is the whole point of a
fencing token, and it is the answer to "what if the network delays the release
of trip A until after trip B has started".

The lab: `Dispatch`'s driver ids and `CitySim.dispatchRound`, where a driver's
status is re-checked before the assignment is applied, and `Trip.leaseToken` on
the trip side.

### 2.6 The trip actor

```
Mailbox: a bounded MPSC queue per partition (not per trip)
Actor state per trip:
  tripId, state, version, driverId, leaseToken, timestamps
  history: appended to the journal, not held in memory past a snapshot
```

One thread owns a partition of trips; each trip is a small object in a map. The
mailbox is per **partition**, not per trip, because millions of queues cost more
than millions of objects. A command is `(tripId, event, expectedVersion)`; the
actor looks up the trip, applies the transition, appends the result.

```
on command:
  trip = trips[tripId]
  if command.expectedVersion != trip.version: reply stale; return
  next = TRANSITIONS[command.event][trip.state]
  if next is null: reply illegal; return
  trip.state = next; trip.version += 1
  journal.append({ tripId, seq: ++trip.seq, event, from, to, at, payload })
  reply ok
```

The lab: `Trip` in `lab/src/engine/trip.ts` — the same table, the same version
guard, and the same ordered `history`, with a test for a stale writer and one
for an illegal transition.

### 2.7 The timer wheel

Trip deadlines are not `setTimeout`; they are a **hierarchical timing wheel**:

```
wheels: 6 levels, 64 slots each → 64^6 ms ≈ 20 years of range at 1 ms resolution
insert(deadline, tripId): the slot = (deadline >> (level × 6)) & 63
tick(nowMs): cascade the current slot into the finer wheel, fire due timers
```

A wheel gives O(1) insert and O(1) amortised per tick, against a heap's
O(log n). A trip actor handles maybe 100k deadlines per second across a
partition; a heap would be fine, a wheel is cheaper and it is what a Java or
C++ service would do.

Persistence: the wheel is rebuilt from the journal's open trip set on replay, so
a restart schedules every open deadline again. **The timer is not state; the
deadline in the trip is state.**

### 2.8 The journal and snapshots

```
segment-000123.log     append-only, 64 MB, CRC per record, fsync by group commit
snapshot-000120.bin    the actor's map at sequence 120,000,000
```

Recovery is: load the newest snapshot, replay the segments after it, serve.
Group commit batched every 1–2 ms turns 25M trip writes a day into a few
thousand fsyncs a second with no visible latency cost.

The lab has no journal (it is a browser); `Trip.history` is the in-memory
version of the same thing, and `engine.test.ts` asserts that a replayed command
sequence produces the same history.

### 2.9 The idempotency store

```
idempotency(key) → { status, responseHash } with a 24 h TTL
```

Two uses, and they are different:

- **Request dedupe.** `POST /rides` with `Idempotency-Key` returns the first
  response for a replay. The stored value is the response, not a lock.
- **Effect dedupe.** `capture(tripId, version)` is idempotent by the pair, so a
  retried capture cannot charge twice. No store needed: the ledger's unique
  index is the dedupe.

The lab's analogue is the trip version: a transition with the wrong version is
refused rather than applied twice.

### 2.10 Surge state per cell

```
SurgeState { multiplierE2, inSurge, sinceMin, lastUpdatedAt }
```

Four fields because of the four rules: the multiplier, whether the cell is in
surge, how long it has been there (the minimum hold), and when it was computed
(so a stale pricing service can decay it).

The lab: `SurgeState` and `applyHysteresis` in `lab/src/engine/pricing.ts`, with
the enter/exit/hold logic that the design's §11.3 states and a test that a
1.02× reading does not end a surge inside its hold.

---

## 3. The indexes, and what one query costs

| Structure | Insert | Query (radius r) | Memory | Where it wins |
| --- | --- | --- | --- | --- |
| Uniform grid | O(1) | O((2r/s)²) cells, all points in them | one map entry per point | moving points, sharded by cell |
| Geohash prefix | O(1) | 9 prefixes for one ring, 25 for two | a string key per point | a key-value store as the index |
| Quadtree | O(log n) | O(log n + k) | a node per 8 points | skewed density, static points |
| H3 hexagon | O(1) | (3k² + 3k + 1) cells for ring k | a u64 key per point | uniform neighbours, pricing |
| R-tree / S2 | O(log n) | O(log n + k) | ~40% overhead | polygons, places, very large n |

The arithmetic that decides it: at 2.5M writes a second, an index whose insert
is O(log n) performs 21 comparisons per write; the grid performs one map
write. That is 52M comparisons a second of pure overhead, which is why the
dispatch index is a grid and the quadtree is only used for slow data.

The query cost in the lab's own measurement (Geo index chapter, 1,200 points,
900 m radius): grid 259 points scanned / 21 cells, quadtree 183 / 69 nodes,
hexagons 224 / 37 cells. All three return the same drivers — the difference is
the work.

---

## 4. Algorithms, with pseudocode and complexity

### 4.1 One-to-many ETA (the inversion that makes dispatch affordable)

```
etasFrom(pickup):
  source = nearestNode(pickup)
  dist = dijkstra(source)          // 425 nodes in the lab; 2M edges in a city
  for each candidate driver d:
    eta[d] = dist[nearestNode(d.pos)] + walk(pickup, d.pos)
```

Complexity: one O(E log V) search per **request**, not per pair. With V = 425
in the lab that is ~2k relaxations; in a city of 2M edges a contraction
hierarchy answers the same in ~0.2 ms because it explores hundreds of nodes
instead of millions.

`CityRouter.etasFrom` in `lab/src/engine/eta.ts` is this function exactly; the
dispatch round calls it once per pickup.

### 4.2 Dijkstra with a binary heap

```
dist[] = ∞; dist[source] = 0; push(source, 0)
while heap not empty:
  (u, du) = popMin()
  if seen[u] continue
  seen[u] = true
  for (v, w) in adj[u]:
    if du + w < dist[v]: dist[v] = du + w; push(v, dist[v])
```

O((V + E) log V) with a heap, O(V²) with a matrix. The lab uses the heap; the
production router uses a contraction hierarchy, which is the same Dijkstra run
on a graph with shortcut edges and a bidirectional meet in the middle.

### 4.3 Contraction hierarchies, in one paragraph

Preprocess: repeatedly remove the "least important" node and add a shortcut
edge between its neighbours if the removed node was on the shortest path. A
query is a bidirectional Dijkstra on the remaining core plus the shortcuts, and
it touches thousands of nodes instead of millions. The price is a nightly
preprocessing job per map release — which is why the graph is an artefact, not a
live service.

### 4.4 Map matching (turning noisy GPS into a road position)

```
candidates = the 5 nearest edges, each with a projection distance
score(path) = Σ emission(edge | point) + Σ transition(edge → edge)
Viterbi over a 5-wide lattice, 3–5 points of history
```

This is the algorithm behind "the car is on Elm Street, not in the building next
to it". It is a hidden Markov model solved with Viterbi, and its cost is linear
in the number of points and constant in the lattice width.

### 4.5 Position smoothing

A Kalman filter with a constant-velocity model, or a simpler exponential
smoother for display:

```
x' = α·x + (1 − α)·x_prev      with α ≈ 0.4 for 1 Hz updates
```

The filter also produces the **speed estimate** that the sanity check in §7.2 of
the design uses to reject a teleport.

### 4.6 The batched assignment: greedy

```
pairs = all (rider, candidate) with cost
sort pairs by cost
for pair in pairs:
  if rider assigned or driver taken: continue
  assign(pair)
```

O(P log P) where P = riders × candidates. In the lab's Dispatch chapter with 14
riders and 60 cars, P = 280 and the result is 14 assignments.

### 4.7 The batched assignment: Kuhn–Munkres

```
build an n × n matrix, n = max(riders, distinct drivers)
  cost[r][d] = the pair cost, or REJECT if not a candidate or over the ETA bound
hungarian(matrix) → driver index per rider
```

The algorithm is the shortest augmenting path formulation with potentials:
O(n³). For a cell's batch of 30 riders against 40 cars, n = 40, which is 64k
operations — microseconds.

The detail that is easy to get wrong, and that this kit got wrong in its first
version: **the columns are the whole driver pool, not one rider's candidate
list.** If the columns are per rider, the same car can be chosen by two riders
at different column indices, and the "optimum" is neither optimal nor feasible.
`byOptimal` in `lab/src/engine/dispatch.ts` builds a union of driver ids and a
padded matrix, and the test `never assigns a driver twice` pins it.

### 4.8 The auction

```
rank candidates by cost, take k = 3
for offer in ranked:
  send(offer); wait up to TTL
  if accepted: assign; break
```

O(k) offers per rider, and the interesting metric is **offers per match**, not
time: a city with picky drivers uses 2–3× the offers for the same rides. The lab
simulates acceptance with each driver's historical acceptance rate, so the
auction's extra offers are visible in the table.

### 4.9 The surge equilibrium

```
demand(p) = a − b·(p − p0)
supply(p) = s + e·(p − p0)
p* = p0 + (a − s) / (b + e)
multiplier = min(cap, p* / p0)
```

`solveSurge` in `lab/src/engine/pricing.ts`. The two constants are the product:
how many dollars remove all demand, and how many dollars double the supply. A
city with an inelastic demand curve clears at a higher multiplier, which is the
honest explanation of why two cities surge differently at the same ratio.

### 4.10 Hysteresis

```
if not in surge and m >= 1.2: enter, hold ≥ 3 min
if in surge and m <= 1.1 and held ≥ 3 min: exit
otherwise: keep the state
```

The state is four fields (§2.10), and it is what makes a multiplier a product
rather than a signal.

### 4.11 Consistent hashing for city placement

```
slot(cityId) = ring[hash(cityId) mod 2^32]     with 200 virtual nodes per shard
```

Cities are heavy and few (12,000), so a plain modulo would move every city when
a shard is added. Virtual nodes spread the movement to 1/N of the cities, which
is the difference between a rebalancing afternoon and a rebalancing week.

### 4.12 A token bucket per rider

```
allow(now):
  tokens = min(capacity, tokens + (now − last) × rate)
  last = now
  if tokens >= 1: tokens −= 1; return true
  return false
```

One bucket per rider and one per device, in local memory per gateway, with a
periodic sync — the same design as the rate-limiter kit, applied to the request
path rather than the API.

### 4.13 Idempotent effects

```
capture(tripId, version):
  insert into ledger (trip_id, version, amount, state) on conflict do nothing
  if inserted: call the provider with key = tripId:version
  else: return the stored result
```

Two layers: the ledger's unique index dedupes the effect, and the provider's
idempotency key dedupes the charge. Either alone is insufficient: a crash
between the row and the call needs the provider key, and a redelivery after the
call needs the row.

---

## 5. Database schemas

### 5.1 Trips (Cosmos DB, partition `cityId`, then trip id)

```sql
-- conceptual DDL: Cosmos DB is schemaless, but a schema is still a contract
TRIPS (
  trip_id        string  PRIMARY KEY,           -- ULID: time-sortable
  rider_id       string,
  driver_id      string,
  product        string,
  city_id        string,                        -- partition key prefix
  state          string,
  version        int,
  pickup_lat     int,  pickup_lng  int,         -- × 1e7
  dropoff_lat    int,  dropoff_lng int,
  quote_id       string,
  quoted_price   decimal,
  final_fare     decimal,
  currency       string,
  requested_at   timestamp,
  accepted_at    timestamp,
  started_at     timestamp,
  ended_at       timestamp,
  cancel_reason  string,
  lease_token    long,
  ttl            int                            -- 30 days hot, then archived
)
```

A Cosmos container with `partitionKey = /city_id` and a synthetic key of
`city_id + bucket` for the New Year case, so one city's 30× write rate spreads
over partitions instead of hitting one.

### 5.2 The active-trip constraint (SQL)

```sql
CREATE UNIQUE INDEX one_active_trip_per_rider
  ON trips (rider_id)
  WHERE state IN ('requested','searching','accepted','arrived','in_progress');

CREATE UNIQUE INDEX one_active_trip_per_driver
  ON trips (driver_id)
  WHERE state IN ('accepted','arrived','in_progress');
```

A partial unique index is the cheapest distributed invariant there is: it turns
a race into a constraint violation, which the service turns into `active_trip_exists`.

### 5.3 Trip events (append-only)

```sql
CREATE TABLE trip_events (
  trip_id   text,
  seq       bigint,
  at        timestamptz,
  kind      text,          -- requested, offered, accepted, arrived, started, ...
  actor     text,          -- rider | driver | dispatch | system
  payload   jsonb,         -- what the customer was shown, not today's values
  PRIMARY KEY (trip_id, seq)
);
```

The `payload` rule is the one that matters: it stores the **quoted price, the
surge version and the route version that were shown**, because a dispute in
three years cannot be recomputed from today's rule set.

### 5.4 Ledger (double entry)

```sql
CREATE TABLE ledger_entries (
  entry_id      bigserial PRIMARY KEY,
  trip_id       text NOT NULL,
  trip_version  int  NOT NULL,
  account       text NOT NULL,             -- rider | driver | platform | tax
  amount        numeric(12,2) NOT NULL,    -- signed
  currency      char(3) NOT NULL,
  state         text NOT NULL,             -- AUTHORISED | CAPTURED | REFUNDED
  provider_ref  text,
  created_at    timestamptz NOT NULL,
  UNIQUE (trip_id, trip_version, account)
);
```

The unique index is the exactly-once guard. Every trip's rows sum to zero:

```sql
SELECT trip_id, SUM(amount) FROM ledger_entries GROUP BY trip_id HAVING SUM(amount) <> 0;
```

That query is the daily reconciliation's first check, and it must return nothing.

### 5.5 Positions (time series, partitioned)

```sql
CREATE TABLE positions (
  city_id    text,
  day        date,
  driver_id  text,
  ts         timestamptz,
  lat        int,
  lng        int,
  speed_kph  smallint,
  accuracy_m smallint,
  PRIMARY KEY ((city_id, day), driver_id, ts)
) PARTITION BY (city_id, day);
```

Partitioned by `(city, day)` so a retention job is a drop, a query is a
time window in one city, and residency is enforced by the partition's home.

### 5.6 Fares and rule sets

```sql
CREATE TABLE fare_rules (
  city_id       text,
  version       int,
  effective_from timestamptz,
  base_fare     numeric, per_km numeric, per_min numeric,
  minimum_fare  numeric, tax_rate numeric, currency char(3),
  PRIMARY KEY (city_id, version)
);

CREATE TABLE fares (
  trip_id      text PRIMARY KEY,
  rules_version int NOT NULL,
  surge_e2     int NOT NULL,
  route_version text,
  meters       int, seconds int,
  base numeric, distance numeric, time numeric, surge numeric,
  tolls numeric, tax numeric, total numeric,
  computed_at  timestamptz
);
```

A fare stores its **inputs' versions**, not just its output: that is what makes
"why did this cost $19.40" answerable years later.

### 5.7 Outbox (the bridge from the transaction to the stream)

```sql
CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  aggregate_id text NOT NULL,          -- trip_id
  seq          bigint NOT NULL,
  payload      jsonb NOT NULL,
  published_at timestamptz,
  UNIQUE (aggregate_id, seq)
);
```

Written in the same transaction as the trip; a publisher reads unpublished rows
in order and marks them. Without it, "the row committed but the event did not"
is a permanent inconsistency that no reconciler can see.

---

## 6. The Redis key space

| Key | Type | TTL | Why |
| --- | --- | --- | --- |
| `d:{driverId}` | hash | 45 s (refreshed) | position, status, lease token, version |
| `c:{cell}:idle` | set | none | idle driver ids in the cell |
| `c:{cell}:supply` | string (int) | none | a counter for the ops map and pricing |
| `c:{cell}:demand` | string (int) | none | open requests in the cell |
| `o:{offerId}` | hash | 15 s | the offer, its cost and its deadline |
| `o:due` | zset | none | offers by expiry: `ZRANGEBYSCORE` is the sweeper |
| `q:{quoteId}` | hash | 120 s | the quote a rider was shown |
| `surge:{hex}` | hash | 10 min | multiplier, in-surge, since, version |
| `idem:{key}` | string | 24 h | the stored response for a replayed request |
| `lease:{driverId}` | string | 45 s | the lease, when it lives apart from `d:{driverId}` |

Two rules for the key space, both learned from incidents:

1. **A TTL on everything that can be rebuilt, and on nothing that cannot.** A
   driver's lease has a TTL because a dead phone must free a car; a trip never
   lives in Redis because a lost trip is a lost payment.
2. **No `KEYS`, no `SCAN` on the request path.** The expiry sweeper reads
   `o:due` by score; everything else is a point read by id.

### 6.1 The atomic operations

```
-- accept an offer, the linearization point
WATCH o:{offerId}
if HGET(o, state) != 'outstanding': UNWATCH; return expired
MULTI
  HSET o:{offerId} state accepted
  HSET d:{driverId} status enroute leaseTripId {tripId} leaseToken {token}
  ZREM o:due {offerId}
EXEC
-- EXEC returns nil if the offer moved: the accept is stale, not a second accept
```

That `WATCH/MULTI/EXEC` is the whole of §13.2 in one place, and it is also why
the lab models the lease with a version instead: the same guarantee, expressed
as a compare-and-set.

---

## 7. The stream and the lake

```
Event Hubs:  trip-events     partition key = city_id         7-day retention
             driver-positions partition key = cell_id       1-day retention
             ops-metrics      partition key = city_id      3-day retention

Blob/Fabric: breadcrumbs/date=YYYY-MM-DD/city=…/hour=…/*.parquet
             trips/date=…/*.parquet                    (nightly CDC)
```

Partition keys are the design's shard key, not a random id: a trip's events
must be ordered, and a city's analytics must be one partition scan. A stream
partitioned by `tripId` would make "the city's ETA curve" a scatter-gather.

Parquet layout for breadcrumbs: sorted by `(driver_id, ts)`, dictionary-encoded
`driver_id`, delta-encoded timestamps, and the sampled 1/15 s cadence. That is a
10–20× compression against row storage, and it is what makes 52 TB over three
years affordable.

---

## 8. The hot path, function by function

### 8.1 One dispatch round

```
dispatchRound(cellShard):
  idle = cells.idleDrivers(cellShard.cells)            // memory, O(n_idle)
  surge = pricing.forCells(cellShard.cells)             // cached, per minute
  batch = openRequests(cellShard, limit = 40)          // the last 2 s of demand
  for request in batch:
    candidates[request] = geo.candidates(request, idle) // ring search + one ETA search
  matrix = buildCostMatrix(batch, candidates, weights)  // r × d
  solved = strategy.solve(matrix)                       // Hungarian or greedy
  for (request, driver) in solved:
    lease = leases.cas(driver, expectedVersion, tripId)
    if lease != ok: reoffer(request); continue          // the race's loser
    trips.accept(request.tripId, driver, lease.token)    // the durable write
    offers.close(driver); push.driverAssigned(...)
```

Every line is a function that exists in the lab: `cells` is `GridIndex`,
`candidates` is `CitySim.candidatesFor`, `matrix` is `buildMatrix`, `solve` is
`byOptimal` / `byBatchedGreedy`, and `leases.cas` is the status check with a
version in `dispatchRound`.

### 8.2 The accept path

```
POST /v1/driver/offers/{offerId}/accept:
  if idempotencyKey seen: return the stored response        // 1 map read
  offer = offers.get(offerId)                                // memory
  if offer is null or expired: return 409 expired
  lease = leases.cas(offer.driverId, offer.driverVersion, offer.tripId)
  if lease == taken: return 409 taken                        // another trip won
  trip = trips.get(offer.tripId)
  result = trip.send('assign', now, offer.tripVersion, driverId, lease.token)
  if result == stale: leases.release(lease); return 409 stale
  publish(tripEvent('accepted'))
  return 200 { trip, driver, route }
```

The two failure replies are the two races: `taken` is another trip winning the
car, `stale` is a trip that has moved on (a cancel). Both are correct answers;
neither is a 500.

### 8.3 The trip transition

```
send(event, now, expectedVersion, driverId?, leaseToken?):
  if expectedVersion defined and != this.version: return stale
  next = TRANSITIONS[event][this.state]
  if next is undefined: return illegal
  this.state = next
  this.version += 1
  this.history.push({ at: now, event, from, to, version: this.version })
  return { applied: true, from, to }
```

### 8.4 The settlement

```
settle(trip):
  fare = computeFare(trip.route, trip.seconds, fareRules.at(trip.city),
                     trip.surge, trip.tolls)
  row = ledger.insertOnce(trip.id, trip.version, fare)      // unique index
  if row.inserted:
    outcome = provider.capture(trip.paymentRef, fare.total, key = f"{trip.id}:{trip.version}")
    ledger.markCaptured(row.id, outcome.ref)
  emit(receipt, earnings, tax)
```

`insertOnce` is the idempotency; `capture`'s key is the second layer; the
outbox is how the receipt survives a crash between them.

---

## 9. The reconciler and exactly-once effects

The reconciler is a pure function from durable state to a desired state,
repeated every 30 s per partition:

```
for each open trip:
  if state == searching and now - requestedAt > 90s: send('give_up')
  if state == accepted and lease expired: re-dispatch or cancel
  if state == in_progress and no position for 5 min: flag for ops
  if state == completed and no fare: settle
  if state == settled and no ledger rows: replay the outbox
for each ledger row without a provider ref: query the provider by key
```

Three properties make it safe to run at any time: every step is idempotent,
every step is derived from durable state (never from memory), and every step
has a bound (it never creates a trip, only finishes or closes one).

This is why the design has no distributed transaction: a single-writer actor
plus an idempotent repair loop is cheaper and more available than two-phase
commit, and it fails in a way that is visible (a trip that is open too long)
rather than in a way that blocks (a lock held by a dead coordinator).

---

## 10. What the lab implements, file by file

| Production idea | Lab file | Function / type |
| --- | --- | --- |
| Road graph, arterials | `engine/city.ts` | `CITY`, `nearestNode`, `nodeAt` |
| Dijkstra, one-to-many ETA | `engine/eta.ts` | `CityRouter.etasFrom`, `fromNode` |
| Route reconstruction | `engine/eta.ts` | `CityRouter.route` |
| Grid index, in-place upsert | `engine/geo.ts` | `GridIndex.upsert`, `query`, `nearest` |
| Quadtree | `engine/geo.ts` | `QuadTree.insert`, `query` |
| H3-style hexagons | `engine/geo.ts` | `hexFromPoint`, `roundAxial`, `HexIndex` |
| Candidate ranking | `engine/sim.ts` | `CitySim.candidatesFor` |
| Cost matrix and weights | `engine/dispatch.ts` | `pairCost`, `buildMatrix` |
| Hungarian optimum | `engine/dispatch.ts` | `hungarian`, `byOptimal` |
| Batched greedy | `engine/dispatch.ts` | `byBatchedGreedy` |
| Auction with declines | `engine/dispatch.ts` | `byAuction` |
| Surge equilibrium | `engine/pricing.ts` | `solveSurge` |
| Hysteresis and smoothing | `engine/pricing.ts` | `applyHysteresis`, `smoothMultipliers` |
| Fare with versions | `engine/pricing.ts` | `computeFare` |
| Trip state machine | `engine/trip.ts` | `Trip.send`, `TRANSITIONS` |
| Lease and version guard | `engine/trip.ts` + `sim.ts` | `leaseToken`, `expectedVersion` |
| Cell aggregates | `engine/sim.ts` | `CitySim.updateCells` |
| Dispatch round | `engine/sim.ts` | `CitySim.dispatchRound` |
| Position ingest and coalescing | `engine/sim.ts` | `CitySim.tick`, `moveIdle` |
| Determinism | `engine/rng.ts` | `Rng` |
| The UI over the engine | `pages/*`, `ui/CityMap.tsx` | the chapters |

The lab deliberately omits four things a production service needs, and each
omission is a place to extend it: a durable journal (§2.8), a real timer wheel
(§2.7), a second region (§9 of the deployment design), and the payment provider
(§8.4).

---

## 11. How to test it

Four kinds of test, in the order they catch the most bugs:

**1. Invariants after every operation.** The most valuable test in this domain:
after each command, assert that no driver is on two trips, no trip has two
drivers, the book is not crossed (in the sibling designs), and the history's
versions are contiguous. The lab's `engine.test.ts` does this for the simulation
and the trip machine.

**2. Property tests.** Generate random commands and assert the invariants hold
and that a replay produces the same digest. Two runs of the same seed must
produce byte-identical histories; that is the determinism the matching engine
kit asserts, applied here to trips.

**3. Time-controlled tests.** The lab's clock is simulated seconds, so a 4-hour
trip timeout is a test that runs in microseconds. Never `sleep` in a test of a
timer; inject the clock.

**4. Fault injection.** Kill a shard mid-round, expire a lease, deliver a
capture twice, and assert the reconciler repairs it and the ledger stays
balanced. Every failure mode in the design's §16 should have one.

The lab's own suite (`cd ride-hailing/lab && npm test`) covers the router, the
three indexes, both assignment algorithms, the four strategies, the pricing
equilibrium and hysteresis, the fare, the trip machine and the simulation's
invariants.

---

## 12. Extending the lab

Four exercises, in increasing order of size, each of which is a real production
concern:

1. **Add a journal to the trip actor.** Append every transition to an in-memory
   log, add `snapshot()` and `replay()`, and a test that replaying the log
   produces the same trip states. This is the single most valuable extension:
   it turns the lab's in-memory history into the design's recovery.
2. **Add a second shard and a halo.** Partition the city's cells into two
   shards, replicate one ring of neighbours, and measure how many boundary
   requests fall back to a remote query. Then move the boundary to a river and
   watch the number fall.
3. **Add a driver decline policy.** Give each driver a declining probability
   that rises with the pickup ETA, then re-run the four strategies: the auction
   should win on match time, the optimal on total cost, and the gap between
   them should widen as drivers get pickier.
4. **Add a New Year.** A demand curve that multiplies by 20 for ten minutes in
   one district, with supply that does not move, and a chart of match rate,
   multiplier and give-ups. The lesson is that no amount of horizontal scaling
   helps, and that the forecast is the only lever that does.
