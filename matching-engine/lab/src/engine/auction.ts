/**
 * The opening / closing auction: one price, one print, everybody at that price.
 *
 * Continuous trading has a taker and a maker. An auction has neither: all the
 * orders are collected while the book is uncrossed, then a single price is chosen
 * that maximises the volume that can trade, and every eligible order trades at
 * that price in time priority. The price is a pure function of the order set, so
 * it is the same on every replica — which is what makes the auction safe to
 * replay.
 */

import type { Side } from './types';

export interface AuctionOrderInput {
  id: number;
  client: string;
  side: Side;
  qty: number;
  remaining: number;
  /** Ticks. Market orders carry +Infinity for buys, -Infinity for sells. */
  price: number;
  market: boolean;
  /** Arrival sequence: the tie-break for time priority. */
  seq: number;
}

export interface AuctionCandidate {
  price: number;
  demand: number;
  supply: number;
  volume: number;
  imbalance: number;
  selected: boolean;
}

export interface UncrossResult {
  price: number;
  volume: number;
  surplus: 'buy' | 'sell' | 'none';
  candidates: AuctionCandidate[];
}

/**
 * Maximum executable volume, then minimum imbalance, then closest to the
 * reference price. That order of tie-breaks is the one most venues publish, and
 * the last one only matters when the other two tie, which is rare but happens
 * every day on quiet symbols.
 */
export function computeUncross(
  orders: AuctionOrderInput[],
  reference: number
): UncrossResult {
  const prices = Array.from(
    new Set(orders.filter((order) => !order.market && order.price > 0).map((order) => order.price))
  ).sort((a, b) => a - b);

  if (prices.length === 0) {
    return { price: reference, volume: 0, surplus: 'none', candidates: [] };
  }

  const candidates: AuctionCandidate[] = [];
  let best: AuctionCandidate | null = null;

  for (const price of prices) {
    let demand = 0;
    let supply = 0;
    for (const order of orders) {
      if (order.remaining <= 0) continue;
      if (order.side === 'buy' && (order.market || order.price >= price)) demand += order.remaining;
      if (order.side === 'sell' && (order.market || order.price <= price)) supply += order.remaining;
    }
    const volume = Math.min(demand, supply);
    const candidate: AuctionCandidate = {
      price,
      demand,
      supply,
      volume,
      imbalance: Math.abs(demand - supply),
      selected: false,
    };
    candidates.push(candidate);

    if (volume <= 0) continue;
    if (
      best === null ||
      volume > best.volume ||
      (volume === best.volume && candidate.imbalance < best.imbalance) ||
      (volume === best.volume &&
        candidate.imbalance === best.imbalance &&
        Math.abs(price - reference) < Math.abs(best.price - reference))
    ) {
      best = candidate;
    }
  }

  if (best === null) {
    return { price: reference, volume: 0, surplus: 'none', candidates };
  }
  best.selected = true;

  const surplus: UncrossResult['surplus'] =
    best.demand > best.supply ? 'buy' : best.supply > best.demand ? 'sell' : 'none';

  return { price: best.price, volume: best.volume, surplus, candidates };
}

/**
 * The orders that can trade at the clearing price, in the order they trade:
 * price priority first, time priority inside a price. Market orders sort to the
 * front of their side without ever reaching the subtraction of two infinities.
 */
export function eligibleOrders(
  orders: AuctionOrderInput[],
  side: Side,
  clearing: number
): AuctionOrderInput[] {
  const sortPrice = (order: AuctionOrderInput): number =>
    order.market
      ? side === 'buy'
        ? Number.MAX_SAFE_INTEGER
        : -Number.MAX_SAFE_INTEGER
      : order.price;

  return orders
    .filter((order) => order.side === side && order.remaining > 0)
    .filter((order) => (side === 'buy' ? order.price >= clearing : order.price <= clearing))
    .sort((a, b) =>
      side === 'buy'
        ? sortPrice(b) - sortPrice(a) || a.seq - b.seq
        : sortPrice(a) - sortPrice(b) || a.seq - b.seq
    );
}
