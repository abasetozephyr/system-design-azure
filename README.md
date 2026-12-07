# system-design-azure

System design walkthroughs with interactive diagrams for the Azure services that run them, and two runnable labs.

## Contents

| Folder | What it is |
| --- | --- |
| [realtime-gaming-leaderboard](realtime-gaming-leaderboard) | A 5M-player leaderboard end to end: requirements, estimation, API contracts, data model, Redis and partitioning, idempotency, code for the critical paths, and the Azure service mapping. Open [`azure-request-flow.html`](realtime-gaming-leaderboard/azure-request-flow.html) for the interactive request flow. |
| [distributed-counter-lab](distributed-counter-lab) | A 100k-user global request counter: an interactive architecture map at four scale tiers, a CRDT merge lab, and a sharding/contention lab, with the Azure service mapping. Run `npm install && npm run dev` in the folder. |
| [rate-limiter](rate-limiter) | A 40k decisions/s distributed rate limiter end to end: five algorithms and their state, leases and the computed bound on over-admission, partitioning and whales, the policy control plane, API contracts, traffic tiers, degradation, and the Azure mapping. It also carries a Well-Architected deployment design (five pillars, runbooks, module tree, scorecard). Open [`azure-rate-limiter-flow.html`](rate-limiter/azure-rate-limiter-flow.html) for the interactive request flow, or run [`simulator/`](rate-limiter/simulator) to change the design and watch it behave. |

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
