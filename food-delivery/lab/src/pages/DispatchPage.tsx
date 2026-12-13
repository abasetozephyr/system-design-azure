import { useMemo, useState } from 'react';
import { seedCouriers, RESTAURANTS } from '../engine/city';
import { GridIndex } from '../engine/geo';
import { dispatch, type ReadyOrder, type Strategy } from '../engine/dispatch';
import { RoadGraph } from '../engine/eta';
import { CityMap } from '../ui/CityMap';
import { mulberry32, type Point } from '../engine/types';
import { Stat } from '../ui/Stat';

const CUSTOMER: Point = { x: 760, y: 180 };

function buildSnapshot(seed: number, orderCount: number, courierCount: number): ReadyOrder[] {
  const rnd = mulberry32(seed);
  const couriers = seedCouriers(courierCount, seed + 5);
  const graph = new RoadGraph();
  const grid = new GridIndex(250);
  for (const c of couriers) grid.upsert(c.id, c.pos);
  return Array.from({ length: orderCount }, (_, i) => {
    const r = RESTAURANTS[Math.floor(rnd() * RESTAURANTS.length)];
    const near = grid.nearest(r.pos, 8, 2500).ids;
    const waitSec = Math.round(rnd() * 120);
    return {
      orderId: i + 1,
      restaurantPos: r.pos,
      customerPos: CUSTOMER,
      waitSec,
      candidates: near.map((id) => {
        const c = couriers[id - 1];
        return { courierId: id, pos: c.pos, etaToRestaurantSec: graph.travelSec(c.pos, r.pos), acceptance: c.acceptance };
      }),
    };
  });
}

const STRATEGIES: { id: Strategy; label: string; blurb: string }[] = [
  { id: 'nearest', label: 'Nearest (arrival order)', blurb: 'First order takes its closest courier. Starves late orders at rush hour.' },
  { id: 'batched', label: 'Batched greedy', blurb: 'Production default: globally cheapest pair first, every round.' },
  { id: 'optimal', label: 'Hungarian optimal', blurb: 'Minimum total cost — O(n³), the reference bench.' },
  { id: 'auction', label: 'Auction (offer top-3)', blurb: 'Couriers may decline; measured in offers per match.' },
];

export function DispatchPage() {
  const [seed, setSeed] = useState(21);
  const [orderCount, setOrderCount] = useState(10);
  const [courierCount, setCourierCount] = useState(60);

  const orders = useMemo(() => buildSnapshot(seed, orderCount, courierCount), [seed, orderCount, courierCount]);
  const weights = { pickup: 1, wait: 0.1, acceptance: 0.01 };

  const results = useMemo(() => {
    const rnd = mulberry32(seed * 7 + 1);
    return STRATEGIES.map((s) => ({ ...s, result: dispatch(orders, s.id, weights, rnd) }));
  }, [orders, seed]);

  const assignedCourierIds = useMemo(() => {
    const set = new Set<number>();
    for (const r of results) for (const a of r.result.assignments) set.add(a.courierId);
    return set;
  }, [results]);

  const mapCouriers = useMemo(() => {
    const seen = new Map<number, Point>();
    for (const o of orders) for (const c of o.candidates) seen.set(c.courierId, c.pos);
    return [...seen.entries()].map(([id, pos]) => ({ id, pos, active: assignedCourierIds.has(id) }));
  }, [orders, assignedCourierIds]);

  return (
    <div>
      <p className="eyebrow">Chapter 03 · Dispatch</p>
      <h1>Four strategies, one cost matrix.</h1>
      <p className="lede">
        The same snapshot — ready orders at real restaurants, courier candidates from the
        grid, ETAs from the road router — priced once, then matched four ways. Change the
        snapshot and re-run; the argument (batching beats arrival order at rush hour) should
        survive every seed.
      </p>

      <div className="controls">
        <label>Orders ready
          <input type="range" min={4} max={20} value={orderCount} onChange={(e) => setOrderCount(Number(e.target.value))} />
          <span>{orderCount}</span>
        </label>
        <label>Couriers in city
          <input type="range" min={20} max={140} step={10} value={courierCount} onChange={(e) => setCourierCount(Number(e.target.value))} />
          <span>{courierCount}</span>
        </label>
        <button className="btn" onClick={() => setSeed((s) => s + 1)}>New snapshot (seed {seed})</button>
      </div>

      <div className="stat-grid">
        {results.map(({ id, label, result }) => (
          <Stat
            key={id}
            label={label}
            value={`${result.assignments.length}/${orders.length}`}
            hint={`cost ${Math.round(result.totalCost)} · offers ${result.offersSent}${id === 'optimal' ? ' · optimum' : ''}`}
            tone={id === 'batched' ? 'good' : id === 'nearest' ? 'warn' : 'muted'}
          />
        ))}
      </div>

      <div className="map-panel">
        <CityMap couriers={mapCouriers} customer={CUSTOMER} highlight={orders[0]?.restaurantPos ?? null} />
        <div className="panel" style={{ margin: 0 }}>
          <h3>How to read this</h3>
          {STRATEGIES.map((s) => <p key={s.id}><strong>{s.label}.</strong> {s.blurb}</p>)}
          <p className="muted" style={{ marginTop: 10 }}>
            Green couriers are assigned by at least one strategy. Note the auction's offers/match:
            every decline is customer-visible wait, which is why declines are priced into
            acceptance in the cost function.
          </p>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <thead><tr><th>Strategy</th><th>Matched</th><th>Total cost</th><th>Avg cost / match</th><th>Offers sent</th><th>Unmatched order ids</th></tr></thead>
          <tbody>
            {results.map(({ id, label, result }) => (
              <tr key={id}>
                <td>{label}</td>
                <td>{result.assignments.length}</td>
                <td>{Math.round(result.totalCost)}</td>
                <td>{result.assignments.length ? Math.round(result.totalCost / result.assignments.length) : '—'}</td>
                <td>{result.offersSent}</td>
                <td>{result.unmatched.join(', ') || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">Production runs batched greedy every 3–5 s per city cell (design §8): near-optimal, O(pairs log pairs), and explainable to a support agent. Hungarian stays as the reference and for small premium batches.</p>
    </div>
  );
}
