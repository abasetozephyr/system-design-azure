const MAPPING: [string, string, string][] = [
  ['Global routing + WAF', 'Front Door Premium + WAF', 'Latency/health-based routing to the nearest pod; origin shift in <60 s'],
  ['API contract, quotas', 'API Management', 'Per-consumer rate limits; restaurant developer portal'],
  ['Compute (Java services)', 'AKS (hot tiers) / Container Apps (small pods)', 'AKS for dispatch + geo; autoscale is the cost control'],
  ['Order ledger + outbox', 'PostgreSQL Flexible Server (zone HA)', 'ACID order+outbox transaction; or Cosmos DB if you need multi-master'],
  ['Menus, fixes, leases', 'Azure Cache for Redis (clustered)', 'GEO sets, TTLs, pub/sub for tracking fan-out'],
  ['Order + location events', 'Event Hubs (partitions per city cell)', 'Replayable; consumer group per downstream'],
  ['Durable commands', 'Service Bus queues', 'Scheduled delivery + DLQ fit leases and payments'],
  ['Tracking fan-out', 'Web PubSub (or WS on AKS)', 'Managed groups per order; AKS if you need cell-topic control'],
  ['Push notifications', 'Notification Hubs → FCM/APNs', 'Per-order targeting, device churn handled'],
  ['Maps / routing', 'Azure Maps + self-hosted graph', 'Managed for the tail; own graph where qps justify'],
  ['Search', 'Azure AI Search', 'Geo-filtered restaurant & dish search'],
  ['Lake (location history)', 'ADLS Gen2 via Event Hubs capture', 'Cheap immutable history for disputes + ML'],
  ['Secrets / identity', 'Key Vault + Managed Identity, Entra ID', 'No connection strings; workload identity on AKS'],
  ['Global dashboard', 'Event Hubs → Stream Analytics → Cosmos counters', '1 s aggregates per region, exact global rollup (§9)'],
];

const SCORE = [
  ['Reliability', 'Strong', 'RPO 0 in-region; tested region promotion; shedding order protects placement.'],
  ['Security', 'Strong', 'Single public edge (Front Door/WAF), scoped per-actor tokens, PCI isolation, residency by construction.'],
  ['Cost optimization', 'Watch', 'Per-pod HA duplicates spend — the autoscaler and per-order unit metric are the controls.'],
  ['Operational excellence', 'Strong', 'One telemetry source of truth for dashboard and pager; runbooks tied to signals.'],
  ['Performance efficiency', 'Strong', 'Cache-first reads; geo-cell sharding keeps hot paths local to each pod.'],
] as const;

const RUNBOOKS: [string, string, string][] = [
  ['Pod / region loss', '≤15 min traffic shifted', 'Confirm via synthetic orders → fence old writers → promote pair → watch replication lag → replay.'],
  ['Redis cell loss', '≤5 min', 'Rebuild grid from courier re-registrations + last Event Hubs fixes; menus fall back to Postgres replica.'],
  ['Payment provider outage', 'degrade gracefully', 'Authorize-later mode: holds only, capture on recovery; never block placement.'],
  ['Dinner-rush saturation', 'shed in order', 'Throttle tracking/browsing first, scale dispatch shards, open the status page.'],
  ['Poison order event', 'isolate + replay', 'DLQ with rate-limited redrive; the ledger never moves.'],
];

export function AzurePage() {
  return (
    <div>
      <p className="eyebrow">Chapter 07 · On Azure</p>
      <h1>Geo-pods, paired regions, one dashboard.</h1>
      <p className="lede">
        The design as a deployment. Requests arrive at Front Door in any region and land in
        the nearest healthy pod; order PII never leaves its home pair; only 1-second
        aggregates flow to the central telemetry hub that feeds the single global dashboard.
      </p>

      <h2>Component → service</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Capability</th><th>Azure service</th><th>Why / trade-off</th></tr></thead>
          <tbody>
            {MAPPING.map(([cap, svc, why]) => (
              <tr key={cap}><td>{cap}</td><td>{svc}</td><td>{why}</td></tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>The one-dashboard pipeline</h2>
      <div className="panel">
        <p>
          <strong>Region emitters</strong> (sidecars + in-app metrics) export 1 s aggregates —
          sessions, placements/s, orders by state, couriers delivering, ETA error, payment
          outcomes, replication lag. <strong>Transport:</strong> each pod's Event Hubs →
          central telemetry Event Hub. <strong>Aggregation:</strong> Stream Analytics rolls
          region → global into Cosmos DB counters (additive, so exact — no sampling).
          <strong> Serving:</strong> the ops dashboard reads counters for history and Web
          PubSub for the live tick; alerts burn on the same aggregates.
        </p>
        <p style={{ marginTop: 10 }}>
          The <strong>Live dashboard</strong> chapter is this pipeline simulated in your
          browser — including the outage case, where the down region reads zero and the
          survivors absorb its share.
        </p>
      </div>

      <h2>Runbooks</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Incident</th><th>Target</th><th>First moves</th></tr></thead>
          <tbody>
            {RUNBOOKS.map(([inc, rto, moves]) => (
              <tr key={inc}><td>{inc}</td><td>{rto}</td><td>{moves}</td></tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Well-Architected scorecard</h2>
      <div className="score-list">
        {SCORE.map(([pillar, verdict, note]) => (
          <p key={pillar}><span className="badge badge-on_the_way">{verdict}</span><strong>{pillar}.</strong> {note}</p>
        ))}
      </div>

      <p className="note">
        Full detail — topology diagram, hop budgets, Bicep module tree, cost shape and rollout
        plan — is in <code>azure-deployment-design.md</code>. Prices and SKUs are indicative;
        verify them in the Azure pricing calculator before committing a budget.
      </p>
    </div>
  );
}
