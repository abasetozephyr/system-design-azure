# system-design-azure

System design walkthroughs with interactive diagrams for the Azure services that run them, and seven runnable labs.

## Contents

| Folder | What it is |
| --- | --- |
| [realtime-gaming-leaderboard](realtime-gaming-leaderboard) | A 5M-player leaderboard end to end: requirements, estimation, API contracts, data model, Redis and partitioning, idempotency, code for the critical paths, and the Azure service mapping. Open [`azure-request-flow.html`](realtime-gaming-leaderboard/azure-request-flow.html) for the interactive request flow. |
| [distributed-counter-lab](distributed-counter-lab) | A 100k-user global request counter: an interactive architecture map at four scale tiers, a CRDT merge lab, and a sharding/contention lab, with the Azure service mapping. Run `npm install && npm run dev` in the folder. |
| [rate-limiter](rate-limiter) | A 40k decisions/s distributed rate limiter end to end: five algorithms and their state, leases and the computed bound on over-admission, partitioning and whales, the policy control plane, API contracts, traffic tiers, degradation, and the Azure mapping. It also carries a Well-Architected deployment design (five pillars, runbooks, module tree, scorecard). Open [`azure-rate-limiter-flow.html`](rate-limiter/azure-rate-limiter-flow.html) for the interactive request flow, or run [`simulator/`](rate-limiter/simulator) to change the design and watch it behave. |
| [flash-sale-inventory](flash-sale-inventory) | A limited drop end to end: 400,000 units, 1.2M buyers in the first minute, one hero SKU of 50,000 units gone in 6.25 seconds. The waiting room that is a clock rather than a connection, one Redis key per SKU with its Lua, the ledger that outlives it, the expiry that releases exactly once, the T+10 second wave of abandoned holds, scalpers, and the Azure mapping with the drop calendar. Open [`azure-inventory-flow.html`](flash-sale-inventory/azure-inventory-flow.html) for the interactive request flow. |
| [matching-engine](matching-engine) | A high-frequency stock exchange matching engine for 500M daily users, 1.5B orders a day and 222k commands a second: the order book and its data structures, price-time priority, FIFO and pro-rata, IOC, FOK, stops, icebergs and auctions, the single-writer sequencer, determinism and replay, hot-hot failover, market data fan-out, geo-redundancy and the Azure deployment — with a lab whose pages call the real engine. Open the [lab](matching-engine/README.md), or read the [design](matching-engine/system-design.md) and the [deployment design](matching-engine/azure-deployment-design.md). |
| [ride-hailing](ride-hailing) | 25M trips a day for 8M drivers online: the request path second by second, the 2.5M-writes-a-second location firehose, grid/quadtree/hex indexes measured, batched dispatch with a Hungarian optimum, ETA, surge as a market, the trip state machine and its lease, the failure catalogue, cells and geo-pods, and the Azure deployment — with a live city simulation whose dispatch engine is real code. Open the [lab](ride-hailing/README.md), the [design](ride-hailing/system-design.md), the [internals](ride-hailing/internals.md), the [deployment design](ride-hailing/azure-deployment-design.md), or the [interactive request flow](ride-hailing/azure-ride-flow.html). |
| [notification-system](notification-system) | A notification platform for 150M users and 4B events/day: hybrid fan-out, consent and quiet hours, priority queues, idempotent delivery, provider quotas and outage recovery, with Java internals, an Azure deployment design and a live TypeScript lab. Open the [kit](notification-system/README.md), the [system design](notification-system/system-design.md), the [Java internals](notification-system/internals.md), the [Azure design](notification-system/azure-deployment-design.md), the [lab](notification-system/), or the [interactive flow](notification-system/azure-notification-flow.html). |
| [license-switching](license-switching) | A licence that changes while the software runs: free, read and full tiers, a server-signed Ed25519 lease with a heartbeat, a per-call gate over one immutable snapshot, and a write ticket that re-checks at commit. Complete Java 17 reference implementation, the corner cases, the scale story to ten million copies, the Azure component choices and sizing, and an interactive state machine. Open the [kit](license-switching/README.md), the [design](license-switching/system-design.md), the [Java internals](license-switching/internals.md), the [Azure deployment design](license-switching/azure-deployment-design.md), or the [explainer](license-switching/). |
| [food-delivery](food-delivery) | A DoorDash/Swiggy-class platform for 500M registered users and 40M orders on a peak day: idempotent order placement with the transactional outbox, the order state machine, kitchen queues, batched courier dispatch over a uniform geo-grid, live tracking, payments, the failure catalogue — plus a simulated live global operations dashboard, Java internals ([`FoodDeliveryEngine.java`](food-delivery/FoodDeliveryEngine.java)), the Azure geo-pod deployment with the one-dashboard telemetry pipeline, and an interactive lab. Open the [kit](food-delivery/README.md), the [design](food-delivery/system-design.md), the [lab](food-delivery/), or the [interactive flow](food-delivery/azure-food-flow.html). |
| [live-streaming](live-streaming) | Global streaming from camera to CDN, with separate billion-viewer and billion-broadcaster models, Java timing-wheel and leaderboard internals, an exact global dashboard simulator, and a staged Azure deployment guide. Open the [kit](live-streaming/README.md) or the [lab](live-streaming/). |

## The published site

GitHub Pages serves the whole repository as one static site. The root is a landing page, the labs sit under their own paths, and the interactive flow pages keep their folder names. The site is live at <https://abasetozephyr.github.io/system-design-azure/>.

Every push to `main` starts the [`pages`](.github/workflows/pages.yml) workflow. It runs `npm ci` and `npm run build`, then pushes `dist/` to the `gh-pages` branch. Pages serves that branch, so the site updates with no manual step.

If GitHub Actions cannot run, publish with one command:

```bash
npm run publish:site   # build, then push dist/ to gh-pages
```

Pages rebuilds the site from `gh-pages` in about a minute. Use **Settings → Pages → Build and deployment** to check the source: branch `gh-pages`, folder `/`.

| Page | Path |
| --- | --- |
| Landing page | `/` |
| Distributed counter lab | `/distributed-counter-lab/` |
| Rate limiter lab | `/rate-limiter/` |
| Rate limiter request flow | `/rate-limiter/azure-rate-limiter-flow.html` |
| Flash-sale inventory flow | `/flash-sale-inventory/azure-inventory-flow.html` |
| Matching engine lab | `/matching-engine/` |
| Ride-hailing lab | `/ride-hailing/` |
| Ride-hailing request flow | `/ride-hailing/azure-ride-flow.html` |
| Notification-system lab | `/notification-system/` |
| Notification request flow | `/notification-system/azure-notification-flow.html` |
| Runtime licence switching | `/license-switching/` |
| Food delivery lab | `/food-delivery/` |
| Food delivery request flow | `/food-delivery/azure-food-flow.html` |
| Global live streaming lab | `/live-streaming/` |
| Realtime leaderboard flow | `/realtime-gaming-leaderboard/azure-request-flow.html` |
| Listen | `/listen/` |

To publish a fork, push `main`. Then set **Settings → Pages → Build and deployment → Source** to **Deploy from a branch**, with branch `gh-pages` and folder `/`.

## Listen

The design docs are also narrated: one episode per chapter, the prose as written, without their tables and code.

- In the published site, [`/listen/`](https://abasetozephyr.github.io/system-design-azure/listen/) plays them, with section seek points, speed, resume and a download for offline; `/feed.xml` is the same set as a podcast feed.
- The audio is generated once by the [`narration`](.github/workflows/narration.yml) workflow and committed under `public/audio/`; [`narration/README.md`](narration/README.md) has the pipeline, the cost and the glossary.

## The labs

The repository root builds the whole static site: the landing page, the runnable labs and the interactive flow pages. The counter lab also keeps its own `package.json` and Vite config, so it still runs on its own.

`rate-limiter/simulator` is a Vite + React + TypeScript app: the full request path (WAF → gateway → limiter → Redis → origin) with the real response headers at each hop, fault injection, live charts and six challenges checked against the running fleet.

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # the whole static site in dist/, served by GitHub Pages
```

`distributed-counter-lab` carries its own `package.json` and Vite config, so it runs on its own:

```bash
cd distributed-counter-lab
npm install
npm run dev
```
