# Flash-sale inventory — design kit

Two deliverables, one subject: how a drop's inventory and reservation path is designed **and** how the same design runs on Azure.

| File | What it is |
| --- | --- |
| [`system-design.md`](system-design.md) | The written design: requirements, estimation, the queue that is a clock, a reservation contract, the ledger schema, the Redis layout and its Lua, the hot-key ceiling and the bucket arithmetic, the two sources of truth, the expiry, working code for the critical paths, traffic, degradation, security and scalpers, observability, the Azure mapping and the drop calendar. |
| [`azure-inventory-flow.html`](azure-inventory-flow.html) | A self-contained interactive diagram. One file, no dependencies, works offline. Eleven scenarios animate the drop: the page at T−5 s, the queue as a clock, the atomic reservation, payment and confirmation, the hold that expires, sold out, the 6.25-second burst, the T+10 cliff, a Redis failover, scalpers, and a restock. Every resource is clickable, and a capacity slider shows what each tier absorbs at different arrival rates. |

## How to open the diagram

- **On the phone**: in the Files tab, open `azure-inventory-flow.html` — it previews in place. Nothing to install, no build step, no network calls.
- **On a laptop**: double-click the file, or serve the folder (`npx serve .`) and open it in a browser.
- **On GitHub**: the HTML downloads rather than renders; use the Mermaid diagrams inside `system-design.md` for the quick read, or enable GitHub Pages for this folder to get the interactive version on the web.

Controls: **Play / Next / Prev**, the scenario list on the left, click a node for the resource card, scroll to zoom, drag to pan, arrow keys and space for steps.

## Reading order

1. `system-design.md` §1–§5 — scope, requirements, estimation, architecture, paths. This is the part that survives technology changes.
2. `azure-inventory-flow.html` — run "Page read at T−5 s" while reading §5.1, "The queue is a clock" with §5.2, "Reserve a unit" with §5.3, and "Pay and confirm" with §5.4.
3. `system-design.md` §6–§11 — the contracts, the ledger, the Lua and the code you would actually write.
4. `system-design.md` §12–§17 — what breaks at scale, what the drop calendar has to absorb, and the Azure services that take it.
5. `system-design.md` §17–§19 — failure modes, the same architecture for seats, codes, slots and supply, and the decisions log.

Then run the other scenarios, in this order: "6.25 seconds: the burst", "The hold that expires", "The T+10 cliff", "Redis failover mid-drop". Those four are the design's real risk, and none of them is the spike everybody expects.

## What this kit is and is not

- It is a self-consistent design: the numbers in §3 are used again in §8 (the state layer), §9 (the ceiling and the buckets), §12 (the queue and the calendar), §16.6 (cost) and in the diagram's capacity panel, so changing an input means redoing those.
- Prices, tiers and quotas are indicative, captured around the writing date (early 2026). Verify SKUs, limits and prices on Microsoft Learn and the Azure pricing calculator before committing to a budget.
- The code snippets are illustrative TypeScript, Lua and T-SQL with the real Azure shapes; they are not a compiled service. The Lua is written to be run as it stands, and the invariants it states are the ones the design depends on.
- The diagram is a **model**, not a measurement. The arrival rates, unit counts and latencies are the design point; the queue, the counter and the ledger behave as described, but the numbers are arithmetic, not telemetry.
- It is not a recommendation to run a limited edition on any particular stack. The two ideas worth carrying to another system are the queue that is a clock rather than a connection (§5.2) and the ordering that replaces a distributed transaction (§10.2).
