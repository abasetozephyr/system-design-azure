# Flash-sale inventory — system design and Azure deployment

A worked design for the inventory and reservation path behind a timed product drop: 400,000 units across 200 SKUs, 1.2M buyers in the first minute, one hero SKU with 50,000 units that is gone in 6.25 seconds. The running example is a retail drop, but §1–§15 are the general discipline of any finite resource sold under contention: requirements, estimation, contracts, the counter layer, hot-key sharding, the two sources of truth, failure. §16 maps it to concrete Azure services, and §18 moves the same architecture to seats, codes, slots and supply.

Companion: [`azure-inventory-flow.html`](azure-inventory-flow.html) animates every path described here.

---

## Contents

1. [Problem and scope](#1-problem-and-scope)
2. [Requirements](#2-requirements)
3. [Estimation](#3-estimation-back-of-the-envelope)
4. [High-level architecture](#4-high-level-architecture)
5. [Request paths](#5-request-paths)
6. [API design](#6-api-design)
7. [Data model](#7-data-model)
8. [The counter layer](#8-the-counter-layer)
9. [The hot key and the ceiling on one SKU](#9-the-hot-key-and-the-ceiling-on-one-sku)
10. [Two sources of truth, and the expiry](#10-two-sources-of-truth-and-the-expiry)
11. [Code for the critical paths](#11-code-for-the-critical-paths)
12. [Handling huge traffic](#12-handling-huge-traffic)
13. [Reliability and degradation](#13-reliability-and-degradation)
14. [Security, fairness and abuse](#14-security-fairness-and-abuse)
15. [Observability](#15-observability)
16. [Azure mapping and deployment](#16-azure-mapping-and-deployment)
17. [Failure modes and bottlenecks](#17-failure-modes-and-bottlenecks)
18. [The same architecture for other systems](#18-the-same-architecture-for-other-systems)
19. [Decisions log and open questions](#19-decisions-log-and-open-questions)

---

## 1. Problem and scope

### 1.1 What we are building

A retailer announces a drop: a limited shoe, a console, a signed edition. At the announced second, more than a million people press "Buy" against 400,000 units. The system must do three things at once, and they pull against each other:

1. **Never sell the same unit twice.** That is not an SLO, it is a legal and financial property. An oversold drop is a refund campaign, a chargeback wave and a headline.
2. **Give every buyer an answer.** "Sold out" is an answer. A spinner that ends in a 504 after forty seconds is not, and it is what turns a disappointing drop into a hostile one.
3. **Survive a six-second spike of 15,000 attempts a second** on a single SKU, and a second spike ten minutes later when the abandoned holds come back.

Everything that follows — the queue in front of the door, the one key that owns 50,000 units, the ledger that survives losing Redis, the scheduled messages that time the holds out — comes from those three sentences.

### 1.2 In scope

- Admission control: who gets to attempt, in what order, and what the waiting page says while they wait.
- A reservation contract: allocate, confirm, release, with the idempotency keys and the status codes the clients need.
- The counter that owns the stock, its Redis layout, and its Lua.
- The ledger that owns the money, its schema, and its state machine.
- The reconciliation between the two, in both directions, including a Redis loss mid-drop.
- The expiry path: who releases a hold, when, and why it is exactly-once.
- Fairness and abuse: scalpers, bots, per-identity caps.
- Ops: the drop calendar, the rehearsals, the runbook, the Azure mapping and the cost.

### 1.3 Out of scope

The storefront itself, search and recommendations, pricing and promotions, catalogue and merchandising, payment acquiring and card storage (the PSP owns the card; we never see it), fulfilment and shipping, returns, the analytics warehouse, and the marketing that produces the spike in the first place.

### 1.4 Assumptions (change these first)

| # | Assumption | Value | If it is wrong |
| --- | --- | --- | --- |
| A1 | Buyers arriving in the first minute of a drop | 1,200,000 | Scales §3 linearly; the queue, not the counter, absorbs it |
| A2 | Purchase attempts at peak | 15,000/s | Drives §9 entirely; above 8,000/s the queue is mandatory |
| A3 | Units in a drop | 400,000 across 200 SKUs; the hero SKU 50,000 | Drives the sell-out time and the ledger size |
| A4 | Hold before payment | 10 minutes | Drives §10 and the Service Bus scheduled messages |
| A5 | Holds that become paid orders | 70% (30% abandon) | Drives the second wave at T+10 and the PSP call rate |
| A6 | Cap per buyer | 2 units per SKU per drop | Drives the per-user key in §8.3 |
| A7 | Page reads at peak | 40,000/s (1.2M buyers × 2 views) | Drives the edge cache, not the origin |
| A8 | Regions | 3 (NA, EU, APAC), one home region per drop | Inventory is not geo-partitionable (§13.4) |
| A9 | Ceiling on one SKU key | 8,000 script calls/s, measured | Driven by one Redis core; see §9.2 |
| A10 | Payment provider | p95 1.8 s authorise, 2% decline, webhook p95 4 s | Drives the confirm path and the hold TTL |

### 1.5 Why inventory is not a counter and not a rate limiter

The two designs this one sits next to in this repository are worth naming, because reusing their shape is the most common way to get inventory wrong.

| Property | Request counter (sibling lab) | Rate limiter (sibling design) | Inventory (this design) |
| --- | --- | --- | --- |
| State | Aggregate, approximate is fine | Authoritative per window, approximate at the edge | Authoritative per unit, exact or nothing |
| Failure to write | A lost increment is a small error | A lost increment is a slightly generous limit | A lost decrement is a unit sold twice |
| Read of the state | Tolerant of seconds of staleness | Bounded staleness, with a lease | Never stale on the write path |
| Write rate | 8,000 batches/s, spread over shards | 40,000 decisions/s, 95% off Redis | 8,000/s on **one** key, on purpose |
| The enemy | Distance between the regions | A whale tenant on one shard | A million people and one SKU |
| Recovery after state loss | Recompute from the log | Restore, then max(cell, rollup) | Rebuild from the ledger and refuse to sell meanwhile |

The counter tolerates approximation because it is a measurement. The limiter tolerates bounded over-admission because a limit is a policy. Inventory tolerates neither: it is a physical fact, and the only thing a design may lose is availability while it finds out what the fact is.

---

## 2. Requirements

### 2.1 Functional requirements

| ID | Requirement | Acceptance |
| --- | --- | --- |
| FR1 | Enter a drop | `POST /v1/drops/{drop}/tickets` returns `{ticket, not_before, admissible_at}`; nobody is refused, everybody is ordered |
| FR2 | Read stock | `GET /v1/skus/{sku}/stock` returns `remaining` and `state`, cached 1 s at the edge; p95 ≤ 60 ms |
| FR3 | Reserve a unit | `POST /v1/skus/{sku}/reservations` returns 201 with `reservationId`, `expiresAt`; 409 `sold_out` when there is none; 429 with `Retry-After` when the ticket is not yet valid |
| FR4 | Reserve idempotently | The same `Idempotency-Key` returns the same reservation and never allocates a second unit |
| FR5 | Confirm | `POST /v1/reservations/{id}/confirm` (or the PSP webhook) moves HELD → PAID; 409 `expired` after `expiresAt` |
| FR6 | Release | `DELETE /v1/reservations/{id}` returns the unit and moves HELD → RELEASED |
| FR7 | Expire | A hold not confirmed in 10 minutes is released exactly once, and the unit is sellable again |
| FR8 | Fairness | A buyer holds at most 2 units per SKU per drop; a second attempt returns the first hold, not a 409 |
| FR9 | Restock | An authorised operator raises `total` by N units during a drop, with a reason, an approver and an audit row |
| FR10 | Traceability | Every reservation is traceable end to end: ticket → allocation → ledger row → confirmation → fulfilment event |

### 2.2 Non-functional requirements

| ID | Requirement | Target | How it is met |
| --- | --- | --- | --- |
| NF1 | Correctness | Zero oversell, ever | One script, one key, one invariant (§8.4); the ledger re-checks (§10.5) |
| NF2 | Reserve latency | p95 25 ms, p99 60 ms in-region | One Redis round trip plus one SQL insert (§5.3) |
| NF3 | Read latency | p95 60 ms, p99 150 ms at the edge | Front Door cache with a 1 s TTL (§12.2) |
| NF4 | Availability during a drop | 99.9% of reservation attempts get a real answer | Waiting room + the degradation ladder (§13.3) |
| NF5 | Durability | RPO 0 for an accepted reservation | The ledger row is written in the same request (§10.2) |
| NF6 | Recovery | RTO 20 min for the selling path after a region loss | Paused sale, ledger rebuild, resume (§13.4) |
| NF7 | Fairness | No single buyer above 2 units; bots below 1% of paid orders | §14 |
| NF8 | Elasticity | Absorb 200× the daily average for 10 minutes | Pre-scaled on the drop calendar, not by autoscale (§12.7) |
| NF9 | Cost | ≤ ~$14k/month for the whole platform | §16.6 |
| NF10 | Observability | Every requirement above is a live SLO with an alert | §15 |

---

## 3. Estimation (back of the envelope)

Every number here is used again later. Redo the block if you change an assumption in §1.4.

### 3.1 Formulas

```
reads/s     = buyers × views / 60
origin/s    = reads/s × (1 − edge_hit)
admitted/s  = min(attempts/s, ceiling of one SKU key)
sellout     = units / admitted/s
returned    = units × (1 − completion)
ledger rows = units
```

### 3.2 Results

| Quantity | Working | Result |
| --- | --- | --- |
| Page reads in the first minute | 1.2M × 2 | 2.4M |
| Page reads/s peak | 2.4M / 60 | **40,000/s** |
| Page egress at peak | 40,000 × 300 KB | 12 GB/s ≈ **96 Gbps** |
| Page reads reaching our origin (98% edge hit) | 40,000 × 0.02 | 800/s |
| Stock reads at the edge | 1.2M / 5 s poll | **240,000/s** |
| Stock reads at the origin (1 s TTL, 200 SKUs, 3 regions) | 200 × 3 | ≈ 600/s |
| Purchase attempts at peak | A2 | **15,000/s** |
| Attempts admitted | A9 | **8,000/s** |
| Queue growth at peak | 15,000 − 8,000 | 7,000/s |
| Time to sell the hero SKU | 50,000 / 8,000 | **6.25 s** |
| Total attempts in the first minute | 15,000 × 60 | 900,000 |
| Paid orders per drop | 400,000 × 0.7 | 280,000 |
| Units returned by abandoned holds | 400,000 × 0.3 | **120,000** at T+10 min |
| Redis script calls at peak | admitted + releases + confirms | **≈ 9,100/s** |
| Redis memory (holds, user keys, 200 hashes) | 400,000 × ~110 B + 400,000 × ~120 B | **≈ 95 MB** |
| SQL rows per drop | 400,000 × ~700 B | ≈ 280 MB |
| SQL inserts/s at peak | admitted attempts | **8,000/s** |
| SQL inserts/s averaged over the 10-minute window | 400,000 / 600 | 667/s |
| Service Bus scheduled messages per drop | one per hold | 400,000 |
| Service Bus ingress at peak | 8,000/s | 8 messaging units |
| Payment authorisations at peak | 280,000 / 600 s × 2.3 | **≈ 1,070/s** |
| Telemetry into Event Hubs (1 in 10 attempts) | 1,500 × 120 B | 180 KB/s, 15 GB/day |
| Orders after a year | 3 drops/week × 280,000 | 44M rows, archived at 90 days |

### 3.3 What the numbers decide

- **96 Gbps of page traffic against 30 Mbps of API traffic.** The biggest number in the design belongs to HTML that never touches our code. It decides that the product page is static, that stock is a 1 s cached read, and that the drop page must survive on the edge alone: if the origin is needed to render the page, the page is down while the sale is fine.
- **8,000 admitted of 15,000 attempted.** The queue is not a growth precaution, it is the load-shedding mechanism that keeps one Redis core at 60% of its ceiling. Removing it moves the failure from "you waited 40 seconds and were told sold out" to "the counter timed out and 15,000 people got a 504 while units remained".
- **6.25 seconds.** That is the entire hot-key event. Nothing in Azure autoscales inside six seconds, which is why §12.7 pre-scales on the calendar instead.
- **120,000 units returning at exactly T+10:00.** The design's second spike is caused by its own hold TTL. Left alone it arrives as a cliff; §10.6 spreads it.
- **8,000 inserts/s against a 667/s average.** The database must be sized for a number it sees for six seconds, twenty times a day at most. That is the cost argument for a pre-scaled single primary instead of a globally distributed database.

---

## 4. High-level architecture

```mermaid
flowchart TD
  B[Buyers, bots] --> FD[Azure Front Door<br/>WAF, static page, stock cache]
  FD -->|page| SP[Static storefront<br/>Blob + Front Door cache]
  FD -->|API| APIM[API Management<br/>JWT, ticket check, per-identity quota]
  APIM --> Q[Ticket issuer<br/>Container Apps]
  APIM --> R[Reservation API<br/>Container Apps]
  R -->|EVALSHA, one slot| RD[(Azure Managed Redis<br/>stock + holds + per-user key)]
  R -->|insert, synchronous| SQL[(Azure SQL<br/>reservation ledger)]
  R -->|scheduled message| SB[Service Bus<br/>hold expiry, order events]
  SB --> SW[Hold sweeper<br/>Container Apps job]
  SW --> RD
  SW --> SQL
  R --> PSP[Payment provider]
  PSP -->|webhook| PAY[Payment webhook API]
  PAY --> RD
  PAY --> SQL
  R --> EH[Event Hubs]
  PAY --> EH
  SB --> EH
  EH --> ADX[Data Explorer<br/>sell-through curves]
  FD --> FEED[Stock feed<br/>Container Apps]
  FEED --> RD
  OPS[App Insights, Key Vault,<br/>ACR, GitHub Actions] --- R
```

The shape in one paragraph: everything expensive happens behind a queue. The page is static and cached; the stock number is a cached read; the only two things that must be exact are a Redis script call on a single key per SKU and a ledger insert on one primary database. The queue in front of them is what keeps both inside their ceilings during a spike that is 200× the daily average.

---

## 5. Request paths

### 5.1 The page read at T−5 s

1.2M buyers open the product page in the last seconds before the drop. Front Door serves the HTML from its cache after the first request per POP; 98% of reads never reach the origin. The page carries the drop's announced time and asks the stock endpoint for a number with a 1 s TTL.

At 40,000 page reads a second, the origin sees 800. At 240,000 stock polls a second, the origin sees hundreds. The product of those two decisions is that the storefront's traffic is Front Door's problem, not the reservation service's, and the drop's most visible moment does not depend on any of the code in §11.

### 5.2 The queue: a ticket, not a connection

A buyer who presses "Buy" is admitted through a page served by the queue, not through the API. The ticket service issues a signed ticket that says *when* the holder may attempt, computed from the arrival sequence number and the admission rate:

```
position = next sequence number
not_before = drop_start + position / admission_rate
```

The buyer's browser waits locally until `not_before`, then calls the reservation API with the ticket in a header. Nothing polls. At 1.2M waiting buyers a polling design would be 240,000 requests a second doing nothing; a clock is free.

The arithmetic that the queue has to be honest about: 15,000 attempts arrive a second, 8,000 a second are admitted, and 50,000 units are gone in 6.25 seconds. So most tickets are never used — 900,000 attempts in the first minute against 50,000 admitted attempts. That is not a flaw in the queue; it is the drop's actual shape. The ticket is a promise of an **answer**, not a promise of stock, and the answer for most of the crowd is "sold out at 17:00:06, more units at 17:10" delivered at the edge instead of by 1.2M reservation calls. A queue that only counted down would be a worse design: it would keep a million people waiting for a sale that ended in six seconds.

This is the least obvious decision in the design, so it is worth the sentence: the waiting room is **a clock, not a queue**. Its state is one counter of tickets issued and one dicey admission rate, and the ticket is a signed timestamp. There is no per-waiter row to keep warm.

### 5.3 Reserve a unit

```
POST /v1/skus/hero-17/reservations
Idempotency-Key: 9f2c…   ticket: <signed, not_before in the past, region NA>
```

API Management validates the JWT, verifies the ticket's signature, expiry and region, and applies a per-identity quota of 30 attempts a minute — the cheap defence against a retry loop that would otherwise arrive as a self-inflicted spike. The reservation API then:

1. Runs one `EVALSHA` against `{hero-17}`: check the buyer's key, check `total − sold − held ≥ qty`, increment `held`, add the hold to the expiry sorted set, write the buyer's key with a TTL equal to the hold's lifetime. One round trip, one slot, 1.5 ms p99.
2. Inserts the ledger row in Azure SQL: id, sku, buyer, qty, state `HELD`, `expires_at`, the PSP idempotency key derived from the reservation id. One insert, 4 ms p95.
3. Schedules the expiry message on Service Bus for `expires_at`, and returns 201 with the reservation id, the expiry and the amount.

Step 2 is deliberately synchronous and step 3 is deliberately after it. An allocation Redis knows about and SQL does not is a unit that may be lost when Redis restarts; a ledger row whose expiry message failed to schedule is caught by a reconciler that reads the table, not a queue.

### 5.4 Pay and confirm

The storefront sends the buyer to the PSP's hosted fields. The PSP authorises (p95 1.8 s) and calls our webhook within a few seconds. The webhook handler:

1. Verifies the PSP signature and reads the reservation id from the metadata we sent.
2. Runs the confirm script on `{hero-17}`: `ZREM` the hold, on success `held −= qty` and `sold += qty`.
3. Updates the ledger row HELD → PAID with the PSP's transaction id, guarded by `WHERE state = 'HELD'`.
4. Publishes an order event to Service Bus for fulfilment and email.

If the reservation has already expired, step 2 returns `gone` and step 3 updates nothing. The unit went back on sale, and §10.6 decides what the customer is told.

### 5.5 The hold that expires

Nothing polls a ten-minute timer per reservation. The expiry message scheduled at reservation time becomes visible on its queue at `expires_at`, and one consumer releases the hold with a script whose idempotence is one command's return value: `ZREM` returns 1 only for the caller that actually removed the hold. Two sweepers racing, a retry after a timeout, or a replay of the message all release exactly once.

That one line — the `ZREM` guard — is what makes the whole release path safe without a distributed lock, a row reservation, or a transaction across two systems.

---

## 6. API design

### 6.1 Endpoints

| Method | Path | Purpose | Success | Failures |
| --- | --- | --- | --- | --- |
| POST | `/v1/drops/{drop}/tickets` | Join the drop, get a time | 201 `{ticket, notBefore, position}` | 429 `queue_closed` after sell-out |
| GET | `/v1/skus/{sku}/stock` | Cached stock read | 200 `{remaining, state}` | — |
| POST | `/v1/skus/{sku}/reservations` | Allocate | 201 `{reservationId, expiresAt, qty}` | 409 `sold_out`, 409 `already_held`, 429 `not_yet`, 403 `ticket_invalid` |
| GET | `/v1/reservations/{id}` | Read own reservation | 200 state | 404 |
| POST | `/v1/reservations/{id}/confirm` | Confirm an authorisation | 200 `{state:"PAID"}` | 409 `expired`, 402 `payment_failed` |
| DELETE | `/v1/reservations/{id}` | Release | 204 | 409 `expired`, 404 |
| POST | `/v1/skus/{sku}/restock` | Ops only, maker-checker | 202 `{total}` | 403, 409 `drop_closed` |
| POST | `/v1/webhooks/payments` | PSP callback | 200 | 400 on a bad signature, 409 on an unknown reservation |

### 6.2 Status codes that matter

`sold_out` and `expired` are 409, not 404, because the client's next action is different from a missing resource: sold out means stop trying, expired means re-reserve. `not_yet` is a 429 with `Retry-After` set from the ticket's `not_before`, never 0 — a client that retries a 429 immediately turns the queue into the spike the queue exists to prevent. Losing that distinction costs an incident; §14.4 shows the client contract.

### 6.3 The reservation payload

```json
{
  "reservationId": "res_01J8Y0Z9K4",
  "sku": "hero-17",
  "qty": 1,
  "state": "HELD",
  "expiresAt": "2026-02-14T17:10:00.000Z",
  "remaining": 38412,
  "checkoutUrl": "https://pay.example/…",
  "idempotent": true
}
```

`remaining` is a courtesy for the UI and may be a few milliseconds stale; it is never read by the client to decide whether to try. `idempotent: true` tells the client that this response is a replay, which is what makes an at-least-once retry safe to display.

### 6.4 Headers

| Header | Direction | Meaning |
| --- | --- | --- |
| `Idempotency-Key` | request | Client-generated, 24 h retention, scoped to the buyer |
| `X-Drop-Ticket` | request | The signed ticket, verified at APIM, not stored |
| `Retry-After` | response | Seconds until the ticket's `not_before`, or the stock feed's next restock |
| `X-Stock-State` | response | `in_stock`, `low`, `sold_out`, `paused` |
| `X-Ledger-Lag` | response | Milliseconds the counter is ahead of the ledger, for the ops console |

### 6.5 Who may call what

Only a buyer with a valid JWT and a valid ticket can reserve, and the ticket binds the drop, the region and the admission window. Stock is readable by anyone — it is public, and hiding it does not stop a bot, it only stops an honest buyer from deciding not to queue. The restock endpoint requires an operator role, a reason string, and a second identity's approval; §14.6 has the audit trail.

---

## 7. Data model

### 7.1 The ledger (Azure SQL)

```sql
CREATE TABLE dbo.Reservations (
  ReservationId   varchar(26)   NOT NULL PRIMARY KEY,   -- res_<ulid>
  Sku             varchar(32)   NOT NULL,
  BuyerId         uniqueidentifier NOT NULL,
  Qty             tinyint       NOT NULL,
  State           varchar(10)   NOT NULL,               -- HELD, PAID, EXPIRED, RELEASED
  CreatedAt       datetime2(3)  NOT NULL CONSTRAINT DF_Res_Created DEFAULT SYSUTCDATETIME(),
  ExpiresAt       datetime2(3)  NOT NULL,
  ConfirmedAt     datetime2(3)  NULL,
  PaymentRef      varchar(64)   NULL,
  AmountCents     int           NOT NULL,
  IdemKey         varchar(64)   NOT NULL
);

-- one live hold per buyer per SKU: FR4 and FR8 in one index
CREATE UNIQUE INDEX UX_LiveHold ON dbo.Reservations (Sku, BuyerId)
  WHERE State = 'HELD';

-- the sweeper's and the reconciler's access path
CREATE INDEX IX_Expiring ON dbo.Reservations (ExpiresAt) WHERE State = 'HELD';
CREATE INDEX IX_SkuState ON dbo.Reservations (Sku, State) INCLUDE (Qty);

CREATE TABLE dbo.StockMovements (
  Id            bigint IDENTITY PRIMARY KEY,
  Sku           varchar(32)  NOT NULL,
  Delta         int          NOT NULL,   -- +restock, −shrink, 0 for a rebuild marker
  Reason        varchar(200) NOT NULL,
  ApprovedBy    varchar(64)  NULL,
  At            datetime2(3) NOT NULL CONSTRAINT DF_Mov_At DEFAULT SYSUTCDATETIME()
);
```

The filtered unique index is the whole fairness rule: the database refuses a second live hold for the same buyer and SKU, so even a bug in the buyer's key cannot get around it. `StockMovements` is an append-only audit: every change to `total` is a row with a reason and an approver, and the counter's `total` can always be recomputed as the sum of the movements.

### 7.2 The counter state (Redis)

```
{hero-17}:stock      hash    total=50000  sold=11088  held=728
{hero-17}:holds      zset    member=res_01J8Y0Z9K4  score=1771090200000
{hero-17}:qty        hash    res_01J8Y0Z9K4 -> 1
{hero-17}:buyer      string  <buyerId> -> res_01J8Y0Z9K4  (TTL = hold lifetime)
{hero-17}:meta       hash    state=open  admit_rate=8000  version=7
```

Five keys, one hash tag, one slot, one script. The sorted set is both the index of live holds and the source of the sweeper's work; the buyer key gives idempotency and the per-buyer cap in a single `SET … EX`.

### 7.3 Why the counter is small and the ledger is not

95 MB of Redis against 280 MB of ledger per drop, and neither grows with traffic: they grow with *units*. That inversion is worth noticing, because it explains the whole cost profile. The leaderboard's Redis was sized by players, the limiter's by limit keys, and this one by stock — a few hundred thousand small entries. The expensive parts of this design are the ones sized by *rate*: the database's commits per second, the queue's messages per second, the PSP's authorisations per second.

---

## 8. The counter layer

### 8.1 The invariant

For every SKU, at every instant visible to a script:

```
sold + held ≤ total
```

Exactly one script may change `sold` or `held`, and that script performs the check and the change in the same atomic call. There is no read-then-write, no optimistic retry loop, no compensating decrement. A design that reaches for a conditional `UPDATE … WHERE sold + held < total` in the database instead gets correctness and 400 commits a second on the hot row, which is three orders of magnitude short of §3.

### 8.2 The allocate script

```lua
-- KEYS: 1 stock hash, 2 holds zset, 3 qty hash, 4 buyer key
-- ARGV: reservationId, buyerId, qty, nowMs, expiresAtMs, holdTtlSeconds
local existing = redis.call('GET', KEYS[4])
if existing then return { 'duplicate', existing } end          -- idempotency + per-buyer cap

local s = redis.call('HMGET', KEYS[1], 'total', 'sold', 'held')
local total, sold, held = tonumber(s[1]), tonumber(s[2]), tonumber(s[3])
local want = tonumber(ARGV[3])

if total - sold - held < want then return { 'sold_out', total - sold - held } end

redis.call('HINCRBY', KEYS[1], 'held', want)
redis.call('ZADD', KEYS[2], ARGV[5], ARGV[1])
redis.call('HSET', KEYS[3], ARGV[1], want)
redis.call('SET', KEYS[4], ARGV[1], 'EX', ARGV[6])
return { 'ok', total - sold - (held + want) }
```

Six commands inside one atomic call, no branching on state outside Redis, and the buyer's cap enforced by the same `GET` that gives idempotency. A duplicate submit gets the first reservation back instead of a second unit — which is FR4 and half of FR8 in four lines.

### 8.3 The release and confirm scripts

```lua
-- release: KEYS 1 stock, 2 holds, 3 qty, 4 buyer key; ARGV reservationId, buyerId
local qty = tonumber(redis.call('HGET', KEYS[3], ARGV[1]))
if not qty then return { 'gone' } end                       -- already released or never existed
if redis.call('ZREM', KEYS[2], ARGV[1]) == 0 then return { 'gone' } end  -- the exactly-once guard
redis.call('HDEL', KEYS[3], ARGV[1])
redis.call('HINCRBY', KEYS[1], 'held', -qty)
if redis.call('GET', KEYS[4]) == ARGV[1] then redis.call('DEL', KEYS[4]) end
return { 'released', qty }
```

The confirm script is the same shape with `HINCRBY sold +qty` instead of `held −qty`, and it releases the buyer key as well so a buyer who wants a second unit after paying can reserve again.

`ZREM` returns the number of members removed, so the script's second caller — a retried message, a racing sweeper, an operator's manual release — sees 0 and stops. Exactly-once release is one command's return value, not a lock.

### 8.4 What the script guarantees, in order

1. `sold + held ≤ total` holds after every call, because the check and the increment are in one call. Redis executes a script atomically; there is no interleaving to reason about.
2. A hold is visible as four writes that all commit or none do — Redis applies a script atomically and replicates it as a single unit.
3. A buyer cannot hold twice, cannot exceed the cap, and cannot be allocated twice by a retry.
4. No caller ever sees a negative remainder, an over-allocated SKU, or a hold that is counted in `held` without an entry in the sorted set.

### 8.5 When the counter disagrees with the ledger

The counter is allowed to be *behind* the ledger (a paid order whose confirmation has not reached Redis) and never allowed to be *ahead* in a way that sells a unit twice. §10.3 defines the reconciliation and §15.2 turns the difference into an alert with a threshold of one unit for one minute, because in this design a delta of one is not noise, it is a bug.

---

## 9. The hot key and the ceiling on one SKU

### 9.1 Why one key is a feature

Every unit of a SKU belongs to one key, because the invariant is per SKU and a check that spans keys cannot be atomic. That is the design's strength and its limit: it is impossible to oversell a SKU, and it is impossible for that SKU to accept more than one core's worth of script calls.

### 9.2 The measured ceiling

One `EVALSHA` of the script above is six Redis commands. A single Redis core executes on the order of 100,000 simple commands a second, so the script's ceiling is around 16,000 calls a second; running at half of it, with room for the replica stream and the AOF, gives **8,000 script calls a second per SKU key**. The number in A9 is measured on the actual instance, not derived from a brochure: the first rehearsal run raised it from 6,000 to 8,000 after the pipelining change, and it is the number the queue's admission rate is set from.

### 9.3 Three ways to exceed it, and what each costs

| Option | Throughput | What it costs |
| --- | --- | --- |
| Admit less (the queue) | 8,000/s, exact | A wait; the sell-out time stretches from 6.25 s to minutes |
| Bucket the stock into K keys | K × 8,000/s | A buyer can be refused while units remain: the bound is (K−1) × units/K |
| Move the counter into the database | ~400 commits/s on one row | Two orders of magnitude short; never viable for a hot SKU |

The default is the queue. The escalation, for a drop where waiting is not acceptable — a ticket sale with an announced on-sale second and a legal expectation of first-come-first-served — is the bucketed counter, and it comes with a number the product owner has to accept in writing.

### 9.4 The bucketed counter and its bound

Split the SKU into K buckets of `units / K`, each in its own slot with its own hash tag, chosen by a hash of the buyer id:

```
stock = sum over K of (total_k − sold_k − held_k)
```

The invariant holds per bucket, so the SKU can never oversell. What breaks is the answer: a buyer hashing to an exhausted bucket is refused while other buckets still hold units. The bound is exact and worth writing down: at the moment the SKU's real remainder is `R`, the worst refusal case is `(K−1)` buckets holding all of `R`, so up to `R` units can be unsellable to the buyers who arrive next. With K = 100 and 50,000 units, 99% of the stock is sellable normally, and the last 1% can be refused.

Two mitigations, and both are needed:

1. **Two tries.** On `sold_out`, the API retries once against a second bucket chosen by a different hash. A false refusal then needs both to be empty, which near the end is a small product, not a certainty.
2. **A tail switch.** When the SKU's remainder falls below `2 × K × qty` (~1,500 units with K = 100), the API stops bucketing and returns to the single key. The tail is slow — at 1,500 units left the arrival rate is a fraction of the peak — so one key can absorb it, and the stock that bucketing stranded becomes sellable.

The tail switch is the part people skip. Without it, the honest measure of the design is "we lost the last 1% of stock", which shows up as an angry thread about a drop that was sold out while items were on the shelf.

### 9.5 The hot key is not the hot spot you expect

The 6.25-second window is not where the incident comes from. It is over, one way or another, in seconds, and the counter either keeps up or the queue keeps it inside its ceiling. The incidents come afterwards: the expiry cliff at T+10 (§10.6), the stock poll storm (§12.2), the database when someone restocks mid-drop (§14.6), and the retry loop from a client that treats 409 as retryable (§14.4). The counter is designed to be boring, and it is.

---

## 10. Two sources of truth, and the expiry

### 10.1 Two systems, two jobs

| System | Owns | Answers | Loss tolerance |
| --- | --- | --- | --- |
| Redis | Live availability | "May this buyer take a unit now?" | Rebuildable from the ledger in seconds |
| Azure SQL | The ledger | "Who owns what, and what was paid?" | RPO 0; the source of truth |

The rule that keeps them consistent is an ordering, not a transaction: **allocate in Redis, then write the ledger row, then schedule the expiry, then return.** Every accepted reservation therefore has a durable row before the client hears about it (NF5), and every Redis hold has a ledger row that can rebuild it.

### 10.2 The order, and why each step is where it is

1. **Redis first.** If SQL were first, two requests could both pass a database check and then both allocate; the counter would have to trust a value it read earlier. Redis first makes the decision atomic and authoritative for the moment.
2. **The ledger row second, in the request.** Asynchronous durability is cheaper and wrong: the buyer would receive a hold that a crash erases, and the promise behind the hold is a payment.
3. **The expiry message third.** If scheduling fails, the reconciler finds the row by `ExpiresAt` and releases it. The queue is an optimisation for the sweeper, not the record.
4. **The 201 last.** A client that has a reservation id has a row and a hold. A client that times out at 5 s may still have both, which is why the reservation id is generated client-side per `Idempotency-Key` before the call: a retry returns the same reservation instead of allocating a second unit.

### 10.3 The failure between steps

| Failure | State afterwards | Recovery |
| --- | --- | --- |
| Redis OK, SQL insert fails | Unit held in Redis, no row | The API releases the hold; if the release also fails, the hold expires at TTL |
| Redis OK, SQL OK, schedule fails | Row exists, no message | The reconciler's `ExpiresAt` sweep releases it |
| Redis OK, SQL OK, response lost | Row exists, hold exists | The client retries the same idempotency key and gets the same reservation |
| Redis fails after the reply | Row exists, counter lost | Rebuild from the ledger (§10.5); the confirmation still works |
| The payment arrives after expiry | Row EXPIRED, payment captured | §10.6: honour it from the reserve pool, or refund and compensate |

Nothing in that table requires a distributed transaction, and every row's recovery runs in one place. That is the point of the ordering: the two systems are never "in a transaction", they are in a *recoverable sequence*.

### 10.4 Why not one system

Could the SQL row own the stock directly? `UPDATE Sku SET held = held + 1 WHERE total − sold − held ≥ 1` is exactly correct, and one hot row serialises at a few hundred commits a second — 2% of A2. Could Redis own the order? Redis with AOF `everysec` can lose a second of writes, and a lost confirmation is money taken without an order. The split is not a fashion: the counter needs microsecond atomicity at 8,000/s, the ledger needs durable money at 8,000/s once in a while. Each gets the system built for its job, and the seam between them is the sequence above.

### 10.5 Rebuilding the counter from the ledger

After a Redis loss, at the start of every drop, and after a restock that changes `total`:

```sql
SELECT Sku,
       SUM(CASE WHEN State = 'PAID' THEN Qty ELSE 0 END)  AS Sold,
       SUM(CASE WHEN State = 'HELD' AND ExpiresAt > SYSUTCDATETIME() THEN Qty ELSE 0 END) AS Held
FROM dbo.Reservations
WHERE Sku = @sku AND State IN ('PAID','HELD')
GROUP BY Sku;
```

At 400,000 rows for a drop, this is a few seconds on one primary. The rebuild is a single script that sets `sold`, `held`, `total` and re-adds every live hold to the sorted set, written in chunks so it never blocks the instance for more than a few milliseconds:

```
rebuild(remaining = total − sold − held) must be computed from the same rows,
never from a cached number, or the rebuild mints stock that was already sold.
```

While a rebuild runs, the SKU's `meta.state` is `paused`: allocations return 409 `paused` with a `Retry-After`, and the queue stops admitting. The pause is 2–6 seconds and it is the cheapest possible answer to NF1 — a sale that stops for four seconds and is exact beats a sale that continues and oversells. The cost is real and stated: at 8,000 attempts a second, a 5-second pause is 40,000 buyers who see a wait. If the ledger is intact, they are fine.

### 10.6 The expiry cliff, and the second wave

400,000 holds, 30% abandoned: 120,000 units return between T+10:00 and T+10:40, when the last reservation's TTL runs out. Released as they expire, that is a 10-second cliff at 12,000 units a second, and a crowd that has been waiting since T+0 sees "sold out" flip to "back in stock" and doubles the spike. The design handles it in three pieces:

1. **Release jitter.** The hold TTL is 10 minutes ± up to 40 seconds, chosen at allocation from the buyer's hash. The cliff becomes a plateau over ~40 seconds.
2. **Announce, don't surprise.** The stock feed publishes the next restock time to the waiting page ("more units at 17:20:00"), and the queue's admission rate is raised 10 seconds before it, so the crowd is admitted in an order rather than all at once.
3. **Re-open admission.** The reservation API's `meta.state` returns to `open` with the recomputed `remaining`, and the drop page's `X-Stock-State` goes back to `in_stock`. A buyer who left the page is reached by the app notification, not by a refresh loop.

### 10.7 The payment that lands late

The PSP p95 is 1.8 s and its webhooks p95 4 s, so a payment that is captured at T+9:58 can reach us after its hold expired. The policy is a customer promise, decided once and written down:

| Case | Policy |
| --- | --- |
| Payment captured, hold still live | Confirm; the unit is the buyer's |
| Payment captured, hold expired, stock remains | Honour it: allocate a new unit for that buyer, no charge change |
| Payment captured, hold expired, no stock | Refund within 24 h and issue a documented compensation |

The middle row is why the design keeps a **reserve pool**: a small number of units (0.2% of the drop) withheld from sale and used to honour late payments. It costs 0.2% of revenue and buys the promise "if you paid, you get it", which is the difference between a bad drop and a refund scandal. The pool is drained by the late-payment path and reconciled nightly.


---

## 11. Code for the critical paths

### 11.1 The reservation call

The client generates the reservation id from its idempotency key before the call, so a retry after a timeout cannot allocate a second unit:

```ts
// reservationId is derived, never returned by the server first: res_<ulid> from the
// client's Idempotency-Key, so a timeout plus a retry is the same reservation.
export async function reserve(input: {
  sku: string; buyerId: string; qty: number; reservationId: string;
}): Promise<ReserveResult> {
  const now = Date.now();
  const jitterMs = jitterOf(input.buyerId, 40_000);          // up to 40 s, chosen here (§10.6)
  const expiresAt = now + HOLD_MS + jitterMs;

  const [status, remaining] = await scripts.allocate([         // one EVALSHA, §8.2
    key(input.sku, 'stock'), key(input.sku, 'holds'),
    key(input.sku, 'qty'), key(input.sku, `buyer:${input.buyerId}`),
  ], [input.reservationId, input.buyerId, input.qty, now, expiresAt, HOLD_S]);

  if (status === 'sold_out') return { kind: 'sold_out', remaining };
  if (status === 'duplicate') return { kind: 'duplicate', reservationId: remaining };

  try {
    await ledger.insert({ ...input, state: 'HELD', createdAt: now, expiresAt });
  } catch (error) {
    await scripts.release([stockKey, holdsKey, qtyKey, buyerKey], [input.reservationId, input.buyerId])
      .catch(() => undefined);                              // the TTL is the backstop
    throw error;
  }

  await expiry.schedule(input.reservationId, expiresAt);      // Service Bus, after the row
  return { kind: 'held', reservationId: input.reservationId, expiresAt, remaining };
}
```

The order of the three effects is the design: allocate, persist, schedule. Each failure lands in a state §10.3 has a recovery for, and none of the recoveries needs a distributed transaction.

### 11.2 The expiry consumer

```ts
// One message per hold, visible at expires_at. Two sweepers, a retry and a replay
// all reach the same release, and ZREM makes it happen exactly once.
export async function onHoldExpired(message: { reservationId: string; sku: string; buyerId: string }) {
  const released = await scripts.release(
    [stockKey(message.sku), holdsKey(message.sku), qtyKey(message.sku), buyerKey(message.sku, message.buyerId)],
    [message.reservationId, message.buyerId],
  );
  if (released === 'gone') return;                            // already paid, already released

  await ledger.transition(message.reservationId, 'HELD', 'EXPIRED');   // guarded update
  await stockFeed.publish(message.sku);                       // "back in stock", 1 Hz
}
```

`ledger.transition` is `UPDATE … SET State = @to WHERE ReservationId = @id AND State = @from`, and it returns the row count. A confirmation that arrived first moved the row to `PAID`, so the expiry's update affects zero rows and the release has already returned `gone`: the two paths cannot both win, and neither needs to know about the other.

### 11.3 The payment webhook

```ts
export async function onPaymentSucceeded(event: PspEvent) {
  if (!verifySignature(event, pspSigningSecret())) return { status: 400 };

  const reservation = await ledger.findByPaymentRef(event.id);
  if (!reservation) return { status: 409 };                   // unknown reservation, alert

  // confirm is a script: ZREM the hold, held -= qty, sold += qty, release the buyer key
  const result = await scripts.confirm(
    [stockKey(reservation.sku), holdsKey(reservation.sku),
     qtyKey(reservation.sku), buyerKey(reservation.sku, reservation.buyerId)],
    [reservation.id, reservation.qty],
  );

  const paid = await ledger.transition(reservation.id, 'HELD', 'PAID', event.transactionId);
  if (paid === 0) return latePayment(reservation, event);      // §10.7, the reserve pool

  await orders.publish({ reservationId: reservation.id, transactionId: event.transactionId });
  return { status: 200 };
}
```

The webhook is idempotent at three levels: the PSP re-delivers with the same event id, `scripts.confirm` returns `gone` for a second call, and the ledger's guarded update affects zero rows. A duplicate delivery is therefore a no-op, which is what makes a 5-second p95 webhook latency survivable.

### 11.4 The ticket

```ts
// The waiting room is a clock: the ticket says when, and the signature makes it
// unforgeable. No per-waiter row exists anywhere.
export function issueTicket(drop: string, seq: number, nowMs: number) {
  const notBefore = dropStartMs + Math.floor((seq / ADMIT_RATE) * 1000);
  const claims = { drop, notBefore, exp: notBefore + TICKET_GRACE_MS };
  return `${b64(claims)}.${hmacSha256(TICKET_KEY, claims)}`;
}

export function verifyTicket(ticket: string, drop: string, nowMs: number) {
  const [body, mac] = ticket.split('.');
  if (!timingSafeEqual(mac, hmacSha256(TICKET_KEY, body))) return 'invalid';
  const claims = JSON.parse(unb64(body));
  if (claims.drop !== drop) return 'invalid';
  if (nowMs < claims.notBefore) return 'not_yet';
  if (nowMs > claims.exp) return 'expired';                   // a stale tab re-queues
  return 'ok';
}
```

The key rotates with a two-key window so a ticket issued before a rotation still verifies; the grace period is 15 minutes so a buyer whose phone slept through their slot can still buy if stock remains.

### 11.5 The rebuild

```ts
// Called at the start of every drop and after a Redis loss (§10.5).
export async function rebuild(sku: string) {
  await meta.set(`${sku}:state`, 'paused');                   // stop selling, not reading
  const totals = await ledger.totals(sku);                     // the SQL in §10.5
  const holds = await ledger.liveHolds(sku);                   // id, buyerId, qty, expiresAt

  const script = scripts.rebuild();                            // one call, chunked writes
  await script.run([stockKey(sku), holdsKey(sku), qtyKey(sku)], [
    totals.total, totals.sold, totals.held, JSON.stringify(holds),
  ]);

  await meta.set(`${sku}:state`, 'open');
  return { remaining: totals.total - totals.sold - totals.held };
}
```

Two properties make the rebuild safe: it reads `total` from the stock movements rather than from the lost counter, and it writes `held` from live rows rather than from the lost sorted set. A rebuild that recomputed `remaining` from a cached number would mint stock that was already sold, which is the one failure mode this design refuses to have.

---

## 12. Handling huge traffic

### 12.1 The shape of the spike

| Time | Event | Attempts/s | What absorbs it |
| --- | --- | --- | --- |
| T−30 min | Pre-scale, cache warm, tickets open | 20/s | The calendar (§12.7) |
| T−60 s | Page refresh storm | 40,000 page reads/s | Front Door cache (98%) |
| T+0 | The button, 1.2M at once | 15,000/s | The waiting room (§12.3) |
| T+0 to T+6.25 | The hero SKU sells | 8,000 admitted/s | One Redis key at 60% of its ceiling |
| T+6.25 | Sold out | 15,000 refusals/s | The admission flag closes (§12.4) |
| T+10:00 to T+10:40 | Abandoned holds return | 15,000/s again | Release jitter and the announced wave (§10.6) |

### 12.2 Stock reads, and why they are cached twice

A buyer's page polls the stock endpoint every 5 seconds: 1.2M buyers is 240,000 reads a second. At 120 bytes a response that is a mere 230 Mbps at the edge and, if it reached the origin, ~ 1,200 reads a second on each of 200 SKUs — a query that costs more than the reservations themselves. Two caches remove it:

1. **Front Door, 1 s TTL, 200 SKU keys per region.** 240,000 reads/s over 200 distinct keys on a 1-second cache is 200 origin reads a second per region, and the crowd's number is at most one second old.
2. **`X-Stock-State` carries the coarse state**, so a page can show "sold out" from the header without a body parse. A sold-out page polls every 60 seconds instead of every 5, which is the difference between a poll storm that continues after the sale and one that stops.

`remaining` is deliberately *not* exact and the API says so: it is a number that helps a buyer decide whether it is worth waiting, never one that decides whether a reservation succeeds.

### 12.3 The waiting room is a clock

The queue exists to convert 15,000 attempts a second into 8,000, not to build a mailbox for a million people. Its state is two numbers — `seq` and `admit_rate` — and a signed ticket. In order:

1. The buyer's browser is served the queue page by Front Door, cached, and it renders a countdown from the ticket.
2. If the buyer has no ticket, it calls `POST /v1/drops/{drop}/tickets` once: the service reads `seq = INCR drop:{drop}:seq`, computes `not_before`, and signs it. That is one Redis increment per buyer, ~ 20,000/s at the arrival peak, and it can be sharded freely because a ticket only needs a monotonically increasing number, not a globally exact one.
3. The browser waits locally, then attempts. A late attempt up to 15 minutes is still valid.
4. The page polls the public stock feed every 15 seconds while it waits, so a buyer is told when the drop sells out rather than counting down to a refusal.

What this design gives up is fairness by arrival order across shards: `seq` from a sharded counter can be off by the shard count. The mitigation is that the off-by-N window is smaller than a second, which nobody can observe, and the admission rate is slower than the skew.

### 12.4 Admission rate control

`admit_rate` per SKU is set from two numbers, and it is a control-plane value, not a formula evaluated per request:

```
admit_rate = min(ceiling_of_one_key × headroom, units_remaining / acceptable_sellout_seconds)
```

With the ceiling at 8,000/s and a headroom of 1.0, and 50,000 units over a target of 6 seconds, the rate is 8,000. When the stock falls, the offer is to shorten the sale rather than to widen the pipe: a drop not worth waiting 10 minutes for is a drop whose admission rate stays at 8,000 and ends when it ends.

The flag that closes the sale is `{sku}:meta.state`. Setting it to `sold_out` is one write, and three things follow: allocations return 409 `sold_out` without a script call, the ticket endpoint stops issuing, and the stock feed's cached read flips to `sold_out` within a second. The waiting crowd is dismissed in about one second at the edge, without the origin answering 1.2M requests.

### 12.5 The per-identity quota at the door

15,000 attempts a second is the arrival rate; the *first* spike is usually a retry loop, not 1.2M distinct people. API Management applies 30 attempts a minute per identity on the reservation route, which is 15× what a human needs (2 units, a few retries) and 1/100 of what a broken client produces. It is a courtesy limit: it neither prevents nor causes an oversell, and it must never be the thing that decides whether a buyer is served.

### 12.6 The second wave

At T+10:00 the abandoned holds return: 120,000 units, 30% of the drop. Three things happen before it, and none of them is an emergency:

- The stock feed publishes `next_restock_at = T+10:00` from the moment of sell-out, so the waiting crowd has a time to come back to.
- Admission re-opens 10 seconds early with a rate derived from what is about to return, so the crowd is admitted in order rather than all at once.
- The page's `X-Stock-State` moves from `sold_out` to `in_stock` and the app sends a notification to buyers who had a hold expire — the honest "you were not charged" message, which is the cheapest support saving in the design.

### 12.7 Pre-scale on the calendar, not on a metric

Nothing in Azure adds capacity inside six seconds: a Container Apps replica takes seconds to start, a SQL vCore change takes minutes, and a Redis resize is a maintenance event. A drop is the one workload where the scaling signal is known in advance, so:

| When | What | Why |
| --- | --- | --- |
| T−24 h | Capacity plan frozen for the drop, SKUs and expected units loaded | No surprises at T−1 |
| T−30 min | Replica floor raised to the peak, SQL scaled, cache warm, tickets open | Scaling is done before the load |
| T−5 min | Synthetic buyers reserve and release against a real SKU | The path is proven, not assumed |
| T+30 min | Floor lowered, cache TTLs back to normal | The platform stops paying for the peak |

A drop that is not on the calendar is a viral moment, and it gets the degradation ladder (§13.3) instead: the system stays correct, some buyers are told to come back, and no autoscaler is asked to do arithmetic it cannot do.

### 12.8 The waiting page

The waiting page is the only part of the design that most buyers ever see, and it costs nothing to serve: static HTML from Front Door's cache, a countdown computed locally from the ticket, a stock number from a 1 Hz feed, and a `Retry-After`-aware retry that never refreshes in a loop. It says one of five things — in queue, your turn, sold out, payment in progress, back in stock at 17:20 — and every one of them ends, which is the entire difference between a disappointing drop and a hostile one.

---

## 13. Reliability and degradation

### 13.1 Timeouts, retries and budgets per hop

| Hop | Timeout | Retry | Notes |
| --- | --- | --- | --- |
| Browser → Front Door | 15 s | caller's | the page is cached; the queue page always renders |
| Front Door → APIM | 10 s | 1 on a connection failure | second origin in the group |
| APIM → reservation API | 2 s | 0 | a retried allocation needs the same idempotency key, which the client owns |
| Reservation API → Redis | 20 ms | 1 with jitter | a script is one round trip; a timeout may have committed (§13.5) |
| Reservation API → SQL | 1 s | 1 (the insert is idempotent on `ReservationId`) | the ledger write is the durability boundary |
| Reservation API → Service Bus | 500 ms | 3, then the reconciler | a missing expiry message is not a lost hold (§10.3) |
| Payment webhook → PSP | 5 s | none; the PSP re-delivers | verification is a local HMAC |
| Expiry consumer → Redis/SQL | 2 s | 5 with backoff | the `ZREM` guard makes replays free |

### 13.2 Circuit breakers

| Breaker | Opens after | Open means | What a buyer sees |
| --- | --- | --- | --- |
| Redis | 5 failures or 50% errors in 10 s | Allocations cannot be decided | 503 with `Retry-After: 30`, the queue page pauses admission (§13.3) |
| SQL | 5 failures or 50% errors in 10 s | Holds cannot be made durable | 503, the counter release runs, the queue pauses |
| PSP | 10% declines above baseline or 20 s p99 | Payments cannot complete | The hold is kept, checkout shows "try again", no unit is released |
| Service Bus | 5 failures | Expiry messages cannot be scheduled | Allocation continues; the reconciler sweeps `ExpiresAt` |
| Stock feed | Consumer lag > 5 s | The page's number is stale | The page shows "checking", never a wrong number |

### 13.3 The degradation ladder

| Level | Trigger | Behaviour | Buyer sees |
| --- | --- | --- | --- |
| L0 normal | — | Queue, reserve, confirm, expire | Correct answers in milliseconds |
| L1 queue-only | Redis slow (> 20 ms p99) or hot | Admission rate halved; the pool of tickets is held, not sold | Slower countdown, correct answers |
| L2 paused | Redis or SQL unavailable | `meta.state = paused`; no allocation, no ledger write | "We are holding your place" with `Retry-After: 30` |
| L3 read-only | Reservation API down | Stock reads and the queue page keep working | A number and a time, no buy button |
| L4 closed | The drop itself is lost (a region failure) | The page announces a postponed drop with a new time | A time, a reason, and no charge |

Levels 2 and 3 never show an error to a buyer, and level 4 is a marketing event with an apology, not a 503. The difference matters: an error page during a drop is a screenshot that travels, and "we paused the sale for four seconds and it was correct" is not.

### 13.4 Redis loss mid-drop

Redis is memory plus the AOF, and the honest failure is a promotion and a rebuild:

1. The replica is promoted: seconds, and the AOF replays the last second of writes at worst. Some holds exist in the ledger and not in the counter.
2. `meta.state = paused` on the affected SKUs before anything else, so nothing is allocated from an incomplete picture.
3. `rebuild(sku)` from the ledger: 400,000 rows, a few seconds, exact.
4. Admission resumes at 2,000/s for 30 seconds, then ramps to the plan's rate while the confirm and release paths catch up.

The cost, stated plainly: a 5-second pause in a 6.25-second sale means the drop's outcome is decided after the pause, and some buyers who would have been first would not have been. That is a fairness loss, and it is the correct trade against selling a unit twice.

### 13.5 The timeout that committed

A script that times out on the client may have committed on the server: the hold exists, the reply was lost. Three properties make it harmless:

- The reservation id is derived from the client's idempotency key, so the retry returns the same hold, not a second one.
- The buyer key's `SET … EX` is written inside the script, so the retry is a `duplicate` and never a second allocation.
- The ledger insert is keyed by `ReservationId`, so a retried insert is a no-op.

Without the first of those, a 20 ms timeout at 8,000 calls a second would be a stock leak measured in hundreds of units a minute — which is exactly how oversell happens in systems that look correct in review.

### 13.6 A region loss

Inventory is not geo-partitionable: one SKU has one authoritative count, so there is exactly one home region per drop and the other two regions serve pages and reads only. When the home region is lost:

| Phase | What happens | Duration |
| --- | --- | --- |
| Freeze | The drop page switches to `paused` everywhere (one flag, propagated by Front Door's rule) | seconds |
| Verify | The ledger's last committed state is read from the geo-replica; a failover promotes it | 5–15 min |
| Rebuild | The counter is rebuilt from the promoted ledger in the new home region | seconds |
| Resume | Admission restarts at 2,000/s with a stated new time; tickets remain valid | ramp over 60 s |

RPO is 0 for the ledger because it is the source of truth and its geo-replica is synchronous within the region and asynchronous across regions; RPO for the counter is irrelevant because it is rebuilt. RTO is 20 minutes, and the marketing consequence — a drop postponed by 20 minutes — is a decision to take before the drop, not during it.

### 13.7 Chaos and rehearsal

Every experiment runs against a rehearsal SKU in production, weekly, on the same code path:

| Experiment | Expected | Assertion |
| --- | --- | --- |
| 15,000 attempts/s for 60 s | admitted at 8,000/s, queue grows, no 5xx | p95 allocation ≤ 25 ms, sell-out time within 20% of the plan |
| Kill the Redis primary at T+2 s | pause ≤ 5 s, rebuild, resume | zero oversell, oversell delta = 0 |
| Kill a sweeper mid-expiry | releases still exactly once | `sold + held ≤ total` after the run |
| Replay 400,000 expiry messages | no double release, no negative `held` | the ledger's `EXPIRED` count is unchanged |
| Freeze SQL for 30 s | allocations pause, nothing is sold | zero ledger rows with a counter hold and no row |
| Drop the PSP for 10 minutes | holds survive, buyers retry, no release | units are not returned early |
| Restock 5,000 units mid-drop | visible in ≤ 1 s, script accepts them | the counter accepts exactly 5,000 |
| Send 1,000 requests with one ticket | one reservation, 999 duplicates | the buyer key holds one reservation |

The rehearsal asserts the two invariants directly — never oversold, never stranded — and it runs on a real drop schedule. A rehearsal that runs against synthetic load on a Tuesday morning proves the code, not the calendar.

---

## 14. Security, fairness and abuse

### 14.1 Identity and the ticket

- Microsoft Entra External ID issues access tokens with `sub`, and the reservation API derives the buyer from `sub`, never from a body field. The per-buyer cap and the idempotency key are both scoped to `sub`.
- The ticket is signed (HMAC-SHA256) and carries the drop, the `not_before`, and an expiry. Verification needs no state, so a million tickets cost one key and no rows.
- The ticket is bound to the drop and the region. A ticket from another drop is invalid, which prevents a ticket farm from being reused across campaigns.
- The stock endpoint is public and cheap; the reservation endpoint requires a token and a ticket. Ordering those two requirements the other way round makes the drop's cheapest call the most expensive one.

### 14.2 The trust boundary

| Hop | Authenticates | Authorises | Rate-limited by |
| --- | --- | --- | --- |
| Buyer → Front Door | TLS, WAF managed rules, bot rules | path and method | per IP and ASN at the POP |
| Buyer → APIM | JWT signature, issuer, audience, scope | buyer identity, ticket validity | 30 attempts/min per `sub` |
| APIM → reservation API | internal token, mTLS | nothing (already authorised) | connection pool |
| Reservation API → Redis | Entra data-plane token or TLS + key | the SKU's key space | one command per request |
| Webhook → confirmation API | PSP signature over the raw body | the event id | the PSP's delivery policy |

### 14.3 Scalpers, and what actually works

A scalper is not a bot problem alone: it is a buyer who intends to resell, and it has a valid card, a valid address and a real device. The measures that work, in order of return:

| Measure | What it stops | What it costs |
| --- | --- | --- |
| 2 units per `sub` per SKU | Bulk buying from one account | One index and one key (§7.1, §8.2) |
| 2 units per card and per shipping address per drop | Account farms | A risk call to the PSP, ~ 40 ms, off the critical path |
| Device attestation at the queue | Emulators, headless browsers | A ticket that requires a real device; some honest users on old browsers |
| Proof of work at the queue entrance | Scripted arrival at T+0 | Seconds of phone battery and a harder honest buyer |
| Address and card velocity across drops | Repeat scalping across campaigns | A nightly job and a review queue |

The honest statement, which belongs in the design and not in a footnote: **no combination of these stops a determined, well-capitalised scalper.** They raise the cost of bulk buying until it is closer to the customer's price, and the design's real protection is the per-buyer cap plus the fact that resale requires a transferable order, which the product can make deliberately hard. The message that "bot protection solves scalping" is a product claim, not an engineering one.

### 14.4 The client contract, and why 409 is not retryable

A retry on `sold_out` is the classic self-inflicted spike: 1.2M browsers retrying every 100 ms is 12M attempts a second against a counter that is closed and a queue that is full. The contract is therefore explicit in the response and in the SDK:

| Response | Meaning | The client must |
| --- | --- | --- |
| 429 `not_yet` with `Retry-After` | Your ticket is not valid yet | Wait at least that long, once |
| 409 `sold_out` | There is nothing to buy | Stop; subscribe to the stock feed instead |
| 409 `expired` | Your hold expired | Show the outcome, do not retry |
| 409 `already_held` | You already hold units | Go to checkout |
| 503 `paused` with `Retry-After` | The sale is paused | Wait, then resume the queue page |

`Retry-After` is never below 1 second and is jittered by the client, not the server. A client without jitter synchronises the crowd on the same second, which is the second spike.

### 14.5 What the stock endpoint may say

The stock endpoint is public, so it must not become an inventory oracle for competitors: `remaining` is rounded to the nearest 10 above 100, the exact number is exposed to a signed-in buyer only near the end, and the response is cached for one second. An exact live number behind an unauthenticated endpoint is a competitive leak and a scraper's favourite endpoint at once.

### 14.6 Restock, made boring on purpose

A restock is the one write that can create units, so it is the most dangerous endpoint in the system:

1. It requires an operator role and a second identity's approval (maker-checker) in the same request body, verified by APIM.
2. It writes an append-only `StockMovements` row with the delta, the reason, both identities and a ticket reference.
3. It runs one script that sets `total += delta` and returns the new remainder, and it takes effect at the next admission second.
4. It publishes to the stock feed, so 1.2M waiting buyers learn about it in the same second — the feed is why a restock does not need a page refresh storm.

The audit property is the point: the counter's `total` is always recomputable as the sum of `StockMovements`, so a suspicious restock is a query, not an investigation.

---

## 15. Observability

### 15.1 Pipeline

One `traceparent` from the POP through APIM, the reservation API, the Redis script, the ledger insert, the Service Bus message and the fulfilment event. Reservations are sampled at 1 in 100 and refusals at 100%; the drop's sell-through is recomputed from Event Hubs and Data Explorer and compared with the live page's number, which is the only way to find out that the page was wrong after the fact.

### 15.2 SLIs and SLOs

| SLI | Definition | SLO (per drop) | Error budget |
| --- | --- | --- | --- |
| Oversell | Units sold beyond `total`, any SKU | 0, always | none |
| Allocation availability | `201`/`409` from the reservation route | 99.9% of attempts | 0.1% |
| Allocation latency | p95 ≤ 25 ms, p99 ≤ 60 ms in-region | 99% of 1-minute windows | — |
| Queue correctness | a ticket's `not_before` honoured within 2 s | 99.9% of tickets | 0.1% |
| Page availability | the queue page renders from the edge | 99.99% | 4.3 min/month |
| Sold-out propagation | sell-out to the edge cache in ≤ 2 s | 99% | — |
| Ledger vs counter | `sold_redis − sold_ledger` | 0 for 30 s | none |
| Hold completion | HELD → PAID within `expiresAt` | ≥ 65% (target 70%) | — |
| Exactly-once release | releases per hold | 1, always | none |

### 15.3 Metrics

`allocation_total{result, sku_class}`, `allocation_latency_ms`, `queue_position{sku}`, `admitted_total{sku}`, `sell_through_ratio{sku}`, `hold_completion_ratio{sku}`, `expiry_backlog`, `release_replays_total`, `ledger_counter_delta{sku}`, `rebuild_duration_ms`, `pause_total{reason}`, `stock_feed_age_s`, `psp_confirm_latency_ms`.

### 15.4 KQL

```kusto
// the sell-through curve against the plan: the single most telling drop chart
StockEvents
| where DropId == "2026-02-14-17"
| summarize sold = sumif(Qty, Kind == "PAID"), held = sumif(Qty, Kind == "HELD"),
            refused = countif(Kind == "SOLD_OUT") by bin(Timestamp, 1s)
| extend cumulative = cumsum(sold + held)
| render timechart
```

```kusto
// the counter and the ledger disagreeing by more than zero, which is an incident
AppMetrics
| where Name == "ledger_counter_delta"
| where value != 0
| summarize max_delta = max(value) by Sku, bin(TimeGenerated, 1m)
| where max_delta > 0
```

```kusto
// expiry catching up: the signature of a sweeper that fell behind or a TTL cliff
AppMetrics
| where Name in ("expiry_backlog", "release_replays_total", "sell_through_ratio")
| summarize avg(value) by Name, bin(TimeGenerated, 10s)
| render timechart
```

```kusto
// one buyer's drop, end to end: the support question
let buyer = "9f2c…";
DropEvents
| where BuyerId == buyer
| project Timestamp, Kind, Sku, Qty, ReservationId, TicketNotBefore, State, Reason
| order by Timestamp asc
```

### 15.5 Alerts

| Alert | Condition | Owner | Severity |
| --- | --- | --- | --- |
| Oversell | any unit sold beyond `total` | on-call + product | Sev0 |
| Ledger drift | `ledger_counter_delta` ≠ 0 for 30 s | on-call | Sev1 |
| Allocation errors | 5xx > 0.1% for 2 min during a drop | on-call | Sev1 |
| Sale paused | `pause_total` above zero | on-call + marketing | Sev1 |
| Allocation latency | p99 > 60 ms for 2 min | on-call | Sev2 |
| Queue behind | admitted/attempted < 60% while stock remains | on-call | Sev2 |
| Stock feed stale | `stock_feed_age_s` > 5 | on-call | Sev2 |
| PSP confirms slow | p95 > 20 s for 10 min | on-call | Sev2 |
| Expiry backlog | `expiry_backlog` > 100 for 5 min | on-call | Sev2 |
| Rehearsal overdue | no rehearsal within 7 days of a scheduled drop | engineering | Sev3 |

The oversell alert has an owner on the product team as well as on-call, because the answer is a refund decision before it is an engineering one.

### 15.6 The three dashboards

1. **The drop**: attempts, admitted, queued, sold, held, refused, and the sell-through curve against the plan, updated every second.
2. **The state**: Redis script latency and calls per SKU, the queue of live holds, the expiry backlog, rebuilds and pauses, `ledger_counter_delta`.
3. **The money**: paid orders, abandoned holds, returned units, PSP authorisations and declines, and late payments against the reserve pool.

The runbook for "where did my unit go", in order: the reservation id → `GET /v1/reservations/{id}` → the ledger transition history → the expiry message's visibility time → the release that ran, with the `ZREM` result. Every step is a lookup, and none of them needs a log search, which is why the design records the state instead of narrating it.

---

## 16. Azure mapping and deployment

### 16.1 Services and tiers

| Role | Azure service | Suggested tier | Why |
| --- | --- | --- | --- |
| Global edge, WAF, page cache, stock cache | **Azure Front Door Premium** | Premium | Anycast POPs, WAF managed and bot rules, per-IP rate rules, cache with a 1 s TTL, Private Link origins |
| Queue page and storefront | **Static Web Apps** + **Blob Storage** | Standard | The page is static and the queue page must render when everything else is paused |
| Tokens at the door, ticket check, per-identity quota | **API Management** | Premium control plane + self-hosted gateways on Container Apps | `rate-limit-by-key` on the reservation route; JWT validation; custom policy for the ticket |
| Buyer identity | **Microsoft Entra External ID** | pay-as-you-go | Short tokens with `sub`; the cap and idempotency key are scoped to it |
| Ticket issuer, reservation API, stock feed, webhook | **Azure Container Apps** | Dedicated, 8 floor / 60 peak, zone-redundant | KEDA on concurrency, revisions for canary, internal ingress only |
| The counter | **Azure Managed Redis** | Enterprise, memory-optimised, zone-redundant, 3 shards | Clustering, Entra data-plane auth, AOF, no eviction |
| The ledger | **Azure SQL Database** | Business Critical, 8 vCores, zone-redundant | Strict transactions, the filtered unique index, PITR 35 days, a geo-replica for failover |
| Hold expiry, order events | **Service Bus** | Premium, 8 messaging units | Scheduled messages are the hold TTL; duplicate detection; sessions per SKU |
| Sell-through telemetry | **Event Hubs** + **Azure Data Explorer** | Standard 8 partitions, a small cluster | Partition key `sku`; 30 days of drop curves |
| Secrets | **Key Vault** | Standard, private endpoint | Ticket signing key, PSP signing secret, two-key rotation |
| Images | **Azure Container Registry** | Standard, private endpoint | Immutable `sha-` tags, scanning |
| Telemetry | **Application Insights + Log Analytics + Azure Monitor** | workspace-based, 90 days | SLOs, alerts, workbooks |
| Deploys | **GitHub Actions** with OIDC | federated credential | No stored secrets; `what-if` and a rehearsal gate |

### 16.2 Topology

```mermaid
flowchart TB
  subgraph edge["Global edge"]
    FD["Front Door Premium<br/>WAF · page cache · stock cache 1 s"]
    SW["Static Web Apps / Blob<br/>storefront and queue page"]
  end
  subgraph home["Home region for the drop (one of EU / NA / APAC)"]
    subgraph cae["Container Apps environment, zone redundant"]
      T["Ticket issuer"]
      R["Reservation API"]
      F["Stock feed"]
      W["Payment webhook"]
    end
    PE["Private endpoints"]
    RD[("Azure Managed Redis<br/>one key per SKU · AOF · no eviction")]
    SQL[("Azure SQL<br/>reservation ledger")]
    SB["Service Bus<br/>scheduled expiry · orders"]
    X["Expiry consumer"]
  end
  subgraph read["Other regions, read only"]
    R2["Stock feed replica"]
  end
  B["Buyers and bots"] --> FD
  FD --> SW
  FD -->|API| R
  R --> PE --> RD
  R --> PE --> SQL
  R --> SB
  SB --> X
  X --> RD
  X --> SQL
  W --> RD
  W --> SQL
  R --> PSP["Payment provider"]
  PSP -->|webhook| W
  R --> EH["Event Hubs"]
  X --> EH
  EH --> ADX["Data Explorer"]
  FD -.restock and sold-out flag.-> F
  F --> RD
  F --> R2
```

### 16.3 The drop calendar is infrastructure

The one thing that makes this design work on Azure is that a drop is scheduled. The calendar lives in the repository, and a workflow turns it into capacity 24 hours before the drop: it scales the SQL database, raises the Container Apps floor, warms the cache with the drop's SKUs, opens the ticket endpoint, and records the plan's expected units and sell-out time. At T+30 minutes it reverses all of it. A drop that is not on the calendar is a viral moment, handled by §13.3 instead, and the difference between the two is decided in advance.

### 16.4 Deployment specifics that are easy to get wrong

- **`noeviction` on the counter cluster.** An evicted stock hash is an oversell waiting for the next allocation; a memory alarm at 70% is cheaper than a wrong answer.
- **The ledger's filtered unique index is the fairness rule.** If it is dropped for a batch load, duplicate live holds become possible and the per-buyer cap depends on code alone.
- **The script's SHA must be loaded before traffic.** `EVALSHA` with a warm script cache; a cold replica that falls back to `EVAL` sends the script body on every call, which at 8,000/s is a bandwidth incident as well as a latency one. The client caches `SCRIPT LOAD` per instance and reloads on `NOSCRIPT`.
- **The expiry message is scheduled, not delayed.** `ScheduledEnqueueTimeUtc` on Service Bus makes a message visible later; a client-side delay plus a retry is an algorithm that forgets after a crash.
- **Ingress is internal.** The reservation API is reachable only from APIM's self-hosted gateways through Private Link; there is no public data-plane endpoint.
- **The webhook verifies the raw body.** A signature computed over parsed JSON is a signature that fails on a whitespace change and passes when someone re-serialises a forged payload.
- **The stock feed is a cache, not a source.** Its number is published to Front Door and may be one second wrong; nothing in the buying path reads it to decide.
- **The pause switch is tested monthly.** A flag nobody has flipped is not a lever.

### 16.5 CI/CD

| Stage | What happens | Gate |
| --- | --- | --- |
| build | unit tests, the script's laws (`sold + held ≤ total` under random sequences), typecheck | tests green |
| scan | image and dependency scan | no critical CVE |
| push | `az acr login` via OIDC, `sha-<short>` | |
| infra | `bicep build` and `what-if` | the diff is approved |
| migrate | expand-only migrations, as a Container Apps Job | the old revision still works |
| rehearsal | the drop rehearsal against a real SKU with 1,000 synthetic buyers | zero oversell, zero stranded holds |
| canary | a new revision at 10% for one drop window | allocation latency and `ledger_counter_delta` within budget |
| shift | 10% → 100% after the drop, never during it | no deploy between T−30 and T+30 |

The last row is a rule, not a preference: a revision that starts mid-drop has a cold script cache, an empty connection pool and an unloaded ticket key. Deploys happen between drops, and the calendar is the release train.

### 16.6 Indicative monthly cost (A1–A10)

| Item | Assumption | Indicative $/month |
| --- | --- | --- |
| Front Door Premium + egress | ~2.9 B requests/month, ~720 GB of page egress per drop, WAF | 3,000–3,800 |
| Container Apps | 8 floor, 60 peak, three services | 1,200–1,800 |
| Azure Managed Redis | 3 shards, memory-optimised, zone-redundant | 2,200–3,000 |
| Azure SQL Database | 8 vCores Business Critical, zone-redundant, geo-replica | 3,000–3,900 |
| Service Bus Premium | 8 messaging units, 400,000 scheduled messages per drop | 600–800 |
| Event Hubs + Data Explorer | ~15 GB/day, 30-day retention | 900–1,300 |
| Key Vault, ACR, Log Analytics, App Insights | 90-day retention | 500–700 |
| **Total** | | **≈ $11.4k–15.3k/month** |

Sanity check: 3.6M paid orders a month at $13k is **≈ $0.0037 an order**, and most of it is paid in the 23 hours a day when nothing is on sale. That is the price of a design that does not oversell, and the design's answer to a cheaper one is a sentence: a single oversold drop costs more in refunds and support than a year of this bill.

### 16.7 Verification checklist before going live

- [ ] Load test at 15,000 attempts/s: admitted at the configured rate, p95 allocation ≤ 25 ms, zero 5xx.
- [ ] Lose Redis mid-drop: pause ≤ 5 s, rebuild exact, resume, and `ledger_counter_delta` = 0 afterwards.
- [ ] Replay every expiry message twice: releases still exactly once, `held` never negative.
- [ ] Lose the ledger for 30 s: allocations pause, no unit is sold without a row.
- [ ] Retry 1,000 allocations with one idempotency key: one reservation, 999 duplicates.
- [ ] Restock mid-drop: exactly the delta is added, audited, and visible at the edge in ≤ 2 s.
- [ ] Stop the PSP: holds survive, no early release, buyers see a retryable checkout.
- [ ] Run the drop rehearsal on the calendar, not on demand: the T−30 and T+30 steps execute.
- [ ] Confirm the reservation API has no public endpoint and the stock endpoint leaks no exact count.

---

## 17. Failure modes and bottlenecks

### 17.1 Failure modes

| Failure | Blast radius | Detection | Handled by | Residual risk |
| --- | --- | --- | --- | --- |
| Oversell by a bug | the drop, legally | the ledger's sum against `total`, continuously | refunds, the reserve pool, a post-mortem | trust, and it is Sev0 |
| Redis primary loss | reservations for that SKU | Redis errors, script timeouts | promotion, pause, rebuild (§13.4) | seconds of paused sale |
| Redis eviction from memory pressure | silent stock loss or a wrong `held` | the memory alarm at 70% | `noeviction`, alarm, resize before the drop | none, by design |
| Script cache cold after a deploy | latency and bandwidth | `NOSCRIPT` rate | `SCRIPT LOAD` at start, `EVAL` fallback | none if deploys are between drops |
| Ledger unavailable | nothing can be sold | 5xx on the reservation route | pause, queue holds, no sale | buyers wait |
| Ledger lost and restored behind | a hold with no row | `ledger_counter_delta` negative | the reconciler expires the row-less hold | one hold's worth of stock |
| Expiry consumer down | units never return | `expiry_backlog` | a second consumer, the reconciler by `ExpiresAt` | units stranded for the backlog's duration |
| Service Bus outage | expiries not scheduled | scheduling errors | the reconciler sweeps the table | a slower release, no lost unit |
| PSP outage | no confirmations | confirm latency, decline rate | holds kept, checkout retries | abandoned checkouts, no early release |
| Payment after expiry | a paid buyer with no unit | late-payment count | the reserve pool (§10.7) | a refund with compensation |
| Ticket key rotated badly | every waiting buyer is `invalid` | `ticket_invalid` rate | two-key window, rotate with a 24 h overlap | a re-queue for honest buyers |
| Queue resets | fairness, not stock | `seq` going backwards | the counter's TTL is longer than a drop | order skewed, nothing sold twice |
| Stock feed stale | a wrong number on the page | `stock_feed_age_s` | the page shows "checking" | a buyer who did not try |
| Bot wave at T+0 | the queue, and the PSP | per-IP and per-sub patterns | WAF, per-identity quota, device attestation | a slower drop for everyone |
| A deploy mid-drop | everything | the calendar gate | deploy blocked between T−30 and T+30 | a hotfix must go through a break-glass |
| A restock that is a mistake | stock | the audit row | maker-checker, the `StockMovements` sum | units sold at the wrong moment |

### 17.2 Bottlenecks, in the order they bite

1. **The ledger's insert rate.** 8,000/s against a 667/s average is the tightest number in the design, and it is the reason the drop is on a calendar.
2. **One key's ceiling.** 8,000 script calls a second per SKU bounds the sale, and the queue exists to keep it.
3. **The PSP's p95 at 1.8 s, and its webhooks at 4 s.** It bounds how fast a unit becomes an order, and it is why the hold is ten minutes and not one.
4. **The expiry backlog.** Every hold costs a scheduled message, and the release path is the one that must never fall behind by more than a minute.
5. **The queue page's stock poll.** 240,000 reads a second must stay at the edge, or the origin goes down for a number nobody can act on.
6. **The per-identity quota at the door.** Too tight and honest buyers are refused; too loose and one broken client is a spike.
7. **The ledger's own growth.** 400,000 rows a drop, 44M rows a year: partitioning and archival are part of the design, not housekeeping.

---

## 18. The same architecture for other systems

The skeleton is: an edge that can dismiss a crowd, a queue that is a clock, one atomic allocation on one key per unit of a finite resource, a durable ledger, and an expiry that is exactly-once. What changes is what a unit is and who is allowed to hold it.

### 18.1 Stadium tickets and assigned seats

- **Changes**: the unit is a seat, not a count, so allocation is a claim on an *identifier* and the invariant is per seat; a hold is also a seat map reservation for the timer's duration.
- **New concern**: seat maps are read thousands of times per second and are much larger than a number, so the read path is a cached projection and the write path is per seat.
- **Trade**: per-seat keys are impossible at 50,000 seats and one hot section, so the claim is a conditional insert in the ledger with the seat id as the primary key, and Redis holds the map's hot section only. The invariant moves to the database, and the database's rate becomes the ceiling — which for a seated venue is acceptable because a section is small.

### 18.2 Coupon and gift-card codes

- **Changes**: the unit is a code with a single use, so the key is the code itself; the invariant is claimed-once, and the ledger is the record of who claimed it.
- **New concern**: a leaked list of codes is a race of thousands against a fixed set, and the enumeration attack is the real threat — codes must be long, random and rate-limited by identity.
- **Trade**: idempotency matters more than throughput, so a code is claimed in one conditional insert and Redis only caches "already used" for a minute to avoid the read storm from a shared link.

### 18.3 GPU capacity and internal quota

- **Changes**: the resource is time on a shared cluster, so a unit is a GPU-hour and the hold is a booking; expiry returns capacity to a pool that is itself finite.
- **New concern**: the queue is not a crowd of buyers but a scheduler, so the admission rate is set by predicted completion rather than by a target sell-out time, and fairness is by team quota rather than by arrival.
- **Trade**: a slot that expires must not strand a running job, so the hold is confirmed by the job's first heartbeat and the expiry is a lease, not a reservation — the same script, with the TTL renewed by a heartbeat instead of confirmed by a payment.

### 18.4 Appointment slots

- **Changes**: a unit is a time slot with a person attached, so the key is `(resource, slot)` and the correctness property is that one person is in two places at once nowhere.
- **New concern**: rescheduling and cancellations are first-class, so the hold's lifecycle has more states and the release path is used constantly rather than at expiry.
- **Trade**: the per-buyer cap is a cap on *overlap*, which is a check on the buyer's other live holds, so the buyer key becomes a small sorted set instead of one string.

### 18.5 Ride-hailing supply and matching

- **Changes**: the resource is a driver's next few minutes, and the "hold" is a match with a timeout; there is no total to decrement, only a pool of available supply in a geographic cell.
- **New concern**: the invariant is not stock but no double-match, so the atomic step is a claim on a driver id rather than a decrement, and the expiry returns the driver to the pool and re-queues the rider.
- **Trade**: the cell is the shard and the hot cell at rush hour is the design's whole problem — the same §9 arithmetic with "drivers" in place of "units".

### 18.6 What does not change

The waiting room as a clock rather than a connection, the per-identity cap enforced in the same script as the allocation, the two sources of truth with a recoverable ordering rather than a distributed transaction, and the expiry as a scheduled message with a `ZREM`-style guard. Those four ideas are the design; the rest is the resource.

---

## 19. Decisions log and open questions

### 19.1 Decisions

| # | Decision | Alternative | Why |
| --- | --- | --- | --- |
| D1 | One Redis key per SKU, one Lua script | Conditional `UPDATE` in SQL | Exact at 8,000/s; the database's hot row caps at hundreds (§8.4, §10.4) |
| D2 | A waiting room that is a clock | A queue with per-waiter state and polling | 1.2M polls a second to answer "not yet" (§5.2, §12.3) |
| D3 | Admission rate from the key's measured ceiling | Autoscale the API and let Redis absorb it | No autoscaler reacts inside six seconds (§12.7) |
| D4 | Allocate in Redis first, then the ledger row | Ledger first, or asynchronous durability | A hold the buyer has is a hold with a row (NF5) |
| D5 | Expiry as a Service Bus scheduled message | A per-second table scan | 400,000 timers without 400,000 rows read (FR7) |
| D6 | `ZREM`'s return value as the exactly-once guard | A lock, or a state machine in two systems | One command, no lock service (§8.3) |
| D7 | The reservation id derived from the client's key | Server-generated ids with a retry lookup | A timeout retry cannot allocate twice (§13.5) |
| D8 | Ten-minute hold, 1.8 s payments | A two-minute hold | The PSP's p95 plus a human's card entry, then 30% abandon (§10.6) |
| D9 | Bucket the stock only as an escalation | Buckets by default | Buckets refuse buyers while stock remains, up to (K−1)/K of it (§9.3) |
| D10 | `noeviction` plus a memory alarm | `volatile-lru` | An evicted stock hash is an oversell (§8.5) |
| D11 | Stock reads cached 1 s and reported as a courtesy | Exact reads at the origin | 240,000 reads a second for a number nobody acts on (§12.2) |
| D12 | A 0.2% reserve pool for late payments | Refund every late payment | The promise "if you paid, you get it" for 0.2% of revenue (§10.7) |
| D13 | Restock behind maker-checker with an append-only ledger | An operator console button | The one write that creates units (§14.6) |
| D14 | Deploy only between drops | Deploy whenever CI is green | A cold script cache and an empty pool at T+0 (§16.5) |

### 19.2 Open questions to settle before build

1. **Is "no oversell" absolute, or is a 0.01% oversell acceptable if it buys 3× the throughput?** This document treats it as absolute and pays the queue for it. Bucketing (§9.4) is the middle path and it needs a signed product decision with a number in it.
2. **How long is the hold?** Ten minutes is a card-entry budget, not a technical one. A five-minute hold doubles the second wave's size and shortens the wait; it is a conversion decision, and the design's numbers in §10.6 move with it.
3. **Who owns the reserve pool, and how is it sized?** 0.2% of a drop is cheap for shoes and expensive for a limited edition of 500. It is a product decision per drop, and it must exist before the first late payment.
4. **Is per-buyer fairness by account, by card, by address or by device?** Each is a different database and a different privacy posture, and the cheapest answer (account only) is defeated by a farm in an afternoon.
5. **Does the queue need to be defensible in court?** A ticket sale with a legal first-come-first-served promise needs the `seq` to be auditable, which rules out a sharded counter (§12.3) and changes the admission design.
6. **What is the customer promise for a paid order with no stock?** §10.7 decides honour-then-compensate. Written down it is a policy; undiscovered it is a Twitter thread at T+12.
7. **Is a postponed drop acceptable?** §13.4 assumes a 20-minute postponement is better than an oversell. For a launch-day console that is obvious; for a ticket with a fixed start time it is not.
