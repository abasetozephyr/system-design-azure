/**
 * Dispatch: four strategies over the same snapshot, so their difference is
 * measured rather than asserted.
 *
 * All four receive the same cost matrix. That is deliberate: the interesting
 * part is not how a pair's cost is computed but how the pairs are chosen, and
 * the cost matrix is the boundary between the two problems.
 */
import type {
  Candidate,
  DispatchResult,
  DispatchWeights,
  RideRequest,
  Strategy,
} from './types';

export interface Entry {
  request: RideRequest;
  candidates: Candidate[];
}

/** The pairwise cost of sending this driver to this rider. */
export function pairCost(
  request: RideRequest,
  candidate: Candidate,
  weights: DispatchWeights,
): number {
  return (
    weights.pickup * candidate.etaSec +
    weights.wait * request.waitSec +
    weights.deadhead * candidate.deadheadSec -
    weights.acceptance * candidate.acceptance
  );
}

interface MatrixResult {
  entries: Entry[];
  costs: number[][];
  pairCosts: number;
  matrixMs: number;
}

function buildMatrix(entries: Entry[], weights: DispatchWeights): MatrixResult {
  const started = now();
  let pairCosts = 0;
  const costs = entries.map((entry) => {
    const row = entry.candidates.map((candidate) => {
      pairCosts += 1;
      return pairCost(entry.request, candidate, weights);
    });
    return row;
  });
  return { entries, costs, pairCosts, matrixMs: now() - started };
}

function now(): number {
  // `performance` exists in every browser this lab runs in; a simulator's
  // microsecond is not the design's, so it is a relative measurement only.
  if (typeof performance !== 'undefined') return performance.now();
  return Date.now();
}

/**
 * Greedy in arrival order: the first rider takes their closest car. It is the
 * strategy everyone writes first and the one that starves the tenth rider of a
 * surge, because the car at the kerb is gone by the time they are considered.
 */
function byNearest(entries: Entry[], costs: number[][]): DispatchResult {
  const taken = new Set<number>();
  const assignments: DispatchResult['assignments'] = [];
  const unmatched: number[] = [];

  entries.forEach((entry, row) => {
    let bestColumn = -1;
    let bestCost = Number.POSITIVE_INFINITY;
    entry.candidates.forEach((candidate, column) => {
      if (taken.has(candidate.driverId)) return;
      if (costs[row][column] < bestCost) {
        bestCost = costs[row][column];
        bestColumn = column;
      }
    });
    if (bestColumn < 0) {
      unmatched.push(entry.request.id);
      return;
    }
    const candidate = entry.candidates[bestColumn];
    taken.add(candidate.driverId);
    assignments.push({
      requestId: entry.request.id,
      driverId: candidate.driverId,
      etaSec: candidate.etaSec,
      cost: bestCost,
    });
  });

  return {
    strategy: 'nearest',
    assignments,
    unmatched,
    pairCosts: 0,
    offersSent: assignments.length,
    matrixMs: 0,
    solveMs: 0,
  };
}

/**
 * Batched greedy: every pair across the batch is ranked together, and the
 * cheapest pair in the whole batch is taken first. This is the fairness
 * mechanism: the batch is assigned as a set, not in arrival order, so the
 * total pickup time falls even though an individual rider may wait longer.
 */
function byBatchedGreedy(entries: Entry[], costs: number[][]): DispatchResult {
  const pairs: { row: number; column: number; cost: number }[] = [];
  entries.forEach((entry, row) => {
    entry.candidates.forEach((candidate, column) => {
      pairs.push({ row, column, cost: costs[row][column] });
    });
  });
  pairs.sort((a, b) => a.cost - b.cost);

  const usedRows = new Set<number>();
  const usedDrivers = new Set<number>();
  const assignments: DispatchResult['assignments'] = [];

  for (const pair of pairs) {
    if (usedRows.has(pair.row)) continue;
    const candidate = entries[pair.row].candidates[pair.column];
    // Uniqueness is the driver, not the column: two riders' candidate lists
    // can hold the same car at different positions, and one car is one trip.
    if (usedDrivers.has(candidate.driverId)) continue;
    usedRows.add(pair.row);
    usedDrivers.add(candidate.driverId);
    assignments.push({
      requestId: entries[pair.row].request.id,
      driverId: candidate.driverId,
      etaSec: candidate.etaSec,
      cost: pair.cost,
    });
  }

  const unmatched = entries
    .filter((entry, row) => !usedRows.has(row))
    .map((entry) => entry.request.id);

  return {
    strategy: 'batched',
    assignments,
    unmatched,
    pairCosts: 0,
    offersSent: assignments.length,
    matrixMs: 0,
    solveMs: 0,
  };
}

/**
 * Kuhn–Munkres on the cost matrix, padded square with a rejection cost.
 *
 * The columns are the batch's **whole driver pool**, not each rider's candidate
 * list: two riders must be able to compete for the same car, and a column that
 * meant "my second candidate" for every row would let one car be assigned twice.
 * This is the difference between an assignment problem and a per-row choice.
 */
function byOptimal(entries: Entry[], costs: number[][]): DispatchResult {
  const driverIndex = new Map<number, number>();
  const driverIds: number[] = [];
  for (const entry of entries) {
    for (const candidate of entry.candidates) {
      if (!driverIndex.has(candidate.driverId)) {
        driverIndex.set(candidate.driverId, driverIds.length);
        driverIds.push(candidate.driverId);
      }
    }
  }

  const rows = entries.length;
  const columns = driverIds.length;
  const n = Math.max(rows, columns);

  if (n === 0) {
    return {
      strategy: 'optimal',
      assignments: [],
      unmatched: entries.map((entry) => entry.request.id),
      pairCosts: 0,
      offersSent: 0,
      matrixMs: 0,
      solveMs: 0,
    };
  }

  const reject = 1e7;
  const matrix: number[][] = Array.from({ length: n }, () =>
    new Array<number>(n).fill(reject),
  );
  const pairsByRow = entries.map((entry, row) => {
    const map = new Map<number, { candidate: Candidate; cost: number }>();
    entry.candidates.forEach((candidate, column) => {
      map.set(candidate.driverId, { candidate, cost: costs[row][column] });
      const index = driverIndex.get(candidate.driverId);
      if (index !== undefined) matrix[row][index] = costs[row][column];
    });
    return map;
  });

  const assignment = hungarian(matrix);
  const assignments: DispatchResult['assignments'] = [];
  const unmatched: number[] = [];

  for (let row = 0; row < rows; row += 1) {
    const column = assignment[row];
    const driverId = column >= 0 && column < columns ? driverIds[column] : undefined;
    const pair = driverId !== undefined ? pairsByRow[row].get(driverId) : undefined;
    if (!pair) {
      unmatched.push(entries[row].request.id);
      continue;
    }
    assignments.push({
      requestId: entries[row].request.id,
      driverId: pair.candidate.driverId,
      etaSec: pair.candidate.etaSec,
      cost: pair.cost,
    });
  }

  return {
    strategy: 'optimal',
    assignments,
    unmatched,
    pairCosts: 0,
    offersSent: assignments.length,
    matrixMs: 0,
    solveMs: 0,
  };
}

/**
 * Offers, not assignments: the driver's acceptance is the real decision, so
 * the auction sends the three cheapest offers and takes the first acceptance.
 * The cost of a declined offer shows up as extra offers per match.
 */
function byAuction(
  entries: Entry[],
  costs: number[][],
  random: () => number,
): DispatchResult {
  const taken = new Set<number>();
  const assignments: DispatchResult['assignments'] = [];
  const unmatched: number[] = [];
  let offersSent = 0;

  entries.forEach((entry, row) => {
    const ranked = entry.candidates
      .map((candidate, column) => ({ candidate, cost: costs[row][column] }))
      .filter((pair) => !taken.has(pair.candidate.driverId))
      .sort((a, b) => a.cost - b.cost)
      .slice(0, 3);

    let winner: { candidate: Candidate; cost: number } | null = null;
    for (const pair of ranked) {
      offersSent += 1;
      if (random() < pair.candidate.acceptance) {
        winner = pair;
        break;
      }
    }

    if (!winner) {
      unmatched.push(entry.request.id);
      return;
    }
    taken.add(winner.candidate.driverId);
    assignments.push({
      requestId: entry.request.id,
      driverId: winner.candidate.driverId,
      etaSec: winner.candidate.etaSec,
      cost: winner.cost,
    });
  });

  return {
    strategy: 'auction',
    assignments,
    unmatched,
    pairCosts: 0,
    offersSent,
    matrixMs: 0,
    solveMs: 0,
  };
}

/**
 * The cost matrix is built once per strategy run, and the strategy is the only
 * difference between the four results. `random` is injected so a test can pin
 * an auction's outcome.
 */
export function dispatch(
  entries: Entry[],
  strategy: Strategy,
  weights: DispatchWeights,
  random: () => number = Math.random,
): DispatchResult {
  const { costs, pairCosts, matrixMs } = buildMatrix(entries, weights);
  const solveStarted = now();

  let result: DispatchResult;
  if (strategy === 'nearest') result = byNearest(entries, costs);
  else if (strategy === 'batched') result = byBatchedGreedy(entries, costs);
  else if (strategy === 'optimal') result = byOptimal(entries, costs);
  else result = byAuction(entries, costs, random);

  result.pairCosts = pairCosts;
  result.matrixMs = matrixMs;
  result.solveMs = Math.max(0, now() - solveStarted);
  result.strategy = strategy;
  return result;
}

/**
 * Kuhn–Munkres with potentials (the e-maxx formulation). Returns, for each
 * row, the column it was assigned to, or -1.
 */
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
    const minv = new Array<number>(m + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Array<boolean>(m + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= m; j += 1) {
        if (used[j]) continue;
        const current = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (current < minv[j]) {
          minv[j] = current;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j += 1) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j += 1) {
    if (p[j] > 0) assignment[p[j] - 1] = j - 1;
  }
  return assignment;
}
