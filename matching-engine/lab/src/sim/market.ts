/**
 * A synthetic market: three market makers quoting both sides, takers crossing the
 * spread, an iceberg working in the dark and the occasional cancel. It is not a
 * model of any real venue — it is a way to put a realistic shape of load on the
 * book so the ladder moves the way a real one does.
 */

import type { OrderBook } from '../engine/orderBook';
import { mulberry32 } from '../engine/rng';
import type { EngineEvent, OrderRequest, Side } from '../engine/types';

export interface SymbolSpec {
  ticker: string;
  name: string;
  /** Ticks at 1 cent. */
  price: number;
  tickSize: number;
  /** Orders resting on a side after seeding: a liquid name has hundreds. */
  depth: number;
  /** How far takers are willing to reach through the book, in ticks. */
  reach: number;
}

export const SYMBOLS: SymbolSpec[] = [
  { ticker: 'ACME', name: 'Acme Industries', price: 19_000, tickSize: 1, depth: 9, reach: 4 },
  { ticker: 'BLUE', name: 'Blue Harbour', price: 4_120, tickSize: 1, depth: 7, reach: 3 },
  { ticker: 'CYGN', name: 'Cygnus Systems', price: 62_500, tickSize: 1, depth: 11, reach: 6 },
  { ticker: 'DLTA', name: 'Delta Logistics', price: 860, tickSize: 1, depth: 5, reach: 2 },
];

export function symbolByTicker(ticker: string): SymbolSpec {
  return SYMBOLS.find((spec) => spec.ticker === ticker) ?? SYMBOLS[0];
}

const MAKERS = ['MM-VIRTU', 'MM-JANE', 'MM-HUDSON'];
const TAKERS = ['RETAIL-APP', 'RETAIL-WEB', 'HFT-FLOW', 'PROP-9'];
const ICEBERG_CLIENT = 'ICEBERG-01';

export class MarketSimulator {
  aggression = 1;
  /** Resting orders the book may reach before the flow sheds depth instead. */
  maxResting = 500;
  private readonly book: OrderBook;
  private readonly spec: SymbolSpec;
  private rand: () => number;
  private nextId = 1;
  private live = new Set<number>();

  constructor(book: OrderBook, spec: SymbolSpec, seed = 0x51a7) {
    this.book = book;
    this.spec = spec;
    this.rand = mulberry32(seed);
  }

  /** A book with nothing in it has nothing to match: fill both sides first. */
  seed(): void {
    const reference = this.spec.price;
    const half = Math.max(2, Math.floor(this.spec.depth / 2));
    for (let step = 1; step <= half; step += 1) {
      for (const side of ['buy', 'sell'] as Side[]) {
        const price = side === 'buy' ? reference - step : reference + step;
        const orders = 2 + Math.floor(this.rand() * 3);
        for (let i = 0; i < orders; i += 1) {
          this.place({
            id: this.nextId++,
            client: MAKERS[Math.floor(this.rand() * MAKERS.length)],
            side,
            type: 'limit',
            tif: 'GTC',
            qty: 100 + Math.floor(this.rand() * 900),
            price,
          });
        }
      }
    }
    this.quoteBothSides();
  }

  /** Put a market maker on both sides so the seed book has a touch. */
  private quoteBothSides(): void {
    this.quote();
    this.quote();
  }

  step(actions = 1): EngineEvent[] {
    const events: EngineEvent[] = [];
    for (let i = 0; i < actions; i += 1) {
      events.push(...this.action());
    }
    return events;
  }

  private action(): EngineEvent[] {
    // A book that only ever gains size is not a market: makers re-quote and pull
    // stale depth all day. Past the cap, this stands in for that churn, which is
    // what keeps the ladder, the queue panel and the per-frame invariant check
    // bounded however long the page runs.
    if (this.book.restingCount() >= this.maxResting) {
      const evicted = this.evictOldest();
      if (evicted.length > 0) return evicted;
    }
    const roll = this.rand();
    if (roll < 0.3) return this.quote();
    if (roll < 0.62) return this.cross();
    if (roll < 0.72) return this.provide();
    if (roll < 0.78) return this.iceberg();
    if (roll < 0.99) return this.cancelResting();
    return [];
  }

  /** Market makers move their quotes around the touch; the spread moves with them. */
  private quote(): EngineEvent[] {
    const bestBid = this.book.bestBid();
    const bestAsk = this.book.bestAsk();
    const mid = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : this.spec.price;
    const half = Math.max(1, Math.round((bestAsk - bestBid) / 4) || 1);
    const side: Side = this.rand() < 0.5 ? 'buy' : 'sell';
    const offset = Math.round(half * this.aggression);
    const price = side === 'buy' ? Math.round(mid) - offset : Math.round(mid) + offset;
    return this.place({
      id: this.nextId++,
      client: MAKERS[Math.floor(this.rand() * MAKERS.length)],
      side,
      type: 'limit',
      tif: 'GTC',
      qty: 200 + Math.floor(this.rand() * 1_400),
      price: Math.max(1, price),
    });
  }

  private cross(): EngineEvent[] {
    const side: Side = this.rand() < 0.5 ? 'buy' : 'sell';
    const best = side === 'buy' ? this.book.bestAsk() : this.book.bestBid();
    if (best <= 0) return this.provide();
    const market = this.rand() < 0.08;
    const reach = Math.floor(this.rand() * (this.spec.reach + 1));
    const price = side === 'buy' ? best + reach : Math.max(1, best - reach);
    return this.place({
      id: this.nextId++,
      client: TAKERS[Math.floor(this.rand() * TAKERS.length)],
      side,
      type: market ? 'market' : 'limit',
      tif: this.rand() < 0.15 ? 'IOC' : 'GTC',
      qty: 100 + Math.floor(this.rand() * 800),
      price: market ? undefined : price,
    });
  }

  private provide(): EngineEvent[] {
    const side: Side = this.rand() < 0.5 ? 'buy' : 'sell';
    const best = side === 'buy' ? this.book.bestBid() : this.book.bestAsk();
    if (best <= 0) return [];
    const offset = 1 + Math.floor(this.rand() * (this.spec.reach + 3));
    const price = side === 'buy' ? best - offset : best + offset;
    return this.place({
      id: this.nextId++,
      client: TAKERS[Math.floor(this.rand() * TAKERS.length)],
      side,
      type: 'limit',
      tif: 'GTC',
      qty: 100 + Math.floor(this.rand() * 2_000),
      price: Math.max(1, price),
    });
  }

  private iceberg(): EngineEvent[] {
    const side: Side = this.rand() < 0.5 ? 'buy' : 'sell';
    const best = side === 'buy' ? this.book.bestBid() : this.book.bestAsk();
    if (best <= 0) return [];
    return this.place({
      id: this.nextId++,
      client: ICEBERG_CLIENT,
      side,
      type: 'limit',
      tif: 'GTC',
      qty: 1_000 + Math.floor(this.rand() * 2_000),
      price: best,
      displayQty: 200,
    });
  }

  private cancelResting(): EngineEvent[] {
    const ids = Array.from(this.live);
    if (ids.length < 4) return [];
    const id = ids[Math.floor(this.rand() * ids.length)];
    this.live.delete(id);
    return this.book.cancel(id);
  }

  /** Pull the longest-resting order: the depth a maker would refresh first. */
  private evictOldest(): EngineEvent[] {
    for (const id of this.live) {
      this.live.delete(id);
      const events = this.book.cancel(id);
      if (events.some((event) => event.kind === 'cancel')) return events;
    }
    return [];
  }

  private place(request: OrderRequest): EngineEvent[] {
    const events = this.book.submit(request);
    for (const event of events) {
      if (event.kind === 'rest') this.live.add(event.orderId);
      if (event.kind === 'cancel' || event.kind === 'reject') this.live.delete(event.orderId);
      // A taker that fills completely leaves the book. Keeping its id here would
      // make the cancel policy and the depth cap pick orders that no longer exist.
      if (event.kind === 'fill' && event.remaining === 0) this.live.delete(event.orderId);
    }
    return events;
  }
}
