# Ride-hailing at global scale — design kit

Three deliverables, one subject: how a ride request becomes a driver, a trip and
a payment for 25 million trips a day, how that design survives a city's supply
collapsing, and how the same design runs on Azure — plus a lab where the dispatch
engine in the design is the engine you can drive.

| File | What it is |
| --- | --- |
| [`system-design.md`](system-design.md) | The written design: the request path second by second, requirements, estimation, the domain model, location ingest, the four spatial indexes, four dispatch strategies, ETA, surge as a market, the trip state machine, leases and concurrency, the data model, realtime delivery, the failure catalogue, scaling and geo-pods, security, SLOs, cost, the Azure mapping, the interview playbook, the decisions log, the contracts and worked examples. |
| [`internals.md`](internals.md) | The code-level companion: the module map, every record layout with its byte budget, the indexes and what one query costs, the algorithms with pseudocode and complexity, the database schemas, the Redis key space with its TTLs and atomic operations, the stream and lake layout, the hot path function by function, the reconciler, and where each idea lives in the lab's code. |
| [`azure-deployment-design.md`](azure-deployment-design.md) | The same design as a deployment, reviewed against the five Well-Architected pillars: reliability targets and mechanisms, Zero Trust, cost and unit economics, operational excellence and runbooks, performance budgets, the four critical flows, failure mode analysis with RTO and RPO, self-preservation, redundancy and DR, the geo-pod topology, the two release trains, the per-component specification, the Bicep module tree, quotas, the checklist and the scorecard. |
| [`azure-ride-flow.html`](azure-ride-flow.html) | The interactive request flow: a ride resource by resource, six scenarios, and a capacity what-if. |
| [`lab/`](lab) | The runnable lab: Vite + React + TypeScript. An overview and six labs, and a simulation in `lab/src/engine` that the pages call rather than illustrate. |

## The lab

| Chapter | What you can do |
| --- | --- |
| **Overview** | The numbers the design is sized with, the six chapters and the reading order. |
| **Ride lab** | Seed a city, run a dispatch round, and watch one trip walk its state machine from `requested` to a settled fare on a live map, with the real lease, the real cost matrix and the real event history. |
| **Dispatch** | Freeze one snapshot of riders and cars and run nearest, batched, optimal and auction over the same cost matrix. The table is the design's argument about batching, measured. |
| **Geo index** | Build a grid, a quadtree and a hex index over the same points and query them: what each one scanned, how many cells it visited, how long it took. |
| **Architecture** | The whole platform as a clickable map, with five scenarios: a ride end to end, the position firehose, a concert ending, a dispatch shard dying and a region failing. |
| **Scale** | The capacity arithmetic with sliders: request rate, the location firehose, cells, shards, stream, storage and an indicative bill — with the design's thresholds checked against the model. |
| **On Azure** | Sixteen capabilities mapped to the service that carries them and the reason, the footprint level by level, the ten runbooks with their RTO, and the scorecard. |

### Opening it

On the phone: Run, or open
`https://system-design-azure-tkq3--preview.freemilk.app/ride-hailing/`.

On a laptop, from the repository root:

```bash
npm install
npm run dev      # http://localhost:5173/ride-hailing/
npm run build    # dist/ with every lab
```

The root `index.html` builds the rate-limiter lab; `matching-engine/index.html`
and `ride-hailing/index.html` build the other two. They are entries in the same
Vite build, so a hosted preview serves each at its own path.

### Running the engine's tests

The lab's own dependencies are only needed for its tests and typecheck:

```bash
cd ride-hailing/lab
npm install
npm test        # vitest: router, the three indexes, assignment, dispatch,
                # pricing, the trip machine and the simulation's invariants
npm run typecheck
```

The tests assert the invariants of `system-design.md` §13.1 that a lab can
assert: one driver per trip, no assignment to a non-candidate, the optimum
never worse than greedy, only the transitions the state machine allows, and a
simulation that never puts one driver on two rides. The rider-uniqueness index
and the ledger are the design's; the tests check their shape, not their
database constraints.

## Reading order

1. `system-design.md` §1–§5 — the problem, requirements, estimation, the
   domain model and the architecture. This is the part that survives technology
   changes.
2. **Ride lab** — run one ride end to end while reading §6 and §12.
3. `system-design.md` §7–§11 — location, the indexes, dispatch, ETA and surge.
   Try the **Dispatch** and **Geo index** chapters next to §8–§9, and keep
   [`internals.md`](internals.md) open for the record layouts, the algorithms
   and the schemas behind them.
4. **Architecture** and `system-design.md` §13–§19 — the lease, the data model,
   realtime delivery, failure, scaling and operations.
5. **Scale** and `system-design.md` §17, §20 — the arithmetic, with the model's
   numbers checked against the design's thresholds.
6. `azure-deployment-design.md` with the **On Azure** chapter open next to §7,
   §8 and §10.
7. `system-design.md` §22–§25 — the interview playbook, the decisions log, the
   contracts and the worked examples. This is the part to rehearse.

## What this kit is and is not

- It is a **self-consistent design**: the 25M trips, 8M drivers, 3,000
  requests/s, 2.5M location writes/s and ~1 GB of live state in §3 are the same
  numbers in §8, §9, §17 and §20, and in the lab's Scale page. Change one and
  six sections plus the page need the same edit.
- The engine in `lab/src/engine` is a **real implementation** of the design's
  mechanisms: a road-graph router with Dijkstra, three spatial indexes, a
  Kuhn–Munkres assignment, four dispatch strategies, a surge equilibrium with
  hysteresis, and the trip state machine with versioned transitions. The pages
  call it; the tests assert its invariants.
- Its **latency numbers are measured in a browser** and labelled that way. The
  design's budgets are not a benchmark of the lab.
- The design is **not a claim that one cluster runs a planet**. It says the
  opposite in §17 and §10 of the deployment design: the cell, the city and the
  geo-pod are three different blast radii, and residency decides the first one.
- Prices, SKUs and quotas are **indicative**, captured around the writing date
  (early 2026). Verify them on Microsoft Learn and the Azure pricing calculator
  before committing to a budget.
- Regulatory statements (residency, retention, recording, surge caps) are
  **jurisdiction-dependent**. They shape the design; they are not legal advice.
- **Pooling is out of scope**: insertion into a shared route is an optimisation
  of its own, and the design says so where it matters.
