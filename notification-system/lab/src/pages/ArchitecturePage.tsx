import { useState } from 'react';

interface Component {
  id: string;
  name: string;
  role: string;
  azure: string;
  failure: string;
  x: number;
  y: number;
}

const COMPONENTS: Component[] = [
  { id: 'ingress', name: 'Ingress', role: 'AuthN/Z, throttling, tenant routing for send APIs and WebSocket upgrades', azure: 'Front Door + API Management', failure: 'Edge absorbs floods; bad tokens never reach the core', x: 8, y: 50 },
  { id: 'dispatcher', name: 'Dispatcher', role: 'Dedup check, audience resolution, preference gate, fan-out decisions, outbox write', azure: 'Container Apps (Java workers)', failure: 'Stateless; scale horizontally, poison events to DLQ', x: 28, y: 50 },
  { id: 'queue', name: 'Priority queues', role: 'P0/P1/P2 lanes per channel, scheduled delivery, retry slots and dead letters', azure: 'Service Bus topics/subscriptions', failure: 'Durable; messages survive worker and region loss', x: 48, y: 50 },
  { id: 'presence', name: 'Presence registry', role: 'user → gateway → connection, heartbeat leases, consistent-hash placement', azure: 'Redis Enterprise + Web PubSub', failure: 'Lease expiry re-routes; reconnect replays missed events', x: 48, y: 18 },
  { id: 'inbox', name: 'Inbox store', role: 'Per-user inbox rows, read state, celebrity outboxes merged on read', azure: 'Cosmos DB (partition by userId)', failure: 'Multi-region writes, point reads by partition key', x: 48, y: 82 },
  { id: 'push', name: 'Push workers', role: 'APNs / FCM batching, token-bucket quota, circuit breaker, receipt capture', azure: 'Container Apps + Key Vault', failure: 'Backoff + DLQ; health-directed retry storm control', x: 70, y: 18 },
  { id: 'email', name: 'Email / SMS', role: 'Templated transactional and marketing mail, ACS domains, suppression lists', azure: 'Azure Communication Services', failure: 'Provider queues absorb bursts; webhooks reconcile bounces', x: 70, y: 50 },
  { id: 'realtime', name: 'Realtime gateways', role: '8M concurrent sockets, fan-out to devices, resume tokens, backpressure', azure: 'Web PubSub / SignalR Service', failure: 'Sticky-by-hash placement; clients reconnect to a new gateway', x: 70, y: 82 },
  { id: 'receipts', name: 'Receipts & analytics', role: 'Delivered/read/click events, provider webhooks, funnel and SLO dashboards', azure: 'Event Hubs → Storage → Synapse', failure: 'Stream lag never blocks the send path', x: 90, y: 50 },
];

const SCENARIOS: Record<string, { title: string; steps: string[] }> = {
  transactional: {
    title: 'Transactional push, end to end',
    steps: [
      'Payment service posts event pay-8812 with idempotency key through API Management.',
      'Front Door routes to the home region; APIM authenticates the service principal and applies the per-tenant quota.',
      'Dispatcher checks the dedup window (Redis) and writes the outbox row + P1 queue message in one transaction.',
      'Preference gate: user has not opted out of push; inside quiet hours? No — enqueue now.',
      'Push worker takes a token from the APNs bucket, sends, records the receipt event to Event Hubs.',
      'Device shows the push in under 2 s p95; the ledger row (event|user|channel) is the audit trail.',
    ],
  },
  broadcast: {
    title: '30M broadcast inside one hour',
    steps: [
      'Campaign service creates a P2 broadcast; audience is snapshotted to a segment store (30M ids).',
      'Dispatcher mints 32 shard jobs by consistent hash of userId — never one hot partition.',
      'Each shard walks its slice: prefs gate (opt-outs suppressed, caps checked), then P2 lanes paced by the provider bucket.',
      'At 8,333/s sustained the campaign drains in 3,600 s; P0/P1 lanes always preempt the drain loop.',
      'Receipts stream to Event Hubs; progress dashboard shows delivered / suppressed / deferred counts.',
      'If the provider throttles, workers reschedule with backoff — throttling never burns the retry budget.',
    ],
  },
  celebrity: {
    title: 'Celebrity post (fan-out-on-read)',
    steps: [
      'Author with 12M followers posts; followers exceed the hybrid threshold.',
      'Dispatcher writes ONE row to the author outbox; no 12M inbox copies.',
      'Push workers notify only the engaged subset (recently active followers) — the rest see it in-app.',
      'Each follower’s inbox open merges celebrity outboxes they follow with their own rows.',
      'Hot outbox partitions are read-replicated; merge cost is bounded by posts-per-author.',
    ],
  },
  outage: {
    title: 'APNs outage',
    steps: [
      'Push workers see consecutive 5xx; circuit breaker opens after 5 failures for 30 s.',
      'Deliveries reschedule into the delay heap with full-jitter backoff (1s → 60s ceiling).',
      'P0 security sends fall back to SMS via ACS when push is circuit-open (policy configured per template).',
      'After 5 provider attempts a delivery is dead-lettered with full history for replay.',
      'Breaker half-opens with a single probe; success closes it and the backlog drains paced by the token bucket.',
    ],
  },
  failover: {
    title: 'Region failover',
    steps: [
      'Primary region health checks fail; Front Door health probes shift ingress to the secondary region.',
      'Service Bus geo-disaster-recovery keeps queued (not yet delivered) messages; in-flight attempts are idempotent on replay.',
      'Cosmos DB multi-region inbox is already replicated — reads continue with session consistency.',
      'Presence registry rebuilds as 8M sockets reconnect through consistent-hash placement.',
      'Dedup window is warm-restored from the ledger snapshot, so replays do not double-send.',
    ],
  },
};

export function ArchitecturePage() {
  const [selected, setSelected] = useState<Component>(COMPONENTS[1]);
  const [scenarioKey, setScenarioKey] = useState<keyof typeof SCENARIOS>('transactional');
  const scenario = SCENARIOS[scenarioKey];

  return (
    <div>
      <p className="eyebrow">Chapter 05 · Architecture</p>
      <h1>The platform as a map. Click a component; run a scenario.</h1>
      <p className="lede">
        The send path is deliberately boring: ingress, a stateless dispatcher, durable queues,
        and per-channel workers behind provider quotas. Everything clever — hybrid fan-out,
        quiet hours, backoff — lives at the edges of that spine, where a mistake cannot corrupt
        the ledger.
      </p>

      <div className="map-panel">
        <svg viewBox="0 0 100 100" className="arch-map" role="img" aria-label="Notification platform architecture map">
          {/* edges */}
          <line x1="8" y1="50" x2="28" y2="50" className="edge" />
          <line x1="28" y1="50" x2="48" y2="50" className="edge" />
          <line x1="48" y1="50" x2="70" y2="18" className="edge" />
          <line x1="48" y1="50" x2="70" y2="50" className="edge" />
          <line x1="48" y1="50" x2="70" y2="82" className="edge" />
          <line x1="48" y1="18" x2="70" y2="82" className="edge" />
          <line x1="48" y1="82" x2="70" y2="82" className="edge" />
          <line x1="70" y1="18" x2="90" y2="50" className="edge" />
          <line x1="70" y1="50" x2="90" y2="50" className="edge" />
          <line x1="70" y1="82" x2="90" y2="50" className="edge" />
          {COMPONENTS.map((c) => (
            <g key={c.id} className={selected.id === c.id ? 'node is-selected' : 'node'} onClick={() => setSelected(c)}>
              <circle cx={c.x} cy={c.y} r="4.2" />
              <text x={c.x} y={c.y + 8.5} textAnchor="middle">{c.name}</text>
            </g>
          ))}
        </svg>
        <div className="panel node-detail">
          <h3>{selected.name}</h3>
          <p>{selected.role}</p>
          <p><strong>On Azure:</strong> {selected.azure}</p>
          <p><strong>If it fails:</strong> {selected.failure}</p>
        </div>
      </div>

      <h2>Scenarios</h2>
      <div className="controls">
        {Object.entries(SCENARIOS).map(([key, s]) => (
          <button key={key} type="button" className={scenarioKey === key ? 'btn primary' : 'btn'} onClick={() => setScenarioKey(key as keyof typeof SCENARIOS)}>
            {s.title}
          </button>
        ))}
      </div>
      <div className="panel">
        <h3>{scenario.title}</h3>
        <ol className="steps">
          {scenario.steps.map((step, i) => (
            <li key={step}><span className="step-num">{i + 1}</span><span>{step}</span></li>
          ))}
        </ol>
      </div>

      <h2>Component → Azure mapping</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Component</th><th>Azure service</th><th>Why</th></tr></thead>
          <tbody>
            {COMPONENTS.map((c) => (
              <tr key={c.id}><td>{c.name}</td><td><code>{c.azure}</code></td><td>{c.failure}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
