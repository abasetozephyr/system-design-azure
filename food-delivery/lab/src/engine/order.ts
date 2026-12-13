/**
 * Order state machine + kitchen queue + idempotent placement.
 * Twins: FoodDeliveryEngine.java §2–§4, system-design.md §6–§7.
 */
import type { Point } from './types';

export type OrderState =
  | 'placed' | 'accepted' | 'preparing' | 'ready' | 'picked_up'
  | 'delivered' | 'rejected' | 'cancelled';

export const LEGAL: Record<OrderState, OrderState[]> = {
  placed: ['accepted', 'rejected', 'cancelled'],
  accepted: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['picked_up'],
  picked_up: ['delivered'],
  delivered: [],
  rejected: [],
  cancelled: [],
};

export interface OrderEvent { orderId: number; state: OrderState; version: number; at: number; }

export class OrderMachine {
  state: OrderState = 'placed';
  version = 1;
  readonly events: OrderEvent[] = [];

  constructor(readonly id: number, private clock: () => number = () => Date.now()) {}

  /** CAS on version, exactly like UPDATE ... WHERE version = ?. Returns false if the race was lost. */
  transition(expectVersion: number, next: OrderState): boolean {
    if (expectVersion !== this.version) return false;
    if (!LEGAL[this.state].includes(next)) {
      throw new Error(`illegal transition ${this.state} -> ${next}`);
    }
    this.state = next;
    this.version += 1;
    this.events.push({ orderId: this.id, state: next, version: this.version, at: this.clock() });
    return true;
  }

  next(expectedLegal?: OrderState): OrderState[] { void expectedLegal; return LEGAL[this.state]; }
}

export interface PlacedOrder {
  orderId: number;
  machine: OrderMachine;
  restaurantId: number;
  restaurantPos: Point;
  customerPos: Point;
  total: number;
}

/** placeOrder dedup: same idempotency key -> same order (internals.md §7). */
export class OrderBook {
  private byKey = new Map<string, PlacedOrder>();
  private nextId = 1;

  place(input: {
    idempotencyKey: string; restaurantId: number; restaurantPos: Point; customerPos: Point; total: number;
  }): PlacedOrder {
    const existing = this.byKey.get(input.idempotencyKey);
    if (existing) return existing;
    const machine = new OrderMachine(this.nextId);
    const order: PlacedOrder = { orderId: this.nextId, machine, restaurantId: input.restaurantId, restaurantPos: input.restaurantPos, customerPos: input.customerPos, total: input.total };
    this.nextId += 1;
    this.byKey.set(input.idempotencyKey, order);
    return order;
  }

  get size(): number { return this.byKey.size; }
}

/** Per-restaurant FIFO kitchen queue with EWMA per-ticket seconds (internals.md §4). */
export class KitchenQueue {
  private queue: number[] = [];
  private ewma = 240; // 4 min prior

  accept(orderId: number): void { this.queue.push(orderId); }

  ready(orderId: number, observedSec = 300): void {
    this.queue = this.queue.filter((q) => q !== orderId);
    this.ewma = 0.8 * this.ewma + 0.2 * observedSec;
  }

  position(orderId: number): number { return this.queue.indexOf(orderId); }
  etaSecFor(orderId: number): number {
    const p = this.position(orderId);
    return p < 0 ? 0 : p * this.ewma;
  }
  get size(): number { return this.queue.length; }
  get secPerTicket(): number { return this.ewma; }
}
