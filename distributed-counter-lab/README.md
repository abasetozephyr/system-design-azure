# Distributed Counter Lab · Azure

An interactive design lab for a globally distributed API request counter. The
question it answers: how do you count every request from every region when there
is no single machine to increment?

Part of the [system-design-azure](../README.md) collection.

**Slice 01** contains the architecture map, the CRDT merge lab and the
sharding/contention lab.

## The scale it is built for

| Tier | Users | Average RPS | Peak RPS | Regions |
|---|---|---|---|---|
| 00 Prototype | 1,000 | 100 | 300 | 1 |
| 01 Log-first | 10,000 | 1,000 | 3,000 | 1 |
| **02 Your baseline** | **100,000** | **10,000** | **30,000** | **3** |
| **03 Step up** | 500,000 | **50,000** | 150,000 | 5 |

Derivation: 0.1 API requests per user per second (one call every 10 s), with a
3× peak factor. Both constants live in `src/data/tiers.ts`; change them and the
map, sizing and copy follow.

## Run

From this folder:

```bash
npm install
npm run dev      # http://localhost:3000
npm test         # CRDT laws, scale math, map geometry, sharding model
npm run build    # typecheck + production build
```

For a Cloud preview hostname, start the dev server with it explicitly:

```bash
DEV_ALLOWED_HOSTS=<preview-hostname> npm run dev
```

The Vite config reads that per-process variable instead of committing a VM
hostname.

## What is in the app

- `#/` — overview, the three design ideas, and the clickable scale ladder.
- `#/architecture` — the log-first topology at four tiers, with path filters
  (request/batch, authoritative, CRDT group), zoom, and a component inspector.
- `#/crdt` — partition three replicas, write to both sides, and watch the
  G-Counter converge. Includes a PN-Counter tab and live checks of the merge
  laws.
- `#/sharding` — the 100k baseline's shard pool. Toggle batching, shards,
  service time and hot-shard skew; see utilization, p99 latency and read
  fan-out move together.

## The design in one paragraph

Requests increment per-worker cells in memory. Once a second, each pod writes one
batch delta to a regional Event Hubs log — the single durable write. A consumer
applies it idempotently to sharded Azure Managed Redis counters, which merge
across regions using CRDT semantics. Dashboards receive 1 s deltas over Web
PubSub. Azure Data Explorer recomputes the exact total from the same log, and a
reconciler publishes an additive correction latch, so the displayed number stays
monotonic. The request path never waits for a counter service and never writes
across regions.

## Next in the build

Failure injection · windows, late events and reconciliation · Azure zone/region
topology · capacity and cost calculator · full markdown docs and Bicep.

## Verified against

- [Managed Redis active geo-replication](https://learn.microsoft.com/en-us/azure/redis/how-to-active-geo-replication)
- [Event Hubs throughput units](https://learn.microsoft.com/en-us/azure/event-hubs/event-hubs-scalability)
- [Container Apps zone redundancy](https://learn.microsoft.com/en-us/azure/reliability/reliability-container-apps)
