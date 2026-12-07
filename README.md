# system-design-azure

System design walkthroughs with interactive diagrams for the Azure services that run them.

## Contents

| Folder | What it is |
| --- | --- |
| [realtime-gaming-leaderboard](realtime-gaming-leaderboard) | A 5M-player leaderboard end to end: requirements, estimation, API contracts, data model, Redis and partitioning, idempotency, code for the critical paths, and the Azure service mapping. Open [`azure-request-flow.html`](realtime-gaming-leaderboard/azure-request-flow.html) for the interactive request flow. |
| [distributed-counter-lab](distributed-counter-lab) | A 100k-user global request counter: an interactive architecture map at four scale tiers, a CRDT merge lab, and a sharding/contention lab, with the Azure service mapping. Run `npm install && npm run dev` in the folder. |
