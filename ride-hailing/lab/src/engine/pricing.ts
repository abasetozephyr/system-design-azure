/**
 * Surge as a market: solve for the price at which the riders willing to pay
 * meet the drivers willing to drive, then apply the four rules that make a
 * multiplier survivable — a cap, hysteresis, smoothing and an audit trail.
 *
 * The model is the standard linear one:
 *
 *   demand(p) = a − b·(p − p0)     riders per minute at price p
 *   supply(p) = s + e·(p − p0)     driver-trips per minute at price p
 *
 * with `b = a / elasticityDollars` and `e = s / supplyDollars`: the two
 * constants say how many dollars it takes to remove all demand, or to double
 * the supply. That is enough to produce the shapes a real city shows —
 * a shortage prices up, and the priced-out riders are the shortage.
 */

export interface SurgeInput {
  /** Requests per minute observed at the base price. */
  demandPerMin: number;
  /** Idle drivers available to be dispatched. */
  idleDrivers: number;
  /** Mean trip length in minutes, which turns drivers into trips per minute. */
  avgTripMin: number;
  /** The base price of the product, in dollars. */
  basePrice: number;
  /** The cap the jurisdiction allows. */
  cap: number;
  /** Dollars of price rise that remove all demand (elasticity). */
  demandDollars: number;
  /** Dollars of price rise that double the supply. */
  supplyDollars: number;
}

export interface SurgeResult {
  multiplier: number;
  price: number;
  /** Trips served per minute at the clearing price. */
  servedPerMin: number;
  /** Riders per minute who choose not to ride at the clearing price. */
  pricedOutPerMin: number;
  supplyAtPrice: number;
  demandAtPrice: number;
  /** True when the price is the equilibrium rather than the cap. */
  clears: boolean;
  /** What the multiplier would be without the cap. */
  uncapped: number;
}

export function solveSurge(input: SurgeInput): SurgeResult {
  const base = Math.max(0.01, input.basePrice);
  const idle = Math.max(0, input.idleDrivers);
  const tripMin = Math.max(1, input.avgTripMin);
  const supplyPerMin = idle / tripMin;
  const demandPerMin = Math.max(0, input.demandPerMin);

  const b = Math.max(1e-6, demandPerMin / Math.max(1e-6, input.demandDollars));
  const e = Math.max(1e-6, supplyPerMin / Math.max(1e-6, input.supplyDollars));

  // a − b·Δ = s + e·Δ  →  Δ = (a − s) / (b + e)
  const delta = (demandPerMin - supplyPerMin) / (b + e);
  const uncappedPrice = Math.max(base, base + delta);
  const uncapped = uncappedPrice / base;
  const price = Math.min(base * input.cap, uncappedPrice);
  const multiplier = price / base;

  const demandAtPrice = Math.max(0, demandPerMin - b * (price - base));
  const supplyAtPrice = Math.max(0, supplyPerMin + e * (price - base));
  const servedPerMin = Math.min(demandAtPrice, supplyAtPrice);

  return {
    multiplier,
    price,
    servedPerMin,
    pricedOutPerMin: Math.max(0, demandAtPrice - servedPerMin),
    supplyAtPrice,
    demandAtPrice,
    clears: uncapped <= input.cap + 1e-9,
    uncapped,
  };
}

export interface Hysteresis {
  /** A cell enters surge above this. */
  enter: number;
  /** It leaves below this. */
  exit: number;
  /** It stays in whatever state it entered for at least this long. */
  minHoldMin: number;
}

export const DEFAULT_HYSTERESIS: Hysteresis = { enter: 1.2, exit: 1.1, minHoldMin: 3 };

export interface SurgeState {
  multiplier: number;
  sinceMin: number;
  inSurge: boolean;
}

/**
 * Without hysteresis a cell flickers 1.0 → 1.4 → 1.0 every thirty seconds and
 * the rider watches the price change while reading it. The hold is what makes
 * a multiplier a product rather than a signal.
 */
export function applyHysteresis(
  previous: SurgeState,
  desired: SurgeResult,
  config: Hysteresis = DEFAULT_HYSTERESIS,
): SurgeState {
  const wanted = desired.multiplier;
  if (!previous.inSurge) {
    if (wanted >= config.enter) {
      return { multiplier: wanted, sinceMin: 0, inSurge: true };
    }
    return { multiplier: 1, sinceMin: previous.sinceMin + 1, inSurge: false };
  }

  const held = previous.sinceMin + 1;
  if (wanted <= config.exit && held >= config.minHoldMin) {
    return { multiplier: 1, sinceMin: 0, inSurge: false };
  }
  return { multiplier: wanted, sinceMin: held, inSurge: true };
}

/**
 * Smoothing across the map: a hexagon at 3.0× beside one at 1.0× is a cliff
 * riders walk across, so a cell is pulled towards its neighbours and the
 * gradient is capped.
 */
export function smoothMultipliers(
  cells: { key: string; multiplier: number }[],
  neighbours: Map<string, string[]>,
  maxGradient = 0.5,
): Map<string, number> {
  const byKey = new Map(cells.map((cell) => [cell.key, cell.multiplier]));
  const out = new Map<string, number>();

  for (const cell of cells) {
    const near = neighbours.get(cell.key) ?? [];
    const values = near.map((key) => byKey.get(key)).filter((v): v is number => v !== undefined);
    const average = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : cell.multiplier;
    const blended = cell.multiplier * 0.7 + average * 0.3;
    const bounded = Math.max(
      cell.multiplier - maxGradient,
      Math.min(cell.multiplier + maxGradient, blended),
    );
    out.set(cell.key, Math.max(1, Math.min(cell.multiplier, bounded)));
  }

  return out;
}

/** A fare, computed from a trip's own numbers and the rule set's version. */
export interface FareInput {
  meters: number;
  seconds: number;
  baseFare: number;
  perKm: number;
  perMin: number;
  surge: number;
  tolls: number;
  taxRate: number;
  minimumFare: number;
}

export interface FareBreakdown {
  base: number;
  distance: number;
  time: number;
  surge: number;
  tolls: number;
  subtotal: number;
  tax: number;
  total: number;
  minimumApplied: boolean;
}

export function computeFare(input: FareInput): FareBreakdown {
  const base = input.baseFare;
  const distance = (input.meters / 1000) * input.perKm;
  const time = (input.seconds / 60) * input.perMin;
  const preSurge = base + distance + time;
  const surge = preSurge * (Math.max(1, input.surge) - 1);
  const tolls = input.tolls;
  const subtotal = preSurge + surge + tolls;
  const minimumApplied = subtotal < input.minimumFare;
  const floored = minimumApplied ? input.minimumFare : subtotal;
  const tax = floored * input.taxRate;
  return {
    base,
    distance,
    time,
    surge,
    tolls,
    subtotal: floored,
    tax,
    total: floored + tax,
    minimumApplied,
  };
}
