import { useMemo, useState } from 'react';
import {
  AZURE_AREAS,
  AZURE_ROWS,
  FAILOVERS,
} from '../data/azure';
import { fmtInt } from '../ui/format';

const REGION_A = [
  {
    zone: 'Zone 1',
    items: ['Gateways (AKS)', 'Sequencer + journal', 'Engine shard A'],
  },
  {
    zone: 'Zone 2',
    items: ['Hot standby', 'Market data distributors', 'Event Hubs (PTU)'],
  },
  {
    zone: 'Zone 3',
    items: ['Azure SQL primary', 'Web PubSub', 'Data Explorer'],
  },
];

const REGION_B = [
  {
    zone: 'Zone 1',
    items: ['Gateways (warm)', 'Sequencer + journal', 'Engine shard A'],
  },
  {
    zone: 'Zone 2',
    items: ['Hot standby', 'Market data distributors', 'Event Hubs (PTU)'],
  },
];

function DeploymentMap({ lost }: { lost: string | null }) {
  const regionAOpacity = lost === 'region' ? 0.25 : 1;
  return (
    <div className="map-scroll">
      <svg viewBox="0 0 1140 400" className="deploy-map" role="img" aria-label="Regional deployment">
        <defs>
          <marker id="deploy-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#5b7183" />
          </marker>
        </defs>

        <rect x={16} y={18} width={236} height={112} rx={10} className="deploy-box global" />
        <text x={32} y={42} className="deploy-title">Global</text>
        <text x={32} y={64} className="deploy-item">Front Door Premium + WAF</text>
        <text x={32} y={82} className="deploy-item">Azure DNS + Traffic Manager</text>
        <text x={32} y={100} className="deploy-item">ExpressRoute Direct (colo)</text>
        <text x={32} y={118} className="deploy-note">anycast · health probes</text>

        <line x1={252} y1={74} x2={318} y2={74} stroke="#5b7183" strokeWidth={1.5} markerEnd="url(#deploy-arrow)" />
        <line x1={252} y1={96} x2={1090} y2={96} stroke="#5b7183" strokeWidth={1.5} strokeDasharray="5 4" />
        <text x={300} y={92} className="deploy-note">health-based region routing</text>

        <g opacity={regionAOpacity}>
          <rect x={318} y={18} width={470} height={330} rx={12} className="deploy-box region" />
          <text x={336} y={42} className="deploy-title">Region A · active</text>
          {REGION_A.map((zone, index) => {
            const x = 334 + index * 150;
            return (
              <g key={zone.zone}>
                <rect x={x} y={56} width={136} height={176} rx={8} className="deploy-box zone" />
                <text x={x + 12} y={78} className="deploy-zone">{zone.zone}</text>
                {zone.items.map((item, row) => (
                  <text key={item} x={x + 12} y={100 + row * 22} className="deploy-item">
                    {item}
                  </text>
                ))}
              </g>
            );
          })}
          <rect x={334} y={248} width={436} height={80} rx={8} className="deploy-box zone" />
          <text x={346} y={270} className="deploy-zone">Post-trade &amp; operations</text>
          <text x={346} y={292} className="deploy-item">Trade capture · clearing · positions · surveillance</text>
          <text x={346} y={312} className="deploy-item">Monitor · Sentinel · Key Vault Managed HSM</text>
        </g>

        <g opacity={lost === 'region' ? 1 : 0.9}>
          <rect x={806} y={18} width={318} height={330} rx={12} className="deploy-box region" />
          <text x={824} y={42} className="deploy-title">
            Region B · {lost === 'region' ? 'promoted' : 'warm standby'}
          </text>
          {REGION_B.map((zone, index) => {
            const x = 820 + index * 148;
            return (
              <g key={zone.zone}>
                <rect x={x} y={56} width={134} height={176} rx={8} className="deploy-box zone" />
                <text x={x + 12} y={78} className="deploy-zone">{zone.zone}</text>
                {zone.items.map((item, row) => (
                  <text key={item} x={x + 12} y={100 + row * 22} className="deploy-item">
                    {item}
                  </text>
                ))}
              </g>
            );
          })}
          <text x={822} y={270} className="deploy-note">journal shipped asynchronously</text>
          <text x={822} y={292} className="deploy-note">RPO = shipping lag, in seconds</text>
          <text x={822} y={314} className="deploy-note">no orders until digest matches</text>
        </g>
      </svg>
    </div>
  );
}

export function AzurePage() {
  const [area, setArea] = useState('all');
  const [scenarioId, setScenarioId] = useState(FAILOVERS[0].id);
  const [step, setStep] = useState(0);

  const rows = useMemo(
    () => (area === 'all' ? AZURE_ROWS : AZURE_ROWS.filter((row) => row.area === area)),
    [area]
  );
  const scenario = useMemo(
    () => FAILOVERS.find((item) => item.id === scenarioId) ?? FAILOVERS[0],
    [scenarioId]
  );
  const current = scenario.steps[Math.min(step, scenario.steps.length - 1)];
  const lost =
    scenario.id === 'zone' ? 'zone' : scenario.id === 'region' ? 'region' : null;

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <div className="eyebrow">Deployment · two regions, three zones, one record</div>
          <h1>On Azure</h1>
          <p className="lede">
            The same design as a deployment: which Azure service takes each
            responsibility, what it costs, and what an operator does when it fails.
            Every row here is argued in the deployment design, and the runbooks are
            the ones on the wall during an incident.
          </p>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span className="eyebrow">The footprint</span>
          <span className="panel-note">click a runbook below to change the picture</span>
        </div>
        <DeploymentMap lost={lost} />
        <div className="legend">
          <span>
            <i style={{ background: '#3dd6d0' }} /> order path (one region, one zone)
          </span>
          <span>
            <i style={{ background: '#f5b544' }} /> journal shipping (async, RPO in seconds)
          </span>
          <span>
            <i style={{ background: '#5b7183' }} /> health and routing
          </span>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span className="eyebrow">Component mapping</span>
          <span className="panel-note">{rows.length} of {AZURE_ROWS.length} rows</span>
        </div>
        <div className="chip-row">
          <button
            type="button"
            className={`chip ${area === 'all' ? 'is-on' : ''}`}
            onClick={() => setArea('all')}
          >
            All
          </button>
          {AZURE_AREAS.map((item) => (
            <button
              key={item}
              type="button"
              className={`chip ${area === item ? 'is-on' : ''}`}
              onClick={() => setArea(item)}
            >
              {item}
            </button>
          ))}
        </div>
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Area</th>
                <th>Concern</th>
                <th>Azure service</th>
                <th>Why this one</th>
                <th>When it fails</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.concern}>
                  <td className="cell-area">{row.area}</td>
                  <td>{row.concern}</td>
                  <td>
                    <strong>{row.service}</strong>
                    <span className="cell-tier">{row.tier}</span>
                  </td>
                  <td>{row.why}</td>
                  <td>{row.failure}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span className="eyebrow">Failover runbooks</span>
          <span className="panel-note">
            RTO {scenario.rto} · RPO {scenario.rpo}
          </span>
        </div>
        <div className="chip-row">
          {FAILOVERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`chip ${scenarioId === item.id ? 'is-on' : ''}`}
              onClick={() => {
                setScenarioId(item.id);
                setStep(0);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
        <p className="panel-note">{scenario.blurb}</p>
        <div className="timeline">
          {scenario.steps.map((item, index) => (
            <button
              key={`${item.at}-${index}`}
              type="button"
              className={`timeline-step ${index === step ? 'is-on' : index < step ? 'is-done' : ''}`}
              onClick={() => setStep(index)}
            >
              <span className="timeline-at">{item.at}</span>
              <span className="timeline-text">{item.text}</span>
            </button>
          ))}
        </div>
        <div className="scenario-step" aria-live="polite">
          <span className="step-dot" />
          <p>
            <strong>{current.at}</strong> · {current.text}
          </p>
        </div>
        <div className="stat-row">
          <div className="stat" data-tone="muted">
            <span className="stat-label">Recovery time</span>
            <span className="stat-value">{scenario.rto}</span>
            <span className="stat-hint">how long clients are down, to the second</span>
          </div>
          <div className="stat" data-tone="muted">
            <span className="stat-label">Recovery point</span>
            <span className="stat-value">{scenario.rpo}</span>
            <span className="stat-hint">how much has to be re-submitted or reconciled</span>
          </div>
          <div className="stat" data-tone="good">
            <span className="stat-label">Orders lost silently</span>
            <span className="stat-value">none</span>
            <span className="stat-hint">a lost command is rejected and retried, never invisible</span>
          </div>
        </div>
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>What Azure is good at here, and what it is not</h3>
          <p>
            Azure is excellent at the parts that scale out: anycast entry, stateless
            gateways, socket fan-out, a durable log, a relational record, a query
            tier over petabytes. It is not a colocation cage: a real venue matches
            orders on hardware it can inspect, at a network distance measured in
            metres, and no public cloud region gives a member a 5 µs cross-connect.
          </p>
          <p>
            So the honest architecture is a hybrid. The matching core sits where the
            members are — colocated, on dedicated hosts — and Azure carries
            distribution, market data, risk analytics, the record and disaster
            recovery. Where a venue wants the core in Azure too, it uses Dedicated
            Host plus a proximity placement group and accepts that the client
            round trip is the internet, not a cable.
          </p>
        </div>
        <div className="panel">
          <h3>Why three zones and two regions, not the other way round</h3>
          <p>
            A zone failure is likely and cheap to survive: three copies inside a
            region, synchronous enough to keep RPO zero for every shard, and a
            capacity plan that still carries peak on two zones. A region failure is
            rare and expensive: two full footprints, an asynchronous journal, and an
            honest RPO of seconds that the runbook has to state out loud.
          </p>
          <p>
            What is not negotiable is the record. The journal and the trade capture
            are the source of truth for disputes, settlement and the regulator, so
            they are replicated and immutable. A matching engine can be rebuilt from
            them; they cannot be rebuilt from a matching engine.
          </p>
        </div>
        <div className="panel">
          <h3>The capacity plan is the recovery plan</h3>
          <p>
            The number that decides whether a zone failure is survivable is not the
            RTO — it is the headroom. If two zones carry peak after one is lost, the
            failure is a rebalance; if they do not, the recovery is a queue and a
            wave of rejections, which is the failure the design is trying to avoid.
            The same arithmetic appears on the Scale page: shards needed against
            shards running.
          </p>
          <p className="panel-note">
            {fmtInt(FAILOVERS.length)} runbooks here, and the two that get tested
            without notice are the zone loss and the journal lag.
          </p>
        </div>
      </div>
    </section>
  );
}
