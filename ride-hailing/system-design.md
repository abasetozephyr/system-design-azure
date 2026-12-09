# Ride-hailing at global scale — system design

How a ride request becomes a driver at the kerb, a trip, a payment and a
receipt — for 25 million trips a day, eight million drivers online, and a
dispatch decision that has to be made in under a second inside a city cell while
the whole platform is a hundred thousand processes across a dozen regions.

This document is the written design. It is deliberately arithmetic-first: every
number used later is derived once, here, and then reused. §3 is the source of
truth for capacity; §16 is the source of truth for what breaks.

The companions:

- `internals.md` — the code-level companion: record layouts, indexes, the
  algorithms with complexity, the schemas, the Redis key space and the hot path.
- `azure-deployment-design.md` — the same design as a deployment, reviewed
  against the five Well-Architected pillars.
- `azure-ride-flow.html` — the interactive request flow, resource by resource.
- `lab/` — a runnable city: real spatial indexes, four dispatch strategies, a
  real trip state machine, and a live map.

---

## Contents

1. The problem: one ride, second by second
2. Requirements
3. Estimation: the numbers everything else is sized from
4. The domain model
5. The architecture at a glance
6. The request path end to end
7. Location: where is everybody, right now
8. Spatial indexing: finding the near drivers
9. Dispatch: turning supply and demand into pairs
10. ETA: the number that is quoted and the number that is true
11. Pricing: surge as a market, not a multiplier
12. The trip state machine
13. Concurrency: one driver, one trip
14. Data model and storage
15. Realtime delivery to the phone
16. Failure: the catalogue and what each failure costs
17. Scaling: cells, shards and the multi-region shape
18. Security, privacy and trust
19. Observability and SLOs
20. Cost
21. The Azure mapping
22. The interview playbook
23. Decisions log
24. Contracts
25. Worked examples

---

## 1. The problem: one ride, second by second

A ride looks simple from the phone and is, at every layer, a distributed
systems problem with a deadline.

```
20:14:02.310  rider taps "Confirm pickup"
20:14:02.480  request accepted by the platform, a trip id exists
20:14:03.100  three drivers have been offered the ride
20:14:09.640  one of them accepts
20:14:09.650  the rider sees a name, a plate and a moving car
20:14:16.020  the driver is en route; ETA 4 min
20:14:41.900  driver arrives at the pickup point
20:14:58.300  rider boards, trip starts
20:15:14.000  the car moves; the route is recalculated twice
20:26:52.400  the car arrives; trip ends
20:26:52.410  the fare is computed and the card authorised
20:26:53.900  the receipt arrives; the driver is free again
```

Every timestamp above is a different subsystem, and each of them is a place
where the answer can be wrong in a way the customer notices:

| Moment | What must be true | The distributed-systems problem behind it |
| --- | --- | --- |
| Tap to ack | The tap is never lost or doubled | Idempotency, retries, offline queue on the phone |
| Ack to offer | A driver within reach is chosen, not just a driver | Spatial index freshness, ETA accuracy |
| Offer to accept | Exactly one driver wins, exactly one rider is told | Lease and fencing token on the driver, CAS on the trip |
| Match to pickup | The rider and driver see the same state | Read-your-writes on trip state, realtime push |
| In trip | The ride is priced and routed honestly | Route recalculation, traffic, fare rules by jurisdiction |
| Trip end | Money moves once and only once | Payment idempotency, ledger, outbox |
| After | The record survives a dispute for years | Immutable event log, retention, data residency |

The design that follows exists to make those seven rows true at 3,000 requests
a second, while a city's supply is collapsing because it started raining.

### The two loops

Everything in this document is one of two loops.

**The real-time loop** — sub-second, in memory, per city. Driver positions
arrive, a request arrives, a candidate set is computed, a driver is offered the
ride. Nothing in this loop may take a network round trip to a database. If it
does, the platform is down while every machine is up.

**The record loop** — seconds to minutes, durable, per trip. Trip events,
positions, fares, payments, receipts. It is allowed to lag. It is not allowed to
lose or duplicate money. Every design decision about a queue, a database or a
region is really a decision about which loop a piece of state belongs to.

The most common system design mistake in this problem is putting the real-time
loop's state in the record loop's storage. §7 and §9 are about not doing that.

---

## 2. Requirements

### 2.1 Functional

| # | Requirement | Notes |
| --- | --- | --- |
| F1 | A rider requests a ride from A to B, with a vehicle tier | tier changes candidate set and price, not the flow |
| F2 | The platform quotes a price and a pickup ETA before confirmation | a quote is a promise with a TTL, not a database row |
| F3 | The platform finds and offers the ride to nearby available drivers | the core dispatch problem |
| F4 | A driver accepts or declines; the rider sees one driver at a time | or several on a broadcast (see §9.5) |
| F5 | Both sides see live positions, ETA and trip state until completion | 6M concurrent sessions |
| F6 | The trip is routed turn by turn and re-routed on deviation | routing is a service, not a client library |
| F7 | The fare is computed from time, distance, base, surge and tolls, then charged | rules vary by city and by product |
| F8 | Cancellations are possible at every stage, with a policy per stage | the state machine in §12 owns it |
| F9 | A receipt, a rating and a history are available afterwards | asynchronous, allowed to lag |
| F10 | Drivers go online and offline, receive offers and see their earnings | driver supply is the true product |
| F11 | Operations can see city state live: supply, demand, ETA, surge | this is how a city is run |
| F12 | Trust and safety: identity, masked contact, trip share, SOS | a safety incident is a product outage |

### 2.2 Non-functional

| # | Requirement | Target | Why this number |
| --- | --- | --- | --- |
| N1 | Request accepted | p99 < 300 ms, in-region | above that the app looks broken and riders retry |
| N2 | First offer to a driver | p95 < 1.5 s | the rider must believe the system is working |
| N3 | Match (an acceptance) | p50 < 15 s, p95 < 60 s | inside the 2-minute cancellation grace |
| N4 | Position update visible to the other side | p95 < 2 s, p99 < 5 s | a car that jumps is a trust problem |
| N5 | Driver location ingest | 2.5M writes/s at peak | §3 |
| N6 | Dispatch decisions | 3,000/s at peak, 12,000/s burst | §3 |
| N7 | Trip state durability | RPO 0 in-region, RPO ≤ 5 min cross-region | a lost trip is a lost payment |
| N8 | Availability | 99.99% for the request path, 99.9% for receipts | the request path is the product |
| N9 | Money correctness | exactly-once effects, reconcilable daily | a double charge is a regulatory event |
| N10 | Data residency | trip and identity data stay in the country of the trip | a legal constraint, not a preference |
| N11 | Fairness | no rider starves; offers spread across the fleet | a starving rider is churn |
| N12 | Cost | gross margin per trip survives surge | unit economics are a design input |

### 2.3 Explicitly out of scope

Route planning for shared rides (pooling) as a product; driver onboarding and
background checks beyond their effect on the dispatch path; the ML that predicts
demand (only its output and its latency budget are here); maps tile rendering;
the ad and marketing systems. Each is a design of its own; §22 says which ones
an interviewer will pull you into.

---

## 3. Estimation: the numbers everything else is sized from

### 3.1 Product numbers

| Quantity | Value | Derivation |
| --- | --- | --- |
| Trips per day | 25,000,000 | the product |
| Registered riders | 150,000,000 | ~6 trips per rider per month |
| Monthly active riders | 120,000,000 | 80% of registered |
| Registered drivers | 12,000,000 | |
| Drivers online at peak | 8,000,000 | 67% of registered, in the evening peak |
| Rider sessions at peak | 6,000,000 | app open, 2.4% of registered |
| Cities with service | 12,000 | |
| Average trip | 12 min, 5.2 km, $14.20 gross | |
| Average pickup ETA | 4.2 min | the number the whole dispatch design is judged on |

### 3.2 Rate arithmetic

```
requests/day          25,000,000
requests/s (mean)     25e6 / 86,400          =     289 /s
peak hour             8% of the day           = 2,000,000 /h = 556 /s
peak minute           3× the peak hour       = 1,670 /s
global dispatch peak  several cities at once = 3,000 /s
single-city burst     New Year, one metro     = 800 /s for 10 minutes
design point                                 = 3,000 /s, 12,000 /s burst headroom
```

The interesting number is not 3,000. It is that at 00:00 on 1 January, one
city produces 800 req/s against a fleet that is 10% available, which is a
**demand-to-supply ratio of 40:1 inside a few thousand hexagons**. The platform
does not fall over; it becomes slow, expensive and honest about it (§11, §16.4).
That is the failure mode to design, and the burst in requests is the smaller
half of it.

### 3.3 Location writes

```
online drivers                    8,000,000
driver update every               4 s
driver location writes            2,000,000 /s
riders in a trip sending at 1/5 s  300,000 /s
                                  2,300,000 /s   → design for 2,500,000 /s
payload                           120 B  (id, lat, lng, heading, speed, accuracy, ts)
ingress bandwidth                 300 MB/s  = 2.4 Gbps
bucket by cell and 100 ms         25,000 batch writes/s
```

Two and a half million writes a second is the largest number in this design.
It is also the number that must **never touch a disk on the hot path**: it is
an in-memory state replacement, and the durable record of it is a sampled
breadcrumb stream (§14.4).

### 3.4 Dispatch arithmetic

```
requests/s                        3,000
candidate drivers per request      ~50 within 2 km in a dense city
geometric distance tests           150,000 /s      (µs each, cheap)
routed ETA calls per request       top 5           15,000 /s
routing p99                        5 ms            → 75 cores of routing
assignment rounds per cell          every 2 s       1,500 rounds/s globally
```

The design rule is therefore: **prefilter with geometry, then route a handful.**
A platform that routes all 50 candidates per request needs 150,000 × 5 ms =
750 cores just to answer "how far", and it will still choose the same driver.

### 3.5 Trip events and storage

```
trip events per trip               ~40 (created, offer, accept, arrive, start, ...)
events/day                         1,000,000,000
events/s (mean)                    11,574
events/s (peak 4×)                 46,000
breadcrumbs                        2.5M positions/s sampled 1/15 s = 170,000 /s
trip record                        2.5 KB
trip rows/day                      25e6 × 2.5 KB = 62 GB/day
3 years of trip records            ~68 TB
3 years of breadcrumbs             ~52 TB   (sampled, compressed, columnar)
```

The record loop is a few dozen terabytes — a large but ordinary analytics
estate. The real-time loop is under a gigabyte of state per city shard. Keeping
those two sentences apart is most of the design.

### 3.6 State size of the real-time loop

```
driver record in memory   8M × 96 B   =  768 MB
active cells              400,000 × 240 B = 96 MB
open trips                400,000 × 400 B = 160 MB
offer book                15,000 × 120 B  = 1.8 MB
                                        ≈ 1.0 GB per global fleet
```

One gigabyte. The entire live state of a global ride-hailing platform is about
one gigabyte of RAM and 2.5M small writes a second. The hard parts are
ordering, ownership and failure — not volume. This is the single most useful
sentence for an interview: **this system is small in bytes and enormous in
coordination.**

### 3.7 Latency budget for one ride request

| Hop | p50 | p99 | Note |
| --- | --- | --- | --- |
| phone → edge (Front Door POP) | 22 ms | 70 ms | anycast, TLS session resumed |
| edge → regional ingress | 8 ms | 20 ms | same continent |
| auth and rate checks | 3 ms | 8 ms | cached JWKS, local counters |
| request persisted (trip created) | 12 ms | 40 ms | quorum write in-region |
| candidate search | 2 ms | 6 ms | in-memory cell index |
| ETA for top 5 | 12 ms | 25 ms | 5 × p99 5 ms, parallel |
| offers dispatched | 5 ms | 15 ms | push to drivers |
| **tap → offers out** | **64 ms** | **180 ms** | N1 met with headroom |

Note what is *not* in the budget: the driver's decision to accept (seconds, a
human), the drive to the pickup (minutes), the trip itself. The platform's job
is to make the first decision fast and the rest truthful.

---

## 4. The domain model

### 4.1 Entities

```
Rider        id, payment methods, rating, home city, safety flags
Driver       id, vehicle, tiers, documents, rating, acceptance rate, home city
Vehicle      plate, tier (economy/comfort/xl/black), capacity, accessibility
City         id, country, currency, tax rules, polygon of service area
Cell         H3 hexagon at a resolution per function (see §8.2): demand, supply, price
Quote        id, pickup, dropoff, product, price, surge, ttl — a promise, not a row
Trip         id, rider, driver, state, route, fare, timestamps — the unit of record
Offer        trip id, driver id, cost, expiry — a message with a deadline
Position     subject (driver/rider), lat, lng, heading, speed, accuracy, ts, source
Fare         base, distance, time, surge, tolls, tips, minimum, cancellation, tax
LedgerEntry  trip id, account (rider/driver/platform), amount, currency, state
```

### 4.2 The three states that matter

There are three state machines in the system, and they must not be confused:

1. **The trip state machine** (§12) — the customer-visible truth. One writer per
   trip, durable, replayable.
2. **The driver state machine** — `offline → online → offered → enroute →
   on_trip → online`. It is a *lease*: a driver is in exactly one of these, and
   the lease is what prevents two riders being assigned one car.
3. **The cell state** — demand, supply, ETA percentiles, surge. It is a
   *derived, lossy, per-second aggregate*. It can be wrong; it is never
   authoritative for money or for the trip.

```mermaid
stateDiagram-v2
    [*] --> offline
    offline --> online: driver goes on duty
    online --> offered: dispatch offers a trip
    offered --> online: decline / expiry
    offered --> enroute: accept (lease taken)
    enroute --> on_trip: rider boards
    on_trip --> online: trip ends, earnings posted
    enroute --> online: cancel (lease released)
    online --> offline: goes off duty
```

The driver state machine is the one that must be *linearizable per driver*: a
driver cannot be `enroute` to two riders. Everything else in this document can
be eventually consistent — but not this, and not the money.

### 4.3 The cell is the unit of scale

A city is too big (millions of drivers) and a driver is too small (one). The
unit the platform actually shards, prices, forecasts and rate-limits on is the
**cell**: an H3 hexagon of about 0.7 km² (resolution 8) for matching, coarser
(resolution 6, ~36 km²) for surge, finer (resolution 9, ~0.1 km²) for pickup
points.

```
cell: an H3 index, e.g. 88283082b9fffff
  demand        open requests in the last 60 s
  supply        idle drivers whose position falls in it
  p50 / p95 ETA of an idle driver to the cell centroid
  surge         the current multiplier, with hysteresis
  forecast      expected requests in the next 15 min (ML, §11.6)
```

Every scaling decision later — partitions, regions, quotas, dashboards — is
"how many cells per shard", never "how many users".

### 4.4 Entity relationships

```mermaid
erDiagram
    RIDER ||--o{ TRIP : requests
    DRIVER ||--o{ TRIP : drives
    DRIVER ||--|| VEHICLE : operates
    CITY ||--o{ CELL : contains
    CELL ||--o{ TRIP : origin
    TRIP ||--o{ TRIP_EVENT : emits
    TRIP ||--o{ OFFER : received
    TRIP ||--|| FARE : priced
    TRIP ||--o{ LEDGER_ENTRY : settles
    TRIP ||--o{ POSITION : breadcrumbs
```

`TRIP` is the partition key for almost everything: offers, events, fare,
ledger, positions during the trip. That choice is what makes a trip's whole
history one partition, one writer and one region — and it is why a trip can be
replayed in isolation when a customer disputes a charge.

---

## 5. The architecture at a glance

### 5.1 The planes

```mermaid
flowchart TB
    subgraph Client["Client plane (not ours)"]
        RA["Rider app<br/>iOS / Android"]
        DA["Driver app<br/>iOS / Android"]
    end

    subgraph Edge["Global edge"]
        FD["Azure Front Door<br/>anycast, WAF, TLS"]
    end

    subgraph Realtime["Real-time plane (per city shard, in memory)"]
        GW["Realtime gateway<br/>WebSocket, presence"]
        GEO["Location ingest<br/>cell buffers"]
        DIS["Dispatch engine<br/>candidates, ETA, offers"]
        SUP["Supply cache<br/>driver state, leases"]
    end

    subgraph Domain["Domain services (stateless, per region)"]
        TRIP["Trip service<br/>state machine"]
        QUOTE["Quote and pricing"]
        ROUTE["Routing and ETA"]
        PAY["Payment and ledger"]
        SAFE["Identity, safety, contact"]
    end

    subgraph Record["Record plane"]
        STREAM["Event stream<br/>locations, trip events"]
        OLTP["Trip and fare store"]
        TS["Time series and analytics"]
        LAKE["Data lake and ML"]
    end

    RA --> FD
    DA --> FD
    FD --> GW
    GW --> DIS
    DA --> GEO
    GEO --> SUP
    SUP --> DIS
    DIS --> OFFERQ["Offer delivery"]
    OFFERQ --> GW
    DIS --> TRIP
    TRIP --> QUOTE
    QUOTE --> ROUTE
    TRIP --> PAY
    TRIP --> STREAM
    GEO --> STREAM
    STREAM --> OLTP
    STREAM --> TS
    STREAM --> LAKE
    LAKE --> FORECAST["Demand forecast"]
    FORECAST --> DIS
    TRIP --> GW
    SAFE --> TRIP
```

Four planes, four different availability requirements:

| Plane | State | Consistency | Blast radius | If it fails |
| --- | --- | --- | --- | --- |
| Client | phone-local | offline queue | one user | app shows last known state |
| Real-time | per-city, in memory | linearizable per driver | one city shard | dispatch stops for that shard |
| Domain | stateless + cached | read-your-writes per trip | one service | one capability degrades |
| Record | durable, append-only | exactly-once effects | one partition | money stops, the ride still runs |

### 5.2 Why the real-time plane is not a database

A dispatch decision reads ~50 driver records, writes 1 driver lease, and must
happen inside 40 ms. If a driver record read is a database round trip of 1 ms,
50 of them is 50 ms before any logic runs. So the driver state lives **in the
memory of the process that owns the cell**, and the database is informed
afterwards. The process is not a cache in front of a database — it *is* the
state, for as long as it is alive, and its logs are the way it comes back.

That is a deliberate trade: an unplanned process death loses up to one
dispatch round (2 s) of *derived* state, which is rebuilt from the location
stream. Nothing customer-visible is lost, because the trip is durable before the
offers are sent (§6.3).

### 5.3 The cell shard

The unit of deployment, ownership and failure is a **cell shard**: a
partition of one city's cells onto one dispatch process group.

```mermaid
flowchart LR
    subgraph City["City: 1,200 active hexagons"]
        subgraph Shard1["Shard 1 — 300 cells"]
            P1["dispatch replica A<br/>leader"]
            P2["dispatch replica B<br/>warm standby"]
        end
        subgraph Shard2["Shard 2 — 300 cells"]
            P3["A"]
            P4["B"]
        end
        subgraph Shard3["Shard 3 — 300 cells"]
            P5["A"]
            P6["B"]
        end
        subgraph Shard4["Shard 4 — 300 cells"]
            P7["A"]
            P8["B"]
        end
    end
    LB["City ingest router<br/>cell → shard"] --> P1
    LB --> P3
    LB --> P5
    LB --> P7
```

A city of 100,000 drivers online runs 30–40 shards; each shard holds 10–20
thousand drivers and the cells they occupy, and handles ~100 requests/s. Shards
are independent: a shard that is wedged costs its hexagons dispatch, not the
city's. Across a border, or a river with two bridges, shards matter — a driver
in shard 3 is invisible to a request in shard 1 unless the design deliberately
looks across the boundary (§8.6).

---


## 6. The request path end to end

This is the section to draw on a whiteboard first. Everything else in the
document is a detail of one box.

### 6.1 Sequence

```mermaid
sequenceDiagram
    autonumber
    participant R as Rider app
    participant FD as Front Door / WAF
    participant API as Ride API
    participant TR as Trip service
    participant DS as Dispatch (city shard)
    participant SUP as Supply cache
    participant D as Driver app
    participant ST as Event stream

    R->>FD: POST /v1/rides (idempotency key, quote id)
    FD->>API: routed to nearest region, JWT verified at POP
    API->>API: authn, rate limit, fraud score
    API->>TR: create trip (state=requested)
    TR->>TR: quorum write, trip id assigned
    TR-->>API: 201 with trip id, within 40 ms
    API-->>R: accepted, "finding your driver"
    TR->>DS: request to dispatch (fire and forget + retry)
    DS->>SUP: candidates in a ring of hexagons
    SUP-->>DS: 40 idle drivers with positions
    DS->>DS: ETA top 5, cost matrix, choose batch
    DS->>D: offer (trip, pickup, ETA, price, expiry 12 s)
    D->>DS: accept
    DS->>SUP: lease driver (compare-and-set, fencing token)
    DS->>TR: attach driver (state=accepted)
    TR-->>R: push driver, car, plate, ETA
    TR->>ST: trip events
    Note over R,D: both apps now track positions at 1 Hz
```

### 6.2 Step by step, with the failure at each step

| # | Step | Budget | Written where | If it fails |
| --- | --- | --- | --- | --- |
| 1 | Client sends request with an idempotency key | — | phone | retried from the outbox, same key |
| 2 | Front Door terminates TLS, WAF, routes by city | 22 ms | — | rider sees a retry, nothing created |
| 3 | API gateway validates JWT, quota per rider | 3 ms | local cache | 401/429 with `Retry-After` |
| 4 | Fraud and risk score | 8 ms | async features | allow with a flag (§18.4) |
| 5 | Trip created, state `requested` | 12 ms | trip store (quorum, in-region) | 503; nothing exists; the client retries safely |
| 6 | Quote validated against price and TTL | 1 ms | quote cache | 409 `quote_expired`, re-quote (§11.4) |
| 7 | Request handed to dispatch, retried until acked | 2 ms | work queue per cell | dispatch re-driven by the trip reconciler (§16.7) |
| 8 | Candidate search in the cell index | 2 ms | in-memory | expand the ring, then `no_driver` |
| 9 | ETA for the top 5 | 12 ms | routing service | geometric fallback ETA, flagged |
| 10 | Offer to the driver(s) | 5 ms | offer book + push | expire and re-offer |
| 11 | Accept, lease the driver | 3 ms | supply cache CAS | loser sees `taken`, next candidate |
| 12 | Trip state `accepted` | 12 ms | trip store | the accept is retried; the lease holds |
| 13 | Rider is told | 20 ms | push fan-out | poll fallback, then SMS (§15.4) |

Total p99 for steps 1–13 is about 180 ms, and the design's SLO is 300 ms
because the tail is the interesting part: a cache miss on the driver's push
channel, a retry at step 5, a routing service that is degraded and returns
geometric ETAs.

### 6.3 The write order that makes it safe

The order of three writes decides whether a ride can be lost, double-assigned
or double-charged:

1. **Trip first, before any offer.** If the platform offers a ride before the
   trip exists, a crash between the two leaves a driver driving to a rider the
   system does not know about. Trip-then-offer means the worst case is a trip
   with no driver, which is visible and recoverable.
2. **Lease the driver, then attach.** If the trip says `accepted` before the
   driver claims, two dispatchers can each attach a different driver. The lease
   is the linearization point (§13.2).
3. **Fare and ledger after the trip ends, in one transaction per trip.** If
   the receipt and the ledger disagree, an operator owes money.

Every one of the three is a real incident class this design avoids by ordering,
not by coordination.

### 6.4 State transitions the rider sees

```mermaid
stateDiagram-v2
    [*] --> requested: tap
    requested --> searching: accepted by API
    searching --> driver_assigned: a driver accepted
    searching --> no_driver: no candidate after budget
    driver_assigned --> driver_arrived: driver at the kerb
    driver_assigned --> cancelled_rider: rider cancels
    driver_assigned --> cancelled_driver: driver cancels
    driver_arrived --> in_progress: rider boards
    driver_arrived --> cancelled_rider: no-show
    in_progress --> completed: destination reached
    in_progress --> ended_early: rider ends the trip
    completed --> paid: fare authorised
    completed --> payment_failed: authorisation refused
    ended_early --> paid
    no_driver --> [*]
    cancelled_rider --> [*]
    cancelled_driver --> [*]
    paid --> [*]
    payment_failed --> paid: retried successfully
```

Note what is *not* a state: "matching". Matching is a process that runs while
the trip is `searching`; making it a state forces every retry to travel through
the state machine, and the first thing to break under load is a state machine
with a state per internal attempt.

---

## 7. Location: where is everybody, right now

### 7.1 Two kinds of position

| | Driver position | Rider position |
| --- | --- | --- |
| Rate | every 4 s, always while online | 1/s, only during a trip |
| Reader | dispatch, ETA, driver-facing map | driver-facing map, safety |
| Storage | latest value in memory; sampled history | latest value in memory; breadcrumbs |
| Table stakes | must be fresh within seconds | may be a few seconds stale |
| Failure | dispatch uses stale positions, ETA degrades | the driver's map is stale, the pickup is fine |

A rider's position is a product feature; a driver's position is *the input to
the marketplace*. That asymmetry is why one is 2M writes/s and the other 300k.

### 7.2 The path of one position update

```mermaid
flowchart LR
    APP["Driver app<br/>every 4 s, batched on radio wake"] --> FD["Front Door<br/>TLS, anycast"]
    FD --> ING["Location ingest<br/>stateless, per region"]
    ING --> VAL["Validate<br/>accuracy, spoof score, speed sanity"]
    VAL --> CELL["Cell buffer<br/>latest per driver, 100 ms window"]
    CELL --> SUP["Supply cache<br/>driver → cell, cell → drivers"]
    CELL --> BATCH["Batch writer"]
    BATCH --> STREAM["Event stream<br/>partition = city"]
    STREAM --> TS["Time series<br/>breadcrumbs"]
    STREAM --> MAP["Live ops map<br/>conflated"]
    SUP --> DIS["Dispatch"]
```

Key decisions on this path:

- **Validate before indexing.** A spoofed or garbage position (5G tower jumps,
  accuracy 5 km) must never enter the index: it becomes a wrong ETA and a car
  that appears to teleport. Sane bounds: speed > 200 km/h implies reject;
  accuracy > 100 m implies a degraded flag; a jump > 2 km in 4 s implies a
  review, because it is either a GPS fault or fraud.
- **Keep the latest per driver, not a queue.** The index is a map
  `driverId → position`, updated in place. A queue of positions would be
  replayed by dispatch, which is the wrong order of magnitude.
- **Aggregate per cell on a fixed window.** The batch writer coalesces 100 ms
  of updates per cell: 2.5M/s becomes 25k/s of writes. This is also where the
  "cell has how many idle drivers" number is computed, which is what surge and
  the ops map read.
- **The durable record is sampled.** Breadcrumbs are written at 1/15 s during a
  trip, not every 4 s, because their purpose is dispute resolution and
  analytics, not dispatch.

### 7.3 What "fresh" really means

```
position written by driver        t0
ingest accepts                     t0 + 40 ms (p99)
cell buffer flushed                t0 + 140 ms
supply cache visible               t0 + 140 ms
dispatch reads it                  next round, ≤ 2 s later
```

So the driver position that dispatch uses is between 0.1 s and 2.1 s old, and
that is fine: a car moving at 50 km/h covers 29 m in 2 s. Design for accuracy
in *space*, not in time: a 2-second-old position with a 5 m accuracy is better
than a fresh position with 200 m of error.

### 7.4 The location stream is a firehose, and it must not be a dependency

The single most important property of §7 is that **dispatch never reads the
location stream**. It reads the in-memory supply cache. The stream exists for
analytics, replay and audit, and it can lag by minutes without affecting a
single ride. A design where dispatch consumes a Kafka topic is a design where
the ride path's availability is the analytics stack's availability.

The stream is, however, the way the cache is *rebuilt* after a shard restart:
replay the last 5 minutes of the city's partition into the cache, then serve
(§16.7). That recovery takes seconds, and it is the reason the stream is
durable at all.

---

## 8. Spatial indexing: finding the near drivers

### 8.1 The query

```
nearest idle driver(s) to (lat, lng), within 2 km, product = economy
→ ordered by ETA, top 5, with a maximum of 50 candidates considered
```

Two different queries wear the same name:

- **Nearest** — a geometric query, an index problem.
- **Best** — an ETA query, a cost function over the same candidates.

Almost all of the engineering is in making the first one cheap enough to call 3,000
times a second per city.

### 8.2 The four structures

| Structure | Shape | Query cost | Insert cost | Where it wins | Where it loses |
| --- | --- | --- | --- | --- | --- |
| Uniform grid / geohash prefix | square cells, string prefix | O(9 cells) for one ring | O(1) | dense, uniform cities | empty or skewed areas; boundary artefacts |
| Quadtree | adaptive squares | O(log n + k) | O(log n) | sparse + dense mixed | deep trees in a dense core; locking |
| H3 hexagon (k-ring) | hexagons, 7 neighbours | O(7k²+1 cells) | O(1) | surge, cell economics, uniform distance | not a tree; needs a cell registry |
| R-tree / S2 | rectangles / Hilbert curve | O(log n + k) | O(log n) | arbitrary polygons, very large n | maintenance cost per update |

This design uses **uniform grid with geohash-compatible keys for the index**
(cheap, shardable, one memory write per update) and **H3 for pricing,
forecasting and reporting** (uniform neighbours, no corner artefacts). A
quadtree would be the right choice for a country-scale index of *places*, not
for 2.5M moving points a second.

### 8.3 Ring search, and expanding until enough

```
ring 0:  1 cell   (the rider's own hexagon)
ring 1:  7 cells
ring 2: 19 cells
ring 3: 37 cells
```

The rule is **stop when you have enough good candidates, not when the ring is
empty**:

1. Look in rings 0–1. If ≥ 8 idle drivers of the product, stop.
2. Otherwise expand one ring, up to ring 4 (~2 km in a dense city).
3. If still short, keep the best of what you saw, flag `long_pickup`, and
   offer it anyway (honest ETA beats no ride).

The stop rule is a product decision, not an optimisation: expanding to ring 8
in a suburb finds a driver 12 minutes away, and offering them is worse than
saying "no cars nearby, try again in a minute" — unless the rider asks.

### 8.4 Why not ask the database

A geo query in Postgres with PostGIS is correct and 0.5–3 ms. At 3,000
requests/s with 50 candidates, that is 3,000 queries and 150,000 candidate
lookups a second against one database — 50,000 rows/s of scattered reads, which
is an order of magnitude beyond a single writer and needs a
read-replica fan-out just to serve the index. The index is therefore in the
process that makes the decision, and the database holds the *record*, not the
*where*.

### 8.5 The index is sharded by the same cell as dispatch

```mermaid
flowchart TB
    U["2.5M position updates/s"] --> R["City router<br/>geohash prefix → city"]
    R --> S1["Shard 1 ingest<br/>cells 0–299"]
    R --> S2["Shard 2 ingest<br/>cells 300–599"]
    S1 --> I1["Index: cell → idle drivers<br/>driver → position"]
    S2 --> I2["Index: cell → idle drivers"]
    I1 --> D1["Dispatch shard 1"]
    I2 --> D2["Dispatch shard 2"]
```

Because the index and the dispatcher are co-partitioned, a dispatch decision is
**one process**: no fan-out, no scatter-gather, no timeout budget. That is the
whole reason the index is not a shared service. It is also the cost: the
platform operator owns the hard problem of rebalancing shards when a city
changes shape.

### 8.6 The boundary problem

A request in cell X, and a driver 80 m away in cell Y, in a different shard.
Three options, in increasing order of cost:

1. **Replicate a halo.** Each shard keeps a read-only copy of its neighbours'
   idle drivers (one ring). Cheap, and correct enough: a boundary request sees
   slightly stale neighbours.
2. **Query the neighbour on demand.** One remote call per boundary request
   (~2% of requests), with a 20 ms timeout and the halo as fallback.
3. **Place the boundary cells on the same shard.** The partitioner is aware of
   the map: a river, a motorway or a park is not a partition boundary if the
   crossing is a bridge. This is the honest answer, and it is a design-time
   decision, not a runtime one.

This design does (1) always, (3) where the city's geometry says so, and (2)
only when both give nothing.

### 8.7 The costs, in numbers

```
index updates      2,500,000 /s   (one map write each, in memory)
memory per driver  96 B           (id, lat, lng, heading, speed, ts, state, cell)
                      8M drivers = 768 MB across all shards
query              2 ms p50, 6 ms p99 (ring search in process)
candidates         40–60 per request in a dense city
geometric tests    150,000 /s at 3,000 requests/s
```

An interviewer will ask "how do you find the nearest driver" and be satisfied
with "a grid index in memory, ring search, then ETA on the top five". The
follow-up is always the same: *what if the city is empty?* — then the ring
expands and the answer becomes an honest long pickup, or no ride.

---


## 9. Dispatch: turning supply and demand into pairs

This is the heart of the platform and the part an interview spends the most
time on. It is an assignment problem with three awkward properties:

- **It is real time.** The answer is needed in under a second, so it cannot be
  the optimum over the whole city.
- **It is two-sided and voluntary.** The driver chooses; the platform proposes.
  An assignment the driver ignores is worth nothing.
- **It is dynamic.** A driver who accepts is gone from the pool; a rider who
  waits changes the market. A solution computed 5 seconds ago is stale.

### 9.1 The five strategies, from cheapest to best

| Strategy | What it does | Pickup ETA | Compute | Fairness | When it is right |
| --- | --- | --- | --- | --- | --- |
| Greedy nearest | each request takes its closest driver, in arrival order | poor under load | O(r·d) | bad: early requests take the cars | empty city, low demand |
| Batched greedy | sort all request-driver pairs by cost, take cheapest first | good | O(r·d log r·d) | fine | default for a cell |
| Batched optimal | Hungarian / min-cost flow over the batch | best | O(n³) on the batch | good | dense city cell, batch ≤ 200 |
| Broadcast auction | offer to k nearest, first accept wins | good | cheap | excellent | driver preference matters |
| Global optimal (offline) | min-cost flow over the whole city | unreachable | minutes | — | never, in this problem |

An interview answer that names only "nearest driver" is a junior answer. The
senior answer is: **batch, then optimise the batch, then account for the fact
that a driver can refuse.**

### 9.2 The batch

Dispatch runs on a **fixed cadence per cell** — every 2 s in dense cells, 5 s in
sparse ones — and it processes everything accumulated since the last round.

```
batch:  requests that arrived and are still `searching`
        drivers that are `online` in the cell and its neighbours
        a cost for each (request, driver) pair within the ring
        a constraint: matching only if cost ≤ max_pickup_eta
```

Batching is not an optimisation detail; it is a fairness mechanism. In a greedy
per-request system, the first rider of the surge takes the only car at the
kerb and the tenth waits 20 minutes. In a batched system, the ten riders are
assigned together, and the *total* pickup time is minimised — which is a
different and better answer.

Concretely, with `r = 20` requests and `d = 30` drivers:

```
greedy:  20 × 30 = 600 pair costs, 20 assignments, order-dependent
optimal: 600 pair costs, Hungarian on 20 × 30 padded to 30 × 30 = 27,000 ops
```

27,000 operations is 30 µs in a browser and 3 µs in native code. A cell
dispatcher can afford the optimum at this size, and that is the point of cells:
make the problem small enough that the optimal answer is cheap.

### 9.3 The cost function

The assignment cost is not distance. It is a weighted sum, and getting the
weights right is the product:

```
cost(rider, driver) =
      w1 × ETA(driver → pickup)          the thing the rider feels
    + w2 × expected_wait(rider)           how long they have already waited
    + w3 × deadhead_after_trip(driver)    where the driver ends up, and whether
                                          that leaves supply where demand is
    + w4 × driver_preference_penalty      rating, tier, accessibility, destination
    - w5 × driver_acceptance_likelihood   offering a ride that will be declined
                                          is worse than offering nothing
    + hard constraints: tier, capacity, licence, service area, reservation
```

The two weights that people get wrong:

- **`w2`, rider waiting time.** Without it, the algorithm optimises pickup
  ETA and starves the rider who has waited nine minutes: a new request gets
  the only car because it is one minute closer. With it, the old request wins
  ties, and the p99 wait drops even though the mean pickup ETA rises slightly.
- **`w3`, deadhead.** Assigning the nearest driver can send the only car in a
  neighbourhood on a 25-minute trip out of it. Ten minutes later that
  neighbourhood has no supply and a hundred requests. This is a *shortage
  amplifier*, and it is invisible in a per-request metric.

### 9.4 The assignment, in the lab's own code

The lab implements the first three strategies against the same snapshot, so
their difference is measurable rather than asserted:

```
nearest     for each request, min ETA over idle drivers       — order matters
batched     globally cheapest pair first, across the batch    — order matters less
optimal     Kuhn–Munkres on the padded cost matrix            — order-free
auction     offer to k nearest, first accept wins             — human in the loop
```

### 9.5 Offer, accept, and the fact that drivers say no

The assignment is a recommendation. What makes it real is the offer:

```
offer = { tripId, driverId, pickup, dropoff, price, pickupEta, expiresAt }
```

- **Offer TTL of 10–15 s.** Shorter and drivers cannot react; longer and the
  rider waits for a decision that will never come. The rider sees "finding
  your driver" for the whole TTL, so the TTL is also a UX parameter.
- **Sequential vs broadcast.** Sequential (one driver at a time) protects the
  driver's attention and gives the rider one name; broadcast (3–5 drivers at
  once) matches faster but produces collisions and declines. Most platforms
  do sequential in normal conditions and widen to 3 during a supply crisis.
- **Declines are data.** A decline rate per driver, per area and per hour is
  the input to `w5`: a driver who declines 40% of offers should be offered
  fewer, and the drivers who accept everything should see them first.
- **The offer is not a trip state.** It lives in the offer book with a TTL and
  disappears. Making it a trip state is how a system ends up with a `matching`
  state that outlives the match.

### 9.6 Re-matching and the escalation ladder

When an offer expires or is declined:

```
attempt 1   nearest cell, 1 driver, TTL 12 s
attempt 2   ring 2, next best, TTL 12 s
attempt 3   ring 3 up to 3 km, broadcast 3 drivers, TTL 10 s
attempt 4   widen product (comfort for the price of economy), TTL 10 s
attempt 5   price signal: suggest a higher surge or a scheduled pickup
attempt 6   no_driver, with an honest "no cars nearby"
```

Each attempt is cheap and independent; the escalation is the product's
willingness to move the boundaries. Notice that the last step is a *price*
step: the marketplace has run out of cars in this hexagon, and the correct
answer is not to keep searching but to change the market (§11).

### 9.7 What the rider is charged for the wait

A quote has a TTL and a price (§11.4). If the wait is long, the platform owns
two decisions: whether the quoted price still holds, and whether the rider has
waited beyond a promise. Both are product policies with an SLA attached, not
system behaviours — but they must be *implementable*, which means the quote is
durable, versioned, and validated at request time, not at quote time.

### 9.8 Dispatch's throughput arithmetic

```
requests                3,000 /s globally
batches/s               1,500  (2 s cadence, cells in phase)
avg batch               2 requests, 6 drivers in a sparse cell
dense batch             20 requests, 30 drivers, Hungarian 30 × 30
pair costs/s            3,000 × 50 = 150,000
assignment CPU          ~30 µs per dense batch → 45 ms/s of a core
```

Dispatch is not CPU-bound. It is **latency- and correctness-bound**: the
expensive parts are the ETA calls (§10), the push fan-out (§15) and the lease
(§13). This is worth saying out loud in an interview, because candidates
usually guess the opposite.

---

## 10. ETA: the number that is quoted and the number that is true

### 10.1 Three different ETAs

| ETA | Meaning | Tolerance | Who reads it |
| --- | --- | --- | --- |
| Pickup ETA | driver at current position → rider | ± 1 min | dispatch, rider, driver |
| Dropoff ETA | rider at pickup → destination | ± 20% | rider, price quote |
| Arrival ETA | the live countdown in the app | ± 30 s | rider, driver, support |

The pickoff ETA decides which driver is chosen, so its *relative* accuracy
matters more than its absolute accuracy: if every ETA is 30% too long, the same
driver is still chosen. This is an important interview insight: **ranking
tolerates bias, promises do not.**

### 10.2 The routing pipeline

```mermaid
flowchart LR
    P["Two points<br/>lat, lng"] --> SNAP["Map-match to the road graph<br/>nearest edge, bearing"]
    SNAP --> CH["Contraction-hierarchy query<br/>bidirectional, 0.2 ms"]
    CH --> TR["Traffic overlay<br/>live speeds per segment"]
    TR --> TURN["Turn costs and restrictions<br/>real junction model"]
    TURN --> ML["Correction model<br/>same route, different reality"]
    ML --> OUT["time, distance, polyline"]
```

- **Contraction hierarchies** precompute shortcut edges so a query explores
  thousands of nodes instead of millions. A city graph of 2M edges answers in
  ~0.2 ms after ~10 minutes of preprocessing, and preprocessing is a nightly
  job per map release.
- **Traffic** is the part that changes the answer: historical speed by time of
  day per segment, plus live probe data from the fleet itself. The platform
  owns the best traffic sensor network in the city: its own cars.
- **Turn costs** are not a detail. A route that is 200 m shorter and turns
  across three lanes at rush hour is 4 minutes slower. Modelling junctions is
  what makes an ETA believable.

### 10.3 The ML correction, and why it is not the model

The router answers "how long does this route take given traffic". The model
answers "how wrong is that, today, here". Features: hour, day, weather,
events, driver's own history, the specific intersection, the difference between
the first and second half of the route, and the number of traffic lights.

The design rule is the same as everywhere else in this document: **the model
must be optional at request time**. If it is down, the geometric or router ETA
is used, and the response is flagged `eta_source: router`. A missing ETA is
an outage; a slightly worse ETA is a Tuesday.

### 10.4 The ETA that dispatch uses is cheap

Dispatch needs a *ranking*, not a promise, so it uses a cheaper estimate:

```
eta_rank = (manhattan_distance / 1.35) / avg_speed(cell, hour) + turn_penalty
```

Then it routes the top five only (§8.1). The intercept of the cheap model is
calibrated per city so that `eta_rank` is within 20% of the routed ETA for
80% of pairs, which is enough to pick the right driver and 100× cheaper.

### 10.5 The ETA the rider sees, and the honesty budget

A countdown that jumps from 4 minutes to 7 is worse than a countdown that
started at 6. The design rules:

- **Smooth towards the truth, never away from it.** A new ETA is published
  when it moves by more than 60 s or 20%, and interpolated in between.
- **Never quote an ETA the vehicle cannot meet.** The floor is
  `distance / speed_limit`; if the model predicts faster than that, the model
  is wrong.
- **Under promise, then over deliver, once.** A p50 bias of +30 s on the
  arrival ETA is worth more than an unbiased ETA with a wide tail: the
  customer remembers the tail.

### 10.6 Where the routing service lives

Routing is a stateless service with a large read-only artefact (the graph) and
a small query. That makes it the easiest thing in this design to scale:

```
graph               2M edges per city, ~400 MB in memory
query               15,000 /s at peak
p50 / p99           0.4 ms / 5 ms
replicas            4 per region, each holding the city graphs it serves
failure             a dead replica loses nothing; the load balancer retries
```

The whole thing is a cache of a nightly artefact. There is no consistency
problem here at all, which is why it is worth mentioning briefly and moving on
in an interview.

---

## 11. Pricing: surge as a market, not a multiplier

### 11.1 What surge is for

A city has 10,000 idle drivers and 30,000 open requests. Something must
allocate the cars. Three mechanisms exist:

1. **First come, first served.** The queue grows; the ETA becomes meaningless;
   riders in low-density areas are never served.
2. **A lottery.** Fair, and produces a random 70% of riders served.
3. **A price.** Riders who value the ride more pay more; drivers move towards
   the money; the market clears at a higher price with fewer riders served than
   demanded, and *some* riders are served quickly.

Surge is the third, and the honest framing is: **it is a congestion price, not
a revenue feature.** The design problem is to compute it per cell, per minute,
per product, without flicker, without gouging, and without an outage when the
pricing service is down.

### 11.2 The equilibrium, computed per cell

The lab's model, which is the standard one:

```
demand   Qd(p) = a - b·p        riders per minute willing to pay p
supply   Qs(p) = c + d·(p - p0) drivers per minute willing to drive at p
equilibrium   Qd(p*) = Qs(p*)
multiplier    m = p* / p0
```

With `a = 100` requests/min, `b = 9` requests per dollar, `s = 30` drivers/min and
`e = 4` drivers per dollar — both written against the base price `p0 = $10` — the
clearing price is

```
100 − 9Δ = 30 + 4Δ   →   13Δ = 70   →   Δ = $5.38
p* = $15.38,  m = 1.54×
```

and the model says 52 of the 100 riders are served and the other 48 are priced
out, which is exactly the shortage: a price is how a market says "not everyone,
not now".

### 11.3 The four rules that make surge survivable

- **Hysteresis.** A cell enters surge at `m ≥ 1.2` and leaves at `m ≤ 1.1`,
  with a 3-minute minimum hold. Without it, a cell flickers 1.0 → 1.4 → 1.0
  every thirty seconds and the riders see a price that changes while they read
  it.
- **Smoothing across the map.** A hexagon at 3.0× next to a hexagon at 1.0×
  is a cliff that riders walk across. Surge is smoothed with its neighbours
  and capped in gradient (e.g. ≤ 0.5 change per ring), which is also why
  pricing uses a coarser resolution than dispatch.
- **A cap, and a policy.** A cap (2.5–3× depending on the city) is a product
  decision, sometimes a legal one. The design must be able to enforce it and to
  say who set it.
- **Explainability.** The app shows "prices are higher because more people are
  requesting rides". That string is generated from the cell's own numbers, so a
  support agent can defend it.

### 11.4 Quotes are promises with a TTL

```
quote = { id, pickup, dropoff, product, price, surge, ttl = 120 s, version }
```

- **The quote is immutable and versioned.** A repricing creates a new quote; it
  never edits one the rider is looking at.
- **The request validates the quote:** exists, not expired, price within a
  tolerance of the current price (e.g. 10%), product available. If it fails,
  the rider gets `409 quote_expired` with a new quote — and does not get
  charged a price they never saw.
- **Quotes are cached, not durable rows.** A quote is worth 120 s; making it
  a database row makes every price view a write, and the platform will do
  millions of them a day for nothing.

### 11.5 Incentives are the other half of the market

Surge pulls drivers with money; incentives pull them with a target.

```
quest      complete 20 trips by 22:00 → bonus
boost      +$3 per trip in hexagon H from 18:00 to 20:00
guarantee  minimum hourly earnings while online in a zone
```

Every one of them is a *forecast-driven* decision: the platform pays to move
supply to where demand will be, not where it is. That is §11.6, and it is why
the forecast exists at all.

### 11.6 Forecasting demand, and the 15-minute horizon

The forecast is per cell, per 15 minutes, per product: expected requests. The
features are the calendar (a stadium's fixture list is public), the weather,
the hour, the last hour's actuals, and the historical shape of that hexagon on
that weekday.

Dispatch consumes the forecast in exactly one place: **pre-positioning**. When
the next 15 minutes in a cell are forecast at 3× the current request rate, the
dispatcher prefers assignments that end inside that cell, and the incentive
engine pays drivers to move there *before* the demand arrives. This is the
difference between a platform that reacts to a concert ending and one that is
already outside the stadium.

### 11.7 What happens when pricing is unavailable

The design must state it, because it will happen:

- **Fail closed for the multiplier, open for the ride.** If the pricing service
  is down, the last known multiplier per cell is used (with a timestamp and a
  5-minute decay towards 1.0), and the ride still works. A platform that
  refuses rides because a pricing service is down has chosen the wrong
  dependency.
- **Never quote a stale multiplier as fresh.** The response carries
  `pricing_as_of`. Support can see it; the customer sees a price.

---


## 12. The trip state machine

### 12.1 States and transitions

```mermaid
stateDiagram-v2
    [*] --> requested
    requested --> searching: dispatch accepted the request
    searching --> accepted: driver leased and attached
    searching --> no_driver: candidate budget exhausted
    accepted --> arrived: driver within 80 m of pickup
    accepted --> cancelled_rider: rider cancels (fee per policy)
    accepted --> cancelled_driver: driver cancels (no fee, re-dispatch)
    arrived --> in_progress: rider boards / PIN verified
    arrived --> cancelled_rider: no-show after 5 min
    in_progress --> completed: destination reached
    in_progress --> ended_early: rider ends the trip
    completed --> settled: fare written and charged
    ended_early --> settled
    cancelled_rider --> [*]
    cancelled_driver --> [*]
    no_driver --> [*]
    settled --> [*]
```

Guards on the interesting transitions:

| Transition | Guard | Why |
| --- | --- | --- |
| `searching → accepted` | driver lease token is valid and the trip's version matches | the only place two drivers can be attached |
| `accepted → arrived` | the driver's position is inside the pickup geofence for 10 s | a drive-by is not an arrival |
| `arrived → in_progress` | PIN, or rider-confirmed, or BLE proximity | ride-hailing's identity handshake |
| `in_progress → completed` | position inside the dropoff geofence, or rider confirms | a GPS jump must not end a trip |
| `completed → settled` | fare computed once, idempotent by trip id | the money path |

### 12.2 One writer per trip

Every trip is owned by exactly one process at a time — the **trip actor** for
its partition. All transitions arrive at that actor, in order, and it is the
only writer of the trip row. That gives three properties for free:

- **No lost updates.** Two accepts for one trip cannot both succeed; the second
  sees `version + 1` and is rejected.
- **An ordered history.** The event log for a trip is in the order the actor
  applied it, which is what a dispute needs.
- **A cheap state machine.** No distributed lock, no two-phase commit, no
  compare-and-swap on a shared row: one mailbox per trip and one thread.

The actor is placed by `hash(tripId)` in a partition, and the partition has a
leaseholder. The leaseholder is the single writer; a standby replays the log if
the lease moves. This is the same shape as the matching engine's sequencer
(§ the sibling design), for the same reason: **a state machine that is
single-writer is trivially correct and trivially replayable.**

### 12.3 The saga of a trip

Across services, a trip is a saga with compensations:

```mermaid
sequenceDiagram
    participant T as Trip actor
    participant D as Dispatch
    participant P as Payment
    participant N as Notification

    T->>D: reserve a driver (lease)
    D-->>T: leased, token 7f2a
    T->>T: state = accepted
    T->>P: authorise the quoted amount (hold)
    P-->>T: authorised, ref pm-9182
    T->>N: push "driver on the way"
    Note over T: the ride happens; every step is persisted
    T->>P: capture the final fare
    P-->>T: captured, receipt id r-4410
    T->>N: receipt and rating request
    Note over T,D: compensation: if the trip is cancelled,<br/>release the lease, void the hold
```

Compensations, one per step:

| Step | Compensation | Idempotency |
| --- | --- | --- |
| Lease a driver | release the lease with the token | a stale token cannot release |
| Authorise a hold | void the authorisation | void by authorisation id is idempotent |
| Push a notification | none needed; a duplicate push is annoying, not wrong | notification id dedupes |
| Capture the fare | refund the capture, or adjust with a correction | capture id is unique per trip and version |
| Mark the driver free | release the lease; the driver state is recomputed | recompute, don't decrement |

### 12.4 Idempotency at every boundary

The rule is: **every write that matters carries a key the client chose.**

```
POST /v1/rides           Idempotency-Key: <uuid per tap>
POST /v1/rides/{id}/cancel   Idempotency-Key: <uuid>
POST /v1/internal/trips/{id}/accept   (tripId, driverId, offerId) — natural key
POST /v1/payments/{id}/capture        capture key = tripId + version
```

Two taps produce one trip because the key is the same; a retried capture
produces one charge because the key is the same; a redelivered accept produces
one attach because the triple is the key.

### 12.5 Timers, which are the hard part of a state machine

Every state has a deadline, and deadlines in a distributed system are not
`setTimeout`:

| Deadline | Action if it fires | Implemented as |
| --- | --- | --- |
| quote TTL 120 s | reject the request, re-quote | expiry on the quote cache |
| offer TTL 12 s | expire, re-offer to the next candidate | TTL on the offer book, plus a sweeper |
| searching budget 90 s | `no_driver` | trip actor's timer wheel |
| driver arrival grace 5 min | `cancelled_rider` (no-show) | scheduled message |
| trip maximum 4 h | force `ended_early` and settle | scheduled message |
| payment authorisation 7 days | capture or void | the payment provider's own expiry |

Timers live **with the state they guard**: the actor's timer wheel for trip
deadlines, the offer book's TTL for offers, scheduled messages for things that
must survive a restart. A `setTimeout` in a web handler is a timer that
disappears when the process is rescheduled.

---

## 13. Concurrency: one driver, one trip

### 13.1 The invariant

> No driver is `enroute` or `on_trip` for more than one trip. No trip has more
> than one driver. No rider is charged twice for one trip.

Everything in this section exists to hold those three sentences.

### 13.2 The lease, with a fencing token

```
driver state: { driverId, state: online | offered | enroute | on_trip,
                tripId?, leaseToken?, leaseExpiresAt?, version }
```

Accepting a trip is one atomic operation:

```
CAS(driverId, expectedVersion, {
  state: 'enroute', tripId, leaseToken: newToken(), leaseExpiresAt: now + 45 s
})
```

- **CAS, not read-then-write.** Two dispatch shards can both decide to offer
  the same driver (a boundary request, a duplicated offer). The second CAS fails
  because the version moved, and the loser gets `taken` and picks the next
  candidate.
- **The token fences the writes.** Every state change on behalf of a trip
  carries the token. A stale writer (a network partition, a retried request)
  whose token is older is rejected, so a driver cannot be moved from trip A to
  trip B by a message that was delayed.
- **The lease expires.** If the driver's app dies, the lease is not held
  forever: 45 s without a heartbeat and the lease is reclaimable, and the trip
  goes to `cancelled_driver` or back to `searching` — a decision, not an
  accident.

### 13.3 Where the lease lives, and why not the database

The lease is read and written in the dispatch shard's memory, because it is on
the 40 ms path. It is *also* written to the trip store as part of the trip's
`accepted` transition, so the durable record agrees. The two writes are not a
transaction; the ordering is:

1. CAS in memory (the linearization point, ~1 µs).
2. Trip `accepted` with `driverId` and `leaseToken` (~12 ms).
3. Driver's durable state updated asynchronously.

If step 2 fails, the trip's reconciler sees a trip whose driver lease is
active but whose state is `searching`, and it either completes the transition
or releases the lease (§16.7). **One linearization point, an idempotent
reconciler for the rest.** Trying to make all three atomic across two systems
is how candidates get stuck in two-phase commit for forty minutes.

### 13.4 The rider's side

The rider can have several open requests (a badly behaving client, two devices).
The trip store enforces **one active trip per rider** with a filtered unique
index on `riderId WHERE state IN (requested, searching, accepted, arrived,
in_progress)`. The client is also prevented, but the server is the guarantee.

### 13.5 The crossing cases an interview will ask about

| Case | Answer |
| --- | --- |
| Driver accepts two offers simultaneously | two CAS on one driver, one wins by version, the other is `taken` |
| Driver's phone is offline when accepting | the accept is queued on the phone and replayed with the offer id; the offer has expired, so it is `expired` |
| Dispatch shard dies after lease, before trip write | trip reconciler sees the orphan lease, completes or releases it |
| The driver goes offline mid-trip | the trip stays `in_progress`; the rider is offered re-book and support; the GPS breadcrumbs prove the path |
| Two dispatch shards both own a boundary cell | the halo means both can *see* the driver, only one owns their lease; the CAS is global to the shard that owns the driver's home cell |
| The rider cancels as the driver arrives | the cancel is a compare-and-set on the trip version; whichever lands second is told the truth |

The boundary rule: **a driver is owned by exactly one shard (their home cell),
and any shard can only *offer* through the owner.** The owner is the only
writer of the lease. That is what makes a cross-boundary match a request, not a
race.

---

## 14. Data model and storage

### 14.1 The split

```mermaid
flowchart TB
    subgraph Hot["Hot: minutes, in memory"]
        SUP["Driver state and leases"]
        CELL["Cell aggregates: supply, demand, surge"]
        OFF["Offer book"]
        QUO["Quotes"]
    end
    subgraph Warm["Warm: days, OLTP"]
        TRIP["Trips and fares"]
        LED["Ledger and payouts"]
        ID["Rider and driver profiles"]
    end
    subgraph Cold["Cold: months to years, analytical"]
        EV["Trip events and breadcrumbs"]
        MET["Ops metrics and forecasts"]
        AUD["Audit and disputes"]
    end
    Hot -->|"trip transitions"| Warm
    Warm -->|"CDC / outbox"| Cold
```

### 14.2 Trips

```sql
CREATE TABLE trips (
  trip_id        text PRIMARY KEY,          -- ULID, time-sortable
  rider_id       text NOT NULL,
  driver_id      text,
  product        text NOT NULL,
  city_id        text NOT NULL,
  state          text NOT NULL,
  version        int  NOT NULL,
  pickup_lat     double precision NOT NULL,
  pickup_lng     double precision NOT NULL,
  dropoff_lat    double precision NOT NULL,
  dropoff_lng    double precision NOT NULL,
  quote_id       text NOT NULL,
  quoted_price   numeric(10,2) NOT NULL,
  final_fare     numeric(10,2),
  currency       char(3) NOT NULL,
  requested_at   timestamptz NOT NULL,
  accepted_at    timestamptz,
  started_at     timestamptz,
  ended_at       timestamptz,
  cancel_reason  text,
  lease_token    text
);

-- one active trip per rider, enforced by the store, not the client
CREATE UNIQUE INDEX one_active_trip_per_rider
  ON trips (rider_id)
  WHERE state IN ('requested','searching','accepted','arrived','in_progress');

CREATE INDEX trips_by_driver_time ON trips (driver_id, requested_at DESC);
```

Why `version`: every transition is `UPDATE ... WHERE trip_id = $1 AND version =
$2`, which makes a stale writer a no-op instead of a lost update. It is the
optimistic lock, and it costs one integer.

### 14.3 Events: the append-only truth

```sql
CREATE TABLE trip_events (
  trip_id      text NOT NULL,
  seq          bigint NOT NULL,            -- per trip, monotonic
  at           timestamptz NOT NULL,
  kind         text NOT NULL,              -- requested, offered, accepted, ...
  actor        text NOT NULL,              -- rider | driver | dispatch | system
  payload      jsonb NOT NULL,
  PRIMARY KEY (trip_id, seq)
);
```

Ordered by `(trip_id, seq)`, this table is the trip's history and the source of
the actor's replay. It is also the thing a dispute investigation reads, which
is why `payload` must include the numbers that were shown to the customer, not
today's numbers.

### 14.4 Breadcrumbs

```
table positions (city, day, driver_id, ts, lat, lng, speed, accuracy)
partitioned by (city, day), clustered by (driver_id, ts)
sampled 1/15 s during a trip; 2B points/day; ~48 GB/day
hot 30 days in a time-series store; older in Parquet in object storage
```

Breadcrumbs answer three questions and nothing else: where was the car, how
long did the trip really take, and was the route reasonable. They are not the
dispatch index and never will be.

### 14.5 Partitioning and hot spots

| Table | Partition key | Why |
| --- | --- | --- |
| trips | `city_id`, then time | a city's data stays together and in one region |
| trip_events | `trip_id` | one trip's history is one partition |
| positions | `(city_id, day)` | time-window queries, cheap retention |
| ledger | `account_id`, then month | statements and payouts per account |
| driver state (warm) | `driver_id` | read by driver, written by trip |

A city is the shard, not the user, because the product, the operations, the
regulations and the failure domain are all per city. That is the single most
important data-model decision in this design.

### 14.6 Retention and the law

| Data | Retention | Because |
| --- | --- | --- |
| Trip record and fare | 7 years | tax and dispute |
| Trip events | 3 years | disputes and safety investigations |
| Breadcrumbs | 90 days hot, 1 year cold | safety, insurance, route disputes |
| Rider and driver PII | as long as the account, plus the legal minimum | GDPR-style deletion rights |
| Recordings (support calls) | 90 days | quality and safety |
| Payment tokens | never; the provider holds them | PCI scope |

Retention is a design input: it decides what is partitioned, what is archived,
what is encrypted with its own key, and what must be *deleted on request* —
which is a job, not a database feature.

---

## 15. Realtime delivery to the phone

### 15.1 The connection

Six million concurrent sessions, each needing "your driver moved", "your trip
started", "your receipt is ready".

```mermaid
flowchart LR
    D1["Driver app"] -->|"position 1/4 s over QUIC/HTTP2"| ING["Ingest"]
    R1["Rider app"] -->|"WebSocket, one per session"| WS["Realtime gateway<br/>sticky, stateful"]
    WS --> SUB["Subscription per trip<br/>(and per user)"]
    TRIP["Trip actor"] -->|"event"| BUS["Internal event bus"]
    BUS --> SUB
    SUB --> WS
    WS --> R1
```

- **WebSocket for the rider**, because the rider needs low-latency push for a
  few minutes at a time and the app is in the foreground. A backgrounded app
  falls back to push notification and polling.
- **HTTP for the driver's position**, because it is a write, it is idempotent,
  it does not need a connection, and a reconnect storm after a tunnel is a
  problem the driver cannot afford. (A driver *does* keep a push channel for
  offers; the position path does not depend on it.)
- **The gateway is stateful and sticky.** A session lives on one gateway
  process; the trip's events find it through the subscription registry. Losing
  a gateway process drops sessions, and the apps reconnect — a visible blip,
  not a lost ride.

### 15.2 The delivery guarantee

Events are delivered **at least once**, in order per trip, with a sequence
number the client dedupes:

```
{ type: "driver_position", tripId, seq: 4410, lat, lng, etaSec: 214 }
{ type: "trip_state",     tripId, seq: 4411, state: "arrived" }
```

- **In order** matters: `accepted` before `arrived` before `in_progress`, or
  the app shows a driver arriving before they were assigned.
- **At least once** is cheaper than exactly once and correct with a `seq`, so
  that is the guarantee.
- **A gap is a resync.** If the client sees `seq` jump, it fetches the trip
  snapshot over HTTP and continues from there. Polling is the recovery
  mechanism, not the transport.

### 15.3 Fan-out arithmetic

```
subscribers per trip        2 (rider, driver) + 1 ops observer on a sample
events per trip             40
events/s at peak            46,000
fan-out                     92,000 push messages/s
payload                     200 B → 18 MB/s of egress
```

The numbers are small because trips are short and events are few. The hard
part is **the connection count and its churn**: 6M sessions, a reconnect every
few minutes on mobile networks, and a tunnel that drops 400 sessions at once.
The gateway therefore does one thing per session: subscribe, forward, and get
out of the way.

### 15.4 The fallback ladder

```
1. WebSocket push (p95 < 2 s)
2. Long-poll every 15 s (if the socket cannot be established)
3. Poll every 5 s while `searching` (the rider needs updates)
4. Push notification (app backgrounded): "your driver is here"
5. SMS for the safety-critical (driver cannot reach the rider)
```

Each rung exists because a different thing is broken: a corporate proxy, a
mobile network that kills idle sockets, a suspended app, a phone without data.
A design that has only rung 1 is a design that fails in exactly the networks
its riders use.

### 15.5 Presence, and knowing the app is alive

A rider's session is not a driver's presence. The design keeps two things:

- **The gateway's subscription** — who is connected to *me*, with a TTL of 70 s
  renewed by a heartbeat every 25 s.
- **The trip's watchers** — who *needs* this trip's events, in the registry
  that the trip actor's events are routed through.

A trip actor never asks "is the rider connected". It publishes; the gateway
drops events for sessions it no longer has; the client resyncs if it missed
one. That inversion is what decouples the record loop from the realtime plane.

---

## 16. Failure: the catalogue and what each failure costs

A design is judged by its failure table, not its happy path. This is the table
to draw in an interview.

| # | Failure | Blast radius | What the customer sees | Mechanism that saves it | RTO |
| --- | --- | --- | --- | --- | --- |
| 1 | One API pod dies | nothing | nothing | stateless, readiness probe, 3 replicas | 0 |
| 2 | One dispatch shard dies | its hexagons, ~30 s | slower match, some `no_driver` | warm standby, lease expiry, replay | 30 s |
| 3 | A whole city's dispatch is down | the city | no new matches; ongoing trips continue | route to a neighbouring region's standby | 5 min |
| 4 | Location ingest degrades | ETA accuracy | cars jump, ETA drifts | geometric fallback ETA, stale flag | minutes |
| 5 | Routing service down | ETA, fares | "ETA unavailable", fare from distance | fallback ETA, fare from haversine | 0 (degraded) |
| 6 | Trip store primary fails | one region's writes | a few seconds of failed requests | quorum failover, retries with same key | 30 s |
| 7 | Event stream lags | analytics, ops map | nothing in the ride | the cache is the source of truth for dispatch | 0 |
| 8 | Payment provider is down | checkout, capture | rides work, charges queued | authorise later, capture at trip end | 1 h |
| 9 | Push fan-out is down | the app's live updates | stale car, then a poll | polling fallback, resync on reconnect | 0 |
| 10 | A region is lost | its cities | those cities stop matching | traffic shift to a paired region, RPO 5 min | 15 min |
| 11 | A surge of demand in one cell | one cell | no cars, higher price | escalation ladder, pre-positioning | minutes |
| 12 | A bad release | everything, in one city | wrong behaviour | canary per city, kill switch per feature | 5 min |
| 13 | Double-tap on "request" | one rider | one trip | idempotency key | 0 |
| 14 | Double accept by two shards | one driver | one trip wins, the other re-offers | CAS on the driver lease | 0 |
| 15 | Double charge | one rider, a refund | a refund and an apology | capture key, ledger reconciliation | daily |

### 16.1 What degrades, and in what order

The order of degradation is a design decision, not an accident:

```
1. ETA precision        → geometric fallback, +30% error, nobody notices
2. Surge smoothing      → multipliers become coarser, still capped
3. Match speed          → fewer candidates, longer p95 match time
4. Live map refresh     → 4 s instead of 1 s
5. Broadcast offers     → sequential offers only
6. Pooled products      → pooled matching pauses, solo rides continue
7. New requests in a city → 503 with an honest message and a retry time
8. Ongoing trips        → never: the trip finishes even if everything else stops
```

Row 8 is the invariant: **a trip in progress is never lost to a platform
failure.** The trip actor, its log and the driver's app are enough to finish
and charge a ride.

### 16.2 The trip reconciler

A background reconciler exists because the world has partial failures that no
single component can see:

```
every 30 s, per partition:
  searching trips older than 90 s        → no_driver, or re-dispatch
  accepted trips with an expired lease   → re-dispatch or cancel
  in_progress trips with no position 5 m → call the driver, flag for ops
  completed trips with no fare           → compute, settle, alert
  settled trips with no ledger entry     → replay the outbox
  ledger entries with no trip            → reconcile against the provider
```

The reconciler is the design's answer to "what if the write didn't happen". It
is a *repeatedly executed, idempotent* function from durable state to the
desired state, and it is why this design does not need distributed
transactions.

### 16.3 The cell's own outage policy

A cell that has lost its supply (a bridge closed, a storm) must not accept
rides it cannot serve:

- **A circuit breaker per cell**: if `open requests / idle drivers > 20` for
  more than 60 s, the cell stops accepting new requests for the products that
  cannot be served, and says so.
- **The rider is told the truth** with a retry time and an alternative: a
  scheduled ride, a different product, a nearby pickup point.

An honest "no cars" is a design feature. A spinner that never resolves is the
bug.

### 16.4 The incident that is not an outage: surge demand

The New Year case in §3.2 is worth its own failure entry because it is the one
failure where every service is healthy and the product is broken:

```
00:00  800 requests/s in one metro, 40:1 demand to supply
00:02  match time p95 4 min, cancellation 30%
00:06  drivers concentrated in the centre; suburbs starving
00:10  the platform is "up" and unusable; the press notices
```

The design's answer is the whole of §11 plus pre-positioning: the forecast
knows the date, incentives move supply before midnight, surge allocates what
is there, and the escalation ladder is honest with the rest. It is a market
design problem wearing an outage's clothes.

---


## 17. Scaling: cells, shards and the multi-region shape

### 17.1 What scales with what

| Dimension | Driver | Design response |
| --- | --- | --- |
| Trips per day (25M) | trip store, events, payments | partition by city, then by trip; asynchronous everything else |
| Drivers online (8M) | location writes, index memory | shard by cell; 1 GB of state in total |
| Requests/s (3,000) | dispatch, ETA | cells, batching, ETA for the top five only |
| Open sessions (6M) | realtime gateways | scale gateways linearly, sticky per session |
| Cities (12,000) | configuration, compliance | city as a first-class object with its own policy set |
| Events/day (1B) | stream, analytics | partition by city; retention by tier |

### 17.2 The three levels of sharding

```
level 1  the world      → geo-pods: NA, EU, LATAM, APAC, ...   (data residency)
level 2  a geo-pod      → regions: primary + paired             (failure domain)
level 3  a region       → city shards: cells → shard            (scale and blast radius)
```

A request is routed by **city** before anything else: the city decides its
region, its currency, its tax rules, its products, its dispatch cluster and its
data residency. That one routing decision is why a global platform can be
legally in twenty countries and technically one product.

### 17.3 The geo-pod

```mermaid
flowchart TB
    subgraph NA["Geo-pod NA"]
        R1["Region us-east<br/>primary"]
        R2["Region us-west<br/>paired / DR"]
        R3["Region ca-central<br/>Canada residency"]
    end
    subgraph EU["Geo-pod EU"]
        R4["Region westeurope<br/>primary"]
        R5["Region northeurope<br/>paired / DR"]
    end
    FD["Front Door<br/>city → geo-pod → region"] --> NA
    FD --> EU
    R1 <-->|"async replication<br/>RPO 5 min"| R2
    R4 <-->|"async replication"| R5
```

Rules:

- **A city has a home region.** Every write for that city goes there. Replicas
  in the paired region are read-only until a promotion.
- **No cross-geo-pod writes in the ride path.** A rider in Frankfurt must not
  depend on us-east. Cross-pod traffic exists only for global reporting.
- **Data residency is enforced in the router, the storage and the keys.** A
  city's trip rows, breadcrumbs and identity are in its pod, encrypted with a
  key in that pod's vault.

### 17.4 Failover, measured

```
region loss        traffic shifted by DNS/anycast health probes   60 s detection
                   in-flight requests fail fast (no retry storms)
                   dispatch rebuilt from stream replay            5 min
                   RPO: 5 min of trip events (replicated stream)
                   RTO: 15 min for new matching in the region's cities
zone loss          AKS zone-redundant node pools, Redis zone-redundant
                   RPO 0, RTO 30 s (leader election)
process loss       RTO 0 (stateless), dispatch shard 30 s (warm standby)
```

The number that matters in an interview is **RPO 5 minutes of events, RTO 15
minutes for a region**, and the reason: an ongoing trip survives because the
driver's app holds the trip and the events are replicated; new matching waits
for a standby to catch up.

### 17.5 The hot-city problem

Some cities are large enough to need their own region: a metro with 500k
concurrent drivers and 3,000 requests/s on its own. The design does not
special-case them; it *promotes* them:

- a city shard ring becomes its own geo-pod's primary workload, with the same
  modules and a smaller blast radius;
- the router rule becomes `city → that pod`, which is a configuration change,
  not a code change.

This is the shape that makes the design credible at global scale: the same
three levels apply to a town of 20 drivers and to a metro of 500,000.

---

## 18. Security, privacy and trust

### 18.1 Identity

```
rider     OAuth 2.0 + PKCE, phone verification, passkeys, device binding
driver    identity documents, background check, face verification at shift
vehicle   plate, registration, inspection, tier entitlement
device    attested (Play Integrity / App Attest), rooted devices can browse but
          not drive
```

- **The driver's phone is a supply-side security boundary.** A spoofed GPS is
  a fraudulent trip; device attestation plus position sanity (§7.2) is the
  control, and it is enforced before a position enters the index.
- **A rider's session is not a driver's session.** Different scopes, different
  tokens, different rate limits; the driver's token can accept an offer, the
  rider's cannot.

### 18.2 Privacy of location

Location is the most sensitive data in the product:

| Control | Detail |
| --- | --- |
| Minimise | the rider's position is only collected during a trip, not while browsing |
| Mask | the driver sees an approximate pickup point until accepted; the rider sees a nearby car, not a street address |
| Contact | masked phone numbers, in-app calls, no real number ever exchanged |
| Retain | breadcrumbs 90 days hot, 1 year cold, then deleted |
| Delete | account deletion cascades to positions, retaining only the legal minimum |
| Access | an operator can see a trip's positions only through a break-glass flow with an audit record |

### 18.3 Payments

- **The platform never sees a card.** Tokenised at the provider, stored as a
  token; PCI scope is a token and an authorisation id.
- **Fare computation is server-side**, from the trip's own events and the
  city's rule set, never from the client.
- **A fare is a calculation with a version.** Rule set version, surge version,
  route version and quote version are all stored with the fare, so a dispute can
  be recomputed years later.

### 18.4 Fraud and abuse

| Vector | Control |
| --- | --- |
| Fake GPS to farm incentives | device attestation, route plausibility, speed/acceleration checks |
| Collusion (driver and rider) | graph analysis on repeated pairs, positioned anomalies |
| Stolen accounts | device binding, step-up verification on a new device |
| Card testing | provider-side velocity, platform-side account age and risk score |
| Fake trips for promotions | promo eligibility rules, trip completion verification |
| Account takeover of a driver | face check at shift start, unusual route detection |

Risk scoring is in the request path but **never blocking the product on a
model's availability** (§6.2 step 4): a timeout allows with a flag, and the
fraud team reviews afterwards. A fraud system that takes the marketplace down
is a bigger loss than the fraud.

### 18.5 Safety

- **Trip share** with a live link to a trusted contact, read-only and expiring.
- **SOS** in the app: a call to emergency services with the trip context, and
  an internal safety queue with the live position and the driver's details.
- **Masked contact** and **in-app recording** where the law allows, with the
  retention that the law requires.
- **The safety path is not the ride path.** It is a separate, over-provisioned
  service with its own dependencies, because it must work when the marketplace
  is having its worst hour.

---

## 19. Observability and SLOs

### 19.1 The SLOs

| SLI | SLO | Error budget policy |
| --- | --- | --- |
| Request acceptance (p99) | < 300 ms | freeze releases at 50% burn |
| Match within 60 s | 96% of requests | dispatch rollback |
| Pickup ETA p50 | < 5 min in a dense city | ops review, not a release gate |
| Position freshness (p95) | < 2 s | ingest on-call |
| Trip state consistency | 99.999% of trips settle correctly | sev1, money path |
| Payment capture | 99.9% within 5 min of trip end | finance on-call |
| Realtime delivery | 99.9% of events within 2 s | gateway on-call |
| Fare accuracy | 99.95% of fares match a recomputation | sev1, audit |

### 19.2 What to instrument, and where the truth is

```
per request    one trace: POP → API → trip → dispatch → offer → accept
               (the trace id is returned to the app and shown in support)
per city       a live dashboard: open requests, idle drivers, ETA percentiles,
               match rate, cancellation rate, surge per hexagon
per trip       the event log is the truth; metrics are the aggregate signal
per dependency the four golden signals, plus a saturation metric for memory
```

The one non-obvious instrumentation decision: **trace the trip, not just the
request.** A ride is a minute-long flow across five services, and the trace
that ends at the HTTP 201 tells you nothing about the four minutes that follow.
The trip id is the trace id's parent.

### 19.3 The alerts that page a human

| Alert | Condition | Why it pages |
| --- | --- | --- |
| Match rate collapse | a city's match rate < 80% for 3 min | the product is down for that city |
| Dispatch staleness | a shard's last round > 10 s | the shard is wedged |
| Location lag | ingest p99 > 5 s | ETA is about to lie |
| Double-assignment rate | any | the invariant in §13.1 is broken |
| Payment failure rate | > 2% for 10 min | money is not moving |
| Fare mismatch | > 0.5% on recomputation | a rule or a route is wrong |
| Lease leak | drivers stuck `enroute` > 10 min | supply is vanishing |
| Region failover | any | a human must know |

---

## 20. Cost

The unit economics of a ride are public knowledge and the platform's cost per
trip is the design's constraint. An indicative model, at 25M trips/day:

| Line | Monthly | Note |
| --- | --- | --- |
| Compute (dispatch, APIs, gateways) | $1.4M | 2,000 vCores equivalent, mostly stateless |
| Real-time state (Redis-class) | $0.3M | ~1 GB of live state, paid for durability and ops |
| Trip store (OLTP) | $0.9M | 62 GB/day, 68 TB total, 8 regions |
| Event stream | $0.2M | 1B events/day, 7-day retention |
| Analytics and ML | $1.1M | 52 TB of breadcrumbs, forecasting, experimentation |
| Routing and maps | $0.6M | graph artifacts, traffic, tiles |
| Payments | variable | provider fees, not infrastructure |
| Egress | $0.5M | 2.4 Gbps of location ingress, 18 MB/s of push |
| **Infrastructure total** | **~$5.0M** | ≈ $0.0067 per trip |

Per trip, infrastructure is well under a cent; the money is in payments, maps,
support and driver incentives. The design consequence: **do not gold-plate the
record loop** (it is 20% of the bill), and **do not under-provision the
real-time loop** (it is 20% of the bill and 100% of the product).

The three cost levers that actually move:

1. **Sampling.** Breadcrumbs at 1/15 s instead of every position is a 3×
   reduction in the largest storage line.
2. **Retention tiers.** Hot 30 days, cold 1 year, Parquet in object storage:
   a 10× reduction against a single hot store.
3. **Cell packing.** Fewer, larger cells on one shard is cheaper and more
   fragile; the design point (300 cells per shard) is where a shard failure
   costs a neighbourhood, not a city.

---

## 21. The Azure mapping

The full deployment design is in `azure-deployment-design.md`; this is the
mapping a system design interview expects to hear.

| Component | Azure service | Why |
| --- | --- | --- |
| Global entry, WAF, TLS | **Azure Front Door Premium** | anycast POPs, WAF, per-city routing, fast failover |
| API gateway, JWT, quotas | **API Management** + self-hosted gateway | policy at the edge, per-rider quotas |
| Ride API, trip service | **AKS** (or Container Apps for the smaller services) | full control of networking and placement for the latency-critical path |
| Dispatch shards | **AKS**, stateful sets, zone-redundant node pools | in-memory state with a warm standby per shard |
| Driver location ingest | **AKS** with gRPC/HTTP2 + **Azure Managed Redis** | 2.5M writes/s; Redis as the shared cell registry and rebuild source |
| Live state | **Azure Managed Redis** (Enterprise, zone-redundant) | sub-ms reads, persistence for rebuild |
| Trip store | **Azure Cosmos DB** (partition `cityId`/`tripId`) | 99.999% write availability, multi-region, per-region consistency |
| Ledger and payments | **Azure SQL Database** Business Critical, zone-redundant | transactions and a familiar relational model for money |
| Event stream | **Event Hubs** (Kafka surface), partition by city | 1B events/day, replay, Kafka ecosystem |
| Analytics | **Azure Data Explorer** + **Blob/Fabric** | live ops and long-term breadcrumbs |
| Routing graph and traffic | **Azure Maps** + a self-hosted routing service on AKS | custom ETA and pricing need the graph in-process |
| Scheduled and async work | **Service Bus** + **Container Apps jobs** | timers, receipts, reconciler, incentives |
| Push notifications | **Notification Hubs** | device fan-out for backgrounded apps |
| Masked calls and SMS | **Azure Communication Services** | number masking, in-app calling |
| Secrets and keys | **Key Vault** + **Managed HSM** | per-geo-pod keys, residency |
| Identity | **Entra External ID** + platform identity | rider and driver sign-in |
| Observability | **Azure Monitor**, **Managed Grafana**, App Insights | one trace per trip across five services |
| Deploy | **AKS** + **Container Registry** + **GitHub Actions (OIDC)** | no stored credentials, canary per city |

The two mappings that interviewers probe:

- **"Why Cosmos DB and not just one SQL cluster?"** Because trip writes are
  25M a day with a per-trip partition key, the access pattern is a point read
  by trip id, and the write availability and multi-region shape matter more
  than joins. The money path is separate in SQL because money wants
  transactions and statements, not scale.
- **"Why AKS and not only Container Apps?"** The dispatch shard is a stateful,
  latency-critical, in-memory process with a warm standby and a stable network
  identity. That is a stateful set with placement control, which is what AKS is
  for. The stateless services run wherever is cheapest.

---

## 22. The interview playbook

### 22.1 The 45-minute shape

| Minutes | What to do |
| --- | --- |
| 0–4 | Clarify the product: rider app, driver app, marketplace, payments, safety. Ask about scale and regions. |
| 4–9 | Requirements and non-functional targets; write the SLOs on the board. |
| 9–14 | Estimation: 25M trips, 3,000 req/s, 2.5M location writes/s, 1 GB of live state. |
| 14–20 | The request path end to end, one diagram, three writes in order (§6). |
| 20–32 | The core: location index (§8), dispatch (§9), ETA (§10), surge (§11). This is where the depth is. |
| 32–38 | Trip state machine, lease, idempotency, reconciliation (§12, §13). |
| 38–42 | Failure table and degradation order (§16). |
| 42–45 | Scale, regions, cost, and what you would do with more time. |

### 22.2 The questions that separate candidates

| Question | A weak answer | A strong answer |
| --- | --- | --- |
| How do you find the nearest driver? | "a database query with PostGIS" | "an in-memory grid index, ring search with an early stop, ETA on the top five" |
| How do you assign drivers? | "nearest driver wins" | "batch per cell every 2 s, minimise total wait, account for declines and deadhead" |
| What if two riders get one driver? | "a lock" | "a CAS on the driver's lease with a fencing token; the loser re-offers" |
| How do you handle the location firehose? | "Kafka to a timeseries DB" | "in-memory latest-value index; the stream is for analytics and rebuild, never for dispatch" |
| How do you price a ride? | "a surge multiplier from supply and demand" | "a per-cell clearing price with hysteresis, smoothing, caps, and a quote with a TTL" |
| What happens at New Year's? | "we scale up" | "the bottleneck is supply per hexagon; forecast, pre-position, price, and be honest" |
| How do you not double charge? | "idempotency" | "a capture key per trip and version, a ledger, and a daily reconciliation against the provider" |
| Multi-region? | "active-active everywhere" | "city → region, active-active inside a pod, warm standby across pods, RPO 5 min" |

### 22.3 The five things to say that most candidates do not

1. **The real-time loop and the record loop have different consistency
   requirements, and mixing them is the classic failure.**
2. **The batch is a fairness mechanism**, not an optimisation.
3. **The driver's acceptance is the real dispatch**, and a declined offer is a
   cost the cost function must model.
4. **The bottleneck under a demand spike is supply per hexagon, not request
   throughput.**
5. **A trip in progress is never lost**, and that invariant decides where the
   trip state lives.

### 22.4 What to do when you get stuck

- If you cannot remember the matching algorithm, describe the *cost matrix*
  and a greedy over it, then say "the optimum is Hungarian or min-cost flow,
  and the batch is small enough to afford it".
- If you cannot remember the geohash encoding, draw cells and say "any
  space-filling curve gives me prefix-searchable cells; H3 for pricing because
  its neighbours are uniform".
- If you cannot remember the Azure names, describe the *capability* — anycast
  edge, managed Redis, partitioned document store, event log, columnar
  analytics — and then map them.

---

## 23. Decisions log

| # | Decision | Alternatives | Why this one | What it costs |
| --- | --- | --- | --- | --- |
| D1 | Cell as the unit of scale | city, driver, user | small enough for optimal matching, big enough to shard | a partitioner that must understand geography |
| D2 | Latest-value in-memory index | geo DB, search index | 2.5M writes/s at 2 ms | rebuild logic, warm standby |
| D3 | Batched dispatch every 2 s | per-request greedy | fairness and total wait | up to 2 s of added latency |
| D4 | One trip actor per partition | shared row with a lock | ordered history, replay, no lost updates | a mailbox per trip |
| D5 | Trip durable before any offer | offer first | never drive to an unknown rider | one write before the first offer |
| D6 | Driver lease with a fencing token | distributed lock | no stale writer can move a driver | token plumbing everywhere |
| D7 | Quotes are cached with a TTL | durable quote rows | a price view is not a write | repricing on expiry |
| D8 | Surge per coarser hexagon | per dispatch cell | smoothing, less flicker | slightly less precise pricing |
| D9 | Event stream is not on the dispatch path | Kafka-consumer dispatch | the ride path survives analytics | a rebuild path |
| D10 | City → region routing | user → nearest region | residency, latency, blast radius | a stale city map is a bad route |
| D11 | Cosmos DB for trips, SQL for money | one store for both | scale for trips, transactions for money | two stores, one reconciler |
| D12 | At-least-once push with sequence numbers | exactly-once | cheaper and correct with dedupe | client resync logic |

---

## 24. Contracts

### 24.1 Rider-facing

```
POST /v1/quotes
  { pickup, dropoff, product }
  → 201 { quoteId, price, currency, surge, pickupEtaSec, ttlSec, product }

POST /v1/rides
  Idempotency-Key: <uuid>
  { quoteId, pickup, dropoff, product, paymentMethodId }
  → 201 { tripId, state: "searching", quote }
  → 409 { code: "quote_expired" | "active_trip_exists" | "product_unavailable" }

GET /v1/rides/{tripId}
  → 200 { tripId, state, driver?, vehicle?, pickupEtaSec?, route?, fare? }

GET /v1/rides/{tripId}/events?after=<seq>
  → 200 { events: [{ seq, type, at, payload }] }

POST /v1/rides/{tripId}/cancel
  Idempotency-Key: <uuid>
  { reason }
  → 200 { state, cancellationFee? }

GET /v1/rides/{tripId}/receipt
  → 200 { fare: { base, distance, time, surge, tolls, tax, total }, receiptUrl }
```

### 24.2 Driver-facing

```
POST /v1/driver/status   { state: "online" | "offline", position }
  → 200 { state, currentTripId? }

POST /v1/driver/positions
  { samples: [{ lat, lng, heading, speed, accuracy, ts }] }   -- batched
  → 202

GET  /v1/driver/offers
  (server push preferred; this is the poll fallback)
  → 200 { offers: [{ offerId, tripId, pickup, dropoff, price, pickupEtaSec, expiresAt }] }

POST /v1/driver/offers/{offerId}/accept
  → 200 { tripId, rider: { firstName }, pickup, routeId }
  → 409 { code: "taken" | "expired" }

POST /v1/driver/trips/{tripId}/arrived | /start | /complete
  → 200 { state }
```

### 24.3 Internal

```
POST /internal/dispatch/request        { tripId, pickup, product, attempt }
POST /internal/trips/{tripId}/accept   { driverId, offerId, leaseToken }
POST /internal/trips/{tripId}/state    { state, version, evidence }
POST /internal/leases/{driverId}/release { leaseToken, reason }
GET  /internal/cells/{cellId}/state    → { supply, demand, surge, etaP50 }
```

Every internal call carries `tripId`, a `version` or a token, and is idempotent.
An internal call without an idempotency story is a call that will be retried
into a duplicate.

---

## 25. Worked examples

### 25.1 One request, end to end, with numbers

```
20:14:02.310  rider taps Confirm; quote q-7712, $14.20, surge 1.0
20:14:02.312  POST /v1/rides from the app, idempotency key k-991
20:14:02.404  Front Door POP us-west, TLS resumed, WAF passed   (+22 ms)
20:14:02.412  API auth: JWT valid, rider not rate-limited        (+8 ms)
20:14:02.420  fraud score 0.03, allow                             (+8 ms)
20:14:02.432  trip t-01J8 created, state=requested, quorum ack   (+12 ms)
20:14:02.433  201 returned to the app; "finding your driver"     (+1 ms)
20:14:02.441  dispatch: cell 88283082b9fffff, ring 0–1
20:14:02.443  38 idle drivers found; top 5 by eta_rank          (+2 ms)
20:14:02.455  routed ETA for 5, p99 3 ms each, parallel          (+12 ms)
20:14:02.456  batch of 3 requests, Hungarian on 3 × 38 padded
20:14:02.457  driver d-4410 chosen: 2.1 min away, w3 penalty paid
20:14:02.462  offer sent over the driver's push channel
20:14:09.640  driver accepts; CAS on d-4410 lease v=88 → v=89
20:14:09.652  trip accepted, durable; rider push "Marco, 4 min"
20:14:16.020  driver en route; ETA 4 min, live positions 1 Hz
20:15:14.000  driver arrives (geofence 10 s), rider boards, start
20:26:52.400  dropoff geofence; trip completed
20:26:52.480  fare: base 2.50 + 4.8 km × 1.35 + 12 min × 0.35
              + surge 0 + toll 0 + tax 8% = $14.98
20:26:52.500  capture with key t-01J8:v1; ledger entry written
20:26:53.900  receipt pushed; driver released to online
```

Notice the two gaps a candidate should be able to explain: **7.2 seconds
between offer and accept** (a human) and **58 seconds between accept and
arrival** (a car). The platform's own contribution is 143 ms.

### 25.2 Why the p95 match time is 45 s, not 7 s

Because the example above is the best case. The distribution:

```
p50   9 s    a driver in the same cell accepts
p90  28 s    the first two offers are declined or expire
p95  45 s    the ring expands twice and the third attempt lands
p99  78 s    broadcast of 3, a driver 1.8 km away, an honest 5 min ETA
```

The design's lever on p95 is not speed, it is **candidate quality**: offering
the driver most likely to accept. A dispatch that is 100 ms faster and offers
to a 60%-decline driver has a worse p95.

### 25.3 The arithmetic of a demand spike

A concert ends: 18,000 people exit a stadium in 12 minutes.

```
requests            18,000 × 0.35 (share who ride) = 6,300 in 12 min
request rate        6,300 / 720 s = 8.75 /s in one district
nearby supply       300 idle drivers in the district
supplyable          300 drivers / 4 min per trip = 75 trips/min = 1.25 /s
demand:supply       8.75 / 1.25 = 7:1
result              multiplier 2.0–2.6, match p95 4 min, 18% give up
```

The design response is not more compute: it is **forecast** (a fixture list is
public), **pre-positioning** (incentives move 400 drivers to the district by
21:45), and **honesty** (a scheduled pickup for the people who prefer a
guarantee).

### 25.4 A capacity check against §3

```
location writes     2.5M/s design, 2.3M/s modeled   → 92% utilisation, 8% headroom
dispatch            3,000/s design, 1,670/s peak     → 56% utilisation
ETA calls           15,000/s design, 15,000/s peak   → at budget, needs 4 replicas/region
trip events         46,000/s peak, 200k/s capacity   → 23%
state               ~1.0 GB live                      → fills one large Redis shard set
```

One number is at its budget (routing). That is the number to over-provision,
and it is also the cheapest: a routing replica is a cache of a nightly artefact.

---

## Appendix: what this document is and is not

- It is a **self-consistent design**: the 25M trips, 8M drivers, 3,000 req/s,
  2.5M location writes/s and 1 GB of live state in §3 are the same numbers in
  §8, §9, §16, §17 and §20, and in the lab's Scale page. Change one and six
  sections need the same edit.
- The lab's **dispatch, geo index, ETA and state machine are real
  implementations** of §8–§12, and its tests assert what it can: one driver per
  trip, no assignment to a car that was not a candidate, an optimal batch never
  worse than greedy, legal transitions only, a stale writer refused, and a
  simulation that never puts one driver on two rides. The rider-uniqueness index
  and the ledger are the design's; the lab exercises their shape, not their
  database constraints.
- Its **latency numbers are measured in a browser** and labelled as such. The
  budgets here are the design's; they are not a benchmark of the lab.
- Prices, SKUs and quotas in §20 and §21 are **indicative**, captured around
  the writing date. Verify them on Microsoft Learn and the Azure pricing
  calculator before committing to a budget.
- Regulatory statements (residency, retention, recording, surges) are
  **jurisdiction-dependent**. They shape the design; they are not legal advice.
- **Pooling (shared rides) is out of scope** and would be a design of its own:
  insertion into a route is a different optimisation (§9.1's last row).
