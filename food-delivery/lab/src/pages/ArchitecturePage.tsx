import { useState } from 'react';
import { ARCH_NODES, ARCH_PATHS } from '../data/architecture';

export function ArchitecturePage() {
  const [selected, setSelected] = useState('order');
  const [pathIdx, setPathIdx] = useState(0);
  const [stepIdx, setStepIdx] = useState(0);

  const path = ARCH_PATHS[pathIdx];
  const step = path.steps[Math.min(stepIdx, path.steps.length - 1)];
  const node = ARCH_NODES.find((n) => n.id === (selected || step.node)) ?? ARCH_NODES[2];
  const activeNodes = new Set(path.steps.slice(0, stepIdx + 1).map((s) => s.node));

  const choosePath = (i: number) => { setPathIdx(i); setStepIdx(0); setSelected(ARCH_PATHS[i].steps[0].node); };
  const chooseNode = (id: string) => setSelected(id);

  return (
    <div>
      <p className="eyebrow">Chapter 05 · Architecture</p>
      <h1>The whole platform, clickable.</h1>
      <p className="lede">
        Thirteen components, four walked paths. Click any component for its job, its Azure
        carrier and its failure rule; step through a path to watch a request travel.
      </p>

      <div className="controls" role="group" aria-label="Architecture paths">
        {ARCH_PATHS.map((p, i) => (
          <button key={p.title} className={i === pathIdx ? 'btn primary' : 'btn'} onClick={() => choosePath(i)}>{p.title}</button>
        ))}
      </div>

      <div className="map-panel">
        <svg className="arch-map" viewBox="0 0 1040 640" role="img" aria-label="Food delivery architecture map">
          {ARCH_NODES.map((n) => (
            <g key={n.id}>
              <circle cx={n.x} cy={n.y} r={6} fill="#f5b544" />
              <text x={n.x} y={n.y - 14} textAnchor="middle">{n.title}</text>
            </g>
          ))}
          {ARCH_NODES.map((n) => {
            const active = activeNodes.has(n.id);
            return (
              <g
                key={`node-${n.id}`}
                className={`node${n.id === selected ? ' is-selected' : ''}`}
                onClick={() => chooseNode(n.id)}
                style={{ cursor: 'pointer', opacity: active || pathIdx === -1 ? 1 : 0.85 }}
              >
                <circle cx={n.x} cy={n.y} r={active ? 30 : 24} fill={active ? 'rgba(245,181,68,0.22)' : 'rgba(19,29,51,0.9)'} stroke={active ? '#f5b544' : '#2a3c5c'} strokeWidth={active ? 2.2 : 1.2} />
                <text x={n.x} y={n.y + 4} textAnchor="middle" fontSize={11} fill="#e6eefc" fontWeight={600}>
                  {n.title.length > 14 ? `${n.title.slice(0, 13)}…` : n.title}
                </text>
                <title>{n.title} — {n.sub}</title>
              </g>
            );
          })}
        </svg>

        <div className="panel node-detail" style={{ margin: 0 }}>
          <p className="eyebrow">{path.title} · step {stepIdx + 1}/{path.steps.length}</p>
          <h3 style={{ marginTop: 0 }}>{step.title}</h3>
          <p>{step.text}</p>
          <div className="controls" style={{ marginBottom: 0 }}>
            <button className="btn" onClick={() => setStepIdx((s) => Math.max(0, s - 1))} disabled={stepIdx === 0}>Prev</button>
            <button className="btn primary" onClick={() => setStepIdx((s) => Math.min(path.steps.length - 1, s + 1))} disabled={stepIdx === path.steps.length - 1}>Next</button>
          </div>
          <hr style={{ borderColor: 'var(--line)', margin: '18px 0' }} />
          <h3 style={{ marginTop: 0 }}>{node.title}</h3>
          <p className="muted">{node.sub}</p>
          <p style={{ marginTop: 8 }}>{node.role}</p>
          <ul className="key-list">
            <li>Azure: {node.azure}</li>
            <li>Failure rule: {node.failure}</li>
          </ul>
        </div>
      </div>

      <p className="note">{path.summary} The Mermaid version of this map is at the top of <code>system-design.md</code>; the standalone <code>azure-food-flow.html</code> animates the same four paths with a capacity slider.</p>
    </div>
  );
}
