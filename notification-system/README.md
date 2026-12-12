# Notification system at scale — design kit

One system, four artifacts: the architecture and capacity design, a Java walkthrough of the data structures, an Azure deployment design, and a runnable TypeScript simulator whose pages call the same pipeline engine they explain.

| Artifact | What it covers |
| --- | --- |
| [`system-design.md`](system-design.md) | Requirements and SLOs, capacity math, API contracts, event and delivery models, hybrid fan-out, preference enforcement, durable queues, provider controls, delivery semantics, regional recovery, operations and trade-offs. |
| [`internals.md`](internals.md) | Data structures, operation costs, algorithms and invariants, with a compile-ready Java 17 implementation in [`NotificationEngine.java`](NotificationEngine.java). |
| [`azure-deployment-design.md`](azure-deployment-design.md) | Azure component mapping, trust boundaries, failure analysis, Well-Architected review, rollout plan, runbooks and an indicative cost model. |
| [`azure-notification-flow.html`](azure-notification-flow.html) | A dependency-free interactive architecture flow with five scenarios, clickable components, step controls and a capacity slider. Works offline. |
| [`lab/`](lab) | Seven chapters: send, fan-out, queues and retries, internals, architecture, scale and Azure. The pages use the deterministic TypeScript engine under `lab/src/engine`. |

## Opening the lab

From the repository root:

```bash
npm install
npm run dev      # http://localhost:5173/notification-system/
npm run build    # builds the complete static site into dist/
```

Open the standalone request flow at `/notification-system/azure-notification-flow.html` on the site. The page is plain HTML, CSS and JavaScript; it has no server or external dependency.

The lab's engine tests and typecheck can be run separately:

```bash
cd notification-system/lab
npm install
npm test
npm run typecheck
```

## Reading order

1. Read `system-design.md` §§1–5 for the problem, requirements, load and architecture.
2. Run the **Send lab** while reading §§6–7 and §§9–11. Try a duplicate event, a quiet-hours deferral and a provider outage.
3. Run **Fan-out** with §8, then **Queues & retries** with §10; read `internals.md` with the **Internals** lab open.
4. Use the architecture flow for the transactional, broadcast, celebrity, provider-outage and region-failover paths; compare its steps with §§4, 7 and 13.
5. Read `azure-deployment-design.md` beside the lab's **On Azure** page, then change the inputs on **Scale**.

## Design point and limits

The baseline is 150M registered users, 40M DAU, 4B logical events/day, 1.2B push handoffs/day, 2.6B inbox writes/day, 8M concurrent real-time connections and a 30M-recipient campaign that drains within an hour. These are explicit design inputs, not measurements or a claim of production readiness. Provider quotas, Azure SKUs, service limits and prices change; validate them in the target subscription and the Azure pricing calculator before committing to a deployment.

The lab uses small deterministic populations and a fake clock so the algorithms are easy to inspect. It is an executable model, not a benchmark, and it does not send real notifications.
