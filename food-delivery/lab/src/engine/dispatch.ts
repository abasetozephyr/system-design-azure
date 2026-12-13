/**
 * Dispatch strategies over one shared cost matrix (design §8, internals §5).
 * Batched greedy is the production default; Hungarian is the reference optimum;
 * auction models couriers who may decline. All run over the lab's cost model.
 */
import type { Point } from './types';

export interface CourierCandidate {
  courierId: number;
  pos: Point;
  etaToRestaurantSec: number;
  acceptance: number; // 0..1
}

export interface ReadyOrder {
  orderId: number;
  restaurantPos: Point;
  customerPos: Point;
  waitSec: number;
  candidates: CourierCandidate[];
}

export interface DispatchWeights { pickup: number; wait: number; acceptance: number; }

export type Strategy = 'nearest' | 'batched' | 'optimal' | 'auction';

export interface Assignment { orderId: number; courierId: number; cost: number; etaSec: number; }
export interface DispatchResult {
  strategy: Strategy;
  assignments: Assignment[];
  unmatched: number[];
  offersSent: number;
  totalCost: number;
}

export function pairCost(order: ReadyOrder, c: CourierCandidate, w: DispatchWeights): number {
  return w.pickup * c.etaToRestaurantSec + w.wait * order.waitSec - w.acceptance * c.acceptance * 60;
}

function buildMatrix(orders: ReadyOrder[], w: DispatchWeights): number[][] {
  return orders.map((o) => o.candidates.map((c) => pairCost(o, c, w)));
}

function finish(strategy: Strategy, assignments: Assignment[], orders: ReadyOrder[], offersSent: number): DispatchResult {
  const matched = new Set(assignments.map((a) => a.orderId));
  return {
    strategy,
    assignments,
    unmatched: orders.filter((o) => !matched.has(o.orderId)).map((o) => o.orderId),
    offersSent,
    totalCost: assignments.reduce((s, a) => s + a.cost, 0),
  };
}

function byNearest(orders: ReadyOrder[], costs: number[][]): DispatchResult {
  const taken = new Set<number>();
  const out: Assignment[] = [];
  orders.forEach((o, row) => {
    let best = -1; let bestCost = Infinity;
    o.candidates.forEach((c, col) => {
      if (taken.has(c.courierId)) return;
      if (costs[row][col] < bestCost) { bestCost = costs[row][col]; best = col; }
    });
    if (best < 0) return;
    const cand = o.candidates[best];
    taken.add(cand.courierId);
    out.push({ orderId: o.orderId, courierId: cand.courierId, cost: bestCost, etaSec: cand.etaToRestaurantSec });
  });
  return finish('nearest', out, orders, out.length);
}

function byBatched(orders: ReadyOrder[], costs: number[][]): DispatchResult {
  const pairs: { row: number; col: number; cost: number }[] = [];
  orders.forEach((o, row) => o.candidates.forEach((_, col) => pairs.push({ row, col, cost: costs[row][col] })));
  pairs.sort((a, b) => a.cost - b.cost);
  const usedRows = new Set<number>(); const usedCouriers = new Set<number>();
  const out: Assignment[] = [];
  for (const p of pairs) {
    if (usedRows.has(p.row)) continue;
    const cand = orders[p.row].candidates[p.col];
    if (usedCouriers.has(cand.courierId)) continue;
    usedRows.add(p.row); usedCouriers.add(cand.courierId);
    out.push({ orderId: orders[p.row].orderId, courierId: cand.courierId, cost: p.cost, etaSec: cand.etaToRestaurantSec });
  }
  return finish('batched', out, orders, out.length);
}

/** Kuhn-Munkres over the batch's whole courier pool (e-maxx potentials form). */
export function hungarian(cost: number[][]): number[] {
  const n = cost.length;
  if (n === 0) return [];
  const m = cost[0].length;
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const p = new Array<number>(m + 1).fill(0);
  const way = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= n; i += 1) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(m + 1).fill(Infinity);
    const used = new Array<boolean>(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity; let j1 = 0;
      for (let j = 1; j <= m; j += 1) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j += 1) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else { minv[j] -= delta; }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0 !== 0);
  }
  const ans = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j += 1) if (p[j] > 0) ans[p[j] - 1] = j - 1;
  return ans;
}

function byOptimal(orders: ReadyOrder[], costs: number[][]): DispatchResult {
  const pool = new Map<number, number>();
  const poolIds: number[] = [];
  for (const o of orders) for (const c of o.candidates) {
    if (!pool.has(c.courierId)) { pool.set(c.courierId, poolIds.length); poolIds.push(c.courierId); }
  }
  const n = Math.max(orders.length, poolIds.length);
  if (n === 0) return finish('optimal', [], orders, 0);
  const REJECT = 1e7;
  const matrix: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(REJECT));
  const byRow = orders.map((o, row) => {
    const map = new Map<number, { cand: CourierCandidate; cost: number }>();
    o.candidates.forEach((c, col) => {
      map.set(c.courierId, { cand: c, cost: costs[row][col] });
      const idx = pool.get(c.courierId);
      if (idx !== undefined) matrix[row][idx] = costs[row][col];
    });
    return map;
  });
  const assignment = hungarian(matrix);
  const out: Assignment[] = [];
  orders.forEach((o, row) => {
    const col = assignment[row];
    const courierId = col >= 0 && col < poolIds.length ? poolIds[col] : undefined;
    const pair = courierId !== undefined ? byRow[row].get(courierId) : undefined;
    if (!pair) return;
    out.push({ orderId: o.orderId, courierId, cost: pair.cost, etaSec: pair.cand.etaToRestaurantSec });
  });
  return finish('optimal', out, orders, out.length);
}

function byAuction(orders: ReadyOrder[], costs: number[][], random: () => number): DispatchResult {
  const taken = new Set<number>();
  const out: Assignment[] = [];
  let offers = 0;
  orders.forEach((o, row) => {
    const ranked = o.candidates
      .map((cand, col) => ({ cand, cost: costs[row][col] }))
      .filter((x) => !taken.has(x.cand.courierId))
      .sort((a, b) => a.cost - b.cost)
      .slice(0, 3);
    let winner: { cand: CourierCandidate; cost: number } | null = null;
    for (const x of ranked) {
      offers += 1;
      if (random() < x.cand.acceptance) { winner = x; break; }
    }
    if (!winner) return;
    taken.add(winner.cand.courierId);
    out.push({ orderId: o.orderId, courierId: winner.cand.courierId, cost: winner.cost, etaSec: winner.cand.etaToRestaurantSec });
  });
  return finish('auction', out, orders, offers);
}

export function dispatch(
  orders: ReadyOrder[],
  strategy: Strategy,
  weights: DispatchWeights,
  random: () => number = Math.random,
): DispatchResult {
  const costs = buildMatrix(orders, weights);
  if (strategy === 'nearest') return byNearest(orders, costs);
  if (strategy === 'batched') return byBatched(orders, costs);
  if (strategy === 'optimal') return byOptimal(orders, costs);
  return byAuction(orders, costs, random);
}
