import { useMemo, useState } from 'react';
import { RESTAURANTS, seedCouriers } from '../engine/city';
import { GridIndex } from '../engine/geo';
import { RoadGraph } from '../engine/eta';
import { CityMap } from '../ui/CityMap';
import { Stat } from '../ui/Stat';
import { distance, type Point } from '../engine/types';

const CUSTOMER: Point = { x: 760, y: 180 };

export function GeoPage() {
  const [courierCount, setCourierCount] = useState(120);
  const [k, setK] = useState(8);
  const [traffic, setTraffic] = useState(1); // 1 = dry, 0.5 = rain
  const [cell, setCell] = useState(250);

  const couriers = useMemo(() => seedCouriers(courierCount, 3), [courierCount]);
  const grid = useMemo(() => {
    const g = new GridIndex(cell);
    for (const c of couriers) g.upsert(c.id, c.pos);
    return g;
  }, [couriers, cell]);
  const graph = useMemo(() => { const g = new RoadGraph(); g.setTraffic(traffic); return g; }, [traffic]);

  const hero = RESTAURANTS[0];
  const q = useMemo(() => grid.nearest(hero.pos, k, 4000), [grid, hero.pos, k]);
  const routed = graph.travelSec(hero.pos, CUSTOMER);
  const straight = distance(hero.pos, CUSTOMER) / 42;

  return (
    <div>
      <p className="eyebrow">Chapter 04 · Geo &amp; ETA</p>
      <h1>The grid query, priced — and the ETA that follows.</h1>
      <p className="lede">
        Dispatch asks “the 8 nearest couriers” thousands of times a second. The uniform grid
        answers by expanding one cell-ring at a time and stopping early; the stats below are
        what that query actually scans. The ETA panel then prices the full promise:
        prep queue position × seconds-per-ticket + routed travel.
      </p>

      <div className="controls">
        <label>Couriers (seeded city)
          <input type="range" min={40} max={400} step={20} value={courierCount} onChange={(e) => setCourierCount(Number(e.target.value))} />
          <span>{courierCount}</span>
        </label>
        <label>Cell size
          <input type="range" min={100} max={500} step={50} value={cell} onChange={(e) => setCell(Number(e.target.value))} />
          <span>{cell} u</span>
        </label>
        <label>K candidates
          <input type="range" min={3} max={20} value={k} onChange={(e) => setK(Number(e.target.value))} />
          <span>{k}</span>
        </label>
        <label>Traffic factor
          <input type="range" min={0.4} max={1.2} step={0.1} value={traffic} onChange={(e) => setTraffic(Number(e.target.value))} />
          <span>{traffic.toFixed(1)}×</span>
        </label>
      </div>

      <div className="stat-grid">
        <Stat label="Candidates found" value={`${q.ids.length}`} hint={`asked for ${k}`} tone="good" />
        <Stat label="Points scanned" value={`${q.scanned}`} hint={`of ${courierCount} couriers (${Math.round((q.scanned / Math.max(courierCount, 1)) * 100)}%)`} />
        <Stat label="Cells visited" value={`${q.cells}`} hint="ring expansion, early stop" />
        <Stat label="Routed ETA (rest.→you)" value={`${Math.round(routed)} s`} hint={`straight-line would say ${Math.round(straight)} s`} tone={traffic < 0.7 ? 'warn' : 'muted'} />
      </div>

      <div className="map-panel">
        <CityMap
          couriers={couriers.map((c) => ({ id: c.id, pos: c.pos, active: q.ids.includes(c.id) }))}
          customer={CUSTOMER}
          highlight={hero.pos}
          route={[hero.pos, CUSTOMER]}
        />
        <div className="panel" style={{ margin: 0 }}>
          <h3>Why the grid wins here</h3>
          <p>Every courier fix is an <strong>O(1) upsert</strong> (move cell only if the cell changed). A quadtree/geohash query is prettier and a tree insert is fine for static restaurants — but at 88k moving fixes/s, upsert cost is the whole argument (internals §2).</p>
          <p style={{ marginTop: 10 }}>Try it: shrink the cell to 100 u — scanned points fall, cells visited rise. Grow to 500 u — the reverse. The production cell (~250 m) is chosen where both are boring.</p>
          <p style={{ marginTop: 10 }}>Busy-hour safety: if the query scans too much, dispatch narrows to the restaurant's own cell first and only widens on demand — the ring search already does exactly this.</p>
        </div>
      </div>

      <p className="note">
        Rain slider = the live traffic factor on every road-graph edge. Watch the routed ETA
        climb while the straight-line number stays fantasy — that gap is why the customer-facing
        promise comes from the router (Dijkstra here; contraction hierarchies in production),
        never from haversine.
      </p>
    </div>
  );
}
