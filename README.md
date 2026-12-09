# system-design-azure

System design walkthroughs with interactive diagrams for the Azure services that run them, and two runnable labs.

## Contents

| Folder | What it is |
| --- | --- |
| [realtime-gaming-leaderboard](realtime-gaming-leaderboard) | A 5M-player leaderboard end to end: requirements, estimation, API contracts, data model, Redis and partitioning, idempotency, code for the critical paths, and the Azure service mapping. Open [`azure-request-flow.html`](realtime-gaming-leaderboard/azure-request-flow.html) for the interactive request flow. |
| [distributed-counter-lab](distributed-counter-lab) | A 100k-user global request counter: an interactive architecture map at four scale tiers, a CRDT merge lab, and a sharding/contention lab, with the Azure service mapping. Run `npm install && npm run dev` in the folder. |
| [rate-limiter](rate-limiter) | A 40k decisions/s distributed rate limiter end to end: five algorithms and their state, leases and the computed bound on over-admission, partitioning and whales, the policy control plane, API contracts, traffic tiers, degradation, and the Azure mapping. It also carries a Well-Architected deployment design (five pillars, runbooks, module tree, scorecard). Open [`azure-rate-limiter-flow.html`](rate-limiter/azure-rate-limiter-flow.html) for the interactive request flow, or run [`simulator/`](rate-limiter/simulator) to change the design and watch it behave. |
| [flash-sale-inventory](flash-sale-inventory) | A limited drop end to end: 400,000 units, 1.2M buyers in the first minute, one hero SKU of 50,000 units gone in 6.25 seconds. The waiting room that is a clock rather than a connection, one Redis key per SKU with its Lua, the ledger that outlives it, the expiry that releases exactly once, the T+10 second wave of abandoned holds, scalpers, and the Azure mapping with the drop calendar. Open [`azure-inventory-flow.html`](flash-sale-inventory/azure-inventory-flow.html) for the interactive request flow. |
| [matching-engine](matching-engine) | A high-frequency stock exchange matching engine for 500M daily users, 1.5B orders a day and 222k commands a second: the order book and its data structures, price-time priority, FIFO and pro-rata, IOC, FOK, stops, icebergs and auctions, the single-writer sequencer, determinism and replay, hot-hot failover, market data fan-out, geo-redundancy and the Azure deployment — with a lab whose pages call the real engine. Open the [lab](matching-engine/README.md), or read the [design](matching-engine/system-design.md) and the [deployment design](matching-engine/azure-deployment-design.md). |
| [ride-hailing](ride-hailing) | 25M trips a day for 8M drivers online: the request path second by second, the 2.5M-writes-a-second location firehose, grid/quadtree/hex indexes measured, batched dispatch with a Hungarian optimum, ETA, surge as a market, the trip state machine and its lease, the failure catalogue, cells and geo-pods, and the Azure deployment — with a live city simulation whose dispatch engine is real code. Open the [lab](ride-hailing/README.md), the [design](ride-hailing/system-design.md), the [deployment design](ride-hailing/azure-deployment-design.md), or the [interactive request flow](ride-hailing/azure-ride-flow.html). |

## Listen

The design docs are also narrated: one episode per chapter, the prose as written, without their tables and code.

- In the published site, [`/listen/`](https://system-design-azure-tkq3--preview.freemilk.app/listen/) plays them, with section seek points, speed, resume and a download for offline; `/feed.xml` is the same set as a podcast feed.
- The audio is generated once by the [`narration`](.github/workflows/narration.yml) workflow and committed under `public/audio/`; [`narration/README.md`](narration/README.md) has the pipeline, the cost and the glossary.

## The labs

Each lab has its own dependencies: the rate limiter builds from the repository root, the counter lab from its own folder.

`rate-limiter/simulator` is a Vite + React + TypeScript app: the full request path (WAF → gateway → limiter → Redis → origin) with the real response headers at each hop, fault injection, live charts and six challenges checked against the running fleet.

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # static build in dist/, published from the repository root
```

`distributed-counter-lab` carries its own `package.json` and Vite config, so it runs on its own:

```bash
cd distributed-counter-lab
npm install
npm run dev
```
