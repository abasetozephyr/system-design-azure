import { useMemo, useState } from 'react';
import { RESTAURANTS, seedCouriers } from '../engine/city';
import { GridIndex } from '../engine/geo';
import { KitchenQueue, OrderBook, type OrderState } from '../engine/order';
import { dispatch } from '../engine/dispatch';
import { RoadGraph } from '../engine/eta';
import { CityMap } from '../ui/CityMap';
import { distance, type Point } from '../engine/types';

const CUSTOMER: Point = { x: 760, y: 180 };
const NEXT: Record<string, OrderState> = {
  placed: 'accepted', accepted: 'preparing', preparing: 'ready', ready: 'picked_up', picked_up: 'delivered',
};
const LABEL: Record<string, string> = {
  placed: 'Placed', accepted: 'Accepted by kitchen', preparing: 'Preparing', ready: 'Ready — dispatching',
  picked_up: 'Picked up — live tracking', delivered: 'Delivered',
};

function moveToward(from: Point, to: Point, step: number): Point {
  const d = distance(from, to);
  if (d <= step || d === 0) return to;
  const t = step / d;
  return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
}

export function OrderPage() {
  const book = useMemo(() => new OrderBook(), []);
  const kitchen = useMemo(() => new KitchenQueue(), []);
  const graph = useMemo(() => new RoadGraph(), []);
  const couriers = useMemo(() => seedCouriers(28, 11), []);

  const [placed, setPlaced] = useState<ReturnType<OrderBook['place']> | null>(null);
  const [courierId, setCourierId] = useState<number | null>(null);
  const [courierPos, setCourierPos] = useState<Point | null>(null);
  const [trail, setTrail] = useState<Point[]>([]);
  const [note, setNote] = useState('No order yet — pick a restaurant and place one. Watch the kitchen queue and ETA panels on the right.');

  const grid = useMemo(() => {
    const g = new GridIndex(250);
    for (const c of couriers) g.upsert(c.id, c.pos);
    if (courierId !== null && courierPos) g.upsert(courierId, courierPos);
    return g;
  }, [couriers, courierId, courierPos]);

  const place = (restaurantIdx: number) => {
    const r = RESTAURANTS[restaurantIdx];
    const order = book.place({
      idempotencyKey: `checkout-${restaurantIdx}-${Date.now()}`,
      restaurantId: restaurantIdx + 1,
      restaurantPos: r.pos, customerPos: CUSTOMER, total: 24.5,
    });
    kitchen.accept(9001 + restaurantIdx); // two tickets already ahead in this kitchen
    kitchen.accept(9002 + restaurantIdx);
    kitchen.accept(order.orderId);
    setPlaced(order);
    setCourierId(null); setCourierPos(null); setTrail([]);
    setNote(`Order #${order.orderId} committed: ledger row + outbox event in one transaction. Restaurant push sent; the 90 s acceptance lease is running. Try the illegal-jump button below to see the state machine refuse.`);
  };

  const advance = () => {
    if (!placed) return;
    const m = placed.machine;
    const next = NEXT[m.state];
    if (!next) return;
    if (!m.transition(m.version, next)) return;
    if (next === 'ready' || next === 'picked_up') kitchen.ready(placed.orderId);

    if (next === 'ready') {
      const cand = dispatch([{
        orderId: placed.orderId, restaurantPos: placed.restaurantPos, customerPos: CUSTOMER, waitSec: 30,
        candidates: couriers.slice(0, 8).map((c) => ({
          courierId: c.id, pos: c.pos,
          etaToRestaurantSec: graph.travelSec(c.pos, placed.restaurantPos),
          acceptance: c.acceptance,
        })),
      }], 'batched', { pickup: 1, wait: 0.1, acceptance: 0.01 });
      const a = cand.assignments[0];
      if (a) {
        const c = couriers.find((x) => x.id === a.courierId)!;
        setCourierId(a.courierId);
        setCourierPos(c.pos);
        setTrail([c.pos]);
        setNote(`Dispatch round matched courier #${a.courierId} (ETA to restaurant ≈ ${Math.round(a.etaSec)} s). Lease written: one courier, this order, 120 s. Advance to watch pickup and live tracking.`);
      }
    } else if (next === 'picked_up' && courierPos) {
      setTrail((t) => [...t, placed.restaurantPos]);
      setCourierPos(placed.restaurantPos);
      setNote('Courier scanned the pickup code at the restaurant. State is picked_up; the customer now watches the live fix stream (green courier on the map).');
    } else if (next === 'delivered' && courierPos) {
      setCourierPos(CUSTOMER);
      setTrail((t) => [...t, CUSTOMER]);
      setNote('Delivered. Payment captured (the hold from placement), rating prompt sent. The whole lifecycle took one version CAS per transition — no distributed locks anywhere.');
    } else {
      setNote(`State → ${LABEL[next]} (version ${m.version}). Every transition emitted exactly one outbox event in the same transaction.`);
    }
    // force re-render of the machine view
    setPlaced({ ...placed });
  };

  const scoot = () => {
    if (!courierPos || !placed) return;
    const target = placed.machine.state === 'picked_up' ? CUSTOMER : placed.restaurantPos;
    const p = moveToward(courierPos, target, 90);
    setCourierPos(p);
    setTrail((t) => [...t, p]);
    grid.upsert(courierId!, p);
  };

  const illegal = () => {
    if (!placed) return;
    try {
      placed.machine.transition(placed.machine.version, 'delivered');
      setNote('That should not have worked — check the transition table.');
    } catch (e) {
      setNote(`Refused: ${(e as Error).message}. The transition table is data (system-design §6); illegal jumps throw before any SQL runs.`);
    }
    setPlaced({ ...placed });
  };

  const etaDoor = useMemo(() => {
    if (!placed) return null;
    const prep = kitchen.etaSecFor(placed.orderId);
    const toCust = graph.travelSec(placed.restaurantPos, CUSTOMER);
    const fromCourier = courierPos ? graph.travelSec(courierPos, placed.restaurantPos) : 0;
    return Math.round(prep + fromCourier + toCust);
  }, [placed, courierPos, kitchen, graph]);

  const state = placed?.machine.state ?? '—';
  const mapCouriers = couriers.map((c) => ({
    id: c.id,
    pos: c.id === courierId && courierPos ? courierPos : c.pos,
    active: c.id === courierId,
  }));

  return (
    <div>
      <p className="eyebrow">Chapter 02 · Order lab</p>
      <h1>One order, tap to door.</h1>
      <p className="lede">
        The real <code>OrderMachine</code>, <code>KitchenQueue</code>, grid index and road
        router from the design. Place an order, then advance it — dispatch runs the batched
        strategy for real when the food is ready.
      </p>

      <div className="controls">
        {RESTAURANTS.slice(0, 4).map((r, i) => (
          <button key={r.name} className="btn" onClick={() => place(i)}>{r.name}</button>
        ))}
        <button className="btn primary" onClick={advance} disabled={!placed || state === 'delivered'}>Advance state</button>
        <button className="btn" onClick={scoot} disabled={!courierPos}>Move courier</button>
        <button className="btn danger" onClick={illegal} disabled={!placed}>Try illegal jump</button>
      </div>

      <div className="map-panel">
        <CityMap couriers={mapCouriers} customer={CUSTOMER} route={trail} highlight={placed?.restaurantPos ?? null} />
        <div className="panel" style={{ margin: 0 }}>
          <h3>Order #{placed ? placed.orderId : '—'}</h3>
          <p><span className="badge badge-preparing">{LABEL[state] ?? state}</span>{' '}
            <span className="muted">version {placed ? placed.machine.version : 0} · total ${placed ? placed.total.toFixed(2) : '—'}</span></p>
          <ul className="key-list">
            <li>kitchen queue size: {kitchen.size}</li>
            <li>our ticket position: {placed ? kitchen.position(placed.orderId) : '—'}</li>
            <li>prep ETA for our ticket: {placed ? `${Math.round(kitchen.etaSecFor(placed.orderId))} s` : '—'}</li>
            <li>ETA to door (prep + travel): {etaDoor !== null ? `${etaDoor} s` : '—'}</li>
            <li>assigned courier: {courierId ?? 'none yet'}</li>
            <li>grid candidates near restaurant: {placed ? grid.nearest(placed.restaurantPos, 8, 2000).ids.length : '—'}</li>
          </ul>
          <p style={{ marginTop: 12 }}>{note}</p>
          <p className="muted" style={{ marginTop: 8 }}>
            Events emitted: {placed ? placed.machine.events.map((e) => `${e.state}@v${e.version}`).join(' · ') || 'placed@v1 (initial)' : '—'}
          </p>
        </div>
      </div>

      <p className="note">
        Behind the buttons: placement is <code>OrderBook.place()</code> with an idempotency key
        (clicking the same restaurant twice within this lab run creates a new checkout attempt —
        in production the client reuses one key per attempt, so a retry returns the same order).
        Dispatch at “ready” is the real batched-greedy over the road router's ETAs.
      </p>
    </div>
  );
}
