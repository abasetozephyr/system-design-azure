# Distributed rate limiter — design kit

Four artefacts, one subject: how a rate limiter that sits on every request of a public API platform is designed, how the same design runs on Azure, and a lab where you can change the design and watch it behave.

| File | What it is |
| --- | --- |
| [`system-design.md`](system-design.md) | The written design: requirements, estimation, API contracts, data model, the state layer and its Lua, partitioning and whales, clocks and the bound on over-admission, five algorithms with code, traffic tiers, degradation, security, observability, the Azure mapping, failure modes, and the decisions log. |
| [`azure-deployment-design.md`](azure-deployment-design.md) | The deployment design reviewed against the five Azure Well-Architected Framework pillars: critical flows, failure mode analysis, self-preservation, redundancy, DR runbooks, Zero Trust segmentation, the cost model and unit economics, the two release trains, the per-component deployment specification, the Bicep module tree, quotas and a pillar scorecard with the checklist appendix. |
| [`azure-rate-limiter-flow.html`](azure-rate-limiter-flow.html) | A self-contained interactive diagram. One file, no dependencies, works offline. Nine scenarios animate the request path, every resource is clickable, and a capacity slider shows what each tier absorbs at different loads. |
| [`simulator/`](simulator) | A runnable lab: Vite + React + TypeScript. The full request path (WAF → gateway → limiter → Redis → origin) with the real response headers at each hop, fault injection, live charts, and six challenges checked against the running fleet. |

## Opening the lab

The lab needs Node 18 or newer, once:

```bash
npm install
npm run dev      # http://localhost:5173
```

`npm run build` writes a static site to `dist/`; `npm run preview` serves that build. In this app, a published preview runs the same build: the repository's root holds `index.html`, which loads the lab from `rate-limiter/simulator/src/main.tsx`, so a hosted preview builds and serves it without moving any source.

What to try first: press **Steady fleet**, watch the charts for ten seconds, then drag **Tenant rate** below **Decisions per second** and watch the red band grow while the origin rate stays flat. That is the limiter doing its job.

## Reading order

1. `system-design.md` §1–§5 — scope, requirements, estimation, the request paths. This is the part that survives technology changes.
2. `azure-rate-limiter-flow.html` — run "Leased allow" while reading §5.1, "Strict decision" with §5.2, and "Deny at the limiter" with §5.3.
3. `simulator/` — the same paths, but you can break them: hash the old lab, then the Challenges tab.
4. `system-design.md` §6–§11 — the contracts, the data model, the state layer and the algorithms.
5. `system-design.md` §12–§17 — what breaks at scale, and the Azure services that absorb it.
6. `azure-deployment-design.md` — the same design as a deployment: pillars, runbooks, module tree, scorecard.

## What this kit is and is not

- It is a self-consistent design: the numbers in §3 are used again in §8.7 (Redis sizing), §12 (tiers), §16.6 (cost) and in the lab's derived panel, so changing an input means redoing those.
- Prices, tiers and quotas are indicative, captured around the writing date (early 2026). Verify SKUs, limits and prices on Microsoft Learn and the Azure pricing calculator before committing to a budget.
- The code snippets are illustrative TypeScript and Lua with the real Azure SDK shapes; they are not a compiled service.
- The simulator is a **model**, not a benchmark. It runs up to 8,000 decisions/s so it stays responsive on a phone, and the design point is 40,000/s; the formulas are the same, the loop is smaller.
- The simulation's header output is faithful to the design's contract (including `Retry-After` never below 1 second), but no real gateway produced it.
