import { useMemo, useState } from 'react';
import { CITY, distance } from '../engine/city';
import { GridIndex, HexIndex, QuadTree, hexCorners, hexFromPoint } from '../engine/geo';
import { Rng } from '../engine/rng';
import { fmtInt, fmtMs, fmtPct } from '../ui/format';
import { Stat } from '../ui/Stat';

interface IndexResult {
  name: string;
  structure: string;
  buildMs: number;
  avgScanned: number;
  avgCells: number;
  avgFound: number;
  avgQueryMs: number;
  detail: string;
}

interface Snapshot {
  points: { id: number; x: number; y: number }[];
  centre: { x: number; y: number };
  results: IndexResult[];
  radius: number;
}

function build(pointCount: number, radius: number, seed: number, cellSize: number): Snapshot {
  const rng = new Rng(seed);
  const points = Array.from({ length: pointCount }, (_, id) => ({
    id,
    x: rng.range(0, CITY.width),
    y: rng.range(0, CITY.height),
  }));

  const grid = new GridIndex(cellSize);
  const tree = new QuadTree(CITY.width, CITY.height);
  const hex = new HexIndex(220);
  const queries = Array.from({ length: 120 }, () => ({
    x: rng.range(radius, CITY.width - radius),
    y: rng.range(radius, CITY.height - radius),
  }));

  const buildStart = performance.now();
  for (const point of points) {
    grid.upsert(point.id, { x: point.x, y: point.y });
    tree.insert(point.id, { x: point.x, y: point.y });
    hex.upsert(point.id, { x: point.x, y: point.y });
  }
  const buildMs = performance.now() - buildStart;

  const measure = (name: string, structure: string, detail: string, query: (q: { x: number; y: number }) => { ids: number[]; scanned: number; cells: number }): IndexResult => {
    let scanned = 0;
    let cells = 0;
    let found = 0;
    const started = performance.now();
    for (const centre of queries) {
      const result = query(centre);
      scanned += result.scanned;
      cells += result.cells;
      found += result.ids.length;
    }
    const elapsed = performance.now() - started;
    return {
      name,
      structure,
      detail,
      buildMs,
      avgScanned: scanned / queries.length,
      avgCells: cells / queries.length,
      avgFound: found / queries.length,
      avgQueryMs: elapsed / queries.length,
    };
  };

  const centre = { x: CITY.width * 0.52, y: CITY.height * 0.46 };

  return {
    points,
    centre,
    radius,
    results: [
      measure('Uniform grid', `cells of ${cellSize} m`, 'the dispatch index: one map write per position', (q) =>
        grid.query(q, radius),
      ),
      measure('Quadtree', 'adaptive, capacity 8', 'country-scale places: O(log n), deeper in the core', (q) =>
        tree.query(q, radius),
      ),
      measure('Hexagons', 'H3-style, size 220 m', 'pricing and forecasting: a true distance ring', (q) =>
        hex.query(q, radius),
      ),
    ],
  };
}

export function GeoPage() {
  const [points, setPoints] = useState(1_200);
  const [radius, setRadius] = useState(900);
  const [cellSize, setCellSize] = useState(500);
  const [seed, setSeed] = useState(17);
  const [layer, setLayer] = useState<'grid' | 'hex' | 'none'>('grid');

  const snapshot = useMemo(
    () => build(points, radius, seed, cellSize),
    [points, radius, seed, cellSize],
  );

  const best = snapshot.results.reduce((a, b) => (a.avgScanned <= b.avgScanned ? a : b));

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <span className="eyebrow">Lab 03 · spatial indexes</span>
          <h1>Finding the near drivers</h1>
          <p className="lede">
            The same points, three indexes, one radius. What matters is not the
            answer — all three find the same cars — but what each one had to look at
            to produce it. That is the cost of a dispatch decision.
          </p>
        </div>
        <div className="head-controls">
          <label className="range range-tight">
            <span>
              Drivers <strong>{fmtInt(points)}</strong>
            </span>
            <input
              type="range"
              min={200}
              max={3000}
              step={100}
              value={points}
              onChange={(event) => setPoints(Number(event.target.value))}
            />
          </label>
          <label className="range range-tight">
            <span>
              Radius <strong>{radius} m</strong>
            </span>
            <input
              type="range"
              min={300}
              max={1600}
              step={100}
              value={radius}
              onChange={(event) => setRadius(Number(event.target.value))}
            />
          </label>
          <label className="range range-tight">
            <span>
              Cell size <strong>{cellSize} m</strong>
            </span>
            <input
              type="range"
              min={250}
              max={1000}
              step={250}
              value={cellSize}
              onChange={(event) => setCellSize(Number(event.target.value))}
            />
          </label>
          <button className="mini-btn" onClick={() => setSeed((value) => value + 1)}>
            New points
          </button>
        </div>
      </div>

      <div className="map-grid">
        <div className="panel map-panel">
          <div className="panel-head">
            <h3>The index, drawn</h3>
            <div className="chip-row-inline">
              {(['grid', 'hex', 'none'] as const).map((item) => (
                <button
                  key={item}
                  className={layer === item ? 'chip is-on' : 'chip'}
                  onClick={() => setLayer(item)}
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
          <svg className="city-map" viewBox={`0 0 ${CITY.width} ${CITY.height}`} role="img" aria-label="Spatial index over the city">
            <rect x={0} y={0} width={CITY.width} height={CITY.height} fill="#080c12" />

            {layer === 'grid'
              ? Array.from({ length: Math.ceil(CITY.width / cellSize) + 1 }, (_, col) => (
                  <line
                    key={`gx-${col}`}
                    x1={col * cellSize}
                    y1={0}
                    x2={col * cellSize}
                    y2={CITY.height}
                    stroke="rgba(61, 214, 208, 0.22)"
                    strokeWidth={2}
                  />
                ))
              : null}
            {layer === 'grid'
              ? Array.from({ length: Math.ceil(CITY.height / cellSize) + 1 }, (_, row) => (
                  <line
                    key={`gy-${row}`}
                    x1={0}
                    y1={row * cellSize}
                    x2={CITY.width}
                    y2={row * cellSize}
                    stroke="rgba(61, 214, 208, 0.22)"
                    strokeWidth={2}
                  />
                ))
              : null}

            {layer === 'hex'
              ? Array.from({ length: 22 }, (_, qi) =>
                  Array.from({ length: 18 }, (_, ri) => {
                    const hex = hexFromPoint({ x: qi * 520 - 200, y: ri * 380 - 150 }, 220);
                    const corners = hexCorners({ x: qi * 520 - 200, y: ri * 380 - 150 }, 220);
                    if (hex.q + hex.r > 40) return null;
                    return (
                      <polygon
                        key={`hex-${qi}-${ri}`}
                        points={corners.map((point) => `${point.x},${point.y}`).join(' ')}
                        fill="none"
                        stroke="rgba(167, 139, 250, 0.22)"
                        strokeWidth={2}
                      />
                    );
                  }),
                )
              : null}

            <circle
              cx={snapshot.centre.x}
              cy={snapshot.centre.y}
              r={snapshot.radius}
              fill="rgba(245, 181, 68, 0.08)"
              stroke="#f5b544"
              strokeWidth={6}
            />
            <circle cx={snapshot.centre.x} cy={snapshot.centre.y} r={26} fill="#f5b544" />

            {snapshot.points.map((point) => {
              const near =
                distance({ x: point.x, y: point.y }, snapshot.centre) <= snapshot.radius;
              return (
                <circle
                  key={point.id}
                  cx={point.x}
                  cy={point.y}
                  r={near ? 26 : 17}
                  fill={near ? '#3dd6d0' : '#3a5a6a'}
                />
              );
            })}
          </svg>
          <div className="map-legend">
            <span>
              <i style={{ background: '#3dd6d0' }} /> inside the radius
            </span>
            <span>
              <i style={{ background: '#3a5a6a' }} /> outside
            </span>
            <span>
              <i style={{ background: '#f5b544' }} /> the query
            </span>
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <h3>What each query cost</h3>
            <span className="panel-note">120 random queries, averaged</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Index</th>
                  <th>Scanned</th>
                  <th>Cells</th>
                  <th>Found</th>
                  <th>Query</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.results.map((result) => (
                  <tr key={result.name} className={result.name === best.name ? 'is-on' : ''}>
                    <td>
                      {result.name}
                      <em className="cell-note">{result.structure}</em>
                    </td>
                    <td>{fmtInt(result.avgScanned)}</td>
                    <td>{fmtInt(result.avgCells)}</td>
                    <td>{fmtInt(result.avgFound)}</td>
                    <td>{fmtMs(result.avgQueryMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="note">
            All three find the same cars; the difference is how many points they
            had to look at. The grid is the dispatch index because its insert is
            one map write and its query is a handful of cells — and 2.5M writes a
            second cannot afford a tree that rebalances.
          </p>
        </div>
      </div>

      <div className="stat-row">
        <Stat
          label="Points held"
          value={fmtInt(points)}
          hint="one position per driver, latest value only"
          tone="muted"
        />
        <Stat
          label="Share scanned"
          value={fmtPct(best.avgScanned / Math.max(1, points))}
          hint={`${best.name.toLowerCase()} at radius ${radius} m`}
          tone="good"
        />
        <Stat label="Build time" value={fmtMs(best.buildMs)} hint="all three indexes over the same points" />
        <Stat
          label="Cells visited"
          value={fmtInt(best.avgCells)}
          hint="a query is a small neighbourhood, not a scan"
        />
        <Stat
          label="Found per query"
          value={fmtInt(best.avgFound)}
          hint="candidates handed to the ETA stage"
        />
        <Stat
          label="Grid cells"
          value={fmtInt(Math.ceil(CITY.width / cellSize) * Math.ceil(CITY.height / cellSize))}
          hint={`${cellSize} m cells over the city`}
        />
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>Ring search, with an early stop</h3>
          <p>
            The dispatch index expands one ring at a time and stops as soon as it
            has enough good candidates — not when the ring is empty. Expanding to
            the edge of the city in a suburb finds a driver twelve minutes away,
            and offering them is worse than saying "no cars nearby".
          </p>
          <p>
            The four structures trade differently: a grid is O(1) per insert and
            a few cells per query; a quadtree is O(log n) both ways and wins when
            density varies; hexagons have uniform neighbours, which is why pricing
            uses them; an R-tree is for large, slow-moving data such as places.
          </p>
        </div>
        <div className="panel">
          <h3>Why not ask the database</h3>
          <p>
            A PostGIS query is correct and 0.5–3 ms. At 3,000 requests a second
            with 50 candidates, that is 150,000 scattered lookups a second against
            one database — an order of magnitude past a single writer, and a
            read-replica fan-out just to answer "how far".
          </p>
          <p>
            So the index lives in the process that makes the decision, the database
            holds the record, and the two are reconciled by the stream rather than
            by a transaction. That separation is the design's whole latency story.
          </p>
        </div>
      </div>
    </section>
  );
}
