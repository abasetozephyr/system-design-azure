# Runtime licence switching — free, read and full tiers

One system, three artifacts: a dependency-free Java 17 implementation of a licence that changes while the software runs, a written design with the corner cases and the scaling story, and a static page that shows the state machine and lets you push it through every transition.

| Artifact | What it covers |
| --- | --- |
| [`system-design.md`](system-design.md) | The tiers and the capability table, the runtime model, the state machine, the lease and its signature, the key-added and key-removed sequences, grace and revocation, the corner cases, the concurrency argument, scale to ten million copies, operations and trade-offs. |
| [`azure-deployment-design.md`](azure-deployment-design.md) | The Azure architecture for ten million copies: Front Door, Container Apps, Azure SQL or Cosmos DB, Managed Redis, Key Vault Managed HSM with fleet signing keys, Event Hubs, private endpoints — with the component choice, sizing, failure modes, runbooks, Well-Architected review and cost model. |
| [`internals.md`](internals.md) | The data structures, the algorithms and their costs, the object-oriented principles and the design patterns, class by class, with the parts of the Java that matter. |
| [`src/licensing/`](src/licensing) | The client-side engine: the tier table, the lease and its codec, the verifier, the store, the scheduler, the state machine, the gate and the write ticket. |
| [`src/licensing/server/`](src/licensing/server) | The trusted half: the key repository, the issuer that signs a lease, and the HTTP service on the JDK's own `com.sun.net.httpserver`. |
| [`src/licensing/demo/`](src/licensing/demo) | The product: ungated documents, the licensed decorator, the scripted life-cycle demo and the interactive console. |
| [`src/licensing/test/`](src/licensing/test) | The checks: every transition, every corner case, a concurrency test with real threads and an end-to-end test over HTTP. |
| [`index.html`](index.html) | The explainer page: the tier matrix, the state machine, the key-added and key-removed sequences, and a playground that runs the same state machine in the browser. |

## What it does

The software starts in the free version. No key is needed and nothing is installed twice.

| Key | Tier | What it unlocks |
| --- | --- | --- |
| none | `FREE` | `READ_BASIC` — the features the free version has. |
| `RD-…` | `READ` | `READ_BASIC` plus `READ_EXTENDED` — the read-only features, history and export. |
| `WR-…` | `FULL` | Everything, including `WRITE` — save, delete and every mutation. |

A key is entered while the software runs. The client asks the licence server, the server answers with a **signed lease**, the client verifies the signature against its pinned public key, and only then does it publish the new tier. Every gated call reads the current tier at the moment of the call, so the next call after the switch already uses it. There is no restart, no reload and no second process.

Removing the key, or the key being revoked, expiring or being refused, drops the software back to free at the next check. Writes are blocked immediately; data the user already has is never deleted.

## Run it

Compile everything with nothing but a JDK 17 or newer:

```bash
cd license-switching
javac --release 17 -d out $(find src -name '*.java')
```

The whole life cycle, in one run, on a manual clock:

```bash
java -cp out licensing.demo.RuntimeSwitchDemo
```

It prints the tier changes as they happen: free, a read key, a write key swapped in, removal, a network outage into grace and expiry, a revocation in the middle of a write, and a rolled-back clock.

The checks:

```bash
java -cp out licensing.test.LicenseTestMain
```

It prints one line per group and exits non-zero when a check fails. The CI job [`.github/workflows/license-check.yml`](../.github/workflows/license-check.yml) runs exactly this.

The server and the console, in two terminals:

```bash
java -cp out licensing.server.LicenseServer 8080
java -cp out licensing.demo.LicenseConsole
```

The server prints the demo keys and writes its public key to `keys/dev-public.key`; the console reads that file, keeps its lease in `licence.state`, and switches tier as you type `add`, `remove`, `beat`, `state`, `save`. The console's documents are in memory, so they start empty on every run; the **licence** is what persists.

| Key | What it is |
| --- | --- |
| `RD-4Q7M-9XKT-2V8B` | A read key. |
| `WR-7H2D-5NQP-8Z3F` | A write key. |
| `WR-2R6V-8KQN-4L7P` | A second write key, for the key-swap test. |
| `WR-9J4T-2MWX-6R5C` | A revoked write key. |
| `RD-3B8N-1KQZ-7T6M` | A read key past its own expiry. |
| `WR-5C9K-3VQN-7M2T` | A well-formed key the server never issued. |

The explainer page is part of the repository's static site:

```bash
cd ..
npm install
npm run dev     # http://localhost:5173/license-switching/
```

The page does not call the Java server. It is an explanation and a simulation of the same state machine in browser JavaScript, so it works offline and needs no backend.

## Reading order

1. Read `system-design.md` §§1–4 for the requirements, the tier model and the runtime model.
2. Open the explainer page's **State machine** and press the buttons as you read §§5–7.
3. Read §§8–10 for grace, revocation, the network and the clock, then try the playground.
4. Read `internals.md` for the data structures, the patterns and the cost of a check.
5. Read §§11–13 for scale, operations and the trade-offs.
6. Read [`azure-deployment-design.md`](azure-deployment-design.md) for the component choices, the signing arrangement at 463 heartbeats a second, the sizing and the runbooks.

## Design point and limits

The baseline is a desktop and server software product with an online activation, a 24-hour lease, a 6-hour heartbeat and a 72-hour grace window. The server is stateless behind a load balancer, and the numbers for ten million copies are in `system-design.md` §12; they are a design target, not a measurement.

The Java here is complete and runs, and it is a reference implementation rather than a hardened binary: it uses the JDK's HTTP server and an in-memory key repository, it signs with a key it generates at startup, and it hard-codes the demo keys. Production needs an HSM or Key Vault for signing, a real key database, authenticated activation, device-seat limits, TLS pinning, rate limits and release signing. Those are designed in the document and deliberately not built here.
