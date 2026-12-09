# High-frequency matching engine — design kit

Three deliverables, one subject: how a stock exchange's matching engine works, how
it is designed for 500 million users and 222k commands a second, and how the same
design runs on Azure — plus a lab where the engine in the design is the engine you
can drive.

| File | What it is |
| --- | --- |
| [`system-design.md`](system-design.md) | The written design: requirements and estimation, the domain model, the single-writer concurrency model, the order book data structures and their costs, every matching algorithm (limit, market, IOC, FOK, stop, iceberg, self-trade prevention), FIFO and pro-rata allocation, the auction uncross, sequencing and journaling, determinism, correctness invariants and tests, hot-hot replication and failover, market data, latency engineering, scaling to 500 million users, multi-region and geo-redundancy, the fault catalogue, security, observability, stateful releases, cost, The technical mechanics are named explicitly in §5.4–§5.7 (every component and its technology, the load balancer, Redis and what it must not hold, and the vocabulary in one table), §7.8–§7.9 (the structures around the book, and the lab's names for them), §8.11 (each algorithm, its complexity and its code) and §15.5 (kernel bypass, hugepages, NUMA, `io_uring` and the costs that cannot be removed). |
| [`internals.md`](internals.md) | The same engine as code, in Java: which data structure holds what — the order, the price level as an intrusive FIFO, the two price ladders and the order index — where a buy and a sell are stored, the match loop line by line, `submit`, cancel and amend, a worked trace with its printed output, the Java-specific tail (allocation, boxing, GC, warm-up, the ring and the journal), and the JUnit test that asserts the invariants. One file you can compile and run with `javac`. |
| [`azure-deployment-design.md`](azure-deployment-design.md) | The same design as a deployment, reviewed against the five Well-Architected pillars: reliability targets and mechanisms, Zero Trust and segmentation, cost and unit economics, operational excellence and runbooks, performance budgets, the four critical flows, failure mode analysis with RTO and RPO, self-preservation, redundancy and DR, the two release trains, the per-component specification, the Bicep module tree, quotas, the checklist and the scorecard. |
| [`lab/`](lab) | The runnable lab: Vite + React + TypeScript. Six chapters, and a matching engine in `lab/src/engine` that the pages call rather than illustrate. |

## The lab

| Chapter | What you can do |
| --- | --- |
| **Overview** | The numbers the design is sized with, the six chapters and the reading order. |
| **Matching lab** | Send limit, market, IOC and FOK orders, sweep levels, rest orders and cancel them, watch the trades tape, inspect the FIFO queue at a price, and read the event log of what the engine did. Presets cover a liquid book, a thin book, an iceberg at the touch, a stop waiting below and a deep book to sweep. |
| **Internals** | Four demos run by the engine: cancel in the middle of a queue in O(1), FIFO versus pro-rata on the same level, the auction uncross with its cumulative curves and candidate table, and the 64-byte order slot. |
| **Concurrency** | Push the offered rate above the engine's capacity and watch the ring fill and the gateway shed; drop a command on the way to the standby, repair it from the journal, kill the primary, replay and resync, and verify a replay by digest. |
| **Architecture** | The whole venue as a clickable map with six scenarios: a retail order end to end, market data fan-out, engine failover, regional failover, back-pressure and the fat-finger kill switch. |
| **Scale & geo-redundancy** | The capacity model with sliders: daily users, orders per user, the open peak factor, shards, engine capacity, live sessions and updates per session — with the three regions, the fan-out arithmetic and the indicative cost. |
| **On Azure** | The deployment footprint across two regions and three zones, the component mapping with a reason and a failure mode for each row, and five failover runbooks with their RTO and RPO. |

### Opening it

On the phone: Run, or open
`https://abasetozephyr.github.io/system-design-azure/matching-engine/`.

On a laptop, from the repository root:

```bash
npm install
npm run dev      # http://localhost:5173/matching-engine/
npm run build    # dist/ with both labs
```

The root `index.html` builds the rate-limiter lab; `matching-engine/index.html`
builds this one. Both are entries in the same Vite build, so a hosted preview
serves each at its own path.

### Running the engine's tests

The lab's own dependencies are only needed for its tests and typecheck:

```bash
cd matching-engine/lab
npm install
npm test        # vitest: priority, FOK, cancel, amend, pro-rata, iceberg, stops,
                # self-trade prevention, auction, determinism, fuzz, replication
npm run typecheck
```

The tests assert the invariants of `system-design.md` §12 after every operation:
no crossed book, level totals equal to their queues, the index equal to the
resting orders, iceberg slices that add up, and two books that produce the same
digest for the same commands.

## Reading order

1. `system-design.md` §1–§5 — problem, requirements, estimation, the domain
   model and the venue architecture. This is the part that survives technology
   changes.
2. **Matching lab** — send an order while reading §7–§8. Try a FOK larger than
   the book, then an iceberg at the touch, then the stop preset.
3. `system-design.md` §6–§10 — the single writer, the data structures, the
   matching algorithms, allocation and auctions. Run the **Internals** chapter
   next to §7.4, §9 and §10.
4. **Concurrency** — push the rate, drop a command, kill the primary. Then read
   `system-design.md` §11–§13.
5. `system-design.md` §14–§17 — market data, latency, scaling and
   geo-redundancy. Then the **Scale & geo** chapter, and check that the numbers
   agree with §3.
6. **Architecture** and `system-design.md` §18–§21 — the venue map, the failure
   catalogue and the operational design.
7. `azure-deployment-design.md` — the same design as a deployment, with the
   **On Azure** chapter open next to §7 (critical flows), §8 (failure analysis)
   and §10 (redundancy and DR).
8. `system-design.md` §22–§26 — cost, the Azure mapping, the decisions log, the
   contracts and the worked examples.

## What this kit is and is not

- It is a **self-consistent design**: the 500M users, 1.5B orders, 222k
  commands/s, 32 shards, 2M sessions and 42 Gbps in §3 are the same numbers in
  §7, §11, §14, §16, §22 and in the lab's Scale page. Change an input and five
  sections plus the page need the same edit.
- The engine in `lab/src/engine` is a **real implementation** of the algorithms
  in §7–§10: price-time priority, FIFO and pro-rata allocation, IOC, FOK
  (two-pass), stops, icebergs, self-trade prevention and the auction uncross. The
  pages call it; the tests assert its invariants.
- The lab's **latency numbers are measured in a browser** and labelled that way.
  The design budgets in §15 are the colocated, kernel-bypass numbers; they are
  not a benchmark of the lab, and the lab does not claim to be.
- The design is **not a claim that a public cloud region replaces a colocation
  cage**. It says the opposite in §17 and §23: the matching core sits where the
  members are, and Azure carries the edge, the data, the record and the disaster
  recovery. A venue that wants the core in Azure uses Dedicated Hosts with a
  proximity placement group and accepts the internet round trip.
- Prices, SKUs and quotas are **indicative**, captured around the writing date
  (early 2026). Verify them on Microsoft Learn and the Azure pricing calculator
  before committing to a budget.
- Regulatory references (pre-trade risk, clock sync, retention, market abuse) are
  **jurisdiction-dependent**. They shape the design; they are not legal advice.
