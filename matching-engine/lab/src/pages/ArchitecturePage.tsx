import { useEffect, useMemo, useState } from 'react';
import {
  EDGES,
  NODES,
  SCENARIOS,
  TIERS,
  nodeById,
  type EdgeSpec,
  type NodeSpec,
} from '../data/architecture';

const BOX_W = 180;
const BOX_H = 48;

const EDGE_COLOURS: Record<EdgeSpec['kind'], string> = {
  hot: '#3dd6d0',
  'market-data': '#6aa8ff',
  private: '#a78bfa',
  replication: '#f5b544',
  'off-path': '#5b7183',
};

function nodeCentre(node: NodeSpec): { x: number; y: number } {
  return { x: node.x + BOX_W / 2, y: node.y + BOX_H / 2 };
}

function shorten(
  from: { x: number; y: number },
  to: { x: number; y: number }
): { x1: number; y1: number; x2: number; y2: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.max(1, Math.hypot(dx, dy));
  const insetX = (dx / length) * 34;
  const insetY = (dy / length) * 20;
  return {
    x1: from.x + insetX,
    y1: from.y + insetY,
    x2: to.x - insetX,
    y2: to.y - insetY,
  };
}

function MapCanvas({
  active,
  selected,
  onSelect,
}: {
  active: Set<string>;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="map-scroll">
      <svg viewBox="0 0 1140 500" className="arch-map" role="img" aria-label="Trading venue architecture">
        <defs>
          {(Object.keys(EDGE_COLOURS) as EdgeSpec['kind'][]).map((kind) => (
            <marker
              key={kind}
              id={`arrow-${kind}`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill={EDGE_COLOURS[kind]} />
            </marker>
          ))}
        </defs>

        {TIERS.map((tier) => (
          <g key={tier.label}>
            <text x={tier.x} y={30} className="map-tier">
              {tier.label}
            </text>
            <text x={tier.x} y={44} className="map-tier-note">
              {tier.note}
            </text>
          </g>
        ))}

        {EDGES.map((edge) => {
          const from = nodeById(edge.from);
          const to = nodeById(edge.to);
          if (!from || !to) return null;
          const path = shorten(nodeCentre(from), nodeCentre(to));
          const live = active.has(edge.from) && active.has(edge.to);
          return (
            <line
              key={`${edge.from}-${edge.to}`}
              x1={path.x1}
              y1={path.y1}
              x2={path.x2}
              y2={path.y2}
              stroke={EDGE_COLOURS[edge.kind]}
              strokeOpacity={live ? 0.95 : 0.16}
              strokeWidth={live ? 2 : 1}
              strokeDasharray={edge.kind === 'off-path' || edge.kind === 'replication' ? '5 4' : undefined}
              markerEnd={`url(#arrow-${edge.kind})`}
            />
          );
        })}

        {NODES.map((node) => {
          const isActive = active.has(node.id);
          return (
            <g
              key={node.id}
              className={`map-node ${isActive ? 'is-active' : ''} ${selected === node.id ? 'is-selected' : ''}`}
              onClick={() => onSelect(node.id)}
              role="button"
              tabIndex={0}
            >
              <rect x={node.x} y={node.y} width={BOX_W} height={BOX_H} rx={8} />
              <text x={node.x + 12} y={node.y + 20} className="map-label">
                {node.label}
              </text>
              <text x={node.x + 12} y={node.y + 36} className="map-azure">
                {node.azure.length > 30 ? `${node.azure.slice(0, 29)}…` : node.azure}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function ArchitecturePage() {
  const [scenarioId, setScenarioId] = useState(SCENARIOS[0].id);
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [selected, setSelected] = useState<string | null>('engineA');

  const scenario = useMemo(
    () => SCENARIOS.find((item) => item.id === scenarioId) ?? SCENARIOS[0],
    [scenarioId]
  );
  const current = scenario.steps[Math.min(step, scenario.steps.length - 1)];
  const active = useMemo(() => new Set(current.nodes), [current]);
  const node = selected ? nodeById(selected) : undefined;

  useEffect(() => {
    setStep(0);
    setPlaying(false);
  }, [scenarioId]);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setStep((previous) => Math.min(previous + 1, scenario.steps.length - 1));
    }, 3200);
    return () => window.clearInterval(timer);
  }, [playing, scenario.steps.length]);

  useEffect(() => {
    if (playing && step >= scenario.steps.length - 1) setPlaying(false);
  }, [playing, step, scenario.steps.length]);

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <div className="eyebrow">Interactive · click a component, run a scenario</div>
          <h1>The venue, end to end</h1>
          <p className="lede">
            One box is one responsibility. The trading core is small and stateful; the
            edge and the data tier are large and replaceable. Run a scenario to see
            the path, then click any box for its Azure service, its protocol, its
            latency budget and how it fails.
          </p>
        </div>
        <div className="head-controls">
          <label className="field">
            <span>Scenario</span>
            <select value={scenarioId} onChange={(event) => setScenarioId(event.target.value)}>
              {SCENARIOS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="mini-btn" onClick={() => setPlaying(!playing)}>
            {playing ? 'Pause' : 'Play'}
          </button>
        </div>
      </div>

      <div className="panel">
        <div className="scenario-head">
          <div>
            <span className="eyebrow">{scenario.label}</span>
            <p className="panel-note">{scenario.blurb}</p>
          </div>
          <div className="scenario-nav">
            <button
              type="button"
              className="mini-btn"
              onClick={() => setStep(Math.max(0, step - 1))}
              disabled={step === 0}
            >
              Prev
            </button>
            <span className="step-counter">
              {step + 1} / {scenario.steps.length}
            </span>
            <button
              type="button"
              className="mini-btn"
              onClick={() => setStep(Math.min(scenario.steps.length - 1, step + 1))}
              disabled={step >= scenario.steps.length - 1}
            >
              Next
            </button>
          </div>
        </div>

        <MapCanvas active={active} selected={selected} onSelect={setSelected} />

        <div className="scenario-step" aria-live="polite">
          <span className="step-dot" />
          <p>{current.text}</p>
        </div>
        <div className="legend">
          <span>
            <i style={{ background: EDGE_COLOURS.hot }} /> order path
          </span>
          <span>
            <i style={{ background: EDGE_COLOURS['market-data'] }} /> market data
          </span>
          <span>
            <i style={{ background: EDGE_COLOURS.private }} /> private circuit
          </span>
          <span>
            <i style={{ background: EDGE_COLOURS.replication }} /> replication
          </span>
          <span>
            <i style={{ background: EDGE_COLOURS['off-path'] }} /> off the hot path
          </span>
        </div>
      </div>

      <div className="component-grid">
        <div className="panel component-card">
          <div className="panel-head">
            <span className="eyebrow">{node ? node.tier : 'Component'}</span>
            <span className="panel-note">click the map</span>
          </div>
          {node ? (
            <>
              <h3>{node.label}</h3>
              <dl className="detail-list">
                <div>
                  <dt>Azure</dt>
                  <dd>{node.azure}</dd>
                </div>
                <div>
                  <dt>Role</dt>
                  <dd>{node.role}</dd>
                </div>
                <div>
                  <dt>Protocol</dt>
                  <dd>{node.protocol}</dd>
                </div>
                <div>
                  <dt>Latency budget</dt>
                  <dd>{node.latency}</dd>
                </div>
                <div>
                  <dt>When it fails</dt>
                  <dd>{node.failure}</dd>
                </div>
              </dl>
            </>
          ) : (
            <p className="panel-note">Select a component on the map.</p>
          )}
        </div>

        <div className="panel">
          <h3>Reading this map</h3>
          <p>
            The hot path is four hops wide: gateway, risk, sequencer, engine. Every
            one of them is inside the same region and, for a colocated client, inside
            the same building. Everything else — capture, clearing, surveillance,
            analytics — is off the hot path on purpose, and a delay there is a
            delay in the record, not in the market.
          </p>
          <p>
            The edge is where the internet is. It is stateless, it scales out, and it
            is allowed to be a hundred times slower than the engine because it does
            not hold a book. The data tier is where the volume is: market data
            fan-out to every watchlist dwarfs order entry by orders of magnitude.
          </p>
          <p className="panel-note">
            This is a public-market design. A real exchange also runs matching in a
            colo data centre next to its members, with Azure carrying distribution,
            analytics and disaster recovery. The split is honest in §19 of the design
            document.
          </p>
        </div>
      </div>
    </section>
  );
}
