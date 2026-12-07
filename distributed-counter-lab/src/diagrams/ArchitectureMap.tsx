import { useEffect, useMemo, useRef, useState } from 'react';
import { CARD_H, CARD_W, buildLayout, type PathKey } from './architectureLayout';
import { NODE_INFO } from '../data/nodeInfo';
import type { Tier } from '../data/tiers';

interface Props {
  tier: Tier;
}

const PATH_LABELS: Record<PathKey, string> = {
  fast: 'Request + batch',
  authoritative: 'Authoritative',
  replication: 'CRDT group',
};

export function ArchitectureMap({ tier }: Props) {
  const layout = useMemo(() => buildLayout(tier), [tier]);
  const [selected, setSelected] = useState<string | null>(null);
  const [paths, setPaths] = useState<Set<PathKey>>(
    () => new Set<PathKey>(['fast']),
  );
  const [zoom, setZoom] = useState(1);

  const viewportRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(1);

  useEffect(() => {
    setSelected(null);
  }, [tier.id]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      // Allow the stage to fit narrower viewports exactly. The old 0.62
      // floor made the stage 7px wider than the viewport at 1024px, which
      // produced both scrollbars and clipped the inspector's bottom edge.
      if (width > 0) setFit(Math.max(0.55, Math.min(1, width / layout.width)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [layout.width]);

  const scale = Math.min(1.5, Math.max(0.5, fit * zoom));

  const selectedNode = layout.nodes.find((node) => node.id === selected) ?? null;
  const selectedInfo = selectedNode ? NODE_INFO[selectedNode.kind] : null;

  const focusEdges = useMemo(() => {
    if (!selected) return null;
    return new Set(
      layout.edges
        .filter((edge) => edge.from === selected || edge.to === selected)
        .map((edge) => edge.id),
    );
  }, [layout.edges, selected]);

  const focusNodes = useMemo(() => {
    if (!selected) return null;
    const ids = new Set<string>([selected]);
    for (const edge of layout.edges) {
      if (edge.from === selected && edge.to) ids.add(edge.to);
      if (edge.to === selected && edge.from) ids.add(edge.from);
    }
    return ids;
  }, [layout.edges, selected]);

  const togglePath = (path: PathKey) => {
    setPaths((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const zoomOut = () =>
    setZoom((value) => Math.max(0.8, Number((value - 0.1).toFixed(2))));
  const zoomIn = () =>
    setZoom((value) => Math.min(1.6, Number((value + 0.1).toFixed(2))));

  return (
    <div className="map-card">
      <div className="map-toolbar">
        <div className="chips" role="group" aria-label="Highlight a data path">
          {(Object.keys(PATH_LABELS) as PathKey[]).map((path) => (
            <button
              key={path}
              type="button"
              className={`chip chip--${path} ${paths.has(path) ? 'is-active' : ''}`}
              aria-pressed={paths.has(path)}
              onClick={() => togglePath(path)}
            >
              <span className="chip-dot" />
              {PATH_LABELS[path]}
            </button>
          ))}
          <button
            type="button"
            className="chip chip--ghost"
            onClick={() =>
              setPaths(new Set<PathKey>(['fast', 'authoritative', 'replication']))
            }
          >
            All paths
          </button>
        </div>
        <div className="zoom-controls" role="group" aria-label="Zoom">
          <button type="button" onClick={zoomOut} aria-label="Zoom out">
            &minus;
          </button>
          <button type="button" onClick={() => setZoom(1)}>
            Fit
          </button>
          <button type="button" onClick={zoomIn} aria-label="Zoom in">
            +
          </button>
        </div>
      </div>

      <div
        className="map-viewport"
        ref={viewportRef}
        style={{ height: layout.height * scale }}
      >
        <div
          className="map-sizer"
          style={{
            width: layout.width * scale,
            height: layout.height * scale,
          }}
        >
          <div
            className="map-stage"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `scale(${scale})`,
            }}
            onClick={() => setSelected(null)}
          >
            <svg
              className="map-svg"
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
            >
              {layout.regions.map((region) => (
                <g key={region.id}>
                  <rect
                    className="region-band"
                    x={12}
                    y={region.y - 12}
                    width={1192}
                    height={82}
                    rx={11}
                  />
                  <text className="region-label" x={28} y={region.y + 23}>
                    {region.short} · {region.name}
                  </text>
                  <text className="region-sub" x={28} y={region.y + 40}>
                    {region.city} · 3 zones
                  </text>
                </g>
              ))}

              {layout.group && (
                <g
                  className={`group-wrap ${paths.has('replication') ? 'is-on' : 'is-off'}`}
                >
                  <rect
                    className="group-box"
                    x={layout.group.x}
                    y={layout.group.y}
                    width={layout.group.w}
                    height={layout.group.h}
                    rx={13}
                  />
                  <text
                    className="group-label"
                    x={layout.group.x + 10}
                    y={layout.group.y - 7}
                  >
                    {layout.group.label}
                  </text>
                </g>
              )}

              {layout.edges.map((edge) => {
                const on = paths.has(edge.path);
                const dim = focusEdges !== null && !focusEdges.has(edge.id);
                const focus = focusEdges !== null && focusEdges.has(edge.id);
                return (
                  <g key={edge.id} className={dim ? 'is-dim' : ''}>
                    <path
                      className={[
                        'map-edge',
                        `map-edge--${edge.path}`,
                        on ? 'is-on' : 'is-off',
                        dim ? 'is-dim' : '',
                        focus ? 'is-focus' : '',
                        edge.dashed ? 'is-dashed' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      d={edge.d}
                    />
                    {edge.label && (
                      <text
                        className={`edge-label edge-label--${edge.path}`}
                        x={edge.labelX}
                        y={edge.labelY}
                        textAnchor={edge.labelAnchor ?? 'start'}
                      >
                        {edge.label}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>

            {layout.nodes.map((node) => {
              const info = NODE_INFO[node.kind];
              const dim = focusNodes !== null && !focusNodes.has(node.id);
              return (
                <button
                  key={node.id}
                  type="button"
                  className={[
                    'map-node',
                    `layer-${info.layer}`,
                    selected === node.id ? 'is-selected' : '',
                    dim ? 'is-dim' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={{
                    left: node.x,
                    top: node.y,
                    width: CARD_W,
                    height: CARD_H,
                  }}
                  aria-pressed={selected === node.id}
                  aria-label={`${info.title}. ${node.meta}. Open details.`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelected(node.id);
                  }}
                >
                  <span className="node-kicker">{info.kicker}</span>
                  <span className="node-title">{info.title}</span>
                  <span className="node-meta">{node.meta}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="map-legend">
        <span>
          <i className="swatch swatch--fast" /> request + batch
        </span>
        <span>
          <i className="swatch swatch--auth" /> authoritative
        </span>
        <span>
          <i className="swatch swatch--repl" /> CRDT group
        </span>
        <span className="legend-hint">Click any component to inspect it</span>
      </div>

      {selectedNode && selectedInfo && (
        <aside className="inspector" aria-live="polite">
          <button
            type="button"
            className="inspector-close"
            onClick={() => setSelected(null)}
            aria-label="Close component details"
          >
            ×
          </button>
          <div className={`inspector-kicker layer-text-${selectedInfo.layer}`}>
            {selectedInfo.kicker}
          </div>
          <h3>{selectedInfo.title}</h3>
          <div className="inspector-meta">
            {selectedNode.region ? `${selectedNode.region} · ` : ''}
            {selectedNode.meta}
          </div>
          <p>{selectedInfo.what}</p>
          <section>
            <h4>Why it is here</h4>
            <p>{selectedInfo.why}</p>
          </section>
          <section>
            <h4>Scale knob</h4>
            <p>{selectedInfo.knob}</p>
          </section>
          <section>
            <h4>If it fails</h4>
            <p>{selectedInfo.failure}</p>
          </section>
          {selectedInfo.limit && (
            <div className="inspector-limit">
              <strong>Limit to know</strong>
              <span>{selectedInfo.limit}</span>
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
