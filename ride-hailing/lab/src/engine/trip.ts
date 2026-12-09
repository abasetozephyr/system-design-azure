/**
 * The trip state machine: the customer-visible truth, with guards, a version
 * and an ordered history.
 *
 * Every transition is applied by one writer and carries the version it expects.
 * A second writer — a retried accept, a duplicated webhook, a delayed cancel —
 * is rejected rather than silently applied, which is what makes the history
 * usable as evidence.
 */
import type { Point, Product } from './types';

export type TripState =
  | 'requested'
  | 'searching'
  | 'accepted'
  | 'arrived'
  | 'in_progress'
  | 'completed'
  | 'settled'
  | 'cancelled_rider'
  | 'cancelled_driver'
  | 'no_driver';

export type TripEvent =
  | 'dispatch'
  | 'assign'
  | 'arrive'
  | 'start'
  | 'complete'
  | 'settle'
  | 'cancel_rider'
  | 'cancel_driver'
  | 'give_up';

const TRANSITIONS: Record<TripEvent, Partial<Record<TripState, TripState>>> = {
  dispatch: { requested: 'searching' },
  assign: { searching: 'accepted' },
  arrive: { accepted: 'arrived' },
  start: { arrived: 'in_progress' },
  complete: { in_progress: 'completed' },
  settle: { completed: 'settled' },
  cancel_rider: {
    requested: 'cancelled_rider',
    searching: 'cancelled_rider',
    accepted: 'cancelled_rider',
    arrived: 'cancelled_rider',
  },
  cancel_driver: { accepted: 'cancelled_driver', arrived: 'cancelled_driver' },
  give_up: { searching: 'no_driver' },
};

export interface HistoryEntry {
  at: number;
  event: TripEvent;
  from: TripState;
  to: TripState;
  version: number;
}

export interface TripInit {
  id: number;
  riderId: string;
  product: Product;
  pickup: Point;
  dropoff: Point;
  quoteId: string;
  quotedPrice: number;
  at: number;
}

export interface TripResult {
  applied: boolean;
  from: TripState;
  to: TripState;
  reason?: string;
}

export class Trip {
  readonly id: number;
  readonly riderId: string;
  readonly product: Product;
  readonly pickup: Point;
  readonly dropoff: Point;
  readonly quoteId: string;
  readonly quotedPrice: number;
  readonly requestedAt: number;
  state: TripState = 'requested';
  version = 0;
  driverId?: number;
  leaseToken?: number;
  finalFare?: number;
  history: HistoryEntry[] = [];

  constructor(init: TripInit) {
    this.id = init.id;
    this.riderId = init.riderId;
    this.product = init.product;
    this.pickup = init.pickup;
    this.dropoff = init.dropoff;
    this.quoteId = init.quoteId;
    this.quotedPrice = init.quotedPrice;
    this.requestedAt = init.at;
  }

  /**
   * Apply an event if the current state allows it. `expectedVersion` is the
   * idempotency guard: a writer that saw version 4 and arrives after version
   * 5 is told so, rather than overwriting the newer state.
   */
  send(event: TripEvent, at: number, expectedVersion?: number, driverId?: number, leaseToken?: number): TripResult {
    const from = this.state;
    if (expectedVersion !== undefined && expectedVersion !== this.version) {
      return {
        applied: false,
        from,
        to: from,
        reason: `stale writer: expected v${expectedVersion}, state is v${this.version}`,
      };
    }

    const next = TRANSITIONS[event][from];
    if (!next) {
      return { applied: false, from, to: from, reason: `illegal transition: ${event} from ${from}` };
    }

    if (event === 'assign' && (driverId === undefined || leaseToken === undefined)) {
      return { applied: false, from, to: from, reason: 'assign needs a driver and a lease token' };
    }

    if (event === 'assign') {
      this.driverId = driverId;
      this.leaseToken = leaseToken;
    }

    this.state = next;
    this.version += 1;
    this.history.push({ at, event, from, to: next, version: this.version });
    return { applied: true, from, to: next };
  }

  get isOpen(): boolean {
    return (
      this.state === 'requested' ||
      this.state === 'searching' ||
      this.state === 'accepted' ||
      this.state === 'arrived' ||
      this.state === 'in_progress'
    );
  }

  get isTerminal(): boolean {
    return (
      this.state === 'settled' ||
      this.state === 'cancelled_rider' ||
      this.state === 'cancelled_driver' ||
      this.state === 'no_driver'
    );
  }
}
