import { useState } from 'react';

const COMPONENTS = [
  {
    need: 'Global entry, WAF, routing by city',
    service: 'Azure Front Door Premium',
    why: 'Anycast POPs terminate TLS near the rider; a city-to-region route is a config change, and a POP loss is a shift, not an outage.',
  },
  {
    need: 'API policy: JWT, per-rider quota',
    service: 'API Management + self-hosted gateway',
    why: 'Policy at the edge, and the gateway scales as a workload rather than as a shared unit.',
  },
  {
    need: 'Ride API and trip actors',
    service: 'AKS, zone-redundant node pools',
    why: 'Stateful, latency-critical, placement-sensitive: a stateful set with a lease is what a trip actor wants.',
  },
  {
    need: 'Dispatch shards and per-city rings',
    service: 'AKS, memory-optimised pool, warm standby',
    why: 'In-memory state, a promotion instead of a restart, and a blast radius of one neighbourhood.',
  },
  {
    need: 'Location ingest',
    service: 'AKS + Azure Managed Redis',
    why: '2.5M writes/s are batched, validated and written to a latest-value index; Redis is the shared cell registry and rebuild source.',
  },
  {
    need: 'Trip records',
    service: 'Azure Cosmos DB, partition cityId/tripId',
    why: 'Point reads and writes at 25M a day, multi-region inside the region quorum, residency per geo-pod.',
  },
  {
    need: 'Money',
    service: 'Azure SQL Business Critical, failover group',
    why: 'Transactions, statements and reconciliation: the ledger wants a relational store and a one-minute failover.',
  },
  {
    need: 'Event stream and rebuild source',
    service: 'Event Hubs Premium, 32 PUs, geo-DR alias',
    why: '1B events a day, partitioned by city, seven-day retention, and the replay a shard needs to come back.',
  },
  {
    need: 'Live ops and ETA curves',
    service: 'Azure Data Explorer',
    why: 'A minute-by-minute city view and a post-incident timeline, cheap enough to keep 30 days hot.',
  },
  {
    need: 'Breadcrumbs and lake',
    service: 'Blob Storage + Fabric',
    why: '48 GB a day of sampled positions, lifecycle-tiered, with deletions that can be proven.',
  },
  {
    need: 'ETA and routing',
    service: 'AKS + Azure Maps',
    why: 'A nightly graph held in-process for a 0.4 ms query, with traffic and a fallback geometric estimate.',
  },
  {
    need: 'Async: reconciler, receipts, incentives',
    service: 'Service Bus + Container Apps jobs',
    why: 'Scheduled messages and retries that survive a restart; the reconciler is why no distributed transaction is needed.',
  },
  {
    need: 'Driver offers and rider arrival',
    service: 'Notification Hubs, sharded by geo-pod',
    why: '14M devices is a registry limit before it is a send limit, so it is sharded deliberately.',
  },
  {
    need: 'Masked calls and SMS',
    service: 'Azure Communication Services',
    why: 'No real number is ever exchanged, and the safety path keeps its own provider.',
  },
  {
    need: 'Secrets and residency keys',
    service: 'Key Vault + Managed HSM per geo-pod',
    why: 'A pod’s keys never leave it; workload identity means no secret in a pod.',
  },
  {
    need: 'Observability',
    service: 'Azure Monitor + Managed Grafana + App Insights',
    why: 'One trace per trip across five services, with the successes sampled hard and the failures kept whole.',
  },
];

const FOOTPRINT = [
  {
    level: 'Geo-pod',
    count: '5 (NA, EU, LATAM, APAC, MEA)',
    contents: 'Regions, keys, on-call, data residency',
    ifLost: 'Those cities fail over to a paired pod; RPO 5 min, RTO hours',
  },
  {
    level: 'Region',
    count: '2 per pod: primary + paired',
    contents: 'AKS, Redis, Cosmos, SQL, Event Hubs, routing',
    ifLost: 'Failover in 15 min, RPO ≤ 5 min of events',
  },
  {
    level: 'Zone',
    count: '3 per region',
    contents: 'Node pools, Redis replicas, Cosmos replicas',
    ifLost: 'Re-election in 30 s, RPO 0',
  },
  {
    level: 'City ring',
    count: '4–40 shards per metro',
    contents: 'Cells, dispatch, leases, offer book',
    ifLost: 'Warm standby takes the cells in 30 s',
  },
  {
    level: 'Cell',
    count: '400k active hexagons globally',
    contents: 'Supply, demand, surge, ETA percentiles',
    ifLost: 'Rebuilt from the stream; the rides continue',
  },
];

const RUNBOOKS = [
  { id: 'R1', trigger: 'Dispatch shard wedged (no round for 10 s)', action: 'Move cells to standby, replay, restart', rto: '30 s' },
  { id: 'R2', trigger: 'City match rate < 80% for 3 min', action: 'Check supply, ingest, ETA, then surge', rto: '5 min' },
  { id: 'R3', trigger: 'Location lag p99 > 5 s', action: 'Scale ingest, shed sampling, flag degraded ETA', rto: '2 min' },
  { id: 'R4', trigger: 'Region unhealthy for 60 s', action: 'Shift traffic, promote paired region, reconcile', rto: '15 min' },
  { id: 'R5', trigger: 'Double assignment detected', action: 'Freeze the shard, audit leases, re-offer', rto: '0' },
  { id: 'R6', trigger: 'Fare mismatch > 0.5%', action: 'Freeze the rule set, recompute, refund', rto: '30 min' },
  { id: 'R7', trigger: 'Capture failures > 2%', action: 'Queue captures, extend authorisations', rto: '1 h' },
  { id: 'R8', trigger: 'Surge above cap or runaway', action: 'Clamp, alert pricing, audit the inputs', rto: '1 min' },
  { id: 'R9', trigger: 'Bad release in a city', action: 'Kill switch per feature, roll back the city', rto: '5 min' },
  { id: 'R10', trigger: 'Data-subject deletion request', action: 'Verify, run the job, prove it, log it', rto: '24 h' },
];

const SCORECARD = [
  { pillar: 'Reliability', question: 'Is every failure’s RTO measured, not asserted?', score: '4/5' },
  { pillar: 'Reliability', question: 'Is a trip in progress safe from every platform failure?', score: '5/5' },
  { pillar: 'Security', question: 'Is there standing access to positions?', score: '5/5' },
  { pillar: 'Cost', question: 'Is the largest storage line sampled and tiered?', score: '5/5' },
  { pillar: 'Operations', question: 'Is a city the canary unit?', score: '5/5' },
  { pillar: 'Operations', question: 'Is the stateful release a promotion?', score: '5/5' },
  { pillar: 'Performance', question: 'Is the ETA path optional at request time?', score: '5/5' },
  { pillar: 'Performance', question: 'Is dispatch scaling horizontal by moving state?', score: '4/5' },
];

export function AzurePage() {
  const [open, setOpen] = useState(false);

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <span className="eyebrow">Lab 06 · on Azure</span>
          <h1>The same design as a deployment</h1>
          <p className="lede">
            Every capability in the design, mapped to the service that carries it
            on Azure, with the reason it is that service and not another. The full
            argument is in the deployment design; this is the mapping a review
            reads first.
          </p>
        </div>
        <div className="head-controls">
          <button className="mini-btn" onClick={() => setOpen((value) => !value)}>
            {open ? 'Hide the reasons' : 'Show the reasons'}
          </button>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>The mapping</h3>
          <span className="panel-note">16 capabilities · one geo-pod shown</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Capability</th>
                <th>Azure service</th>
                {open ? <th>Why this one</th> : null}
              </tr>
            </thead>
            <tbody>
              {COMPONENTS.map((item) => (
                <tr key={item.need}>
                  <td>{item.need}</td>
                  <td>{item.service}</td>
                  {open ? <td className="why">{item.why}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>The footprint, level by level</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Level</th>
                  <th>Count</th>
                  <th>If it is lost</th>
                </tr>
              </thead>
              <tbody>
                {FOOTPRINT.map((item) => (
                  <tr key={item.level}>
                    <td>
                      {item.level}
                      <em className="cell-note">{item.contents}</em>
                    </td>
                    <td>{item.count}</td>
                    <td>{item.ifLost}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="panel">
          <h3>Runbooks, with their RTO</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Trigger</th>
                  <th>First action</th>
                  <th>RTO</th>
                </tr>
              </thead>
              <tbody>
                {RUNBOOKS.map((item) => (
                  <tr key={item.id}>
                    <td>{item.id}</td>
                    <td>{item.trigger}</td>
                    <td>{item.action}</td>
                    <td>{item.rto}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>Scorecard</h3>
          <span className="panel-note">two gaps with an owner, and no design flaw</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Pillar</th>
                <th>Question</th>
                <th>Score</th>
              </tr>
            </thead>
            <tbody>
              {SCORECARD.map((item) => (
                <tr key={item.question}>
                  <td>{item.pillar}</td>
                  <td>{item.question}</td>
                  <td>{item.score}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="note">
          The two gaps worth naming: region RTO is modelled rather than measured
          under a real traffic shift, and dispatch rebalancing is still an
          operator action. Both are in the plan; neither is a design flaw.
        </p>
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>Why not one SQL cluster for everything</h3>
          <p>
            A trip is a point read and a point write on a partition key, 25M times
            a day, and its availability matters more than joins. Money is the
            opposite: small, transactional, and it must reconcile. One store for
            both means the weaker requirement wins, and the ledger pays for the
            trip store's scale.
          </p>
        </div>
        <div className="panel">
          <h3>Why not only Container Apps</h3>
          <p>
            The dispatch shard is a stateful, latency-critical process with a warm
            standby, a stable identity and a promotion path. That is a stateful
            set with placement control. Stateless services run wherever is
            cheapest; the stateful core gets the control it needs.
          </p>
        </div>
      </div>
    </section>
  );
}
