# Global food delivery — design kit

How a tap on **Order** becomes a confirmed kitchen ticket, a courier at the
restaurant door, and a live dot on the customer's map — for 500M registered
users, tens of millions of orders on a peak evening, and requests that can
land in any Azure region on Earth.

| File | What it is |
| --- | --- |
| [`system-design.md`](system-design.md) | The written design: requirements, estimation for 500M registered users, the domain model, every backend component, the order state machine, restaurant acceptance, courier dispatch, live tracking, payments, the failure catalogue, scaling by city/cell/region, security, SLOs and cost — with Mermaid diagrams. |
| [`internals.md`](internals.md) | The Java companion: data structures and algorithms with complexity, record and Redis key layouts, the algorithms in pseudocode, and where each one lives in the lab and in [`FoodDeliveryEngine.java`](FoodDeliveryEngine.java). |
| [`azure-deployment-design.md`](azure-deployment-design.md) | The same design on Azure: Front Door → APIM → AKS/Container Apps geo-pods, Cosmos DB / PostgreSQL, Redis, Event Hubs, Web PubSub, Azure Maps — and the global telemetry design that aggregates every region into one live operations dashboard. |
| [`azure-food-flow.html`](azure-food-flow.html) | The interactive request flow: a food order resource by resource, six scenarios (place order, dinner rush, restaurant rejects, courier declines, region failover, market outage), and a capacity what-if. No server, works offline. |
| [`FoodDeliveryEngine.java`](FoodDeliveryEngine.java) | A compile-ready, dependency-free Java 17 implementation of the hot-path structures: the grid index, the order state machine with optimistic versioning, prep-queue ETA, batched dispatch and idempotent order placement. `javac FoodDeliveryEngine.java && java FoodDeliveryEngine`. |
| [`lab/`](lab) | The runnable lab: Vite + React + TypeScript. Eight chapters whose pages call a real TypeScript engine — including the **Live dashboard** chapter, which simulates worldwide traffic (orders placed, couriers on delivery, status funnel, per-region load) ticking every second, and can inject a dinner rush, rain, or a region outage. |

## The lab

| Chapter | What you can do |
| --- | --- |
| **Overview** | The numbers the design is sized with, and the reading order. |
| **Live dashboard** | Watch simulated global traffic tick: sessions online, orders by status, couriers delivering, ETA accuracy, per-region throughput. Inject a dinner rush, rain surge or regional outage and watch the funnel answer. |
| **Order lab** | Place one order on a live city map and walk it through `placed → accepted → prep → picked_up → delivered` with the real state machine, kitchen queue and courier tracking. |
| **Dispatch** | Freeze one snapshot of ready orders and couriers and run nearest, batched-greedy and auction over the same cost matrix. |
| **Geo & ETA** | Query the grid index: candidates scanned vs returned; change traffic and watch prep + travel ETA move. |
| **Architecture** | The whole platform as a clickable map, with the order, dispatch and tracking paths. |
| **Scale** | The capacity arithmetic with sliders: orders/day, browsing ratio, courier location rate, regions and shards — checked against the design thresholds. |
| **On Azure** | Every component mapped to its Azure service and the reason, the global footprint, the one-dashboard telemetry pipeline, runbooks and the scorecard. |

### Opening it

On a laptop, from the repository root:

```bash
npm install
npm run dev      # http://localhost:5173/food-delivery/
npm run build    # dist/ with every lab
```

### Running the engine's tests

```bash
cd food-delivery/lab
npm install
npm test
npm run typecheck
```

The tests assert the invariants the design relies on: one courier per order,
no assignment outside the candidate set, only legal state transitions, a
routed ETA never beating straight-line distance, and a simulation that never
puts one courier on two orders.

## Reading order

1. `system-design.md` §1–§6 — the problem, the numbers, the components. This is the part that survives technology changes.
2. **Order lab** — run one order end to end while reading §7–§10.
3. **Live dashboard** with `system-design.md` §15 and `azure-deployment-design.md` §9 — simulated traffic here, production telemetry there.
4. `internals.md` — the same structures in Java, next to the **Dispatch** and **Geo & ETA** chapters.
5. `azure-deployment-design.md` with the **On Azure** chapter open.

## Design point and limits

The baseline is **500M registered users, 40M orders on a peak day, ~4,500
order placements/s in the dinner minute-burst, 350k couriers online at peak,
~88k location writes/s and ~2.4M orders in flight**. “500M concurrent users”
in the brief is read the honest way every large platform reads it: 500M
*registered*, with peak concurrency in the low tens of millions of sessions —
a single cluster serving half a billion simultaneous sockets is not a design,
it is a denial-of-service on yourself (§3.1 of the design).

The lab simulates small populations on a seeded fake clock. Its latency
numbers are browser measurements, labelled as such — not a benchmark of the
production budgets. Prices, SKUs and quotas are indicative (early 2026);
verify them before committing to a budget. Regulatory statements (data
residency, courier employment status, food-safety retention) are
jurisdiction-dependent and are not legal advice.
