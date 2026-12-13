import { describe, expect, it } from 'vitest';
import { GridIndex } from './geo';
import { OrderBook, OrderMachine } from './order';
import { KitchenQueueFire } from './helpers';
import { dispatch, hungarian, pairCost, type ReadyOrder } from './dispatch';
import { RoadGraph } from './eta';
import { distance } from './types';
import { computeCapacity, BASELINE } from './capacity';
import { LiveSim } from './livesim';

describe('grid index', () => {
  it('ring search finds k couriers and moves leave no ghosts', () => {
    const g = new GridIndex(250);
    g.upsert(1, { x: 100, y: 100 });
    g.upsert(2, { x: 300, y: 100 });
    g.upsert(3, { x: 5000, y: 5000 });
    expect(g.nearest({ x: 120, y: 110 }, 2, 2000).ids.length).toBeGreaterThanOrEqual(2);
    g.upsert(1, { x: 4900, y: 4900 });
    expect(g.within({ x: 100, y: 100 }, 300).ids).not.toContain(1);
    expect(g.within({ x: 4900, y: 4900 }, 300).ids).toContain(1);
    g.remove(2);
    expect(g.size).toBe(2);
  });
});

describe('order state machine', () => {
  it('walks the legal path and rejects illegal jumps', () => {
    const m = new OrderMachine(1);
    expect(m.transition(1, 'accepted')).toBe(true);
    expect(m.transition(1, 'preparing')).toBe(false); // stale version loses
    expect(m.transition(2, 'preparing')).toBe(true);
    expect(() => m.transition(3, 'delivered')).toThrow(/illegal/);
    expect(m.transition(3, 'ready')).toBe(true);
    expect(m.transition(4, 'picked_up')).toBe(true);
    expect(m.transition(5, 'delivered')).toBe(true);
    expect(() => m.transition(6, 'placed')).toThrow();
  });

  it('idempotent placement returns the same order', () => {
    const book = new OrderBook();
    const a = book.place({ idempotencyKey: 'k1', restaurantId: 1, restaurantPos: { x: 0, y: 0 }, customerPos: { x: 10, y: 10 }, total: 20 });
    const b = book.place({ idempotencyKey: 'k1', restaurantId: 1, restaurantPos: { x: 0, y: 0 }, customerPos: { x: 10, y: 10 }, total: 20 });
    expect(b.orderId).toBe(a.orderId);
    expect(book.size).toBe(1);
  });
});

describe('kitchen queue + eta', () => {
  it('later tickets wait longer; leaving the queue shrinks it', () => {
    const k = new KitchenQueueFire();
    k.accept(1); k.accept(2); k.accept(3);
    expect(k.etaSecFor(3)).toBeGreaterThan(k.etaSecFor(1));
    k.ready(1);
    expect(k.size).toBe(2);
  });
});

describe('dispatch', () => {
  const orders: ReadyOrder[] = [
    { orderId: 1, restaurantPos: { x: 0, y: 0 }, customerPos: { x: 100, y: 0 }, waitSec: 10,
      candidates: [{ courierId: 11, pos: { x: 10, y: 0 }, etaToRestaurantSec: 20, acceptance: 0.9 },
                   { courierId: 12, pos: { x: 50, y: 0 }, etaToRestaurantSec: 60, acceptance: 0.9 }] },
    { orderId: 2, restaurantPos: { x: 0, y: 0 }, customerPos: { x: 100, y: 0 }, waitSec: 10,
      candidates: [{ courierId: 11, pos: { x: 10, y: 0 }, etaToRestaurantSec: 20, acceptance: 0.9 },
                   { courierId: 13, pos: { x: 200, y: 0 }, etaToRestaurantSec: 240, acceptance: 0.9 }] },
  ];
  const w = { pickup: 1, wait: 0.1, acceptance: 0.01 };

  it('optimal is never worse than batched greedy', () => {
    const opt = dispatch(orders, 'optimal', w);
    const greedy = dispatch(orders, 'batched', w);
    const couriers = new Set(opt.assignments.map((a) => a.courierId));
    expect(couriers.size).toBe(opt.assignments.length); // no courier twice
    expect(opt.totalCost).toBeLessThanOrEqual(greedy.totalCost + 1e-9);
  });

  it('hungarian matches brute force on a 3x3', () => {
    const cost = [[4, 1, 3], [2, 0, 5], [3, 2, 2]];
    const col = hungarian(cost);
    const total = col.reduce((s, c, i) => s + cost[i][c], 0);
    expect(total).toBe(5);
  });

  it('pairCost weights pickup time', () => {
    const c = orders[0].candidates[0];
    expect(pairCost(orders[0], c, w)).toBeLessThan(pairCost(orders[0], orders[0].candidates[1], w));
  });

  it('auction never double-books a courier', () => {
    const res = dispatch(orders, 'auction', w, () => 0.1);
    expect(new Set(res.assignments.map((a) => a.courierId)).size).toBe(res.assignments.length);
  });
});

describe('road eta', () => {
  it('routed travel is never faster than straight line', () => {
    const g = new RoadGraph();
    const a = { x: 120, y: 130 }; const b = { x: 760, y: 560 };
    const routed = g.travelSec(a, b);
    const straight = distance(a, b) / 42;
    expect(routed).toBeFinite();
    expect(routed).toBeGreaterThanOrEqual(straight * 0.9); // snapping tolerance
  });

  it('rain (traffic factor) makes travel slower', () => {
    const g = new RoadGraph();
    const a = { x: 100, y: 100 }; const b = { x: 900, y: 600 };
    const dry = g.travelSec(a, b);
    g.setTraffic(0.5);
    expect(g.travelSec(a, b)).toBeGreaterThan(dry * 1.8);
  });
});

describe('capacity', () => {
  it('baseline lands on the design numbers', () => {
    const c = computeCapacity(BASELINE);
    expect(c.ordersPerDay).toBeCloseTo(40_000_000, -4);
    expect(c.burstPlacementsPerSec).toBeGreaterThan(4000);
    expect(c.burstPlacementsPerSec).toBeLessThan(5000);
    expect(c.locationWritesPerSec).toBeCloseTo(87_500);
  });
});

describe('live sim', () => {
  it('global rollup equals the sum of regions; rush raises placements; outage shifts share', () => {
    const sim = new LiveSim();
    let snap = sim.step();
    const sumPlacements = snap.regions.reduce((s, r) => s + r.placementsPerSec, 0);
    expect(snap.placementsPerSec).toBe(sumPlacements);

    sim.setScenario('rush');
    const rushSnap = sim.step();
    expect(rushSnap.placementsPerSec).toBeGreaterThan(snap.placementsPerSec * 1.5);

    sim.setScenario('outage');
    snap = sim.step();
    expect(snap.regionsDown).toBe(1);
    const down = snap.regions.find((r) => !r.healthy);
    expect(down?.placementsPerSec).toBe(0);
    // Survivors absorb most of the down region's demand.
    expect(snap.placementsPerSec).toBeGreaterThan(3000);
  });
});
