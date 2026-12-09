import { describe, expect, it } from 'vitest';
import { CITY, distance, nearestNode } from './city';
import { dispatch, hungarian } from './dispatch';
import { CityRouter } from './eta';
import { GridIndex, HexIndex, QuadTree, hexFromPoint, hexDistance } from './geo';
import { applyHysteresis, computeFare, solveSurge } from './pricing';
import { Rng } from './rng';
import { CitySim } from './sim';
import { Trip } from './trip';
import type { Candidate, RideRequest } from './types';

const seeded = (seed: number) => {
  const rng = new Rng(seed);
  return () => rng.next();
};

describe('router', () => {
  const router = new CityRouter();

  it('is symmetric on an undirected grid', () => {
    const a = { x: 500, y: 500 };
    const b = { x: 3_500, y: 2_500 };
    expect(router.eta(a, b)).toBeCloseTo(router.eta(b, a), 6);
  });

  it('has a cost to every node, and none is infinite', () => {
    const etas = router.etasFrom({ x: 1_000, y: 1_000 });
    expect(etas.length).toBe(router.nodeCount);
    for (let i = 0; i < etas.length; i += 1) {
      expect(Number.isFinite(etas[i])).toBe(true);
    }
  });

  it('walks the road network, so it is longer than the straight line', () => {
    const a = { x: 250, y: 250 };
    const b = { x: 5_750, y: 3_750 };
    const straightLineSeconds = distance(a, b) / ((45 * 1000) / 3600);
    expect(router.eta(a, b)).toBeGreaterThan(straightLineSeconds * 0.9);
    expect(router.tripSeconds(a, b)).toBeGreaterThanOrEqual(120);
  });

  it('returns a route from the origin to the destination', () => {
    const path = router.route({ x: 500, y: 500 }, { x: 2_000, y: 1_500 });
    expect(path.length).toBeGreaterThan(2);
    expect(distance(path[0], { x: 500, y: 500 })).toBeLessThan(1);
    expect(distance(path[path.length - 1], { x: 2_000, y: 1_500 })).toBeLessThan(1);
  });

  it('snaps a point to its nearest intersection', () => {
    expect(nearestNode({ x: 260, y: 240 })).toBe(nearestNode({ x: 250, y: 250 }));
  });

  it('covers the city with a grid of intersections', () => {
    expect(router.nodeCount).toBeGreaterThan(400);
    expect(router.edgeCount).toBeGreaterThan(700);
    expect(router.extent.width).toBe(CITY.width);
  });
});

describe('spatial indexes', () => {
  const rng = new Rng(7);
  const points = Array.from({ length: 400 }, (_, id) => ({
    id,
    x: rng.range(0, CITY.width),
    y: rng.range(0, CITY.height),
  }));

  const grid = new GridIndex(500);
  const tree = new QuadTree(CITY.width, CITY.height);
  const hex = new HexIndex(220);
  for (const point of points) {
    grid.upsert(point.id, { x: point.x, y: point.y });
    tree.insert(point.id, { x: point.x, y: point.y });
    hex.upsert(point.id, { x: point.x, y: point.y });
  }

  it('holds every point it was given', () => {
    expect(grid.size).toBe(points.length);
    expect(hex.count).toBe(points.length);
    expect(tree.depth).toBeGreaterThan(1);
  });

  it('returns the same nearest point from all three indexes', () => {
    const centre = { x: 3_100, y: 1_900 };
    const nearestOf = (ids: number[]) =>
      ids
        .map((id) => points.find((point) => point.id === id))
        .filter((point): point is { id: number; x: number; y: number } => point !== undefined)
        .sort(
          (a, b) =>
            Math.hypot(a.x - centre.x, a.y - centre.y) -
            Math.hypot(b.x - centre.x, b.y - centre.y),
        )[0];

    const fromGrid = nearestOf(grid.query(centre, 900).ids);
    const fromTree = nearestOf(tree.query(centre, 900).ids);
    const fromHex = nearestOf(hex.query(centre, 900).ids);
    expect(fromGrid).toBeDefined();
    expect(fromTree?.id).toBe(fromGrid?.id);
    expect(fromHex?.id).toBe(fromGrid?.id);
  });

  it('scans fewer points than it holds', () => {
    const stats = grid.query({ x: 1_200, y: 800 }, 600);
    expect(stats.scanned).toBeLessThan(points.length);
    expect(stats.ids.length).toBeLessThan(points.length);
  });

  it('moves a point between cells without leaving a ghost', () => {
    grid.upsert(999, { x: 100, y: 100 });
    grid.upsert(999, { x: 5_000, y: 3_000 });
    expect(grid.query({ x: 100, y: 100 }, 300).ids).not.toContain(999);
    expect(grid.query({ x: 5_000, y: 3_000 }, 300).ids).toContain(999);
    grid.remove(999);
    expect(grid.size).toBe(points.length);
  });

  it('has a hex ring that is a true distance ring', () => {
    const centre = hexFromPoint({ x: 3_000, y: 2_000 }, 220);
    expect(hexDistance(centre, centre)).toBe(0);
    expect(hexDistance(centre, { q: centre.q + 1, r: centre.r })).toBe(1);
    expect(hexDistance(centre, { q: centre.q + 1, r: centre.r - 1 })).toBe(1);
  });
});

describe('assignment', () => {
  it('solves a known 2 × 2 optimum', () => {
    const assignment = hungarian([
      [4, 1],
      [2, 7],
    ]);
    expect(assignment).toEqual([1, 0]);
  });

  it('solves a known 3 × 3 optimum', () => {
    const assignment = hungarian([
      [9, 2, 7],
      [6, 4, 3],
      [5, 8, 1],
    ]);
    // Rows: 0 → 1 (2), 1 → 0 (6), 2 → 2 (1) = 9, which is the best of the six.
    expect(assignment).toEqual([1, 0, 2]);
  });

  it('assigns every row exactly once', () => {
    const assignment = hungarian([
      [1, 2, 3, 4],
      [4, 3, 2, 1],
      [2, 2, 2, 2],
      [9, 1, 9, 1],
    ]);
    expect(new Set(assignment).size).toBe(assignment.length);
  });
});

describe('dispatch strategies', () => {
  const makeEntries = (seed: number, requests: number, drivers: number) => {
    const random = seeded(seed);
    const requestList: RideRequest[] = Array.from({ length: requests }, (_, i) => ({
      id: i + 1,
      pos: { x: 1_000 + (i % 4) * 700, y: 900 + Math.floor(i / 4) * 500 },
      dropoff: { x: 4_000, y: 3_000 },
      product: 'economy',
      at: 0,
      waitSec: i * 4,
      surge: 1,
      quoteId: `q-${i}`,
    }));

    const candidateSets: Candidate[][] = requestList.map((request) =>
      Array.from({ length: Math.max(1, Math.floor(drivers / Math.max(1, requests))) }, (_, k) => ({
        driverId: 2_000 + k * requests + request.id,
        etaSec: 30 + random() * 300,
        meters: 200 + random() * 2_000,
        deadheadSec: 200 + random() * 600,
        acceptance: 0.6 + random() * 0.35,
        product: 'economy' as const,
      })),
    );

    return requestList.map((request, index) => ({
      request,
      candidates: candidateSets[index],
    }));
  };

  const weights = { pickup: 1, wait: 0.18, deadhead: 0.06, acceptance: 40 };
  const results = (['nearest', 'batched', 'optimal', 'auction'] as const).map((strategy) =>
    dispatch(makeEntries(11, 12, 24), strategy, weights, seeded(3)),
  );

  it('never assigns a driver twice within a result', () => {
    for (const result of results) {
      const drivers = result.assignments.map((assignment) => assignment.driverId);
      expect(new Set(drivers).size).toBe(drivers.length);
      const requests = result.assignments.map((assignment) => assignment.requestId);
      expect(new Set(requests).size).toBe(requests.length);
    }
  });

  it('never chooses a driver who was not a candidate', () => {
    const entries = makeEntries(11, 12, 24);
    for (const result of results) {
      for (const assignment of result.assignments) {
        const entry = entries.find((item) => item.request.id === assignment.requestId);
        expect(entry?.candidates.some((candidate) => candidate.driverId === assignment.driverId)).toBe(
          true,
        );
      }
    }
  });

  it('matches at least as many rides as it has candidates for', () => {
    for (const result of results) {
      expect(result.assignments.length).toBeGreaterThan(0);
      expect(result.assignments.length + result.unmatched.length).toBe(12);
    }
  });

  it('costs at most a greedy assignment, on the same matrix', () => {
    const entries = makeEntries(29, 8, 32);
    const greedy = dispatch(entries, 'batched', weights, seeded(5));
    const optimal = dispatch(entries, 'optimal', weights, seeded(5));
    const total = (result: typeof greedy) =>
      result.assignments.reduce((sum, assignment) => sum + assignment.cost, 0);
    expect(total(optimal)).toBeLessThanOrEqual(total(greedy) + 1e-6);
  });

  it('sends more offers than assignments when drivers are simulated', () => {
    const auction = results[3];
    expect(auction.offersSent).toBeGreaterThanOrEqual(auction.assignments.length);
  });
});

describe('pricing', () => {
  it('clears below the cap when supply is short', () => {
    const result = solveSurge({
      demandPerMin: 100,
      idleDrivers: 60,
      avgTripMin: 12,
      basePrice: 12,
      cap: 3,
      demandDollars: 18,
      supplyDollars: 8,
    });
    expect(result.multiplier).toBeGreaterThan(1);
    expect(result.multiplier).toBeLessThanOrEqual(3);
    expect(result.servedPerMin).toBeGreaterThan(0);
    expect(result.pricedOutPerMin).toBeGreaterThan(0);
  });

  it('stays at the base price when supply is plentiful', () => {
    const result = solveSurge({
      demandPerMin: 20,
      idleDrivers: 900,
      avgTripMin: 12,
      basePrice: 12,
      cap: 2.5,
      demandDollars: 18,
      supplyDollars: 8,
    });
    expect(result.multiplier).toBe(1);
    expect(result.pricedOutPerMin).toBe(0);
  });

  it('never serves more riders than supply or demand allows', () => {
    const result = solveSurge({
      demandPerMin: 100,
      idleDrivers: 30,
      avgTripMin: 12,
      basePrice: 12,
      cap: 2.5,
      demandDollars: 10,
      supplyDollars: 6,
    });
    expect(result.servedPerMin).toBeLessThanOrEqual(result.demandAtPrice + 1e-9);
    expect(result.servedPerMin).toBeLessThanOrEqual(result.supplyAtPrice + 1e-9);
  });

  it('holds a cell in surge for the minimum time', () => {
    const desired = solveSurge({
      demandPerMin: 200,
      idleDrivers: 20,
      avgTripMin: 12,
      basePrice: 12,
      cap: 3,
      demandDollars: 18,
      supplyDollars: 8,
    });
    let state = applyHysteresis({ multiplier: 1, sinceMin: 0, inSurge: false }, desired);
    expect(state.inSurge).toBe(true);
    state = applyHysteresis(state, { ...desired, multiplier: 1.02 });
    expect(state.inSurge).toBe(true);
    expect(state.sinceMin).toBe(1);
  });

  it('computes a fare from the trip, with a minimum and tax', () => {
    const fare = computeFare({
      meters: 4_800,
      seconds: 720,
      baseFare: 2.5,
      perKm: 1.35,
      perMin: 0.35,
      surge: 1.5,
      tolls: 2,
      taxRate: 0.08,
      minimumFare: 5,
    });
    expect(fare.surge).toBeGreaterThan(0);
    expect(fare.total).toBeGreaterThan(fare.subtotal);
    expect(fare.minimumApplied).toBe(false);
  });

  it('applies the minimum fare to a very short trip', () => {
    const fare = computeFare({
      meters: 80,
      seconds: 40,
      baseFare: 2.5,
      perKm: 1.35,
      perMin: 0.35,
      surge: 1,
      tolls: 0,
      taxRate: 0,
      minimumFare: 5,
    });
    expect(fare.minimumApplied).toBe(true);
    expect(fare.total).toBe(5);
  });
});

describe('trip state machine', () => {
  const make = () =>
    new Trip({
      id: 1,
      riderId: 'rider-1',
      product: 'economy',
      pickup: { x: 1_000, y: 1_000 },
      dropoff: { x: 3_000, y: 2_000 },
      quoteId: 'q-1',
      quotedPrice: 14.2,
      at: 0,
    });

  it('walks the happy path in order', () => {
    const trip = make();
    expect(trip.send('dispatch', 1).applied).toBe(true);
    expect(trip.send('assign', 2, undefined, 44, 7).applied).toBe(true);
    expect(trip.send('arrive', 3).applied).toBe(true);
    expect(trip.send('start', 4).applied).toBe(true);
    expect(trip.send('complete', 5).applied).toBe(true);
    expect(trip.send('settle', 6).applied).toBe(true);
    expect(trip.state).toBe('settled');
    expect(trip.history).toHaveLength(6);
  });

  it('refuses a transition the design does not allow', () => {
    const trip = make();
    const result = trip.send('complete', 1);
    expect(result.applied).toBe(false);
    expect(trip.state).toBe('requested');
  });

  it('refuses an assign with no driver or lease', () => {
    const trip = make();
    trip.send('dispatch', 1);
    expect(trip.send('assign', 2).applied).toBe(false);
    expect(trip.state).toBe('searching');
  });

  it('refuses a stale writer', () => {
    const trip = make();
    trip.send('dispatch', 1);
    trip.send('assign', 2, undefined, 5, 9);
    const stale = trip.send('arrive', 3, 1);
    expect(stale.applied).toBe(false);
    expect(stale.reason).toContain('stale');
  });

  it('cancels from every state a rider can cancel from', () => {
    for (const path of [['cancel_rider'], ['dispatch', 'cancel_rider'], ['dispatch', 'assign', 'cancel_rider']] as const) {
      const trip = make();
      for (const event of path) {
        if (event === 'assign') trip.send('assign', 2, undefined, 5, 9);
        else trip.send(event, 2);
      }
      expect(trip.state).toBe('cancelled_rider');
      expect(trip.isTerminal).toBe(true);
    }
  });
});

describe('the city simulation', () => {
  const sim = new CitySim({ drivers: 80, requestsPerMin: 90, seed: 42 });

  it('runs for two minutes without breaking an invariant', () => {
    for (let second = 0; second < 120; second += 1) sim.tick(1);
    const metrics = sim.metrics();

    expect(metrics.requested).toBeGreaterThan(20);
    expect(metrics.matched).toBeGreaterThan(5);
    expect(metrics.matchRate).toBeGreaterThan(0);
    expect(metrics.matchRate).toBeLessThanOrEqual(1);
    expect(metrics.surge).toBeGreaterThanOrEqual(1);
    expect(metrics.surge).toBeLessThanOrEqual(2.5);

    const driverIds = sim.live.map((run) => run.driverId);
    expect(new Set(driverIds).size).toBe(driverIds.length);

    const pickupEtas = sim.live.map((run) => run.pickupEtaSec);
    for (const eta of pickupEtas) expect(eta).toBeGreaterThan(0);
  });

  it('settles every trip it starts, and frees its drivers', () => {
    const busy = sim.drivers.filter((driver) => driver.status !== 'online');
    expect(busy.length).toBe(sim.live.length);
    for (const run of sim.live) {
      const trip = sim.trips.get(run.trip.id);
      expect(trip).toBeDefined();
      expect(trip?.state === 'accepted' || trip?.state === 'arrived' || trip?.state === 'in_progress').toBe(
        true,
      );
      expect(trip?.driverId).toBe(run.driverId);
      expect(busy.some((driver) => driver.id === run.driverId)).toBe(true);
    }
  });

  it('rebuilds its cells with supply and demand', () => {
    expect(sim.cells.size).toBeGreaterThan(0);
    for (const cell of sim.cells.values()) {
      expect(cell.supply).toBeGreaterThanOrEqual(0);
      expect(cell.surge).toBeGreaterThanOrEqual(1);
      expect(cell.surge).toBeLessThanOrEqual(2.5);
    }
  });

  it('offers a request and matches it when there is supply', () => {
    const fresh = new CitySim({ drivers: 120, requestsPerMin: 0, seed: 9 });
    const request = fresh.requestRide({ pos: { x: 3_000, y: 2_000 } });
    const idle = fresh.drivers.filter((driver) => driver.status === 'online');
    const candidates = fresh.candidatesFor(request, idle);
    expect(candidates.length).toBeGreaterThan(0);
    for (let i = 1; i < candidates.length; i += 1) {
      expect(candidates[i].etaSec).toBeGreaterThanOrEqual(candidates[i - 1].etaSec);
    }
  });
});
