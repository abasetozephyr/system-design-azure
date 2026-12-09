# A high-frequency stock exchange matching engine — system design

This is the written design behind the [`lab/`](lab) next to it. Every number in
§3 is used again in §7 (memory), §11 (journal), §14 (bandwidth), §16 (capacity)
and §22 (cost); the engine in the lab is the same algorithm described in §7–§10,
and the tests in `lab/src/engine/engine.test.ts` are the invariants of §12.

Read it in this order: §1–§5 for the problem and the shape, §6–§10 for the
engine, §11–§13 for correctness and failure, §14–§17 for scale and geography,
§18–§24 for the operational design, and §25–§26 for the contracts and worked
examples.

The technical mechanics are named where they are used, not assumed: §5.4–§5.7 for
the components, the load balancer, Redis and the vocabulary, §7.8–§7.9 for the
structures around the book and the lab's names for them, §8.11 for every
algorithm's cost, and §15.5 for the low-level mechanisms that produce the latency
budget.

## Contents

1. The problem
2. Requirements
3. Estimation: 500 million users, and what that actually means
4. Domain model
5. The venue architecture
6. The single writer: why one thread, and how it stays fast
7. The order book: data structures and their costs
8. Matching algorithms
9. Allocation: FIFO and pro-rata
10. Auctions
11. Sequencing, journaling and determinism
12. Correctness
13. Replication and failover
14. Market data distribution
15. Latency engineering
16. Scaling to 500 million users
17. Multi-region and geo-redundancy
18. Fault tolerance catalogue
19. Security and market abuse controls
20. Observability, SLOs and the audit trail
21. Deploying a stateful engine
22. Cost model
23. Azure service mapping
24. Decisions log: what was rejected and why
25. Contracts
26. Worked examples
27. Glossary and further reading

The implementation mechanics are gathered in four places, so they can be read
without the operational material: **§5.4–§5.7** (the components and their
technology, the load balancer, Redis, and the vocabulary in one table), **§7.8–§7.9**
(the structures around the book, and the lab's names for them), **§8.11** (every
algorithm and its cost) and **§15.5** (the low-level mechanisms behind the latency
numbers).

---

## 1. The problem

A stock exchange is a machine that turns an intention to trade into a trade, and
records it so precisely that two parties who have never met, and a regulator who
was not there, can reconstruct exactly what happened.

The part that does the turning is the **matching engine**:

- It holds a **book** per symbol: every resting buy order at a price, every
  resting sell order at a price.
- It receives **commands** from clients: new order, cancel, amend.
- It applies each command in one total order, and emits **events**: an
  acknowledgement, a fill, a cancellation, a rejection, a market data delta.
- It is **deterministic**: the same commands from the same start state produce
  the same trades, the same book and the same digest — on any machine, at any
  time, and on the standby.

That last property is what makes the rest of this design possible. Because the
state is a pure function of the command stream, you can replicate an engine,
recover one, test one, release one and audit one, all with the same mechanism:
replay the stream.

### 1.1 What this document covers

- A **public venue** (an exchange or a multilateral trading facility): order
  entry from firms, price-time priority, auctions, market data, trade capture.
- A **retail broker's smart router** as a second consumer of the same engine:
  retail orders where the broker is the counterparty or routes to a venue.
- **500 million daily active users**, which is a retail-broker number, not an
  exchange number: an exchange has thousands of members and millions of
  indirect users, but its order rate is what sizes the engine.
- The **Azure deployment** that carries the parts a public cloud is good at, and
  an honest statement of the part it is not good at (§17, §23).

### 1.2 What this document is not

- It is not the **clearing house**: novation, margin, netting and settlement
  are described as a downstream consumer in §12 and §23, not designed here.
- It is not **market making or execution strategy**: how a firm decides to send
  an order is its problem, not the venue's.
- It is not a **dark pool or midpoint matching** design. The book is lit and the
  price is public. A midpoint pool changes the matching rule but not the engine.
- It is not a claim that the numbers are measured. They are a **design point**,
  derived in §3 and used consistently afterwards. Replace them with your own and
  redo §7, §11, §14, §16 and §22.

---

## 2. Requirements

### 2.1 Functional

| # | Requirement | Notes |
| --- | --- | --- |
| F1 | **Limit order** with GTC, IOC or FOK, resting in price-time priority | The default instrument of the venue |
| F2 | **Market order** with a slippage cap, never resting | Converted to an aggressive limit at the cap |
| F3 | **Stop and stop-limit** armed off the book, triggered by the last trade price | Not visible in the book, not in market data |
| F4 | **Iceberg** order with a displayed slice and hidden size | The slice refreshes at the back of the queue |
| F5 | **Cancel** any live order, any time, O(1) | Including partial fills and icebergs |
| F6 | **Amend** (cancel/replace) with priority rules | Down in size keeps priority, up or reprice loses it |
| F7 | **Opening, intraday volatility and closing auctions** | One uncross price, maximum executable volume |
| F8 | **Self-trade prevention** per firm, with a stated mode | Cancel resting is the default here |
| F9 | **Price bands, maximum order size and notional limits** | Pre-trade, before the sequencer |
| F10 | **Kill switch** per symbol, per firm and venue-wide | Rejects new orders, always accepts cancels |
| F11 | **Session recovery** by sequence number, with gap fill | A client can ask what it missed |
| F12 | **Market data**: snapshot plus deltas, conflated per subscriber | Entitlement decides depth and latency |
| F13 | **Trade capture and the immutable trade record** | The source of truth for clearing |
| F14 | **Reference data**: tick size, lot size, bands, halts, calendars | Versioned, pushed to risk and engines |
| F15 | **Audit and surveillance**: every command, queryable | The regulator's record |

### 2.2 Non-functional

| # | Property | Target | Why that number |
| --- | --- | --- | --- |
| N1 | Matching latency (in-engine) | p50 6 µs, p99 12 µs, p99.9 40 µs | One cache miss and one branch misprediction are the budget |
| N2 | Gateway to acknowledgement (internal) | p99 90 µs | Four hops plus the journal group commit |
| N3 | Tick-to-trade (colocated client) | p99 250 µs | The client's own stack is most of it |
| N4 | Order throughput | 222,000 commands/s peak | §3, from 1.5B orders/day and an 8× open |
| N5 | Market data throughput | 24M messages/s, 42 Gbps | §3, the actual scale of the system |
| N6 | Availability during the session | 99.99% (≈4 s per month) | A venue that is down cannot be caught up |
| N7 | RPO, in-region | 0 | The standby applies the same sequence |
| N8 | RTO, engine or AZ | 60 ms / under 1 s | A flag swap, not a rebuild |
| N9 | RPO / RTO, region | ≤5 s / 5–15 min | Async journal shipping, routing change |
| N10 | Determinism | Byte-identical replay | The basis of replication and release |
| N11 | Record retention | 7 years, immutable | Jurisdiction-dependent; verify |
| N12 | Fairness | Price, then time, no discretionary priority | The rule clients rely on |
| N13 | Auditability | Every command replayable with its timestamp | Regulatory and dispute |
| N14 | Clock accuracy | Sub-100 µs against a traceable source | Order timestamps in the record |

Notes on N1–N3: these are **design budgets**, not measurements. The lab reports
browser microbenchmarks and says so; the numbers here are what a colocated
engine on a pinned core with kernel bypass can hold, and every one of them is a
sum of a small number of fixed costs (§15).

### 2.3 Regulatory constraints that shape the design

These differ by jurisdiction; verify the current text before relying on any of
them.

| Constraint | What it forces |
| --- | --- |
| **Pre-trade risk controls** (e.g. SEC 15c3-5 for market access) | A risk check before the order reaches the market, with limits, and a kill switch |
| **Clock synchronisation** (e.g. MiFID II RTS 25, CAT NMS) | Traceable timestamps, monitored offsets, and an alarm when the clock drifts |
| **Order record retention and reconstruction** (e.g. MiFID II RTS 6, CAT) | The journal must be complete, immutable and replayable for years |
| **Fair and orderly market / market abuse** (e.g. MAR, Reg NMS) | Surveillance over the record; no discretionary priority; throttles |
| **Outsourcing and cloud rules** (e.g. EBA/ESMA outsourcing guidance, DORA) | Exit plans, audit rights, and a documented split between what is outsourced and what is not |
| **Data residency** | Where the record may be stored, which decides the region topology (§17) |

The design consequence is blunt: **the record is not a log for debugging**. It is
a regulated artefact. Every choice about the journal in §11 is made with that in
mind, and the reason the record is immutable is not engineering taste.

---

## 3. Estimation: 500 million users, and what that actually means

The brief says "more than 500 million concurrent users use it per day". Those are
two different quantities and the difference is the whole capacity plan. This
section separates them, then sizes every tier from the numbers that matter.

### 3.1 Users are not a rate

| Quantity | Value | How it is derived |
| --- | --- | --- |
| Daily active users | 500,000,000 | The brief |
| Orders per user per day | 3 | Retail behaviour, a design assumption |
| Orders per day | 1,500,000,000 | 500M × 3 |
| Average order rate | 17,361/s | 1.5B / 86,400 |
| **Open peak factor** | 8× | The first and last minutes dominate a trading day |
| **Peak order rate** | **138,889/s** | 17,361 × 8 |
| Commands per order | 1.6 | New, plus cancels and amends |
| **Peak command rate** | **222,222/s** | 138,889 × 1.6 |
| Live streaming sessions at peak | 2,000,000 | 0.4% of DAU — the assumption that matters most |
| Updates per session, conflated | 12/s | A watchlist of ~20 symbols at ~0.6 Hz per symbol |
| **Market data messages** | **24,000,000/s** | 2M × 12 |
| Average message size | 220 B | Binary delta with a header |
| **Market data egress** | **42 Gbps** | 24M × 220 × 8 / 1e9 |

Two observations decide the architecture:

1. **Order entry is 222k commands/s. Market data is 24M messages/s.** The fan-out
   is ~100× the trading rate. The engine is the hard part; the data tier is the
   large part.
2. **"500 million concurrent" would be 500 million sockets.** At 12 conflated
   updates/s and 220 B, that is 10.6 Tbps and roughly 4,200 distributor hosts
   before any application work. No conflation makes that a sensible design; the
   honest answer is that the product does not hold 500M sockets, and the plan sizes
   2M sessions and says so.

The lab's Scale page computes both, side by side, from sliders — the arithmetic
in this section is the same code.

### 3.2 Sizing the engine

| Quantity | Value | Derivation |
| --- | --- | --- |
| Symbols | 8,000 | Listed instruments on a mid-size venue |
| Engine shards | 32 | A symbol belongs to exactly one shard |
| Symbols per shard | 250 | 8,000 / 32 |
| Commands/s per shard | 6,944 | 222,222 / 32 |
| Engine capacity per thread | 200,000 commands/s | Design point for simple limit/cancel flow |
| Utilisation | **3.5%** | 6,944 / 200,000 |
| Shards the rate needs at 60% | 2 | ceil(222,222 / (200,000 × 0.6)) |
| Top 1% of symbols | 80 names | The skew that decides tail behaviour |
| Share of flow in the top 1% | 25% | Venue-like skew |
| Peak rate per hot name | ~434/s average, ~5,000/s at the open | 34,722 / 80, with a 10× burst factor |
| Design rate for one hot name | 20,000 commands/s | Headroom for a single name, one thread |

The rate needs **two** shards. The design runs **thirty-two**, for three reasons
that have nothing to do with the average:

- **Isolation**: a broken symbol, a bad release or a runaway client must not
  touch 249 other symbols.
- **Hot names**: a single name must be able to take 20k commands/s on its own
  thread without competing with the rest.
- **Zone loss**: after losing one of three zones, two thirds of the fleet must
  still be above peak. 32 shards × 2 replicas = 64 engine hosts; losing a third
  leaves 42, which is 21 shards' worth of configured capacity and far above the
  two the rate needs.

That gap between "what the rate needs" and "what runs" is not waste; it is the
recovery plan, and §18 counts it explicitly.

### 3.3 Sizing the book in memory

| Quantity | Value | Derivation |
| --- | --- | --- |
| Order slot | 64 B | §7.7, one cache line, padded |
| Resting orders per symbol, average | 1,500 | Two sides, 750 each, a liquid name |
| Resting orders, hottest symbol | 40,000 | The open |
| Memory per shard, observed | 250 × 1,500 × 64 B = **24 MB** | Plus levels and index, ~30 MB |
| Reserved per shard | 256 MB | ~8× observed depth: the free list is preallocated |
| Engine hosts | 32 shards × 2 replicas = 64 | Hot-hot, §13 |
| Total engine memory | 64 × 256 MB = **16 GB** | Tiny, and deliberately so |

The book is small. That is the point: an engine that fits its working set in L3
and its code in L1i has a latency budget that an engine spread over a heap does
not. The number to watch is not total memory but **depth per symbol**, because
depth is what a match walk touches.

### 3.4 Journal and record

| Quantity | Value | Derivation |
| --- | --- | --- |
| Command record | 96 B | Sequence, type, ids, price, size, flags, CRC |
| Journal write rate | 21.3 MB/s | 222,222 × 96 |
| Journal per day | **1.84 TB** | 21.3 MB/s × 86,400 |
| Record per year | ~670 TB | Before compression; ~150 TB after |
| Snapshot size | 24–256 MB per shard | Taken every 5 minutes, kept for a day |
| Replay rate, in-memory | 2–4M commands/s | A tight apply loop, no I/O |
| Replay of a full day | 1.84 TB / 2M per s ≈ 15 min | The number that decides the RTO of a cold rebuild |
| Replay of an hour | ~40 s | The number that decides a release gate |

The record is the cheapest component in the bill and the most important one. A
full-day replay is a **cold** rebuild; the normal cases are a 5-minute snapshot
plus a delta, and a hot standby that never has to replay at all (§13).

### 3.5 What is left

| Tier | Scaling unit | Count | Note |
| --- | --- | --- | --- |
| Order gateways | 40,000 sessions per pod | 50 pods | Stateless, zone-redundant |
| Market data distributors | 2.5 Gbps each | 17 | Conflated, entitled |
| WebSocket sessions | 40,000 per pod (edge) | 50 pods | Split across three regions |
| Trade capture | 10 ms batches | 76k trades/s peak | Idempotent inserts |
| Clearing | T+1 batch | 1 job per region | Rerunnable |
| Surveillance | Event Hubs → ADX | 2 clusters | Seconds behind is fine |

---

## 4. Domain model

### 4.1 Instruments, sessions, firms

| Entity | Key | What it holds |
| --- | --- | --- |
| **Instrument** | symbol | Tick size, lot size, price band, halt state, auctions, currency |
| **Firm** | firm id | Entitlements, limits, credit, kill switch, self-trade group |
| **Session** | firm + session id | Sequence numbers in and out, throttles, certificates |
| **Order** | client order id (unique per session) | Side, price, quantity, type, TIF, display, stop, state |
| **Trade** | venue trade id | Price, quantity, maker, taker, timestamp, sequence |
| **Position** | firm + symbol | Net, realised, open, limits |
| **Book** | symbol | Two ladders of levels, each a FIFO queue of orders |

Every entity that the engine touches is keyed by an integer or a fixed-size array
inside the engine process. Names, firm ids and certificates live in the gateway
and the session tier, not on the hot path: the engine sees a numeric client id
and a numeric order id, and nothing else.

### 4.2 Order lifecycle

```mermaid
stateDiagram-v2
    [*] --> Accepted: command sequenced
    Accepted --> Rejected: risk or validation
    Accepted --> Resting: does not cross
    Accepted --> Partial: crosses and partially fills
    Accepted --> Filled: crosses and fills completely
    Partial --> Resting: remainder rests (GTC)
    Partial --> Cancelled: remainder cancelled (IOC)
    Partial --> Filled: remainder fills
    Resting --> Partial: fill arrives
    Resting --> Cancelled: client cancel
    Resting --> Amended: cancel/replace
    Amended --> Resting: with or without priority
    Filled --> [*]
    Cancelled --> [*]
    Rejected --> [*]
```

The lifecycle is deliberately small. There is no "pending" state: an order is
either accepted by the sequencer or rejected before it. There is no "unknown"
state: a client that does not know whether its order was accepted asks by
sequence number (§13.5), and the answer is always yes or no.

### 4.3 Order types and their rules

| Type | Rests? | Triggers off the book? | Rule |
| --- | --- | --- | --- |
| Limit GTC | Yes | No | Price-time priority; the default |
| Limit IOC | No | No | Fills what it can, cancels the remainder |
| Limit FOK | No | No | All or nothing; checked in a pre-pass |
| Market | No | No | Aggressive limit at the slippage cap; remainder cancelled |
| Stop (market) | No | Yes | Converted to a market order when the last trade crosses |
| Stop-limit | No | Yes | Converted to a limit order at its limit price |
| Iceberg | Yes | No | Display slice; the slice refreshes at the back |
| Post-only | Yes | No | Rejected if it would cross; never takes liquidity |
| Pegged (mid/primary) | Yes | No | Repriced on reference change; loses priority when it moves |

Two of these are worth calling out because they are where implementations get it
wrong:

- **Market orders never rest.** A market order that cannot fill is cancelled, not
  parked. A venue that parks a market order has created a limit order nobody
  asked for, at a price nobody chose.
- **Stop orders never appear in the book.** They are armed in a separate list and
  triggered by the last trade price, so they cannot be seen, counted in depth or
  hit. A stop order in the book is a market data leak and a matching bug.

### 4.4 Price and quantity rules

| Rule | Value in the lab | What it prevents |
| --- | --- | --- |
| Tick size | 1 cent, integer ticks | Floating-point price arithmetic |
| Lot size | 1 share | Fractional shares in the book |
| Price band | ±10% from the last trade | A fat finger moving the market |
| Maximum order size | 1,000,000 shares | A single order sweeping the book |
| Maximum notional | 2,000,000 currency units | A size that is legal but unaffordable |
| Self-trade | Cancel resting | A firm trading with itself by accident |
| Slippage cap | Client-supplied, venue-enforced | A market order filling at any price |

The band is a venue control, not a client one: it applies to every order and it
is checked before the sequencer, so a rejected order never consumes a sequence
number. That is deliberate — a sequence number is a scarce public resource in a
busy second, and a rejection is not part of the market's history.

---

## 5. The venue architecture

### 5.1 The two planes

```mermaid
flowchart LR
    subgraph Clients
        M[Mobile app]
        W[Web terminal]
        F[FIX / OUCH session]
        C[Colo cross-connect]
    end

    subgraph Edge["Edge (stateless)"]
        FD[Front Door + WAF]
        GW[Order gateway]
        SS[Session + entitlement]
        PS[Web PubSub]
    end

    subgraph Core["Trading core (stateful, single writer)"]
        RK[Pre-trade risk]
        SQ[Sequencer + journal]
        EA[Engine shard A]
        EB[Engine shard B]
        SB[Hot standby]
        AU[Auction controller]
    end

    subgraph Post["Post-trade (off the hot path)"]
        TC[Trade capture]
        CL[Clearing + settlement]
        PO[Position keeper]
        SV[Surveillance]
    end

    subgraph Data["Data & operations"]
        MD[Market data distributor]
        AR[Journal archive]
        RD[Reference data]
        MO[Observability]
        RB[Region B cluster]
    end

    M --> FD
    W --> FD
    F --> GW
    C -->|ExpressRoute| GW
    FD --> GW
    FD --> PS
    GW -->|entitlement| SS
    GW --> RK
    RK --> SQ
    SQ --> EA
    SQ --> EB
    SQ --> SB
    SQ --> AU
    EA --> TC
    EB --> TC
    TC --> CL
    TC --> PO
    CL --> SV
    EA --> MD
    EB --> MD
    MD --> PS
    PS --> M
    PS --> W
    SQ --> AR
    AR --> SB
    SQ -->|journal ship| RB
    RD --> RK
    SQ --> MO
    GW --> MO
```

Two planes, two sets of rules:

| Plane | Components | State | Scaling | Failure |
| --- | --- | --- | --- | --- |
| **Trading** | gateway, risk, sequencer, engine | Stateful, one writer per symbol | Shard by symbol only | Crash-stop, promote standby |
| **Data** | market data, sessions, capture, clearing, analytics | Stateless or replayable | Scale out freely | Replace, replay, re-subscribe |

The architecture is a consequence of one constraint: **a book cannot be
partitioned across threads without changing the matching rule**. Everything that
can be stateless is pushed out of the core so the core stays small enough to be
deterministic.

### 5.2 The hot path is four hops

| Hop | Component | Budget (p99) | What it does |
| --- | --- | --- | --- |
| 1 | Order gateway | 18 µs | Authenticate, authorise, deduplicate, parse |
| 2 | Pre-trade risk | 9 µs | Size, notional, band, throttle, kill switch |
| 3 | Sequencer + journal | 6 µs | Assign a sequence, append, group commit |
| 4 | Matching engine | 12 µs | Apply the command, emit events |
| 5 | Publish (async) | 2.5 µs | Enqueue a market data delta |
| | **Total** | **~47 µs p50, 90 µs p99** | Before the internet's own latency |

A colocated client's round trip is dominated by its own stack and the cable, not
by these four hops. That is why the design spends its complexity on the engine
and its determinism, and its money on where the client sits.

### 5.3 Component responsibilities

| Component | Stateless? | Owns | Never does |
| --- | --- | --- | --- |
| Front Door + WAF | Yes | TLS, anycast, WAF, region routing | Anything order-related |
| Order gateway | Yes | Session, idempotency, protocol parsing | Deciding a match or a price |
| Session + entitlement | Cached | Entitlements, sequence numbers, throttles | Holding a book or a position |
| Pre-trade risk | Yes (limits replicated) | Limits, bands, kill switch | Waiting on a remote call |
| Sequencer | No | The single order, the journal append | Matching, publishing |
| Engine | No | The book, matching, trade emit | I/O, network, disk, logging |
| Standby | No | The same book, silently | Publishing anything |
| Market data | Stateless | Snapshot + deltas, conflation | Order entry |
| Trade capture | Stateless | The durable trade record | Being on the hot path |
| Archive | Append-only | Every command, forever | Being modified |
| Observability | Stateless | Metrics, traces, alerts | Being on the trading path |

### 5.4 The components, with their technology

§5.1 draws the boxes. This section puts a name and a mechanism inside each one.
§23 says which Azure service buys it and what it costs; this table says what the
software **is**, because a design that says "load balancer" and "cache" without
naming the mechanism is a diagram, not a plan.

| Component | What it is made of | The mechanism that makes it work | Cost it adds to a command |
| --- | --- | --- | --- |
| Global edge | Azure Front Door Premium, WAF, anycast BGP | TLS at the nearest point of presence, HTTP/2 and WebSocket, one name for every client | 0 in-region; one 30–60 ms handshake per session |
| L4 load balancer | Azure Load Balancer Standard, or an XDP/eBPF director | Five-tuple hash, direct server return, 1 s health probes | ~0 once the connection exists |
| Session directory | Gateway pods plus a Redis hash keyed by session | Consistent hashing over a ring with virtual nodes | 0; one decision at attach |
| Order gateway | Rust or C++ pods on AKS, `SO_REUSEPORT`, epoll or `io_uring` | One thread per core, framed parsing, no lock on the request path | 9–18 µs |
| Pre-trade risk | In-process arrays of limits, mirrored from Redis | Bounds checks and one comparison per limit, no allocation, no call out | 4–9 µs |
| Sequencer | One pinned thread, an SPSC ring of 8,192 slots | A `u64` counter and a release/acquire publish (§6.2) | 0.6–1.2 µs |
| Journal | Local NVMe, `O_DIRECT`, group commit, CRC32C | One batched `write` and one `fsync` per batch, checksum from the `crc32` instruction | 2–6 µs amortised |
| Engine | One pinned core, 2 MB hugepages, an arena of slots | Intrusive lists over slot indices, no I/O, no allocator, no lock (§7) | 6–12 µs |
| Hot standby | The same binary in another zone | Applies the command stream, publishes nothing | 0 on the primary |
| Market data spine | Event Hubs Premium, Kafka protocol | A partitioned log, order per partition, readers at their own offset | 0; asynchronous |
| Conflator and fan-out | Distributor pods, a per-subscriber last-value array | One send per tick per symbol per subscriber, not one per delta | 0 for the venue |
| Retail sockets | Azure Web PubSub | One server-side socket per client, fan-out inside the service | 0 for the venue |
| Trade capture | Azure SQL Business Critical, 10 ms batches | Idempotent insert keyed by trade id | 0; off the path |
| Reference data | SQL as truth, a versioned snapshot in each engine | A version counter, and an engine that refuses a mismatch | 0 when the versions match |
| The record | ADLS Gen2 with an immutability policy | Append-only blobs, RA-GZRS | 0 |
| Clock | IEEE 1588 PTP from a GPS grandmaster | Hardware timestamping in the NIC, one timestamp per batch | ±100 µs against the traceable source |
| Identity | Entra ID, Key Vault Managed HSM, mTLS | Short-lived certificates; revocation by expiry, not by a call | One handshake per session |

Two rules generate every row: **nothing on the trading path does I/O**, and
**nothing that does I/O is on the trading path**. A row that adds microseconds is
in the core and must be deterministic; a row that adds none is outside it and
fails by being replayed, re-read, re-sent or reconnected.

### 5.5 The load balancer: four jobs, and four things it must not do

The design has a load balancer at the edge and nowhere else. It does four jobs,
and none of them is "forward orders".

| Job | Mechanism | Number |
| --- | --- | --- |
| Get the client to a pod | Anycast address, DNS, five-tuple hash into the backend set | One round trip at connect, then nothing |
| Keep the replies off the balancer | Direct server return: the pod answers with the virtual address as its source, so only requests traverse the director | A 40 Gbps reply path costs the balancer nothing |
| Keep a session on one pod | Consistent hashing over a ring with virtual nodes, keyed by session id and not by client IP | Losing one pod of 60 moves 1/60 of the sessions: 40,000 of 2M |
| Notice a dead pod | A health probe every 1 s, three failures to leave the ring, 30 s of connection draining | Detection under 3 s, inside the client's gap-fill budget (§13.3) |

| Path | Which balancer | Why | What it costs |
| --- | --- | --- | --- |
| Retail web and WebSocket market data | Front Door, L7 | TLS, WAF, region routing, one name for every client | 20–60 ms at connect, 1–3 ms per proxied request |
| FIX and OUCH session entry over the internet | L4 with floating IP (DSR) | The pod must own the reply path and the session's sequence | ~0 after connect, plus one probe round trip |
| Colo cross-connect | No balancer | The member reaches the venue's own L2; a move is a route change | A route change, not a hop |
| Market data to retail | No balancer, a publisher fan-out | Every subscriber gets the same conflated stream from the distributors | 0, and the distributors scale out instead (§14) |

What the balancer must **not** do:

- **It must not parse an order or know a symbol.** A proxy that understands FIX
  is a stateful component on the hot path with its own release cycle.
- **It must not balance market data.** Fan-out is a publisher problem (§14); a
  balancer in front of 2M sockets is a bottleneck with a health check.
- **It must not be the engine's failover mechanism.** A TCP probe cannot tell a
  dead engine from an engine that is three seconds behind. Engine failover is a
  fencing lease and a flag swap (§13.4), not a virtual-address move.
- **It must not be sticky by IP.** A retail client on a mobile network changes
  address mid-session; the session id is the key, and the session carries its own
  sequence for gap fill when it lands on a new pod.

### 5.6 Redis: the small decisions, and what it must not hold

The design uses Redis for the decisions that must be identical in all 60 gateway
pods and must survive a pod's death. It is a **shared cache in front of a system
of record**, not a database of record: the truth for entitlements is SQL, the
truth for the book is the engine, and the instance can be emptied without losing
a trade.

| Key | Shape | TTL | Written by | Read by | If it cannot be read |
| --- | --- | --- | --- | --- | --- |
| `sess:{id}` | hash: firm, entitlements version, throttle class, mTLS age | 10 min, refreshed on use | Session service | Gateway at attach | New orders rejected, cancels accepted |
| `ent:{firm}` | hash: symbol limits, notional cap, kill flags | none | Risk control plane | Risk, through the local mirror | Fail closed: no new orders for that firm |
| `thr:{id}:{window}` | integer counter | 1 s, `INCR` and `EXPIRE` in one script | Gateway | Gateway | Fall back to the local token bucket, same arithmetic |
| `kill:{symbol}`, `kill:{firm}` | string: reason, actor, time | none | Operator tool | Gateway every 250 ms, and on a push invalidation | Treat the switch as **on** for new orders |
| `rd:{symbol}:v` | string: reference-data version | none | Reference-data publisher | Engine and gateway at attach | Keep the last version; block only a change |
| `gw:{pod}` | hash: heartbeat, sessions, build digest | 30 s | Gateway | Ring builder, operator | Treat the pod as gone |

The mechanisms that make it cheap and safe:

- **Hash tags** — `ent:{firm1}` — put every key a script touches in one cluster
  slot, and one slot is one thread in Redis Cluster, so the script is atomic.
- **`EVALSHA`** makes a throttle one round trip: read, increment, expire and
  compare against the limit once, not as a read-modify-write from 60 pods that
  can interleave.
- **Client-side caching** (RESP3 invalidation) is what keeps Redis off the hot
  path: a gateway holds `kill:*` and `ent:*` locally and Redis pushes an
  invalidation when they change, so a command reads memory, not a socket.
- **`noeviction`** on the control instance. An evicted kill flag is an
  uncontrolled market, and an evicted entitlement is a client trading what it may
  not.

The arithmetic, so the size is a design and not a hope: 2M sessions with a 10
minute TTL is 2M / 600 = **3,333 reads/s**; session attach at a 20 minute
average is **1,667 writes/s**; and every other read is an invalidation, not a
poll. One Redis Enterprise shard carries ~100k ops/s, so the rate needs one and
the design runs two, zone-redundant, for the zone loss. A read is 150–300 µs p99
same-zone against a 50–100 ns local hit, which is the whole reason it happens at
attach and not per command.

| If Redis held | What breaks |
| --- | --- |
| The book | A 200 µs hop is 20–60× the match budget, and Redis's order is a slot's, not the market's |
| The sequence | The market's total order would become a cache's order; a failover can reorder slots, and two replays would disagree (§12.1) |
| The journal | Redis is a cache: an eviction or a lost tail is a lost trade, and the record must be append-only and immutable (§11.6) |
| The trade record | It needs ACID, a schema and seven years; that is SQL and ADLS, not a cache (§23) |

A failover is a cache miss, not a logout: the pods keep serving from their local
copies, the reads behind them are single-flighted to one read per key rather than
60, and the only visible effect is bounded staleness on a kill or entitlement
change. Persistence is deliberately off — the instance is rebuilt from SQL, and a
snapshot of a cache is a slower road to the same state.

### 5.7 The concepts, named once

Each of these is used somewhere in the design, and each one is there to prevent a
named failure. A reader who knows only the vocabulary can follow the rest of the
document from this table.

| Concept | What it means here | Used in | Prevents |
| --- | --- | --- | --- |
| Single writer, serialised order | One thread applies one total order of commands | §6 | Two matches that disagree about who traded first |
| Event sourcing and deterministic replay | State is a pure function of the command stream | §11 | A standby, a release or an audit that cannot be reproduced |
| Command/query separation | Commands change the book; events are derived from them, never the reverse | §11.5, §14 | A publisher that can change the engine's answer |
| Idempotency | A client order id is applied once, ever | §12.4 | A retry that fills twice |
| Linearizability | Every command appears to take effect at one instant: its sequence | §12.2 | A client reading a state that never existed |
| Fencing and leases | An old primary cannot accept commands after a promotion | §13.4 | Split brain: two markets for one symbol |
| Quorum | A promotion is decided by a majority, not by the survivor | §13.4 | Two primaries after a partition |
| Consistent hashing | Sessions to gateway pods, symbols to shards | §5.5, §16.2 | Remapping a whole fleet when one pod or shard dies |
| Back-pressure | A full ring rejects work; it never grows a queue | §6.2, §16.6 | A fill that is four seconds old when it is acknowledged |
| Conflation | The last value per symbol per subscriber wins | §14.3 | 24M messages/s arriving as sockets |
| Cache-aside with invalidation | Redis as the shared copy, gateway memory as the fast copy | §5.6 | A network hop inside the match budget |
| Snapshot plus delta | A base image, then the tail of the journal | §11.3, §14.2 | A recovery measured in hours |
| Checksums and digests | CRC over each journal record, a digest over the whole book | §11.1, §12.1 | Silent corruption, and a divergence nobody notices |
| Token bucket | A per-session throttle, local and replicated | §5.6, §16.6 | One client consuming the venue |
| Idempotent trade capture | An insert keyed by trade id | §12.4, §23 | A trade counted twice after a retry |
| Bulkhead and kill switch | Per symbol, per firm, venue-wide | §16.6, §19.5 | One symbol or one firm taking the venue down |
| Monotonic time | One timestamp per batch, never a wall-clock decision | §11.1, §2.2 | A replay that differs because a clock moved |

---

## 6. The single writer: why one thread, and how it stays fast

### 6.1 The decision

One thread owns one book. Every command that changes it arrives on one ordered
stream, and that thread applies commands one at a time.

Alternatives, and why they lose:

| Approach | What it costs | Why it is rejected |
| --- | --- | --- |
| A lock per book | A contended lock is a queue with a scheduler in front of it; p99 becomes milliseconds | The tail is unpredictable, which is fatal |
| Atomic CAS on the book | Fills that touch many orders cannot be expressed as one CAS | The matching rule is multi-object |
| Actor per symbol | Close to the design, but the mailbox and the runtime add allocation and scheduling | You re-implement the ring, worse |
| Thread per price level | Levels interact through the book's best price | The invariant is global to the symbol |
| Two threads on one symbol | Needs a merge rule for two partial orders streams | The matching rule becomes non-deterministic |
| FPGA / kernel bypass matching | Lowest latency, highest cost and lowest flexibility | Used at the very top of the market, not a general design |

The single writer is not a performance trick; it is a **correctness** decision
that happens to be fast. If only one thread mutates the book, the order of
commands is the state, and the state is a pure function of the stream. That one
property gives replication, recovery, release and audit for free (§11–§13).

```mermaid
flowchart LR
    subgraph Gateways["Gateways (many, stateless)"]
        G1[Gateway 1]
        G2[Gateway 2]
        G3[Gateway 3]
    end

    subgraph Ring["Sequencer ring (fixed, 8,192 slots)"]
        R[(commands in sequence)]
    end

    subgraph Writer["Engine thread (one core)"]
        A[apply command]
        B[mutate book]
        C[emit events]
    end

    subgraph Journal["Journal (append-only)"]
        J[(seq + command + CRC)]
    end

    G1 --> R
    G2 --> R
    G3 --> R
    R --> A
    A --> J
    A --> B
    B --> C
    C --> MD[market data]
    C --> TC[trade capture]
```

### 6.2 What the ring is for

A fixed ring of 8,192 slots between the gateway and the engine does three jobs:

1. **Absorbs a burst without allocating.** At 222k commands/s, 8,192 slots is
   ~37 ms of buffering. That is deliberately short: a longer ring hides a
   throughput deficit as latency.
2. **Makes back-pressure explicit.** When the ring is full the gateway is told to
   shed, and the client gets a rejection it can retry. The alternative — an
   unbounded queue — turns "we cannot keep up" into "your fill is 4 seconds old".
3. **Defines the only ordering point.** The sequence number assigned when a
   command enters the ring is the command's position in the market's history, and
   it is the same number the client, the standby and the archive see.

Ring sizing:

```
slots        = 8,192
command rate = 222,222 / s
buffer time  = 8,192 / 222,222 ≈ 37 ms
target      = one round trip of a colocated client (< 1 ms) plus jitter
```

The ring is bigger than one round trip and smaller than a human's patience, which
is the correct shape for a trading system.

### 6.3 Mechanical sympathy

The engine thread is written for the machine it runs on, and every one of these
choices is measured in §15:

| Concern | What the engine does | Why |
| --- | --- | --- |
| Allocation | All slots and levels preallocated; free lists | No GC pause, no allocator latency |
| I/O | None on the hot path; a lock-free SPSC handoff to the publisher | A syscall is tens of microseconds |
| Locking | None: one writer, many readers of a snapshot copy | No contention, no priority inversion |
| Memory layout | Slot = 64 B, one cache line; levels contiguous | One miss per order, not five |
| Branching | The common path (rest, then match) is predictable | Branch misprediction is ~15 cycles |
| Time | Monotonic clock, read once per batch | `clock_gettime` is not free |
| CPU | Pinned core, isolated from the OS, sibling hyperthread idle | No scheduler, no noisy neighbour |
| Warm-up | The book is built and replayed at start-up | JIT and caches are warm before the open |
| Logging | Nothing per order; counters and a ring buffer | A log line is a lock and a file write |
| Snapshots | Taken by a copy of the thread's state, not the thread | The engine never pauses to serialise |

### 6.4 Where the sequence number comes from

```text
client order id ──► gateway dedup ──► risk ──► sequencer
                                               │
                                               ├─ seq = N
                                               ├─ journal[N] = command
                                               └─ ring.push(N)

engine: for N in ring: state = apply(state, journal[N])
```

The sequence is assigned **before** the command is applied and **after** it has
passed risk. That ordering is what makes the rejection path free of sequence
numbers and the journal the complete record of everything that could change the
book.

---

## 7. The order book: data structures and their costs

This section is the one the lab implements, line for line. The names here are the
names in `lab/src/engine/orderBook.ts`.

### 7.1 The three structures

```text
book(symbol)
├── bids: ladder
│   ├── prices[]: occupied prices, best first (descending)
│   └── levels: price → Level { head, tail, qty, count }
│       └── Level.queue: intrusive FIFO of order slots
├── asks: ladder (same, ascending)
├── slots[]: preallocated order slots, 64 B each
├── free[]: slots of dead orders, reused
├── index: order id → slot index (open-addressing hash table)
└── stops: armed stop orders, not in the book
```

### 7.2 The order slot

| Field | Bytes | Purpose |
| --- | --- | --- |
| `id` | 8 | Client order id, the index key |
| `seq` | 8 | Arrival sequence inside the level: the time-priority key |
| `price` | 4 | Integer ticks |
| `side + flags` | 4 | Side, type, TIF, iceberg, stop flag |
| `qty` | 8 | Original size |
| `remaining` | 8 | Mutated in place by every fill |
| `display` | 4 | Iceberg slice, 0 for a normal order |
| `level` | 4 | Resting price, 0 when not in the book |
| `prev` | 4 | Intrusive queue link, a slot index |
| `next` | 4 | Intrusive queue link |
| padding | 8 | To 64 bytes, one cache line |

Two consequences follow from the padding:

- **No false sharing.** Two threads touching two different orders never
  invalidate each other's line, which matters even in a single-writer design
  because the standby and the snapshot reader touch neighbouring memory.
- **A scan is sequential.** Walking a level walks slots in the order they were
  linked, not the order they were allocated, so prefetching cannot help; the
  design keeps levels small and the walk short for exactly that reason.

### 7.3 The price ladder

Two designs work:

| Design | Best price | Add/remove level | Memory | Where it is used |
| --- | --- | --- | --- | --- |
| Sorted array of occupied prices | O(1) at index 0 | O(levels) memmove | Tiny | The lab; books with hundreds of levels |
| Tick-indexed array + occupancy bitmap | O(1) with a bit scan | O(1) | 8 bytes per tick per side | Production engines with thousands of levels |
| Red-black tree of levels | O(log n) | O(log n) | A node per level | Engines that cannot bound the price range |
| Heap per side | O(1) peek | O(log n), and cancellation is awkward | A node per level | Rare; the heap is the wrong shape for a book |

The lab uses the sorted array and says so. At 250 symbols per shard with a few
hundred occupied prices each, the memmove is a few hundred bytes and disappears
next to the match. A production engine with a wide price range preallocates a
band around the last price and uses a bitmap to find the next occupied tick:
`clz`/`ctz` on a 64-bit word, one instruction per 64 ticks.

### 7.4 The level queue

Per price level, an intrusive doubly linked list of slots:

```text
Level
  head ─► slot[7] ─► slot[3] ─► slot[9] ─► null
  tail ────────────────────────────────────┘
  qty  = sum(remaining)
  count = 3
```

Operations, all O(1):

| Operation | Work |
| --- | --- |
| Append (rest) | `prev = tail; next = -1; tail.next = slot; tail = slot` |
| Take from the front (fill) | `head = head.next; head.prev = -1` |
| Cancel in the middle | `prev.next = next; next.prev = prev` |
| Move to the back (iceberg refresh) | two unlinks and one append |

The reason it is intrusive — the links live in the order slot, not in a separate
node — is that a cancel must not allocate, must not search, and must not touch
memory that another order owns. A `std::list<Order>` would allocate a node per
order and chase two pointers per step; a vector would move every order on every
cancel.

### 7.5 The order index

`order id → slot index` must be O(1) for cancel, and it must not allocate on the
hot path. The lab uses a JavaScript `Map`; a production engine uses an
open-addressing table with linear probing:

```text
capacity = next power of two ≥ 2 × max live orders
slot     = hash(id) & (capacity - 1)
probe    = linear, with a tombstone for deleted entries
load     = kept below 0.5 so the probe length stays at 1–2
```

At a 50% load factor the average probe is ~1.5 slots, which is one cache miss and
usually the same line as the order itself. The alternative, a tree keyed by id, is
`O(log n)` with a pointer chase per level; it is the wrong structure for an
operation that happens on every cancel.

### 7.6 Complexity, honestly

| Operation | Lab | Production | Notes |
| --- | --- | --- | --- |
| Best bid / ask | O(1) | O(1) | First occupied price |
| Insert a level | O(levels) memmove | O(1) bitmap | Levels are hundreds, not millions |
| Remove a level | O(levels) | O(1) | Same |
| Rest an order | O(1) | O(1) | Append to the level |
| Cancel an order | O(1) | O(1) | Index + two pointer writes |
| Amend down in size | O(1) | O(1) | Priority kept |
| Amend price or up in size | O(1) + reinsert | O(1) | Priority lost |
| Match a taker | O(fills × levels touched) | Same | The only loop that depends on the book |
| Snapshot | O(orders) | O(orders) | Off the engine thread |
| Digest | O(orders) | O(orders) | A fold over the levels, ~1 cycle per field |

The important line is the last one: **every operation except the match itself is
O(1) or O(depth)**. The match is proportional to what it consumes, which is the
definition of a matching engine: it does work per trade, not per book.

### 7.7 Why not one big book

A single book for all symbols looks simpler and is wrong for three reasons:

1. **Ordering coupling.** Two unrelated symbols would share one sequence and one
   thread; a hot symbol would delay a quiet one.
2. **Failure coupling.** A corrupt symbol would take the whole venue down.
3. **Memory coupling.** A snapshot would serialise every symbol at once.

Symbols are independent by definition of the instrument, so they are the natural
shard key. The one thing that is **not** independent is a cross-listed symbol on
two venues; that is a routing problem for the client, not a book for the venue.

### 7.8 The structures around the book

§7.1 is the book. A running engine also holds seven structures that exist so
that the book can be changed without allocating, without blocking and without a
syscall.

| Structure | Shape | Size here | Holds | Why not the obvious alternative |
| --- | --- | --- | --- | --- |
| Arena of slots | contiguous `Slot[N]`, the index is the address | 40,000 × 64 B = 2.5 MB at the touch; 256 MB reserved per shard (§3.3) | Live and dead orders | One `new Order` per order is an allocator call, a cache miss and a free-list walk inside the match |
| Free list | LIFO stack of `u32` indices | 8,000 × 4 B = 32 KB | The slots of cancelled and filled orders | A bitmap scan is O(N) per order; LIFO reuses the line already in L1 |
| Order index | open addressing, linear probe, tombstones, load < 0.5 | 65,536 × 8 B = 512 KB | `order id → slot` | A node-based map allocates per insert and chases a pointer per cancel (§7.5) |
| Trade ring | SPSC ring of trade records | 4,096 × 64 B = 256 KB | The fills a command produced | A growing vector copies while the engine matches, and the copy is a tail |
| Event ring | SPSC ring of encoded events | 8,192 × 128 B = 1 MB | Acks, fills, cancels and deltas for the publisher | Writing a socket from the engine thread is a syscall in a 12 µs budget |
| Snapshot buffer | double buffer, copy-on-write pages | 24–256 MB per shard | The image the snapshot thread serialises | A stop-the-world copy is a 10–100 ms tail (§15.2) |
| Conflator | per subscriber, a 20-slot last-value array of `(symbol, seq, delta)` | 2M × 20 × 16 B = 640 MB across 26 distributors, ~25 MB each | The latest delta per watched symbol | Sending every delta to every subscriber is 24M messages/s and 42 Gbps (§3.1) |

The sizes are the point: every structure is fixed at start-up, sized from §3, and
addressed on the hot path by index. An engine whose structures grow is an engine
with a tail, and the tail arrives at 09:30 on the day the book is deepest.

### 7.9 The same structures, by the names in the lab

The lab implements §7 in TypeScript, so it names the structures differently and
pays for it in constants, not in rules. This is the mapping:

| Concept | In the lab (`lab/src/engine/orderBook.ts`) | In a production engine | Shown in the lab's |
| --- | --- | --- | --- |
| Order slot | `Slot`, held in `slots: Slot[]` | `struct Order`, 64 B, held in an arena | Internals — the 64-byte slot |
| Free list | `free: number[]` | `u32` LIFO stack in the arena | — |
| Order index | `index: Map<number, number>` | open addressing, power-of-two capacity | Matching — cancel |
| Level | `Level { head, tail, qty, count }` in `bidLevels` / `askLevels` | the same six fields, `u32` indices | Matching — the queue at a price |
| Price ladder | `bidPrices` / `askPrices`, a sorted array of occupied prices | a tick array plus a 64-bit occupancy bitmap | Matching — a sweep across levels |
| Price removal | `prices.indexOf(price)`, then a splice | a bit clear and a `ctz` for the next occupied tick | — |
| Stops | `stops: StopOrder[]`, `stopIndex: Map` | a per-side structure ordered by trigger price | Matching — the stop preset |
| Trades | `trades: Trade[]` | 64 B records in a ring | Matching — the tape |
| Sequence | `seq` and `tradeSeq` counters | `u64` counters per shard | Concurrency — replay |
| Digest | `digest()`, FNV-1a over the levels in a fixed order | a wider fold (xxHash) over the same fields | Concurrency — verify a replay |

The `indexOf` row is the one to notice: the lab's ladder is a linear search
because a demo book has tens of occupied prices. A production engine cannot afford
that on a deep name at the touch and uses the bitmap, which is the same ladder
with the search moved into one instruction.

---

## 8. Matching algorithms

### 8.1 The core loop

Every aggressive order runs the same loop. The lab implements it in
`orderBook.ts` as `match`, `sweepFifo`, `executeFill` and `allocateProRata`.

```text
match(taker, limit, isMarket):
  while taker.remaining > 0:
    best = opposite best price
    if best is empty: break
    if not isMarket and not crosses(taker.side, limit, best): break
    level = level at best
    if pro-rata and level.count > 1: allocateProRata(taker, level)
    else: sweepFifo(taker, level)
  return
```

| Step | Cost | Why it is bounded |
| --- | --- | --- |
| Read the opposite best price | O(1) | Index 0 of the ladder |
| Test the cross | O(1) | Two comparisons |
| Take one maker from the front | O(1) | Intrusive list |
| Emit a trade | O(1) | A slot in the trade ring |
| Resolve a maker | O(1) | Unlink + free list |
| Move to the next level | O(1) | Ladder head pop |

The loop's length is `O(number of fills + number of levels consumed)`. A market
order that sweeps ten levels and 500 orders does 510 units of work; a limit order
that does not cross does one comparison.

### 8.2 Limit order that does not cross

```text
submit(order):
  if risk rejects: return reject
  ack(order) with sequence N
  match(order)
  if remaining > 0 and TIF is GTC:
    rest(order)            # append to its level
    emit rest(order, price, remaining)
  else if remaining > 0:
    emit cancel(order, remaining, "IOC remainder")
```

Resting appends to the **back** of the level. That is the entire fairness rule:
the queue position is granted at the time the order becomes visible, and nothing
about the client, the size or the price can overtake it.

### 8.3 Market order with a slippage cap

A market order is converted at the gateway into an aggressive limit at the cap:

```text
cap = side == buy ? bestAsk + slippage : bestBid - slippage
order.type = market
order.effectiveLimit = cap
order.tif = IOC
```

The engine sees an aggressive limit. If the book runs out before the size is
filled, the remainder is cancelled — never rested at the cap, which would leave a
resting order the client did not ask for. The slippage cap is the venue's
protection against a market order filling at a price that makes the trade
impossible to settle.

### 8.4 IOC

IOC is a flag, not an algorithm: match, then cancel the remainder. It costs one
extra `cancel` event and no state.

### 8.5 FOK: the two-pass rule

FOK is the only order type that must **not** change the book unless it can fill
completely. The engine does two passes:

```text
fillable(side, limit):
  total = 0
  for price in opposite ladder:
    if not crosses(side, limit, price): break
    total += level.qty
    if total >= requested: return total
  return total

submitFOK(order):
  if fillable(order.side, order.limit) < order.qty:
    return reject("FOK unfillable")       # the book is untouched
  match(order)                            # cannot partially fail now
  if order.remaining > 0: reject("book changed")   # defensive, should not happen
```

The first pass reads only; the second pass mutates. Between them, nothing can
change: the engine is the only writer and it is running this code. If the design
had a second thread, FOK would need a reservation or a lock, which is one more
reason the single writer is a correctness decision.

### 8.6 Stop and stop-limit

```text
arm(stop):
  stops.push(stop)            # not in the book, not in market data

on trade (price):
  for stop in stops:
    if stop.side == buy and price >= stop.stopPrice: trigger(stop)
    if stop.side == sell and price <= stop.stopPrice: trigger(stop)

trigger(stop):
  emit trigger(stop.id, stop.stopPrice, lastPrice)
  convert to market or limit at stop.limitPrice
  submit it like any new order
```

Three details that matter:

- **The trigger is the last trade price**, not the best bid or ask. That is the
  rule most venues publish, and it is the one clients test.
- **A triggered stop can fill immediately and move the last price**, which can
  trigger another stop. The lab settles the pending list in a loop, with a guard.
  A cascade is real, and a venue that does not model it will be surprised by one.
- **Stop orders are not in the depth.** They are invisible to market data, which
  is what makes them attractive and also why a big cluster of stops is a hidden
  liquidity risk.

### 8.7 Iceberg

```text
rest(iceberg):
  display = min(displayQty, qty)
  hidden  = qty - display

fill(maker, qty):
  visible = min(qty, maker.display)
  maker.remaining -= visible
  maker.display   -= visible
  if maker.display == 0 and maker.hidden > 0:
    maker.display = min(peak, maker.hidden)
    maker.hidden -= maker.display
    move maker to the back of the level      # it loses its priority
    emit iceberg(maker.id, display, hidden)
```

The refresh goes to the **back** of the queue, not the front. Hiding size buys
you no priority: a client that shows 200 of 10,000 is telling the market it is
willing to trade, but it is not telling the market it is first. The lab's
`engine.test.ts` asserts the slice sizes and that the hidden size plus the
displayed size always equals the remaining size.

### 8.8 Self-trade prevention

```text
if stp == cancel-resting and maker.client == taker.client:
  cancel(maker)
  emit cancel(maker.id, remaining, "self-trade prevention")
  continue with the next maker
```

The lab implements `cancel-resting`. Other venues use `cancel-newest` (reject the
incoming order), `cancel-oldest` (cancel the resting order) or `decrement`
(reduce both). Whichever it is, the rule must be stated in the contract and
applied identically on every replica, or two engines will disagree about whether
a trade happened.

### 8.9 Post-only and pegged orders

Neither is in the lab, and both are one page of code in production:

- **Post-only**: if the order would cross, reject it instead of matching. It is
  the order type market makers use to guarantee they add liquidity. The check is
  the same `crosses()` test, with a reject instead of a match.
- **Pegged**: the price is derived from a reference (the mid, the primary, the
  best bid) and the order is repriced when the reference moves. Repricing is a
  cancel/replace at the back of the new level, so a pegged order that moves has
  lost its priority — which is why market makers keep a small offset rather than
  tracking the mid exactly.

### 8.10 What the engine does not do

- **No price discovery.** The engine matches what it is given; the price is the
  book's, not the engine's opinion.
- **No routing.** A smart router sits on the client side and chooses the venue.
- **No credit check beyond the pre-trade limit.** Clearing and margin are the
  clearing house's job.
- **No clock.** The engine reads one monotonic time per batch for timestamps; it
  never makes a decision based on wall-clock time. That is what makes a replay
  produce the same trades.


### 8.11 The algorithms, and what each one costs

§8.1–§8.9 are the rules. This is their cost, one line each, with the function
that implements it in the lab. Nothing here is asymptotically surprising; the
point is that the only loop whose length a client controls is the match itself.

| Algorithm | Structure it runs on | Per command | Worst case | In the lab |
| --- | --- | --- | --- | --- |
| Cross test | two scalars | O(1), two comparisons | O(1) | inline in `match` |
| Best price | ladder head | O(1) | O(1) | `bestBid`, `bestAsk` |
| Rest an order | append to the level tail | O(1) | O(1) | `insertPrice`, `restSlot` |
| Cancel | index lookup, two link writes | O(1) expected | O(probe) ≈ 2 | `detach`, `release` |
| Amend down in size | one field write | O(1) | O(1) | `amend` |
| Amend price or up in size | detach and rest | O(1) | O(1) | `amend` |
| FIFO sweep | one maker per step | O(fills) | O(orders at the levels crossed) | `sweepFifo` |
| Pro-rata allocation | every maker at one level | O(makers at the level) | O(orders at the touch) | `allocateProRata` |
| FOK pre-check | read-only ladder walk | O(levels crossed) | O(levels crossed) | `fillable` |
| Stop trigger | the armed stop list | O(stops armed) | O(triggered cascade) | `settleStops`, `queueCrossedStops` |
| Iceberg refresh | unlink and append | O(1) | O(1) | `refreshIceberg` |
| Auction uncross | every auction order against every candidate price | O(orders × prices) | O(orders × prices) | `computeUncross` |
| Trade record | ring push | O(1) per fill | O(1) | `recordTrade` |
| Digest | fold over the levels | O(orders) | O(orders) | `digest` |
| Replay | apply the journal | O(commands) | O(commands) | `TradingNode.replay` |

Three of these are algorithm choices and not implementation trivia:

- **Pro-rata is integer arithmetic with a largest-remainder second pass** (§9.2):
  `floor(take × size / total)` for each maker, then the residual in time order.
  Floating point would let two replicas disagree on one share, which is a trade
  that exists on one engine and not on the other.
- **The uncross is quadratic as written in §10.2 and logarithmic in production.**
  The lab scans every order against every candidate price, which is right for
  dozens of auction orders. At the close of a 500,000-order name that scan is
  over 10¹¹ comparisons; production sorts each side once, walks one two-pointer
  pass with running prefix sums, and reads the maximum of the volume curve off the
  table — O(n log n) for the same answer. The algorithm is the difference between
  a close and an outage.
- **The FOK pre-check reads and the fill writes** (§8.5). It is two passes because
  a one-pass version needs a reservation the engine does not have; the pre-check
  is what makes "all or nothing" true without a rollback log.

One rule the algorithms all obey, which is a property and not an algorithm:
**every price is an integer tick, every quantity an integer lot, and no decision in
the engine is made in floating point.** That is what makes the digest, and with it
the replay, exact.

---

## 9. Allocation: FIFO and pro-rata

When a taker reaches a price level with several resting orders, the engine has to
decide how the incoming quantity is shared. It is a venue rule, not an engine
detail, and it changes who gets filled.

### 9.1 FIFO

The taker fills the front of the queue until it runs out of size.

```text
remaining = taker.remaining
for maker in level.queue:
  fill = min(remaining, maker.remaining)
  trade(maker, fill)
  remaining -= fill
  if remaining == 0: break
```

| Resting order | Size | Taker 500 | Taker 400 |
| --- | --- | --- | --- |
| A | 600 | **500** | **400** |
| B | 300 | 0 | 0 |
| C | 100 | 0 | 0 |

FIFO is the rule of every venue that wants to reward being early. It has one
failure mode: a market maker that quotes 1 share at the touch gets filled first,
so size has to be shown to be rewarded, and showing size is exactly what an
iceberg is trying not to do.

### 9.2 Pro-rata

The taker fills each resting order in proportion to its size, then the rounding
residual goes in time priority.

```text
total     = level.qty
take      = min(taker.remaining, total)
share[i]  = floor(take × order[i].remaining / total)
residual  = take - sum(share)
for order in time order:
  add = min(residual, order.remaining - share[order])
  share[order] += add
  residual -= add
execute shares in time order
```

| Resting order | Size | Share of level | Taker 500 | Taker 400 |
| --- | --- | --- | --- | --- |
| A | 600 | 60% | 300 | 240 |
| B | 300 | 30% | 150 | 120 |
| C | 100 | 10% | 50 | 40 |
| **Total** | 1,000 | 100% | **500** | **400** |

The residual rule matters: with a taker of 101 against shares of 60/30/10, the
floors are 60.6 → 60, 30.3 → 30, 10.1 → 10, which sums to 100; the one share
left goes to A because it is first in time. That single share is the difference
between a fair rule and a rule clients complain about.

### 9.3 Which venues use which

| Rule | Used by | Why |
| --- | --- | --- |
| Price-time (FIFO) | Most equity venues | Simple, auditable, rewards being early |
| Pro-rata | Many futures and options venues | Rewards size, which is what a market maker provides |
| Pro-rata with a priority split | Some venues: a small FIFO allocation then pro-rata | Rewards both being early and being big |
| Top-order priority | Venues with a lead market maker programme | Contractual obligations in exchange for priority |

The engine in the lab implements FIFO and pro-rata and switches with one flag,
because the matching loop is the same: only the allocation inside a level differs.

### 9.4 Icebergs under pro-rata

The lab treats an iceberg as one size in pro-rata mode: the hidden size is
allocated like the visible size and the slice does not refresh in the middle of
an allocation. That is a defensible simplification and it matches what pro-rata
venues do in practice — a hidden slice that refreshed mid-allocation would need a
rule for the residual and a second pass, and the venues that allow it publish a
much more complex allocation algorithm than this design needs.

---

## 10. Auctions

### 10.1 Why an auction

Continuous trading cannot open or close a market. At the open, there is no last
price and no book; at the close, a single print is used by derivatives, index
trackers and every fund that marks to market. Both are auctions:

- **Opening auction**: collect orders, uncross at one price, then continuous.
- **Closing auction**: continuous trading stops, collect orders, uncross at one
  price, and that price is the official close.
- **Volatility auction**: a price has moved too far too fast; pause continuous
  matching, run an auction, reopen.

### 10.2 The uncross algorithm

The clearing price is the price with the **maximum executable volume**. Ties are
broken by **minimum imbalance**, then by **distance from the reference price**.

```text
candidates = every limit price in the auction book
for price in candidates:
  demand   = sum of buy qty where buy.price >= price (or market)
  supply   = sum of sell qty where sell.price <= price (or market)
  volume   = min(demand, supply)
  imbalance = |demand - supply|
  keep the price with the highest volume,
    then the lowest imbalance,
    then the smallest |price - reference|
```

The lab implements exactly this in `lab/src/engine/auction.ts`, and its
`AuctionDemo` draws the two cumulative curves and the point where they meet.

### 10.3 Worked example

Auction book:

| Side | Order | Price | Quantity |
| --- | --- | --- | --- |
| Buy | A | 101 | 800 |
| Buy | B | 100 | 700 |
| Buy | C | 99 | 400 |
| Sell | D | 99 | 600 |
| Sell | E | 100 | 900 |
| Sell | F | 102 | 300 |

Candidate prices and volumes:

| Price | Demand | Supply | Volume | Imbalance |
| --- | --- | --- | --- | --- |
| 99 | 1,900 | 600 | 600 | 1,300 |
| **100** | **1,500** | **1,500** | **1,500** | **0** |
| 101 | 800 | 1,500 | 800 | 700 |
| 102 | 0 | 1,800 | 0 | 1,800 |

Clearing price **100**, volume **1,500**. Execution is in price-time order
inside the eligible sets:

| Trade | Buyer | Seller | Quantity | Price |
| --- | --- | --- | --- | --- |
| 1 | A | D | 600 | 100 |
| 2 | A | E | 200 | 100 |
| 3 | B | E | 700 | 100 |

Residual: buy C at 99 (400 shares) and sell F at 102 (300 shares) do not trade
and become the opening book, in the queues they would have had in continuous
trading. That is the whole point of collecting them in the auction: the book opens
with a queue, not with an empty side.

### 10.4 Properties the auction must have

| Property | Why |
| --- | --- |
| Deterministic | The same orders produce the same price on every replica |
| Volume-maximising | Otherwise the price is arbitrary and someone is treated unfairly |
| Single price | Everybody at the auction trades at the same price |
| Time priority after price | The rule that clients can predict |
| Published indicative price | The market needs to see where the auction is heading |
| Price collar | The clearing price must be inside a band around the reference, or the auction does not uncross |
| Imbalance published | Clients need to know what to send before the uncross |
| Idempotent | A repeated uncross command produces the same result |

The indicative price and imbalance are published during the auction, and they are
the input to the only interesting client decision of the day: whether to send the
order that closes the imbalance.

### 10.5 The closing auction is a capacity event

The closing auction concentrates a day's flow into a minute. The design point:

| Quantity | Value | Note |
| --- | --- | --- |
| Closing auction share of daily volume | 10–25% | Depends on the venue and the index |
| Orders in the last minute | ~5% of 1.5B = 75M | 125k orders/s at the peak second |
| The uncross itself | one pass over the collected orders | Milliseconds for a large book |
| The print | one trade per eligible order | 1.5M trades in the example above |

That is why the auction is its own controller and its own capacity line in §16:
it is a predictable, scheduled spike, and it must not be the spike that takes the
venue down.

---

## 11. Sequencing, journaling and determinism

### 11.1 The record

One journal entry per command, appended before the command is applied:

```text
record:
  u64 seq
  u8  type            # new, cancel, amend, auction-start, auction-uncross, halt
  u64 order id
  u64 client id
  u8  side
  u8  flags           # limit, market, stop, iceberg, GTC, IOC, FOK
  i64 price           # integer ticks, 0 for market
  u64 quantity
  u64 timestamp       # traceable, nanoseconds
  u32 crc32c          # over the bytes above
```

96 bytes, aligned to 64, appended in batches. The CRC is not paranoia: it is
the difference between "the journal says 1,200" and "the journal has a hole in it
at 1,200".

### 11.2 Group commit

Writing every command to disk with an `fsync` costs milliseconds. Writing a batch
costs one `fsync` for the batch:

```text
on command:
  append to the journal buffer
  if buffer is full or 200 µs have passed:
    write(buffer)
    fsync(buffer)
    acknowledge every command in the batch
```

| Parameter | Value | Effect |
| --- | --- | --- |
| Batch size | up to 64 KB | One write, one `fsync` |
| Maximum wait | 200 µs | The worst-case acknowledgement delay |
| Amortised cost | ~4 µs per command at 5,000/s | The number in the latency budget |
| Failure | The batch is lost, the clients retry | The idempotency key makes it safe |

The important detail is that **the command is applied only after the journal
write succeeds, or in a pipeline where a lost batch is replayed from the
gateway's retry**. The lab applies the command to both replicas synchronously and
counts the journal write as a modelled cost; a production engine overlaps the
disk write with the next commands and acknowledges in batches.

### 11.3 Snapshots

The journal is enough to recover, but replaying a whole day takes minutes. A
snapshot every five minutes bounds the recovery:

```text
snapshot = { seq, book image, digest, reference data version }
recovery = load snapshot + replay journal after seq
```

| Quantity | Value |
| --- | --- |
| Snapshot interval | 5 minutes |
| Snapshot size | 24–256 MB per shard |
| Time to take | Off the engine thread, from a copy |
| Time to load | Seconds |
| Time to replay the tail | Seconds at 2M commands/s |
| Recovery from snapshot | ~10 s, not 15 minutes |

### 11.4 Deterministic replay

```text
replay(journal):
  book = new Book()
  for entry in journal:
    book.apply(entry)
  return book.digest()
```

The lab's `TradingNode.replay()` does exactly this and compares the digest with
the live book. The test asserts equality after new, amend and cancel commands.
The properties that follow:

| Property | Consequence |
| --- | --- |
| Same commands → same state | A standby can be promoted without copying the book |
| Same state → same digest | Correctness is one number, not a row-by-row comparison |
| Same digest → same behaviour | A release is gated by replaying yesterday's journal |
| Replay is cheap | An hour of trading replays in ~40 s in memory |

### 11.5 What is not in the journal

- **Market data deltas.** They are derived from commands, not inputs. Keeping
  them would double the record and make replay depend on the publisher.
- **Client heartbeats, quotes and logins.** They do not change the book; they
  belong in the session record, not the trading record.
- **Risk rejections.** A rejected order never received a sequence number, so it is
  not part of the trading history. It *is* part of the audit trail, in the
  gateway's log, which is a different record with a different retention rule.

That boundary is what makes the journal both small and complete: it contains
exactly the commands that could have changed the book, and nothing else.

### 11.6 Retention and the immutable archive

| Store | Content | Retention | Immutability |
| --- | --- | --- | --- |
| Local journal | Last 24 h, fast NVMe | 1 day | Append-only |
| Event Hubs | The ordered stream, replicated | 7 days | Append-only, per-partition |
| ADLS Gen2 | Every command, forever | 7 years | Immutability policy, RA-GZRS |
| SQL trade capture | Trades, positions, clearing | 7 years | Backed up, restorable |

The regulator's question is never "what is your retention policy", it is "show me
the record for this order". The answer is a replay over the archive, and it works
because the archive is the same bytes the engine applied.

---

## 12. Correctness

### 12.1 Invariants

The lab asserts these after every operation in its fuzz test, and every production
engine should assert the same set in a debug build:

| # | Invariant | Why it matters |
| --- | --- | --- |
| I1 | The book is not crossed: best bid < best ask | A crossed book means a match was missed |
| I2 | Level `qty` equals the sum of its orders' `remaining` | A mismatch is a phantom share |
| I3 | Level `count` equals the number of queued orders | A mismatch is a lost or leaked order |
| I4 | Every queued order is active and resting | A released slot in a queue is a use-after-free |
| I5 | The index holds exactly the resting orders | A missing entry makes cancel impossible |
| I6 | The queue's `prev` links are consistent both ways | A broken link loses a suffix of the queue |
| I7 | An order's `level` price matches the level it is in | A stale pointer fills at the wrong price |
| I8 | The level's head is the earliest sequence | A priority inversion |
| I9 | Iceberg `display + hidden == remaining` | A hidden share lost or created |
| I10 | Prices on the bid ladder descend, asks ascend | The best price is at index 0 |
| I11 | No order has `remaining <= 0` while resting | A zero order would be filled again |
| I12 | Every trade's quantity is positive and ≤ both sides | A double fill |

The lab's `invariants()` returns a list of violations rather than throwing, so a
UI can show "all pass" and a test can assert an empty list. That is a small
detail with a large operational payoff: the same check runs in production on a
shadow copy and alerts on a non-empty list.

### 12.2 Linearizability

The engine is a state machine with one writer. A command's effect happens at its
sequence number, and every observer sees the same order:

```text
apply(seq N) → events visible to everyone at N
apply(seq N+1) → events visible to everyone at N+1
```

That is linearizability with the sequence number as the linearization point, and it
is why the design does not need a distributed consensus protocol on the hot path.
The consensus is about **which single writer is primary**, not about the order of
commands — that is decided by the sequencer, and it is a local decision.

### 12.3 Tests that catch the expensive bugs

| Test | What it catches | Cost to run |
| --- | --- | --- |
| Unit tests per order type | The matching algorithm's rules | Milliseconds |
| Property test: invariants after every op | Structural corruption | Seconds |
| Model-based test: a reference book in another language | Divergence from a simple, obviously-correct implementation | Minutes |
| Fuzz with random commands and cancels | Use-after-free, dangling links, level leaks | Seconds |
| Golden master: a fixed command stream and a fixed digest | Behaviour change in a refactor | Seconds |
| Replay of yesterday's journal | A release that changes matching | Minutes |
| Shadow run against the live venue | Divergence under real flow | Continuous |
| Reconciliation against trade capture | A trade the engine emitted and the record does not have | Continuous |
| Auction test with published examples | A rounding rule that is off by one share | Seconds |

The golden master and the replay are the two tests that make a release a release
rather than an experiment. A change that passes unit tests and changes the digest
of yesterday is a change that needs a new rule, not a new test.

### 12.4 Exactly-once and idempotency

A client that retries an order must not create a second one:

```text
client order id = (firm, session, sequence, local id)
gateway: if seen before: return the stored acknowledgement
         else: dedup table[id] = in-flight
```

| Failure | What happens | Why it is safe |
| --- | --- | --- |
| Gateway crashes before sequencing | Client retries; not seen in the journal | No order, no duplicate |
| Gateway crashes after sequencing, before the ack | Client retries; the gateway returns the stored ack | One order, one ack |
| Engine crashes after applying, before the ack | The command is in the journal; replay applies it once | One order |
| Client retries with a new local id | It is a new order; the client chose that | Two orders, by definition |

The rule that makes this work is simple and non-negotiable: **the dedup key is
the client's, the sequence is the venue's, and the client never reuses a dedup
key**. A venue that generates the key cannot deduplicate a retry.

### 12.5 Two sources of truth, on purpose

| Record | Owner | Question it answers | Divergence means |
| --- | --- | --- | --- |
| Journal | The engine | What did the engine see? | The recovery path is broken |
| Trade capture | The venue | What trades exist? | The settlement record is broken |
| Position keeper | The firm | What do I hold? | A reconciliation break or a missed trade |
| Clearing | The clearing house | What is owed? | A settlement obligation is wrong |

The journal and trade capture are not redundant: the journal is the *input* and
trade capture is the *output*, and a check that the output equals the replay of
the input is the strongest correctness signal the venue has. The design runs that
check continuously, not in a nightly batch, because a divergence found at T+1 is a
regulatory incident and a divergence found in a minute is a bug.

### 12.6 Controls that exist for the bad day

| Control | Scope | What it does | Who can use it |
| --- | --- | --- | --- |
| Price band | Venue | Rejects an order far from the last trade | Automatic |
| Maximum order size | Venue or firm | Rejects an order above a size | Automatic and firm |
| Notional limit | Firm | Rejects an order above a value | Firm and venue |
| Throttle | Session | Limits commands per second | Automatic |
| Kill switch | Symbol | Rejects new orders, accepts cancels | Venue operations |
| Firm kill switch | Firm | Rejects every order from a firm | Firm and venue |
| Halt | Symbol | Stops continuous trading, runs an auction to reopen | Venue operations |
| Break-glass access | Operators | Two-person authorisation to change a control | Dual control |

Every one of these is also a reason the design needs an out-of-band path: a kill
switch that can only be reached through the same broken gateway is not a control.
The operations console is a separate identity, a separate path and a separate
audit trail (§19).

---

## 13. Replication and failover

### 13.1 Hot-hot inside a region

```mermaid
flowchart LR
    GW[Gateways] --> SQ[Sequencer]
    SQ -->|seq N| A[Primary engine]
    SQ -->|seq N, same order| B[Standby engine]
    A -->|trades, deltas| OUT[Publish]
    B -.->|nothing| OUT
    A -->|digest| CMP{digest equal?}
    B -->|digest| CMP
    CMP -->|no| ALARM[Page and stop the release]
```

The standby is not a replica of the *state*, it is a replica of the *process*: it
applies the same commands with the same code and produces its own state. That is
cheaper than copying memory and it is the only way to get RPO zero without a
consensus round trip per command.

| Property | Value |
| --- | --- |
| Replication | Command shipping, in-process or over a local link |
| Standby output | Suppressed: no trades, no market data |
| Digest comparison | Every few seconds, or every N commands |
| Promotion | Stop applying, become primary, start publishing |
| RPO | 0 for a standby at the same sequence |
| RTO | The time to notice and flip: 60 ms design point |
| Split brain | Prevented by a single-homed symbol and a fencing token (§13.4) |

### 13.2 The failover sequence

1. **Detect.** A missed heartbeat for 3 intervals (~30 ms) or a closed socket.
2. **Fence.** The old primary is fenced: its host is told to stop, its network
   is cut, or its storage lease is revoked. A promoted standby that can still
   receive commands from the old primary is two markets.
3. **Promote.** The standby becomes primary; the sequencer continues from the
   next sequence number.
4. **Reconnect.** Gateways reconnect and clients resume from their last sequence.
5. **Repair.** A new standby is built from the journal and catches up live.
6. **Verify.** Digest equality between the new primary and the new standby, and a
   reconciliation of the boundary in trade capture.

The lab's Concurrency page performs steps 3–6 on the model: kill the primary,
show the RPO when a command was dropped, repair from the journal, verify the
digest, and rebuild.

### 13.3 Gap fill and session recovery

A client's session has its own sequence, and the venue's has another:

```text
client:  lastSent = 41, seqNum = 42
venue:   lastReceived = 41, expected = 42
if seqNum > expected: reject "sequence gap", client resends
if seqNum < expected: reject "already applied", return stored ack
if seqNum == expected: apply
```

When the venue has to tell a client what it missed — after a failover, or after a
client's own reconnect — it sends a **gap fill**: the acknowledgements and fills
for the range, from the journal. The alternative, "resend everything", is a
self-inflicted flood at exactly the moment the venue is weakest.

### 13.4 Split brain and fencing

The failure that must never happen is two primaries for one symbol. Three
mechanisms together:

| Mechanism | What it guarantees |
| --- | --- |
| Single-homed symbol | A symbol is live in exactly one shard, in one region, at a time |
| Fencing token | A new primary gets a higher token; the old one is refused by the sequencer and by storage |
| Quorum for promotion | A promotion needs a majority of the replication group's votes, so two minorities cannot both promote |
| Client-side home | A client's session is pinned to a region; it does not silently write to both |

The design is deliberately **single-writer per symbol**, not multi-writer with
conflict resolution. Two writers on one book is not a consistency problem to be
solved; it is a different product.

### 13.5 RPO and RTO, stated honestly

| Failure | RTO | RPO | What is lost |
| --- | --- | --- | --- |
| Engine process | 60 ms | 0 | Nothing |
| Engine host | 300 ms | 0 | Nothing |
| Availability zone | < 1 s | 0 | Nothing: the standby is in another zone |
| Sequencer host | < 1 s | 0 | Nothing: the journal is replicated |
| Journal link lag | n/a | grows with the lag | Nothing if it recovers; a region failover during the lag loses it |
| Region | 5–15 min | ≤ 5 s | The commands not yet shipped and not yet acknowledged |
| Bad release | 2–5 min | 0 | Nothing: rollback is a replay |

The row that matters is the region: **a region failover loses commands that were
acknowledged but not shipped**. The design reduces that window with synchronous
shipping inside the region, asynchronous shipping between regions, and a gateway
that refuses to acknowledge a command the journal has not accepted. It does not
pretend the window is zero.

### 13.6 Stall detection

| Signal | Threshold | Action |
| --- | --- | --- |
| Heartbeat missed | 3 intervals | Investigate; promote after 5 |
| Clock offset | > 100 µs | Alert; > 1 ms stop accepting orders |
| Journal write latency p99 | > 1 ms | Alert; > 5 ms shed at the gateway |
| Digest mismatch | 1 command | Stop the release, page, replay the difference |
| Sequence gap on the standby | 1 | Request a gap fill from the journal |
| Ring depth | > 50% for 1 s | Shed new commands at the gateway |
| Trade capture lag | > 30 s | Alert; the trading path is not affected |
| Region ship lag | > 5 s | Alert; the RPO has grown past its target |

---

## 14. Market data distribution

### 14.1 The shape

```mermaid
flowchart LR
    E[Engine] -->|delta with seq| MD1[Distributor 1]
    E --> MD2[Distributor 2]
    MD1 -->|conflated| P1[Web PubSub]
    MD2 -->|raw| C1[Colo circuit]
    P1 --> S1[Retail session]
    P1 --> S2[Professional session]
    C1 --> S3[Colo client]
    S1 -.->|gap detected| MD1
```

| Subscriber | Depth | Latency | Conflation | Transport |
| --- | --- | --- | --- | --- |
| Retail app | Top of book, 1–5 levels | Tens of ms | 4–10 Hz | WebSocket / Web PubSub |
| Professional web | 10 levels | Tens of ms | 10–50 Hz | WebSocket |
| FIX session | 5–10 levels | ms | 50–100 Hz | TCP |
| Colo client | Full depth | µs | None | UDP multicast or a private circuit |

### 14.2 Snapshot plus delta

A subscriber never receives a full book per trade:

```text
snapshot(symbol, seq, bids[], asks[])
delta(symbol, seq, side, price, newQty, newCount, oldQty, oldCount)
```

A delta carries the quantity *and* the count of the level, so a subscriber can
apply it without knowing the level's history. A gap in `seq` is a hole the
subscriber must repair: request a retransmit of the range, or take a fresh
snapshot. The one thing it must never do is apply the next delta and pretend the
hole is not there.

### 14.3 Conflation

Conflation is the design's answer to 24M messages/s:

```text
per (subscriber, symbol): keep the latest delta
on flush tick (e.g. 100 ms): send the latest, drop the intermediate ones
```

| Subscriber | Flush interval | Messages/s per session | Freshness |
| --- | --- | --- | --- |
| Retail watchlist | 250 ms | ~12 | A quarter of a second |
| Professional | 100 ms | ~30 | A tenth of a second |
| FIX | 20 ms | ~150 | 20 milliseconds |
| Colo | none | every delta | Microseconds |

The arithmetic: 2M sessions × 12 messages/s = 24M messages/s at 220 B = 42 Gbps.
Without conflation it would be 2M × 1,000 updates/s, which is not a bandwidth
problem but a compute problem: 2 billion messages/s cannot be serialised by any
practical fleet.

### 14.4 Delivery guarantees

| Guarantee | How |
| --- | --- |
| Ordered per symbol | A sequence number per channel; one publisher per symbol at a time |
| Gap-detecting | A subscriber that sees N+2 after N knows it missed N+1 |
| Recoverable | Snapshot request, or a retransmit from the channel's buffer |
| At-least-once | A subscriber may see a delta twice; the `seq` makes it idempotent |
| Not exactly-once | The design does not promise it: a duplicate delta with an old seq is dropped |
| Entitlement-scoped | The distributor filters by symbol and by depth before it serialises |

### 14.5 The A/B feed and arbitration

In colocation, the same data is published twice on two independent paths (A and
B) with the same sequence. The client subscribes to both and keeps the first
copy of each sequence:

```text
on packet(seq):
  if seq <= lastApplied: drop
  if seq == lastApplied + 1: apply
  if seq > lastApplied + 1: gap; wait briefly for the other path
```

That is how a colo client survives one line card, one switch and one publisher.
It costs twice the bandwidth on the private circuit and nothing at the edge, which
is why it is a colo feature and not a public one.

### 14.6 Reconnect storms

The failure mode that is easy to miss: a distributor restarts and 100,000 clients
reconnect at once, each asking for a snapshot of its whole watchlist. The
mitigation is not a bigger distributor:

| Mitigation | Effect |
| --- | --- |
| Jittered backoff on reconnect | Spreads 100k reconnects over 30 s |
| Snapshot cache per symbol | One snapshot serves every subscriber of the symbol |
| Conflated snapshot at 1 Hz | A reconnecting client is at most 1 s stale |
| Depth cap per tier | A retail snapshot is 5 levels, not the full book |
| Admission control | A reconnecting session is queued, not rejected |

The reconnect storm is also the reason the session tier and the data tier are
separate from the trading core: a hundred thousand reconnects must not cost the
engine a single cycle.

---

## 15. Latency engineering

### 15.1 Where the microseconds go

| Stage | p50 | p99 | What dominates |
| --- | --- | --- | --- |
| NIC to user space (kernel bypass) | 2 µs | 4 µs | The card's own pipeline |
| Gateway parse and session | 9 µs | 18 µs | Branchy parsing, cache misses |
| Pre-trade risk | 4 µs | 9 µs | Limit lookups, all in L1 cache |
| Sequencer assign | 0.6 µs | 1.2 µs | A counter and a ring push |
| Journal append (amortised) | 2 µs | 6 µs | The group commit's wait |
| Engine match | 6 µs | 12 µs | One walk, a few fills |
| Publish | 1.5 µs | 2.5 µs | A ring push per subscriber batch |
| **Internal total** | **~25 µs** | **~53 µs** | Plus the ack's return path |
| **Gateway to ack** | **~47 µs** | **~90 µs** | The design budget |
| Client tick to trade | ~80 µs | **~250 µs** | The client's own stack |

The numbers are a design budget, not a benchmark. The lab measures what a browser
can measure and labels it; the table above is what a colocated engine with kernel
bypass is designed to.

### 15.2 The tail is made of specific things

| Source | Effect | Mitigation |
| --- | --- | --- |
| Stop-the-world GC | 1–50 ms | No allocation on the hot path; preallocated slots |
| JIT deoptimisation | 1–20 ms | Warm-up before the open; no megamorphic call sites |
| Page faults | 10–100 µs | Pre-fault every page at start-up; `mlock` |
| Context switch | 1–10 µs | Pinned core; busy-polling; no signals |
| Kernel network stack | 10–50 µs | Kernel bypass or DPDK; batch interrupts |
| Scheduler tick | 1–4 ms | `nohz_full`, isolated CPUs, no timers on the core |
| NUMA miss | 60–150 ns per access | Allocate on the local node; no cross-socket pointers |
| False sharing | 100 ns per invalidation | 64-byte-aligned slots and counters |
| Temperature/frequency | A few percent | Sustained clocks, no turbo assumptions |
| Group commit | 0–200 µs | Bounded wait, and the tail is the wait |
| Snapshot | 10–100 ms | Off-thread, copy-on-write, never a stop |

A mean of 25 µs with a p99 of 12 ms is a system that loses money: the mean is
the sum of the good case, the tail is the sum of the failures, and it is the tail
that a client experiences at the wrong moment.

### 15.3 Measurement, and how it lies

| Trap | What it does | Fix |
| --- | --- | --- |
| Averaging | Hides the tail | Percentiles, always |
| Coordinated omission | A slow system measures few requests, so its latency looks good | Measure from intended send time, not actual |
| Sampling at 1% | Misses the rare 100 ms pause | Tail sampling, or measure every request |
| Benchmarking with a warm cache | Measures the best case | Measure the cold case too |
| Ignoring the client | Reports 12 µs for a 250 µs round trip | Measure end to end, at the client |
| Measuring the mean of a batch | Hides the single slow command | Per-command histogram, HdrHistogram |
| Unpinned benchmark | Measures the scheduler | Pin, isolate, and run with the production image |

The lab's Matching page records a histogram of the commands it processes in the
browser and reports p50 and p99, with a note that a browser is not an engine. The
honesty is the point: a latency number without its measurement conditions is a
marketing number.

### 15.4 What the design does not do

- **It does not claim 1 µs.** The exchange with the lowest published matching
  latency is in the low microseconds, on FPGA-assisted systems, for the simplest
  order types. This design is a general CPU engine with a 12 µs p99.
- **It does not hide the network.** A retail client's round trip is tens of
  milliseconds; no engine design changes that.
- **It does not use the cloud for the match in the lowest-latency case.** §17 and
  §23 say so, and the Azure design says which parts are in the cloud and which
  are not.

### 15.5 The mechanisms behind the numbers

Every microsecond in §15.1 is one of these mechanisms, present or absent. A
design that cannot name the mechanism cannot defend the number.

| Mechanism | Removes | How it is built | What it buys |
| --- | --- | --- | --- |
| Core isolation | The scheduler and the tick | `isolcpus`, `nohz_full`, `rcu_nocbs`, one thread per isolated core | No 1–4 ms tick, no involuntary preemption |
| Busy polling | The wake-up path | The engine spins on the ring's tail; the gateway spins on the NIC queue | 5–20 µs of wakeup latency |
| Kernel bypass | The kernel network stack | DPDK, AF_XDP or a userspace TCP stack, with the NIC's queue mapped into the process | 10–50 µs of buffers and context switches |
| `io_uring` with `O_DIRECT` | The journal's syscall cost | Submission and completion queues in shared memory, batched write plus `fdatasync` | 1–2 µs per write instead of 5–10 |
| Hugepages | TLB misses | 2 MB pages from `MAP_HUGETLB`, transparent hugepages off | One TLB entry per 2 MB instead of per 4 KB |
| `mlock` | Page faults | `mlockall` with `MCL_CURRENT` and `MCL_FUTURE`, every page pre-touched at start-up | Removes the 10–100 µs fault |
| NUMA pinning | Cross-socket access | `numactl --cpunodebind --membind`, one socket per engine, the NIC on the same socket | 60–150 ns per access |
| Cache-line alignment | False sharing | `alignas(64)` on slots, counters and ring heads, with explicit pad bytes | Removes the 100 ns invalidation |
| Monomorphic code | Mispredictions and i-cache misses | No virtual dispatch in the loop, no `std::function`, one instantiation per order type | 15–20 cycles per avoided misprediction |
| Prefetch | The first-touch miss | `__builtin_prefetch` on the next maker while the current fill is written | Hides ~100 ns behind the fill |
| TSC timing | `clock_gettime`'s cost | `rdtscp` plus a calibrated TSC-to-nanosecond factor, one timestamp per batch | A timestamp per command for a few cycles |
| SIMD and CRC32C | The digest and the journal CRC | The `crc32` instruction, AVX2 for the digest fold | One cycle per 8 bytes instead of per byte |
| A release/acquire ring | Locks | One SPSC ring per producer, head and tail in different cache lines, `release` on publish | No lock and no `futex` on the command path |
| `TCP_NODELAY`, jumbo frames | Nagle and per-packet overhead | One write per message, a 9,000-byte MTU on the private network | 40 µs of Nagle, 3× fewer packets |

And the costs that cannot be removed, which is why the budget is what it is:

| Fixed cost | Value | Why it stays |
| --- | --- | --- |
| Cache miss to DRAM | 60–100 ns | The book is larger than L2 |
| Wire time, 100 m of DAC cable | ~500 ns one way | The speed of light in copper |
| Wire time, 1 km of fibre | ~5 µs one way | The member's cross-connect |
| One internet round trip | 10–60 ms | The client's stack and the path |
| The group commit's wait | 0–200 µs | One `fsync` must serve a batch (§11.2) |

---

## 16. Scaling to 500 million users

### 16.1 The three scaling problems, separated

| Problem | Scale | Scaling method | Limit |
| --- | --- | --- | --- |
| Order entry | 222k commands/s | Stateless gateways, then shard by symbol | One thread per symbol |
| Market data | 42 Gbps, 24M msgs/s | Distributors, conflation, PubSub | Egress and sockets |
| The record | 1.8 TB/day | Append-only, partitioned, archived | Storage cost |

The engine is not the scaling problem. That is the sentence to remember when
someone asks for "a matching engine for 500 million users": the engine is 3.5% of
one thread per shard, and the fan-out is a hundred times its rate.

### 16.2 Sharding by symbol

| Decision | Value | Why |
| --- | --- | --- |
| Shard key | Symbol | An order touches exactly one book |
| Shards | 32 | 250 symbols each, plus isolation and zone loss |
| Symbol to shard | Static assignment in reference data | A symbol must not move while it has a book |
| Rebalancing | Only with the symbol halted, and only by moving the book | A live migration is a split-brain risk |
| Hot symbol | Its own shard | A single name at 20k/s must not share |
| Cross-symbol orders | Not supported on the hot path | They would need a transaction across books |
| Cross-listed symbol | One book per venue, routing on the client | Two venues, two books, by definition |

### 16.3 The hot symbol problem

The skew is the hard part:

| Quantity | Value |
| --- | --- |
| Symbols | 8,000 |
| Top 1% of symbols | 80 |
| Share of flow in the top 1% | 25% |
| Average rate per hot name | ~434 orders/s |
| Rate on the hottest name at the open | ~5,000 orders/s |
| Design rate for one name | 20,000 commands/s |
| One thread's capacity | 200,000 commands/s, so 10× headroom |

The answer to a name that exceeds one thread is not "split the book across
threads": it is to reduce the work per command (fewer order types, a coarser
allocation rule) or to accept that the name is its own venue. The design keeps
20k/s of headroom per name precisely to avoid that conversation.

### 16.4 The gateway tier

| Quantity | Value |
| --- | --- |
| Live sessions at peak | 2,000,000 |
| Sessions per pod | 40,000 |
| Pods | 50 |
| Pods per zone | 17 |
| Zone loss | 33 pods carry 2M sessions at 60k each: over the per-pod limit |
| Fix | 60 pods (20 per zone) so two zones carry peak |

That last line is the capacity plan's real content: the number of pods is set by
the failure case, not by the average.

### 16.5 The data tier

| Quantity | Value |
| --- | --- |
| Messages/s | 24,000,000 |
| Gbps | 42 |
| Distributors at 2.5 Gbps | 17 |
| Distributors for zone loss | 26 |
| Snapshot cache | One per symbol, shared by all subscribers |
| Reconnect storm | 100k sessions in 30 s, jittered |

### 16.6 Load shedding, in order

When the offered rate exceeds capacity, the design sheds in this order — and it
never grows a queue on the hot path:

1. **Reject new orders above the per-session throttle.** The noisiest client is
   limited first, not the venue.
2. **Reject new orders when the ring is above 50% for a second.** The client is
   told to retry; a retry is cheap, a late fill is not.
3. **Conflate market data harder.** Retail gets 1 Hz instead of 4 Hz; the venue
   stays fast for the clients it is still serving.
4. **Stop the non-essential subscribers.** Analytics and surveillance fall behind
   first; they can catch up from the archive.
5. **Halt the symbol if the book cannot be kept consistent.** Last resort, and
   the auction is how it reopens.

### 16.7 The 10× question

| If the rate grows 10× | Value | What breaks first |
| --- | --- | --- |
| Orders/day | 15B | The gateway tier, linearly |
| Commands/s | 2.2M | The engine shard count, to 320 |
| Market data | 420 Gbps | The data tier: 170 distributors |
| Journal | 18.4 TB/day | Storage and shipping, not the engine |
| Hot name at the open | 50,000/s | One thread, at 25% utilisation — still fine |

The design scales to 10× the order rate by adding shards and distributors, both of
which are linear. The one thing that does not scale is a single name above 200k
commands/s, and no venue has one.


---

## 17. Multi-region and geo-redundancy

### 17.1 Two levels of redundancy, two different problems

```mermaid
flowchart TB
    subgraph Global["Global entry"]
        FD[Front Door + WAF]
        DNS[Azure DNS + Traffic Manager]
    end

    subgraph A["Region A (home of symbols 1–4,000)"]
        AZ1[Zone 1: engines + sequencer]
        AZ2[Zone 2: standby + distributors]
        AZ3[Zone 3: SQL + PubSub + ADX]
    end

    subgraph B["Region B (home of symbols 4,001–8,000)"]
        BZ1[Zone 1: engines + sequencer]
        BZ2[Zone 2: standby + distributors]
        BZ3[Zone 3: SQL + PubSub + ADX]
    end

    FD --> A
    FD --> B
    DNS --> A
    DNS --> B
    A -->|journal ship, async| B
    B -->|journal ship, async| A
```

Two levels, two mechanisms:

| Level | Mechanism | RPO | RTO | Cost |
| --- | --- | --- | --- | --- |
| **Availability zone** | Synchronous command shipping inside the region | 0 | < 1 s | The standby host |
| **Region** | Asynchronous journal shipping between regions | ≤ 5 s | 5–15 min | A second footprint |

The zone level is designed to be invisible: every shard has a standby in another
zone, and the promotion is a flag swap. The region level is designed to be
honest: the standby region is warm, not hot, and an order acknowledged in the
last seconds can be lost — which is why the runbook tells clients to re-submit
the range, and why trade capture reconciles the boundary.

### 17.2 How a symbol is homed

| Rule | Why |
| --- | --- |
| A symbol has exactly one home region | Two live books for one symbol is two markets |
| A symbol has one home shard | The single writer |
| The home is recorded in reference data | Every gateway and every client can find it |
| Moving a symbol requires a halt | A live migration is a split-brain risk |
| A region failure promotes the standby **for that region's symbols only** | The other region keeps its own symbols |

This is not active-active for one symbol. It is **active-active across symbols,
active-passive within a symbol**, and that distinction is the whole design:

- A client trading symbol X talks to X's home region. If the region fails, X is
  unavailable for the RTO, and the client is routed to the promoted standby.
- A client trading symbol Y in another region is unaffected by X's region failure,
  except for the capacity it takes to absorb X's traffic.
- The capacity plan therefore has to absorb the **surviving** region's own flow,
  not the failed region's: the promoted region takes its own symbols plus the
  failed region's, which is why each region is sized for more than half the
  total flow.

### 17.3 Routing a client to its home region

```text
1. The client resolves a single anycast name (Front Door).
2. Front Door reads the client's home region from a signed claim, or from the
   symbol in the request for order entry, and routes to that region.
3. A FIX session is established to the home region's gateway; the session is
   pinned there for its life.
4. On a region failure, Front Door and Traffic Manager remove the region and
   route new sessions to the promoted standby. Existing sessions reconnect.
```

| Client type | Routing signal | Failover |
| --- | --- | --- |
| Retail app | Symbol in the request | New request goes to the promoted region |
| Web terminal | Symbol in the request, then WebSocket to the region | Reconnect with a snapshot |
| FIX session | Home region from the session's firm config | Reconnect to the promoted region |
| Colo client | A private circuit to the region | A second circuit to the promoted region |

The client-side rule that makes this work is not the venue's: **a client must
know which sequence numbers it has lost**. That is why the venue publishes, during
a failover, the last sequence per symbol that it is certain about, and why a
client's re-submit is a new order with a new dedup key, not a replay of the old
one.

### 17.4 Data residency and jurisdiction

| Constraint | Design consequence |
| --- | --- |
| The trade record may not leave a jurisdiction | The archive and the trades live in the region pair for that jurisdiction |
| Personal data may not cross a border | Client identity lives in the client's jurisdiction; the engine sees only numeric ids |
| The regulator may require a local copy | A second archive in the jurisdiction, immutable, with the same bytes |
| Outsourcing rules | Audit rights, exit plan, and a documented split of what the cloud provider runs |
| Cross-border market data | Entitlement and the distribution tier decide; the trading core never needs it |

The design's answer is **regional pairs inside a jurisdiction**, not a single
global cluster. A European venue gets two European regions; a US venue gets two US
regions. The global front door is a routing layer, not a data store: it must not
be the reason a record crosses a border.

### 17.5 Failover and failback

```text
Region A fails
  T+0        Front Door health probe fails (3 consecutive failures)
  T+10 s     Region A is removed from rotation
  T+30 s     Region B promotes the standby engines for A's symbols
  T+60 s     Clients reconnect; new sessions are admitted
  T+5 min    Trade capture reconciles the boundary
  T+hours    Region A returns as a standby, not as a primary
Region A returns
  T+0        Region A is up, isolated, receiving the journal from B
  T+hours    Its digest matches at the last sequence
  T+next window  Symbols move back, in a halt-and-move batch
```

Failback is a release, not an automatic step. A region that comes back and
immediately takes orders is a second primary; the design waits for a maintenance
window and moves symbols in batches, exactly like a release (§21).

### 17.6 Drills

| Drill | Frequency | What it proves |
| --- | --- | --- |
| Kill one engine process | Weekly, in production, one symbol | Promotion in 60 ms |
| Kill one availability zone | Monthly, in a full stack environment | RTO < 1 s, RPO 0 |
| Kill one region | Quarterly, with client participation | RTO 15 min, RPO stated |
| Journal link lag | Monthly, injected | The RPO alarm fires before the incident |
| Clock jump | Monthly, injected | Risk and sequencing react correctly |
| Reconnect storm | Quarterly, with a load test | 100k reconnects in 30 s |
| Bad release | Every release, in a rehearsal environment | Rollback by digest |
| Restore from archive | Twice a year | The record is readable and complete |

A disaster recovery plan that has not been executed is a document, not a plan. The
quarterly region drill is the one that keeps the RTO honest, and it is the one
that clients notice — which is why it is scheduled with them, not on them.

---

## 18. Fault tolerance catalogue

| Component | Failure | Detection | Response | Blast radius | RTO |
| --- | --- | --- | --- | --- | --- |
| Client session | Disconnect | Heartbeat timeout | Session state kept for 30 s; resume by sequence | One session | Immediate |
| Gateway pod | Crash | Health probe | Pod replaced; sessions rebalanced | Sessions on the pod | Seconds |
| Gateway zone | Loss | Zone health | Sessions rebalanced to two zones | One zone of sessions | Seconds |
| Pre-trade risk | Bad limits | Digest or version mismatch | Fail closed: reject new orders | Firm or symbol | Until fixed |
| Sequencer | Crash | Heartbeat | Promote the standby; replay from the journal | Every symbol on the shard | < 1 s |
| Engine process | Crash | Heartbeat | Promote the standby at the same sequence | One shard's symbols | 60 ms |
| Engine host | Loss | Host health | Standby promotion in another zone | One shard | 300 ms |
| Journal disk | Write failure | Write latency, CRC | Fail over to the journal replica | One shard | < 1 s |
| Journal stream | Lag | Shipping lag alarm | Shed, throttle, or accept a larger RPO | The record's RPO | Minutes |
| Trade capture | Oversized queue | Queue depth | Back-pressure on the publisher, not the engine | The record's lag | Seconds |
| SQL | Failover | Connection failure | Retry idempotently; the trade id is the key | Post-trade only | Minutes |
| Reference data | Bad version | Engine digest at start-up | Roll back by version | Symbols using the version | Minutes |
| Clock source | Drift | Offset monitor | Alert; stop accepting at 1 ms | Venue-wide | Until sync |
| Network | Packet loss | Gap detection | Retransmit; snapshot on a large gap | Subscribers | Seconds |
| Colo circuit | Failure | BFD, interface | Traffic on the diverse circuit | One circuit | < 1 s |
| Market data publisher | Crash | Heartbeat | Consumers re-subscribe; snapshot | Subscribers of the symbol | Seconds |
| Web PubSub | Unit failure | Health | Reconnect to another unit | Sessions on the unit | Seconds |
| Region | Loss | Probe | Route to the other region; promote | Half the symbols | 5–15 min |
| Bad release | Divergence | Replay digest gate | Roll back by symbol | The released symbols | 2–5 min |
| Fat finger | Bad order | Band, size, notional | Reject before sequencing | One order | 0 |
| Runaway client | Flood | Throttle counters | Throttle the session, then the firm | One firm | Seconds |
| DDoS | Volumetric | WAF, edge metrics | Absorb at the edge, shed at the gateway | The public edge | Minutes |
| Self-trade | Accidental | STP rule | Cancel resting, emit a cancel | One trade | 0 |
| Auction failure | No uncross | Controller health | Halt the symbol; reopen with an auction | One symbol | Minutes |

The table's most important column is **blast radius**. Every row is scoped to one
shard, one firm, one symbol or one subscriber — never "the venue". The design has
exactly one global dependency (the front door's routing table) and it is read-only
and replicated, because a writable global dependency is a global outage waiting for
a bad deploy.

### 18.1 The failure that is not in the table

**A logic bug that produces a consistent but wrong book.** No infrastructure
monitoring finds it: the digest matches on both replicas, the latency is fine, and
the trades are wrong. The only defence is the golden master (§12.3), the shadow
run against the live venue, and the reconciliation between the journal and trade
capture. That is why those three are release gates and not monitoring.

---

## 19. Security and market abuse controls

### 19.1 Identity and access

| Principal | Authentication | Authorisation | Where |
| --- | --- | --- | --- |
| Firm session | mTLS with a short-lived certificate | Entitlement per symbol and per order type | Gateway |
| Retail user | OIDC with MFA | Own account only | Gateway |
| Operator | Entra ID with phishing-resistant MFA | Named roles, dual control for controls | Operations console |
| Service | Workload identity, no static secret | Least privilege, per service | Everywhere |
| Vendor | Federated identity with a named owner | Time-bound, audited | Bastion |

The engine itself has **no identity and no network**: it is reachable only through
the sequencer, on a private network, from an allow-listed set of processes. That
is deliberate. A matching engine with an exposed API is a matching engine with an
attack surface.

### 19.2 Certificates and keys

| Item | Store | Rotation |
| --- | --- | --- |
| Firm session certificates | Key Vault Managed HSM issuance | 24 hours, automatically |
| Service-to-service mTLS | Managed HSM, workload identity | 7 days, automatically |
| Journal signing keys | Managed HSM, quorum for export | Yearly, with an overlap |
| Encryption keys at rest | Managed HSM or platform-managed | Per policy |
| Break-glass credentials | Sealed, dual control, audited | After every use |

Short-lived certificates are the single largest security improvement in the
design: a stolen certificate is a stolen certificate for hours, not for years, and
the revocation path is an expiry, not a phone call.

### 19.3 Entitlements and throttles

| Control | Scope | Why |
| --- | --- | --- |
| Symbol entitlement | Firm, per symbol | A firm must not trade what it is not permitted to |
| Order type entitlement | Firm, per type | Not every firm may send market orders |
| Depth entitlement | Session, per tier | Retail does not get full depth |
| Command throttle | Session and firm | One client must not starve the venue |
| Order rate limit | Firm | Capacity is shared fairly |
| Message rate limit | Session | A broken client is a broken client |

Throttles are per session **and** per firm, because a firm with fifty sessions
would otherwise have fifty times the quota. The lab's `TradingNode` models the
session throttle; a production gateway enforces both.

### 19.4 Market abuse

| Pattern | What it looks like | Detection |
| --- | --- | --- |
| Spoofing | Large orders that are cancelled before they fill | Order-to-trade ratio, lifetime, cancellation near the touch |
| Layering | Several orders on one side, a real order on the other | Correlated order placement and cancellation |
| Wash trading | A firm trading with itself | Self-trade prevention and the trade record |
| Marking the close | Orders concentrated in the closing auction | Auction participation and price impact |
| Momentum ignition | Aggressive orders that trigger stops and then reverse | Stop clustering and reversal patterns |
| Quote stuffing | A flood of orders and cancels | Message rate, order-to-trade ratio |
| Front running | Trading ahead of a client's order | The venue cannot see a client's intent; the broker's surveillance must |

The venue's job is to keep the record and to run the patterns the regulator
requires; the broker's job is the client-level surveillance. The design keeps both
possible by making the record complete and queryable — which is why ADX is in the
deployment and why retention is seven years.

### 19.5 Operator controls

| Control | Requirement |
| --- | --- |
| Kill switch | Two-person authorisation, or one person plus an automatic trigger |
| Halt and auction | Two-person authorisation, with a stated reason |
| Limit change | Change ticket, second reviewer, and an audit log |
| Reference data change | Versioned, reviewed, and tested against a replay |
| Break-glass access | Time-bound, recorded, reviewed within a day |
| Reading the archive | Read-only role, audited per query |

Every operator action is a command in its own journal, with an operator identity
and a reason. The trading journal and the operator journal are different records
with different readers, and the second one is how an incident review answers "who
did what".

---

## 20. Observability, SLOs and the audit trail

### 20.1 The three alarms that matter

1. **Replica digest mismatch** — the engine and its standby disagree. Every other
   metric is decoration until this one is green.
2. **Sequencer ring depth above 50% for a second** — the venue is at its
   capacity, and the next step is a rejection or a late fill.
3. **Per-symbol matching latency p99 above budget** — one symbol is slow, which is
   usually one order type, one client or one pathological book.

Everything else is diagnostic detail read after those three.

### 20.2 SLIs and SLOs

| Service | SLI | SLO | Alert |
| --- | --- | --- | --- |
| Gateway | Successful commands / total | 99.95% | 5-minute burn rate |
| Gateway | p99 admission latency | < 500 µs | > 1 ms for 1 minute |
| Risk | p99 decision latency | < 20 µs | > 50 µs for 1 minute |
| Sequencer | p99 append latency | < 500 µs | > 1 ms for 1 minute |
| Engine | p99 match latency | < 15 µs | > 40 µs for 1 minute |
| Engine | Digest equality | 100% | Any mismatch |
| Market data | Gap recovery time | < 5 s | > 30 s |
| Market data | Feed availability | 99.99% | 5-minute burn rate |
| Trade capture | Lag behind the engine | < 5 s | > 30 s |
| Region | Journal ship lag | < 1 s | > 5 s |
| Clock | Offset from the traceable source | < 100 µs | > 1 ms |

### 20.3 Tracing at microsecond scale

Distributed tracing with a sampled span per request is the wrong tool for the
engine: the span overhead is larger than the work. The design uses:

| Level | Technique |
| --- | --- |
| Per command | A sequence number, a timestamp and a latency sample in a histogram |
| Per batch | A digest and a summary row |
| Per session | Counters, not spans |
| Per incident | The journal, replayed, which is better than any trace |
| Cross-service | A trace id only when a request crosses a service boundary, sampled |

The journal is the best trace a trading system has: it is complete, ordered,
deterministic and replayable. A tracing system that samples 1% would miss the one
command that mattered; the journal never does.

### 20.4 Dashboards

| Dashboard | Audience | Content |
| --- | --- | --- |
| Venue health | Operations | Symbols halted, ring depth, reject rate, session count |
| Per symbol | Operations and surveillance | Latency, volume, spread, imbalance, halts |
| Client | Support | Session state, throttles, rejected orders, sequence gaps |
| Record | Compliance | Journal lag, archive completeness, restore tests |
| Capacity | Engineering | Commands/s, utilisation per shard, market data egress |
| Release | Engineering | Digest gates, symbol migration progress, rollback state |

### 20.5 The audit trail

| Event | Where | Retention |
| --- | --- | --- |
| Every order command | Journal and archive | 7 years |
| Every trade | Trade capture and archive | 7 years |
| Every rejection | Gateway log and archive | 7 years |
| Every operator action | Operator journal | 7 years |
| Every entitlement change | Reference data version | 7 years |
| Every release | Deployment record with a digest | 7 years |
| Every access to the archive | Access log | 7 years |

The regulator's question is answered by replaying the journal for one order id and
producing the sequence of commands, the trades, the timestamps and the operator
actions around it. The design's correctness work (§11–§12) is what makes that
answer cheap.

---

## 21. Deploying a stateful engine

### 21.1 Why a rolling restart is not a release

A stateless service is released by replacing pods; a stateful engine cannot be,
because its state is in memory and its state is the market. The release is:

```text
1. Build the new version. Replay yesterday's journal into it. Compare digests.
2. Shadow-run the new version on live commands, without publishing.
3. Drain one symbol: stop new orders, finish the book, snapshot it.
4. Start the new version for that symbol on the snapshot, replay the tail.
5. Compare its digest with the old version at the same sequence.
6. Rejoin the symbol. Watch its latency and its digest for a full session.
7. Repeat in batches, symbol by symbol, over hours.
8. Roll back by digest, symbol by symbol, if anything diverges.
```

| Gate | Check | Cost of failing |
| --- | --- | --- |
| Build | Tests, invariants, model-based | A day of engineering |
| Replay | Digest of yesterday's journal | A behaviour change nobody asked for |
| Shadow | Digest against the live engine | A behaviour change under real flow |
| Canary | One symbol, one session | A support incident |
| Batch | Ten symbols | A bigger support incident |
| Rollback | Digest of the previous version | A market that behaves differently |

### 21.2 Schema and configuration

| Change | Compatibility rule |
| --- | --- |
| Journal record | Append-only fields; old records must still parse |
| Command schema | A new field is optional and ignored by old versions |
| Snapshot schema | A version number; old snapshots are readable or converted |
| Reference data | A new field is optional; a version bump for a semantic change |
| Market data delta | Append-only fields; subscribers ignore what they do not know |
| Operator API | Two versions during a release window |

A journal format that needs migration is a journal that needs a stop, and a stop is
a market outage. The design makes every change additive, which is why the record
is a fixed layout with a version byte rather than a serialised object.

### 21.3 Configuration is a control, not a deploy

| Setting | Change path | Blast radius |
| --- | --- | --- |
| Per-session throttle | Runtime config, versioned and audited | One session |
| Per-firm limit | Risk config, dual control | One firm |
| Price band | Reference data, versioned | One symbol |
| Kill switch | Operations console, dual control | One symbol or the venue |
| Market data depth tier | Distribution config | Subscribers of a tier |
| Conflation interval | Distribution config | Freshness for a tier |

None of these needs a release. A venue that redeploys to change a throttle is a
venue that takes an outage to make a configuration change.

---

## 22. Cost model

The numbers below are **indicative**, captured around the writing date. Replace
them with the Azure pricing calculator before committing a budget.

### 22.1 Monthly, baseline design

| Item | Quantity | Unit | Monthly |
| --- | --- | --- | --- |
| Engine hosts (Dedicated Host, 2 replicas per shard) | 64 | $3,900 | $249,600 |
| Gateway nodes (AKS, 3 zones, 20 pods) | 6 nodes | $420 + pods | $4,700 |
| Market data distributors | 17 | $1,200 | $20,400 |
| Front Door + WAF | 1.5B requests | metered | ~$11,300 |
| Web PubSub (2M sessions) | 2,000 units | $1.20/day | ~$72,000 |
| Event Hubs Premium (journal shipping) | 11 PTU | $1,200 | $13,200 |
| Azure SQL (trades, positions, clearing, 2 regions) | 2 | $4,800 | $9,600 |
| Data Explorer (surveillance, analytics) | 2 clusters, 4 nodes | $300/node | $2,400 |
| ADLS Gen2 archive | ~20 TB/month | $0.023/GB | ~$9,700 |
| Observability | 20 nodes | metered | ~$2,000 |
| Managed Redis (session, entitlement) | 2 | $1,500 | $3,000 |
| **Total** | | | **~$398,000/month** |

### 22.2 Unit economics

| Per | Value | Derivation |
| --- | --- | --- |
| Order | $398,000 / (1.5B × 30) ≈ **$0.0000088** | Under a hundredth of a cent |
| Command | $0.0000055 | Orders × 1.6 |
| Market data message | $0.00000062 | 24M/s × 86,400 × 30 |
| Engine host | $3,900/month | The only expensive unit |
| Cost of the record | ~$0.008 per 1,000 commands | The cheapest important part |

### 22.3 Where the money goes, and why it is the wrong thing to optimise

| Share | Item | Note |
| --- | --- | --- |
| 63% | Engine hosts | The price of determinism and isolation |
| 18% | Sockets (Web PubSub) | The price of 2M sessions |
| 21% | Everything else | Including the record |

The engine hosts dominate the bill because determinism is bought with dedicated
hardware. The obvious optimisation — share the hosts with other tenants — is the
one that destroys the latency tail, which is the only property the venue sells.
The second obvious optimisation — reduce the standby to one per two shards — is
the one that turns an RPO of 0 into a data loss event. Neither is a saving; both
are a different design.

### 22.4 Cost of the alternatives

| Alternative | Effect on cost | Effect on the design |
| --- | --- | --- |
| Public cloud for the match | −60% on engine hosts | +50–200 µs of network, no colo |
| Shared tenancy for the engine | −40% | Unpredictable tail, no isolation |
| One replica per shard | −50% | RPO 0 becomes a rebuild |
| Longer journal retention locally | +8% | Faster recovery, simpler runbook |
| No conflation | +400% on the data tier | Impossible to serve 2M sessions |
| Full depth to retail | +300% on the data tier | A product decision, not a saving |

---

## 23. Azure service mapping

| Concern | Azure service | Tier / shape | Why this one | When it fails |
| --- | --- | --- | --- | --- |
| Global entry, TLS, WAF, region routing | **Azure Front Door Premium** | Premium, all regions | Anycast, health probes, one name for every client | A PoP is removed automatically; a region by a probe; a rule change is a release |
| Region failover for non-HTTP | **Azure Traffic Manager + Azure DNS** | Priority routing | FIX and colo sessions do not go through HTTP | DNS TTL is the outage |
| Private path for colo | **ExpressRoute Direct** | 10/100 Gbps, two locations | Microseconds, not milliseconds | A diverse circuit takes over |
| Stateless order entry | **Azure Kubernetes Service** | Zone-redundant node pools | Scales with sessions, not with order rate | A zone loss is a session rebalance |
| L4 load balancing for the gateway tier | **Azure Load Balancer Standard** | Zone-redundant, floating IP where the pod must own the reply path | A five-tuple hash and health probes, no parsing, no proxy | A probe removes a pod; its sessions gap-fill (§13.3) |
| Session, entitlement, throttles | **Azure Managed Redis** | Enterprise, zone-redundant, active geo-replication | Small decisions at microsecond latency | Failover is a cache miss, not a logout |
| Pre-trade risk | In-process + **Redis** for limits | Inside the gateway | A network hop is a latency budget nobody approves | Fails closed when limits are unreadable |
| Sequencer and journal | **Azure Dedicated Host** + local NVMe, **Event Hubs** to ship | Single tenant, proximity placement group | A single writer with a sequential append | Crash-stop; recovery is a replay |
| Matching engine | **Azure Dedicated Host** | Fsv2/HBv4, pinned cores, one zone | The only component where order is state | Promotion in 60 ms |
| Hot standby | **A second Dedicated Host in another zone** | Same SKU and image | RPO 0 inside the region | Its own failure is invisible |
| Market data spine | **Azure Event Hubs Premium** | PTU, zone-redundant | The same log the replicas read and the archive keeps | Ingress saturates before disk |
| Market data fan-out | **AKS distributors + Azure Web PubSub** | 2.5 Gbps per distributor, premium units | 2M sessions need a tier whose only job is the socket | Reconnect storms, mitigated by jitter and snapshots |
| Trade capture | **Azure SQL, Business Critical** | Zone-redundant, auto-failover group, 2 regions | ACID and a schema, off the hot path | Failover group; idempotent retries |
| The record | **ADLS Gen2 + immutability policy** | RA-GZRS, cool tier after 30 days | The record must not be editable | A second region copy is the recovery |
| Surveillance and analytics | **Azure Data Explorer**, **Sentinel** | Two clusters | Queries over the record, seconds behind | Rebuilt from the archive |
| Identity and keys | **Microsoft Entra ID, Key Vault Managed HSM** | FIPS 140-2 level 3 | Short-lived certificates, no static secrets | A certificate expiry has a tested runbook |
| Release | **Container Registry, GitHub Actions with OIDC, Bicep** | Digest-pinned, no long-lived secrets | The release is a replay, gated by a digest | Rollback by digest, symbol by symbol |
| Region pair | **Paired region, warm cluster** | Same footprint at reduced capacity | A cold matching engine is a replay of hours | Routed by Front Door and DNS |
| Network segmentation | **Azure Firewall, NSG, Private Link, Bastion** | Private endpoints only | The engine has no internet and no public API | A bad rule is an incident; changes are dual control |

### 23.1 What is in the cloud, and what is not

| Part | Where | Why |
| --- | --- | --- |
| Order entry, sessions, market data, the record, analytics, DR | Azure | These scale out and are replaceable |
| Matching core at a venue with colo members | Colocation, on dedicated hardware | The member's cross-connect is measured in metres, not regions |
| Matching core at a venue without colo | Azure Dedicated Host, proximity placement group | The best a cloud region can do: dedicated silicon, private network, no noisy neighbour |
| Clearing house | The clearing house | A different regulated entity, a different design |

The honest version of "a stock exchange on Azure" is this hybrid. A design that
claims a public cloud region gives a colo member a 5 µs cross-connect is either
not measuring, or not saying what it measured. The lab's Architecture page draws
both paths: the public edge for retail, the private circuit for colo.

### 23.2 Why the record is the piece that must survive

Everything else in the table can be rebuilt: gateways from an image, distributors
from a snapshot, engines from a journal, analytics from an archive. The record is
the only artefact whose loss cannot be repaired by replaying something else. That
is why it is replicated across regions, immutable, and tested by a restore twice a
year.

---

## 24. Decisions log: what was rejected and why

| # | Decision | Alternatives rejected | Rationale |
| --- | --- | --- | --- |
| 1 | One writer per symbol | Locked book, actor per symbol, two writers with a merge rule | Determinism is the design's foundation; a lock is a tail |
| 2 | Symbols as the shard key | Client, firm, order id, price range | An order touches exactly one book |
| 3 | Price-time priority by default | Pro-rata, top-order priority | Clients can predict it, and it is auditable |
| 4 | Pro-rata as a flag | A separate engine | The matching loop is identical; only allocation differs |
| 5 | FOK as a two-pass read-then-write | Reserve and roll back | No partial state, no reservation protocol |
| 6 | Market orders as aggressive limits with a cap | Naked market orders | A price the client chose is a price the venue can settle |
| 7 | Stops off the book | Stops in the book | A stop in the book leaks size and distorts depth |
| 8 | Iceberg refresh at the back | Refresh at the front, refresh in place | Hiding size must cost priority |
| 9 | Auctions as a separate controller | Continuous-only, or an exchange-provided indicator | The close is used by derivatives; it needs one price |
| 10 | Hot-hot standby, output suppressed | Shared storage, state copy, primary-backup on disk | A command replica is cheaper and gets RPO 0 |
| 11 | Digest comparison as the alarm | Row-by-row comparison, checksums per level | Complete, cheap, and it is the correctness test |
| 12 | Journal as the source of truth | The trade record, or a database | Only the journal can reproduce the engine |
| 13 | Trade capture as a separate record | One record for both | Input and output must be reconcilable |
| 14 | Conflation for the edge | Full depth to everyone, fan-out per client | 24M messages/s is only affordable conflated |
| 15 | Shed at the gateway, not queue | Unbounded queue, bigger ring | A rejection is a fact; a late fill is a loss |
| 16 | Three zones, two regions | Two zones, active-active across regions | A zone is likely and cheap; a region is rare and expensive |
| 17 | Active-passive within a symbol | Active-active for one book | Two writers for one book is two markets |
| 18 | Immutable archive, seven years | Mutable logs, shorter retention | Regulatory and dispute |
| 19 | Short-lived certificates | Long-lived credentials in config | The revocation path is an expiry |
| 20 | Per-symbol release with a digest gate | Rolling restart, blue/green of the fleet | The state is the market; a restart is an outage |
| 21 | Colo for the core, cloud for the rest | All cloud, all colo | Each layer gets the latency and elasticity it needs |
| 22 | Retry with a client-supplied dedup key | Venue-generated ids, at-least-once without dedup | A retry must not become a second order |

---

## 25. Contracts

### 25.1 Order entry, FIX-shaped

```text
35=D  NewOrderSingle
  11 = client order id          (unique per session, never reused)
  1  = account / firm           (entitlement is cached from the session)
  55 = symbol
  54 = side                     1 buy, 2 sell
  40 = order type               1 market, 2 limit, 3 stop, 4 stop-limit, P post-only
  38 = quantity
  44 = price                    integer ticks, required for limit
  59 = time in force            0 DAY, 1 GTC, 3 IOC, 4 FOK
  99 = stop price               required for stop types
  18 = execution instructions   iceberg display quantity, self-trade mode
  60 = transact time            traceable timestamp, nanoseconds
```

The venue replies with an execution report per event, and every report carries the
sequence number of the command that caused it. A client that reconnects asks for
the range it missed (§13.3).

### 25.2 The internal command

```json
{
  "seq": 1048577,
  "type": "new",
  "order": {
    "id": 884422,
    "client": 5012,
    "side": "buy",
    "type": "limit",
    "tif": "GTC",
    "price": 19005,
    "qty": 1200,
    "displayQty": 200,
    "stopPrice": null
  },
  "receivedAt": "2026-03-02T14:30:00.123456789Z",
  "crc32c": "9f2a1b7c"
}
```

| Rule | Why |
| --- | --- |
| `seq` is assigned by the sequencer, never by the client | The venue's order |
| `id` is the client's dedup key | A retry must be recognisable |
| `price` is integer ticks | No floating-point arithmetic |
| `qty` is integer shares | No fractional shares in the book |
| `crc32c` covers the bytes above | A corrupt record is detectable |
| `receivedAt` is traceable | The record's timestamp |

### 25.3 The market data delta

```json
{
  "symbol": "ACME",
  "seq": 912337,
  "channel": 17,
  "side": "sell",
  "price": 19008,
  "qty": 4200,
  "orders": 6,
  "prevQty": 3800,
  "prevOrders": 5,
  "snapshot": false
}
```

| Rule | Why |
| --- | --- |
| `seq` is per channel, not per symbol group | A subscriber can detect a hole |
| `qty` and `orders` are absolute, not deltas | Idempotent: applying twice is harmless |
| `prevQty` and `prevOrders` are optional context | For debugging and for optimistic display |
| `snapshot` marks a full-book image | A subscriber replaces rather than merges |
| Entitlement is applied before serialisation | A subscriber never receives what it may not see |

### 25.4 Error codes

| Code | Meaning | Client action |
| --- | --- | --- |
| `RISK_SIZE` | Above the maximum order size | Reduce |
| `RISK_NOTIONAL` | Above the notional limit | Reduce |
| `RISK_BAND` | Outside the price band | Change the price |
| `RISK_KILL` | Kill switch on for the symbol or firm | Stop sending |
| `THROTTLE` | Session or firm rate exceeded | Back off, retry |
| `RING_FULL` | Sequencer ring full | Retry with backoff |
| `UNKNOWN_ORDER` | Cancel or amend for an order not live | Stop retrying |
| `DUPLICATE` | Client order id already used | Use a new id |
| `FOK_UNFILLABLE` | Not enough size for FOK | Re-send or use IOC |
| `SESSION_SEQ` | Sequence gap or duplicate | Resume from the expected sequence |
| `HALTED` | Symbol is halted | Wait for the auction |

The codes are part of the contract, and they are stable: a client's retry logic
is written against them, so adding one is a release and changing one is a
breaking change.

---

## 26. Worked examples

### 26.1 A limit order that rests, then fills

Book before:

| Side | Price | Orders (time order) |
| --- | --- | --- |
| Ask | 190.08 | 800 (MM-A), 400 (MM-B) |
| Ask | 190.07 | 300 (MM-C) |
| Bid | 190.05 | 500 (MM-D) |

Command: buy 600 at 190.07 GTC.

```text
1. Risk: size 600 ≤ 1,000,000; notional 600 × 190.07 = 114,042 ≤ 2,000,000;
   price inside the 10% band. Pass.
2. Sequencer: seq = 1048577. Journal append. 
3. Engine: limit 190.07 crosses the ask at 190.07.
   Fill 300 against MM-C at 190.07. Taker remaining 300.
   Best ask is now 190.08, which does not cross 190.07. Stop.
4. Remainder 300 rests as a bid at 190.07, behind nothing (new level).
```

Events: `ack`, `fill 300 @ 190.07 (maker MM-C)`, `rest 300 @ 190.07`.

### 26.2 FOK that cannot fill

Book: asks 190.08 with 800, 190.09 with 400. Command: buy 1,500 at 190.09 FOK.

```text
1. fillable(buy, 190.09) = 800 + 400 = 1,200 < 1,500.
2. Reject FOK_UNFILLABLE. The book is unchanged; the digest is unchanged.
3. No sequence number is consumed for a rejection that never touched the book
   (the ack is not emitted, and the journal does not contain the command).
```

The lab's test asserts exactly this: the digest before and after a rejected FOK is
identical.

### 26.3 An iceberg at the touch

Book: ask 190.08 with 800 (MM-A). Command: sell 10,000 at 190.08, display 200.

```text
1. The order rests with display 200 and hidden 9,800. Depth shows 200.
2. A buy 500 arrives:
   fill 200 (display exhausted) → refresh: display 200, hidden 9,600 → the order
   moves to the back of its level.
   fill 200 → refresh: display 200, hidden 9,400.
   fill 100 → display 100, hidden 9,400, remaining 9,500.
3. Trades: 200, 200, 100. Depth after: 100 displayed, 9,400 hidden.
```

A client that wanted 500 and saw 200 at the touch got 500, because the slice
refreshed faster than it could consume it. A client that was behind the iceberg
in the queue did not get filled at all, which is the priority it lost.

### 26.4 The closing auction

Continuous trading stops at 15:59:30. The auction collects for 30 seconds, then
uncrosses at 16:00:00.

| Phase | What happens | Client experience |
| --- | --- | --- |
| 15:59:30 | Continuous stops; orders queue; indicative price published | The book is shown, not traded |
| 15:59:50 | Imbalance published, updated every second | Clients can send to close it |
| 16:00:00 | Uncross: one price, one print per eligible order | Every eligible order fills at 15:59:59.999 |
| 16:00:01 | Residual becomes the opening book for the next day | The next session starts with a book |

The capacity point: 125k orders/s in the last minute, an uncross that is one pass
over the collected order set, and a print that is one trade per eligible order.
The auction is scheduled, so it is a capacity line in §16 and a drill in §17.6.

### 26.5 An engine failover, in sequence

```text
seq 1001  buy 500 @ 190.05   → primary applies, standby applies, digests equal
seq 1002  sell 300 @ 190.06  → primary applies, standby applies, digests equal
seq 1003  cancel 1001        → primary applies, standby applies, digests equal
           ── primary host dies ──
T+30 ms   the supervisor stops hearing the heartbeat
T+60 ms   the standby is promoted; it is at seq 1003 and publishes from now on
T+60 ms   clients reconnect and resume from their last sequence
T+61 ms   a client asks "what did I miss?" and receives the gap fill for 1001–1003
T+1 min   a new standby starts from the journal and catches up
T+2 min   the new standby's digest equals the new primary's: it is a standby again
```

No order is lost. The outage is the promotion time, not a replay time, and the
only visible symptom is a reconnect.

### 26.6 A region failover, in sequence

```text
seq 2001  buy 1,000 @ 190.05  → applied in A, shipped to B at T
seq 2002  sell 400 @ 190.06   → applied in A, in flight
           ── region A is lost ──
T+10 s    Front Door removes A; new sessions go to B
T+30 s    B promotes the standby for A's symbols; its last shipped seq is 2001
T+60 s    a client asks for 2002 and is told: lost, re-submit with a new id
T+5 min   trade capture reconciles: 2002 is not a trade in the record
T+hours   A returns as a standby; it replays from B before it is allowed to serve
```

One order was lost: 2002 was acknowledged before the failover and not shipped in
time. The design's answer is not "no loss" — it is "the client is told, the record
is reconciled, and the same command is re-submitted as a new order". A venue that
pretends 2002 can be recovered will double-fill it.

---

## 27. Glossary and further reading

| Term | Meaning here |
| --- | --- |
| **Book** | The resting orders of one symbol, two ladders of price levels |
| **Level** | All orders at one price on one side, in time priority |
| **Taker** | The order that arrives and matches against the book |
| **Maker** | The resting order that is filled |
| **Aggressor** | The side of the taker, used to label a trade |
| **Sequence** | The venue's order of commands; the linearization point |
| **Digest** | A hash of the whole book, used for equality |
| **Hot-hot** | Two live engines, one publishing, both applying |
| **Fencing** | Preventing an old primary from accepting commands after a promotion |
| **Conflation** | Keeping only the latest update per symbol per subscriber |
| **Anycast** | One address announced from many places, so a packet reaches the nearest |
| **DSR** | Direct server return: replies leave from the backend, not through the balancer |
| **Consistent hashing** | A ring of pods and keys, so losing a pod moves 1/N of the keys |
| **Kernel bypass** | Talking to the NIC's queue from user space (DPDK, AF_XDP), skipping the stack |
| **`io_uring`** | A submission and completion queue for I/O in shared memory, batched |
| **Hugepages** | 2 MB or 1 GB pages, fewer TLB entries for the book |
| **SPSC ring** | A single-producer, single-consumer queue with no lock |
| **Arena** | One preallocated block of slots, addressed by index |
| **Bitmap ladder** | A tick array with one occupancy bit per tick, searched with `ctz` |
| **Hash tag** | `{firm}` in a Redis key: forces co-located keys into one cluster slot |
| **Client-side caching** | The client holds a copy and Redis pushes an invalidation |
| **Token bucket** | The local throttle: a counter refilled at a rate, spent per order |
| **Largest remainder** | The pro-rata rule that hands the residual shares out in time order |
| **Gap fill** | Sending a client the messages it missed, by sequence |
| **Uncross** | The auction's single-price, maximum-volume match |
| **Imbalance** | The excess of one side at the indicative price |
| **Tick size** | The minimum price increment, an integer in the engine |
| **Pre-trade risk** | The check that runs before the sequencer, not after |
| **RPO / RTO** | Recovery point objective / recovery time objective |
| **Coordinated omission** | A measurement bias that hides a slow system's tail |

Further reading, all official:

- Azure Front Door, WAF and routing: <https://learn.microsoft.com/azure/frontdoor/>
- Azure Load Balancer, including floating IP and health probes: <https://learn.microsoft.com/azure/load-balancer/>
- Azure Kubernetes Service and zone redundancy: <https://learn.microsoft.com/azure/aks/>
- Azure Event Hubs and processing units: <https://learn.microsoft.com/azure/event-hubs/>
- Azure Managed Redis: <https://learn.microsoft.com/azure/azure-cache-for-redis/>
- Redis client-side caching and invalidation: <https://redis.io/docs/latest/develop/clients/client-side-caching/>
- Redis Cluster hash tags: <https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/>
- io_uring: <https://man7.org/linux/man-pages/man7/io_uring.7.html>
- DPDK, for the userspace network path: <https://doc.dpdk.org/guides/>
- Linux PTP hardware clock support: <https://docs.kernel.org/driver-api/ptp.html>
- Azure Web PubSub: <https://learn.microsoft.com/azure/azure-web-pubsub/>
- Azure SQL Business Critical and failover groups: <https://learn.microsoft.com/azure/azure-sql/>
- Azure Data Explorer: <https://learn.microsoft.com/azure/data-explorer/>
- Azure Dedicated Host: <https://learn.microsoft.com/azure/virtual-machines/dedicated-hosts>
- ExpressRoute Direct: <https://learn.microsoft.com/azure/expressroute/expressroute-erdirect-about>
- Key Vault Managed HSM: <https://learn.microsoft.com/azure/key-vault/managed-hsm/>

The deployment design that takes this mapping further — the Well-Architected
pillars, the runbooks, the Bicep module tree and the scorecard — is
[`azure-deployment-design.md`](azure-deployment-design.md).
