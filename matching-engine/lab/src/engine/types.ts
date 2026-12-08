/**
 * Domain types for the matching engine.
 *
 * Prices are integer ticks, never floating point: 12345 with tickSize 0.01 is
 * $123.45. Quantities are integer shares. Money arithmetic that is not exact is
 * a bug that shows up as a reconciliation break weeks later, so nothing in the
 * hot path divides by anything but integers.
 */

export type Side = 'buy' | 'sell';

/** A market order is a limit order at an infinite price; the engine keeps them apart only for display. */
export type OrderType = 'limit' | 'market' | 'stop' | 'stop-limit';

/** GTC rests, IOC cancels the remainder, FOK is rejected unless it fills completely. */
export type TimeInForce = 'GTC' | 'IOC' | 'FOK';

export type OrderStatus = 'new' | 'resting' | 'partial' | 'filled' | 'cancelled' | 'rejected';

/** How the engine shares a fill across the resting orders at one price. */
export type Allocation = 'fifo' | 'pro-rata';

export interface OrderRequest {
  /** Client-assigned order id; the engine's index maps it to a slot. */
  id: number;
  /** Firm, desk or retail session. Used for entitlements and self-trade prevention. */
  client: string;
  side: Side;
  type: OrderType;
  tif: TimeInForce;
  qty: number;
  /** Required for limit and stop-limit. Ticks. */
  price?: number;
  /** Iceberg: the displayed slice. Omitted for a normal order. */
  displayQty?: number;
  /** Stop and stop-limit only: the last trade price that triggers the order. */
  stopPrice?: number;
}

export interface Trade {
  id: number;
  seq: number;
  price: number;
  qty: number;
  takerId: number;
  makerId: number;
  takerClient: string;
  makerClient: string;
  aggressor: Side;
  kind: 'continuous' | 'auction';
}

export interface LevelView {
  price: number;
  qty: number;
  orders: number;
}

export interface QueueEntryView {
  id: number;
  client: string;
  qty: number;
  remaining: number;
  display: number;
  hidden: number;
  seq: number;
  status: OrderStatus;
}

export interface BookSnapshot {
  symbol: string;
  tickSize: number;
  mode: 'continuous' | 'auction';
  bestBid: number;
  bestAsk: number;
  spread: number;
  mid: number;
  lastPrice: number;
  bids: LevelView[];
  asks: LevelView[];
  bidQty: number;
  askQty: number;
  /** (bid - ask) / (bid + ask) over the whole book, in [-1, 1]. */
  imbalance: number;
  restingOrders: number;
  stops: number;
  seq: number;
  trades: number;
  volume: number;
}

export type EngineEvent =
  | { kind: 'ack'; orderId: number; seq: number; detail: string }
  | { kind: 'reject'; orderId: number; reason: string }
  | { kind: 'rest'; orderId: number; price: number; qty: number; seq: number; display: number }
  | { kind: 'fill'; orderId: number; trade: Trade; remaining: number }
  | { kind: 'cancel'; orderId: number; qty: number; reason: string }
  | { kind: 'amend'; orderId: number; price: number; qty: number; lostPriority: boolean }
  | { kind: 'trigger'; orderId: number; stopPrice: number; lastPrice: number }
  | { kind: 'iceberg'; orderId: number; display: number; hidden: number }
  | {
      kind: 'auction';
      price: number;
      volume: number;
      orders: number;
      candidates: { price: number; volume: number }[];
    };

export interface EngineStats {
  accepted: number;
  matched: number;
  rested: number;
  cancelled: number;
  rejected: number;
  trades: number;
  volume: number;
  notional: number;
}

export function createStats(): EngineStats {
  return {
    accepted: 0,
    matched: 0,
    rested: 0,
    cancelled: 0,
    rejected: 0,
    trades: 0,
    volume: 0,
    notional: 0,
  };
}
