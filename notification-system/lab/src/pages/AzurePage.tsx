import { Stat } from '../ui/Stat';

const MAPPING: [string, string, string, string][] = [
  ['Edge ingress & WAF', 'Front Door + API Management', 'JWT/OIDC service auth, per-tenant quotas, regional health-shift', 'Edge flood never reaches workers'],
  ['Send API & dispatcher', 'Container Apps (Java 21, virtual threads)', 'Stateless scale-out; outbox transaction needs a relational store', 'Autoscale; poison events → DLQ with replay tooling'],
  ['Transactional outbox + ledger', 'Azure SQL / PostgreSQL Flexible Server', 'event|user|channel ledger is the durable dedup backstop', 'Point-in-time restore; ledger is append-only'],
  ['Priority queues', 'Service Bus (Standard/Premium namespaces)', 'P0/P1/P2 topics, scheduled enqueue, dead-letter, geo-DR pairing', 'Geo-DR keeps unacked messages; replays are idempotent'],
  ['Presence & dedup cache', 'Redis Enterprise (active–active)', 'user→gateway leases, bounded dedup window, token buckets', 'Lease TTL re-routes; ledger rebuilds the window'],
  ['Inbox & preferences', 'Cosmos DB (partition by userId)', 'Point reads by partition key; 2.6B writes/day needs elastic throughput', 'Multi-region writes; hot partition = celebrity outbox, read-replicated'],
  ['Realtime sockets', 'Web PubSub / SignalR Service', 'Managed WebSocket scale units to 8M connections; resume tokens', 'Client reconnect + replay; gateway loss is silent to senders'],
  ['Push delivery', 'Container Apps workers → APNs/FCM direct', 'Direct keeps per-device error fidelity; compare Notification Hubs in azure-deployment-design.md §3.1', 'Backoff/jitter + circuit breaker + DLQ; P0 falls back to SMS'],
  ['Email & SMS', 'Azure Communication Services', 'Managed domains/SPF/DKIM, suppression lists, bounce webhooks', 'Provider queue absorbs bursts; webhooks reconcile'],
  ['Templates & assets', 'Blob Storage + Front Door CDN', 'Versioned templates per locale, signed URLs for media', 'Immutable versions; rollback is a pointer move'],
  ['Secrets & config', 'Key Vault + App Configuration', 'APNs keys, provider credentials, feature flags for fan-out thresholds', 'Managed identity everywhere; no connection strings'],
  ['Telemetry', 'Application Insights + Log Analytics + Event Hubs', 'Per-delivery trace ids; SLO dashboards on enqueue→handoff p95', 'Stream lag never blocks sends; alerts on DLQ depth'],
];

const RUNBOOKS: [string, string, string][] = [
  ['RB-01', 'APNs/FCM 5xx storm', 'RTO 5 min · RPO 0'],
  ['RB-02', 'Service Bus namespace saturation', 'RTO 15 min · RPO 0'],
  ['RB-03', 'Region evacuation', 'RTO 30 min · RPO ≤ 60 s'],
  ['RB-04', 'DLQ growth / poison-pill replay', 'RTO 20 min · RPO 0'],
  ['RB-05', 'Celebrity hot partition', 'RTO 10 min · RPO 0'],
];

export function AzurePage() {
  return (
    <div>
      <p className="eyebrow">Chapter 07 · On Azure</p>
      <h1>Every component, mapped — with the reason and the failure mode.</h1>
      <p className="lede">
        The deployment design, <code>azure-deployment-design.md</code>, reviews this footprint
        against the five Well-Architected pillars. Prices and quotas there are indicative and
        labelled as such; verify on the Azure pricing calculator before budgeting.
      </p>

      <div className="stat-grid">
        <Stat label="Regions" value="2 active" hint="primary + paired failover" />
        <Stat label="Queue fabric" value="Service Bus" hint="geo-DR paired namespaces" />
        <Stat label="Inbox store" value="Cosmos DB" hint="partition by userId" />
        <Stat label="Realtime" value="Web PubSub" hint="8M concurrent sockets" tone="warn" />
      </div>

      <h2>Component mapping</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Component</th><th>Azure service</th><th>Reason</th><th>Failure mode carried</th></tr></thead>
          <tbody>
            {MAPPING.map(([component, service, reason, failure]) => (
              <tr key={component}>
                <td>{component}</td><td><code>{service}</code></td><td>{reason}</td><td>{failure}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Runbooks</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Runbook</th><th>Scenario</th><th>Target</th></tr></thead>
          <tbody>
            {RUNBOOKS.map(([id, scenario, target]) => (
              <tr key={id}><td><code>{id}</code></td><td>{scenario}</td><td>{target}</td></tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Scorecard (summary)</h2>
      <div className="panel">
        <ul className="score-list">
          <li><span className="badge badge-delivered">pass</span> Reliability — durable queues, idempotent replays, DLQ with replay tooling, paired-region geo-DR.</li>
          <li><span className="badge badge-delivered">pass</span> Security — Zero Trust: managed identity, private endpoints, Key Vault-held provider keys, APIM-authenticated senders.</li>
          <li><span className="badge badge-delivered">pass</span> Cost optimization — SMS only as P0 fallback; email via ACS at bulk rates; Cosmos autoscale on inbox throughput.</li>
          <li><span className="badge badge-delivered">pass</span> Operational excellence — per-delivery trace ids, SLO burn alerts, five rehearsed runbooks.</li>
          <li><span className="badge badge-delivered">pass</span> Performance efficiency — hybrid fan-out caps write amplification; provider budgets enforced by token buckets, not hope.</li>
        </ul>
      </div>
      <p className="note">
        Two decisions deserve a second look before you copy this footprint: direct APNs/FCM
        (vs Notification Hubs) and Web PubSub vs self-hosted gateways. The trade-offs are in
        <code>azure-deployment-design.md</code> §3.1.
      </p>
    </div>
  );
}
