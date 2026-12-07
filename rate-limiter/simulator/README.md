# Rate limiter lab

A hands-on model of the full request path in [`../system-design.md`](../system-design.md): WAF → gateway → limiter → Redis → origin, with the response headers each tier would emit, fault injection, and six challenges checked against the running fleet.

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # static site in dist/ at the repository root
npm run preview    # serve that build
npm run typecheck  # tsc --noEmit
```

Node 18 or newer. No other dependency than React: the charts are hand-drawn SVG, so the install stays small and the build stays quick.

## The three tabs

**Lab** — the request path live: a fleet of limiter pods holding leases, a Redis authority, and an origin behind a bounded concurrency limit. Charts show decisions (allowed in green, denied in red) and Redis ops. The trace list keeps a sample of recent decisions; open one to see every hop with its latency and the headers as they would appear on the wire.

**One request** — send a single decision through the running fleet and read the status line, the headers and the body. Mark it strict to pay the Redis round trip, and drag the cost to send a weighted request (bytes, tokens, a batch).

**Challenges** — six configurations that teach the six claims of the design:

| # | What it teaches | Where it comes from |
| --- | --- | --- |
| 1–2 | A fixed window admits twice its limit across a boundary; GCRA has no boundary | §11.2, §11.6 |
| 3 | The lease makes over-admission a computed bound, not a hope | §10.2 |
| 4 | 95% of decisions must never touch Redis | §12.1, §3.2 |
| 5 | A deny that still reaches the origin has already failed | §5.3 |
| 6 | Fail open with a cap, fail closed for quota and money | §13.3, §13.4 |

## Controls worth finding

- **Algorithm** — GCRA (the default), token bucket, sliding window counter, fixed window. Switch to `fixedWindow` with a 100/s key limit and watch challenge 1 pass.
- **Lease TTL** and **limiter pods** — the two knobs of the over-admission bound. The derived panel shows the worst case in seconds of the tenant's contract, and turns red above two seconds.
- **Gateway replicas** and **gateway plan** — tier 1 counts per replica, so the fleet admits `replicas × plan`; the hint under the slider says so.
- **Redis down** — leases keep serving, strict routes fail closed, and the emergency cap bounds what is admitted.
- **Distinct caller IPs** — drop it to 20 at high load and tier 0 does the work, which is the cheapest place to refuse a request.
- **Clock skew** — local cells run on the pod clock; the scripts clamp a rewound cell so a skew cannot mint capacity.

## How the engine is built

```
src/engine/
  types.ts        config, trace and metrics shapes
  rng.ts          seeded PRNG, a power-law tenant distribution, Poisson arrivals
  algorithms.ts   GCRA, token bucket, sliding window counter, fixed window + a boundary probe
  headers.ts      the exact header lines a hop emits
  sim.ts          the fleet: pods, leases, local cells, gateway counters, WAF windows, origin
  presets.ts      the eight starting points
  challenges.ts   the six checks, evaluated against the live fleet
src/ui/           Topology, Charts, Controls, TraceInspector, RequestBuilder, Challenges
```

The engine is deterministic: the same seed and the same config produce the same run, which is what makes a challenge checkable rather than a matter of opinion. It is a model of the design's claims, not a benchmark of Redis or of Front Door.
