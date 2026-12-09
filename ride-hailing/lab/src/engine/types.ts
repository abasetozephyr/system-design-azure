/**
 * Domain types for the ride-hailing lab.
 *
 * Coordinates are metres in a synthetic city, with the origin at its north-west
 * corner. Times are seconds of simulated time, never wall-clock: the lab's clock
 * is the simulation's, so every deadline in the design is testable without a
 * sleep.
 */

export interface Point {
  x: number;
  y: number;
}

export type Product = 'economy' | 'comfort' | 'xl';

export const PRODUCTS: Product[] = ['economy', 'comfort', 'xl'];

/** The driver state machine of the design: a lease, not a flag. */
export type DriverStatus = 'offline' | 'online' | 'enroute' | 'ontrip';

export interface Driver {
  id: number;
  name: string;
  pos: Point;
  status: DriverStatus;
  product: Product;
  rating: number;
  /** Historical acceptance rate, the input to the dispatch cost function. */
  acceptance: number;
  /** The lease: a driver is in exactly one trip, or none. */
  lease?: { tripId: number; token: number; expiresAt: number };
  /** Filled while a trip is active, so the map can draw a car. */
  activeTripId?: number;
  /** Idle drivers diffuse slowly, which keeps the map alive. */
  heading: Point;
}

export interface RideRequest {
  id: number;
  pos: Point;
  dropoff: Point;
  product: Product;
  /** Simulated second the request arrived. */
  at: number;
  /** How long the rider has been waiting, in seconds. */
  waitSec: number;
  surge: number;
  quoteId: string;
}

export interface Candidate {
  driverId: number;
  etaSec: number;
  meters: number;
  /** Seconds from the dropoff back to this driver, the deadhead estimate. */
  deadheadSec: number;
  acceptance: number;
  product: Product;
}

export type Strategy = 'nearest' | 'batched' | 'optimal' | 'auction';

export interface Assignment {
  requestId: number;
  driverId: number;
  etaSec: number;
  cost: number;
}

export interface DispatchResult {
  strategy: Strategy;
  assignments: Assignment[];
  unmatched: number[];
  /** Pair costs evaluated, i.e. the size of the cost matrix. */
  pairCosts: number;
  /** Offers sent to drivers. An auction sends more than one per ride. */
  offersSent: number;
  matrixMs: number;
  solveMs: number;
}

export interface DispatchWeights {
  /** The pickup ETA, the thing the rider feels. */
  pickup: number;
  /** How long the rider has already waited. */
  wait: number;
  /** Where the driver ends up, and whether that hurts the next neighbourhood. */
  deadhead: number;
  /** A driver who declines is worse than one further away. */
  acceptance: number;
}

export const DEFAULT_WEIGHTS: DispatchWeights = {
  pickup: 1,
  wait: 0.18,
  deadhead: 0.06,
  acceptance: 40,
};
