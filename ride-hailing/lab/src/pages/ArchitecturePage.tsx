import { useState } from 'react';
import { EDGES, NODES, SCENARIOS, nodeById } from '../data/architecture';

const KIND_LABEL: Record<string, string> = {
  client: 'Client',
  edge: 'Edge',
  gw: 'Gateway',
  compute: 'Service',
  data: 'State',
  async: 'Async',
  ops: 'Ops',
};

function centre(id: string): { x: number; y: number } {
  const node = nodeById(id);
  if (!node) return { x: 0, y: 0 };
  return { x: node.x + node.w / 2, y: node.y + node.h / 2 };
}

export function ArchitecturePage() {
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const [stepIndex, setStepIndex] = useState(0);
  const [picked, setPicked] = useState<string>('dis');

  const scenario = SCENARIOS[scenarioIndex];
  const step = scenario.steps[stepIndex];
  const activeNodes = new Set(step.nodes);
  const activeEdges = new Set(step.edges);
  const pickedNode = nodeById(picked);

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <span className="eyebrow">Lab 04 · architecture</span>
          <h1>The platform, clickable</h1>
          <p className="lede">
            The whole design as a map: the edge, the real-time plane, the domain
            services and the record. Pick a scenario and walk it step by step, or
            click any resource to see what it does, how it scales and how it fails.
          </p>
        </div>
        <div className="head-controls">
          <button
            className="mini-btn"
            onClick={() => {
              setStepIndex(0);
              setScenarioIndex((value) => (value + 1) % SCENARIOS.length);
            }}
          >
            Next scenario
          </button>
        </div>
      </div>

      <div className="scenario-row">
        {SCENARIOS.map((item, index) => (
          <button
            key={item.name}
            className={index === scenarioIndex ? 'chip is-on' : 'chip'}
            onClick={() => {
              setScenarioIndex(index);
              setStepIndex(0);
            }}
          >
            {item.name}
          </button>
        ))}
      </div>

      <div className="arch-grid">
        <div className="panel arch-panel">
          <svg
            className="arch-map"
            viewBox="0 0 1740 900"
            role="img"
            aria-label="The ride-hailing platform: edge, real-time plane, domain and record"
          >
            {EDGES.map((edge) => {
              const a = centre(edge.a);
              const b = centre(edge.b);
              const active = activeEdges.has(edge.id);
              return (
                <g key={edge.id}>
                  <line
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    className={`arch-edge ${edge.kind}${active ? ' on' : ''}`}
                  />
                  {edge.label ? (
                    <text
                      x={(a.x + b.x) / 2}
                      y={(a.y + b.y) / 2 - 7}
                      className={active ? 'arch-edge-label on' : 'arch-edge-label'}
                    >
                      {edge.label}
                    </text>
                  ) : null}
                </g>
              );
            })}

            {NODES.map((node) => {
              const active = activeNodes.has(node.id);
              const dim = activeNodes.size > 0 && !active;
              return (
                <g
                  key={node.id}
                  className={`arch-node k-${node.kind}${active ? ' on' : ''}${dim ? ' dim' : ''}${
                    picked === node.id ? ' sel' : ''
                  }`}
                  onClick={() => setPicked(node.id)}
                  role="button"
                  aria-label={`${node.title}: ${node.sub}`}
                >
                  <rect x={node.x} y={node.y} width={node.w} height={node.h} rx={12} />
                  <title>{`${node.title} — ${node.sub}`}</title>
                  <text x={node.x + node.w / 2} y={node.y + node.h / 2 - 4}>
                    {node.title}
                  </text>
                  {active || picked === node.id ? (
                    <text x={node.x + node.w / 2} y={node.y + node.h / 2 + 20} className="sub">
                      {node.sub}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </svg>
        </div>

        <div className="panel">
          <div className="panel-head">
            <span className="eyebrow">{scenario.name}</span>
            <span className="panel-note">
              step {stepIndex + 1} / {scenario.steps.length}
            </span>
          </div>
          <p className="muted">{scenario.summary}</p>
          <h3>{step.title}</h3>
          <p>{step.text}</p>
          <dl className="kv">
            <dt>added</dt>
            <dd>{step.latency}</dd>
            <dt>state</dt>
            <dd>{step.state}</dd>
            <dt>risk</dt>
            <dd>{step.risk}</dd>
          </dl>
          <div className="step-controls">
            <button
              className="mini-btn"
              onClick={() => setStepIndex((value) => Math.max(0, value - 1))}
              disabled={stepIndex === 0}
            >
              Previous
            </button>
            <button
              className="mini-btn"
              onClick={() =>
                setStepIndex((value) => Math.min(scenario.steps.length - 1, value + 1))
              }
              disabled={stepIndex === scenario.steps.length - 1}
            >
              Next
            </button>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>{pickedNode?.title ?? 'Pick a resource'}</h3>
          <span className="panel-note">
            {pickedNode ? `${KIND_LABEL[pickedNode.kind]} · ${pickedNode.doc}` : 'click the map'}
          </span>
        </div>
        {pickedNode ? (
          <div className="explain-grid">
            <div>
              <ul className="role-list">
                {pickedNode.role.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
            <div>
              <h4>Scale</h4>
              <p>{pickedNode.scale}</p>
              <h4>Failure</h4>
              <p>{pickedNode.fail}</p>
            </div>
          </div>
        ) : (
          <p>Click any box: each one carries what it does, how it scales and how it fails.</p>
        )}
      </div>
    </section>
  );
}
