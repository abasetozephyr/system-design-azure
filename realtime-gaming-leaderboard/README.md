# Real-time gaming leaderboard — design kit

Two deliverables, one subject: how a real-time leaderboard is designed **and** how the same design runs on Azure.

| File | What it is |
| --- | --- |
| [`system-design.md`](system-design.md) | The written design: requirements, estimation, API contracts, DDL, Redis layout, partitioning, idempotency, working code for the critical paths, traffic handling, reliability, security, observability, and the Azure service mapping with deployment and CI/CD. |
| [`azure-request-flow.html`](azure-request-flow.html) | A self-contained interactive diagram. One file, no dependencies, works offline. Shows every Azure resource in the request path and animates the traffic: step through a request, switch between scenarios (cold visit, cache hit, score submit, async propagation, thundering herd, failover, attack, season reset), click any resource for its service, tier, scaling knob and failure mode, and drag a traffic slider to see what the architecture does at 1k vs 40k requests/second. |

## How to open the diagram

- **On the phone**: in the Files tab, open `azure-request-flow.html` — it previews in place. Nothing to install, no build step, no network calls.
- **On a laptop**: double-click the file, or serve the folder (`npx serve .`) and open it in a browser.
- **On GitHub**: the HTML downloads rather than renders; use the Mermaid diagrams inside `system-design.md` for the quick read, or enable GitHub Pages for this folder to get the interactive version on the web.

Controls: **Play / Next / Prev**, the scenario list on the left, click a node for the resource card, scroll to zoom, drag to pan, arrow keys and space for steps.

## Reading order

1. `system-design.md` §1–§5 — scope, requirements, estimation, architecture. This is the part that survives technology changes.
2. `azure-request-flow.html` — run the "Cold first visit" scenario end to end while reading §5.1. Then "Score submit" with §5.2, and "Async propagation + live push" with §5.3.
3. `system-design.md` §6–§11 — the contracts and code you would actually write.
4. `system-design.md` §12–§16 — what breaks at scale, and the Azure services that absorb it.
5. `system-design.md` §17–§19 — failure modes, the same architecture for chat/feed/video, and the decisions log.

## What this kit is and is not

- It is a realistic, self-consistent design: the numbers in §3 are used again in §8 (Redis sizing), §12 (autoscaling) and §16 (cost), so changing an input means redoing those.
- Prices and service tiers are indicative, captured around the writing date (early 2026). Verify SKUs, limits and prices on Microsoft Learn and the Azure pricing calculator before you commit to a budget.
- The code snippets are illustrative TypeScript with the real Azure SDK shapes; they are not a compiled project.
