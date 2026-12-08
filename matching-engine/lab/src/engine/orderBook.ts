/**
 * A price-time priority limit order book.
 *
 * The shapes that matter, and why:
 *
 *  - A resting order lives in a preallocated slot array, not in an object graph.
 *    Cancelling it is pointer surgery on two neighbours plus one dictionary
 *    delete, so it costs the same whether the book holds 10 orders or 10 million.
 *  - Each price level owns an intrusive FIFO: the queue links are slot indices
 *    inside the order itself, so there is no separate list node to allocate on
 *    the hot path and no garbage to collect.
 *  - Occupied prices live in a sorted array per side (best is index 0). The
 *    browser model does a memmove on insert; a production engine keeps a
 *    tick-indexed array plus an occupancy bitmap, which turns the same steps
 *    into O(1). Both are O(1) at the best price, which is the path that matters.
 *  - Everything is deterministic: the same commands from the same start state
 *    produce the same book, the same trades and the same digest. That is what
 *    lets a second engine run the same commands and stay identical.
 */

import { computeUncross, eligibleOrders, type AuctionOrderInput } from './auction';
import {
  createStats,
  type Allocation,
  type BookSnapshot,
  type EngineEvent,
  type EngineStats,
  type LevelView,
  type OrderRequest,
  type OrderStatus,
  type QueueEntryView,
  type Side,
  type TimeInForce,
  type Trade,
} from './types';

interface Slot {
  id: number;
  client: string;
  side: Side;
  price: number;
  qty: number;
  remaining: number;
  /** Iceberg: the size of one displayed slice, 0 for a normal order. */
  peak: number;
  display: number;
  hidden: number;
  /** Resting price, 0 when the order is not in the book. */
  level: number;
  prev: number;
  next: number;
  seq: number;
  status: OrderStatus;
  active: boolean;
  resting: boolean;
}

interface Level {
  price: number;
  side: Side;
  head: number;
  tail: number;
  qty: number;
  count: number;
}

interface StopOrder {
  id: number;
  client: string;
  side: Side;
  qty: number;
  kind: 'market' | 'limit';
  stopPrice: number;
  limitPrice: number;
  tif: TimeInForce;
  display: number;
}

interface Taker {
  id: number;
  client: string;
  side: Side;
  qty: number;
  remaining: number;
  price: number;
  type: 'limit' | 'market';
  tif: TimeInForce;
}

/** The three fields a trade needs from the resting side. */
interface MakerRef {
  id: number;
  client: string;
  price: number;
}

export interface OrderBookConfig {
  symbol: string;
  tickSize: number;
  referencePrice: number;
  allocation?: Allocation;
  /** cancel-resting: the older order is cancelled when a firm trades itself. */
  stp?: 'off' | 'cancel-resting';
}

const TRADE_HISTORY = 400;

export class OrderBook {
  readonly symbol: string;
  readonly tickSize: number;
  readonly referencePrice: number;
  allocation: Allocation;
  stp: 'off' | 'cancel-resting';
  mode: 'continuous' | 'auction' = 'continuous';
  lastPrice: number;
  halted = false;

  stats: EngineStats = createStats();
  trades: Trade[] = [];

  private slots: Slot[] = [];
  private free: number[] = [];
  private index = new Map<number, number>();

  private bidLevels = new Map<number, Level>();
  private askLevels = new Map<number, Level>();
  /** Occupied prices, best first: bids descending, asks ascending. */
  private bidPrices: number[] = [];
  private askPrices: number[] = [];

  private stops: StopOrder[] = [];
  private stopIndex = new Map<number, StopOrder>();
  private pendingStops: StopOrder[] = [];

  private auctionOrders: AuctionOrderInput[] = [];
  private auctionIndex = new Map<number, AuctionOrderInput>();

  private seq = 0;
  private tradeSeq = 0;

  constructor(config: OrderBookConfig) {
    this.symbol = config.symbol;
    this.tickSize = config.tickSize;
    this.referencePrice = config.referencePrice;
    this.lastPrice = config.referencePrice;
    this.allocation = config.allocation ?? 'fifo';
    this.stp = config.stp ?? 'off';
  }

  // ---------------------------------------------------------------- commands

  submit(request: OrderRequest): EngineEvent[] {
    const events: EngineEvent[] = [];
    this.execute(request, events);
    this.settleStops(events);
    return events;
  }

  cancel(orderId: number): EngineEvent[] {
    const events: EngineEvent[] = [];

    const stop = this.stopIndex.get(orderId);
    if (stop) {
      this.stopIndex.delete(orderId);
      this.stops = this.stops.filter((candidate) => candidate.id !== orderId);
      this.stats.cancelled += 1;
      events.push({ kind: 'cancel', orderId, qty: stop.qty, reason: 'stop cancelled' });
      return events;
    }

    const queued = this.auctionIndex.get(orderId);
    if (queued) {
      this.auctionIndex.delete(orderId);
      this.auctionOrders = this.auctionOrders.filter((candidate) => candidate.id !== orderId);
      this.stats.cancelled += 1;
      events.push({ kind: 'cancel', orderId, qty: queued.remaining, reason: 'auction order cancelled' });
      return events;
    }

    const slotIdx = this.index.get(orderId);
    if (slotIdx === undefined) {
      events.push({ kind: 'reject', orderId, reason: 'unknown order' });
      return events;
    }

    const slot = this.slots[slotIdx];
    const remaining = slot.remaining;
    this.detach(slotIdx);
    slot.status = 'cancelled';
    this.release(slotIdx);
    this.stats.cancelled += 1;
    events.push({ kind: 'cancel', orderId, qty: remaining, reason: 'client cancel' });
    return events;
  }

  amend(orderId: number, patch: { qty?: number; price?: number }): EngineEvent[] {
    const events: EngineEvent[] = [];
    const slotIdx = this.index.get(orderId);
    if (slotIdx === undefined) {
      events.push({ kind: 'reject', orderId, reason: 'unknown order' });
      return events;
    }
    const slot = this.slots[slotIdx];
    const nextQty = patch.qty ?? slot.remaining;
    const nextPrice = patch.price ?? slot.level;
    if (nextQty <= 0) {
      return this.cancel(orderId);
    }

    const priceChanged = nextPrice !== slot.price;
    const qtyIncreased = nextQty > slot.remaining;
    const lostPriority = priceChanged || qtyIncreased;

    if (!lostPriority) {
      // Down in size at the same price: priority is kept, which is the whole
      // reason venues allow this special case.
      const level = this.levelOf(slot.side, slot.level);
      if (level) level.qty += nextQty - slot.remaining;
      this.resizeSlot(slot, nextQty);
      events.push({ kind: 'amend', orderId, price: slot.price, qty: nextQty, lostPriority: false });
      return events;
    }

    const level = this.levelOf(slot.side, slot.level);
    if (level) this.detach(slotIdx);
    this.resizeSlot(slot, nextQty);
    slot.price = nextPrice;
    slot.seq = this.seq++;
    this.restSlot(slotIdx, slot.side, nextPrice);
    events.push({ kind: 'amend', orderId, price: nextPrice, qty: nextQty, lostPriority: true });
    return events;
  }

  /**
   * Resize a resting order in place (both its original size and its remaining).
   * For an iceberg, re-derive the displayed slice too: every other path keeps
   * display + hidden equal to remaining by construction, and an amend is the one
   * command that can lower the size without a fill, so it has to do that
   * arithmetic explicitly. The slice already on display is kept: shrinking an
   * iceberg hides size, it does not hand the market a fresh slice at the front
   * of the queue.
   */
  private resizeSlot(slot: Slot, size: number): void {
    slot.qty = size;
    slot.remaining = size;
    if (slot.peak > 0) {
      slot.display = Math.min(slot.display, size);
      slot.hidden = size - slot.display;
    }
  }

  // ----------------------------------------------------------------- auction

  enterAuction(): void {
    this.mode = 'auction';
  }

  uncross(reference = this.lastPrice): EngineEvent[] {
    const events: EngineEvent[] = [];
    const result = computeUncross(this.auctionOrders, reference);
    const clearing = result.price;
    const volume = result.volume;

    if (volume > 0) {
      const buys = eligibleOrders(this.auctionOrders, 'buy', clearing);
      const sells = eligibleOrders(this.auctionOrders, 'sell', clearing);
      let bidIdx = 0;
      let askIdx = 0;
      while (bidIdx < buys.length && askIdx < sells.length) {
        const buy = buys[bidIdx];
        const sell = sells[askIdx];
        if (buy.remaining <= 0) {
          bidIdx += 1;
          continue;
        }
        if (sell.remaining <= 0) {
          askIdx += 1;
          continue;
        }
        const qty = Math.min(buy.remaining, sell.remaining);
        buy.remaining -= qty;
        sell.remaining -= qty;
        const trade = this.recordTrade(
          buy.id,
          buy.client,
          'buy',
          { id: sell.id, client: sell.client, price: clearing },
          qty,
          'auction'
        );
        events.push({ kind: 'fill', orderId: buy.id, trade, remaining: buy.remaining });
        events.push({ kind: 'fill', orderId: sell.id, trade, remaining: sell.remaining });
        if (buy.remaining === 0) bidIdx += 1;
        if (sell.remaining === 0) askIdx += 1;
      }
    }

    // Whatever did not trade stays in the book, in arrival order, so the book
    // opens with the same queue the auction ended with. It goes back in through
    // the normal path: a leftover can be priced through the continuous book,
    // and resting it there unchecked would cross the market.
    const leftovers = [...this.auctionOrders]
      .filter((order) => order.remaining > 0)
      .sort((a, b) => a.seq - b.seq);

    this.auctionOrders = [];
    this.auctionIndex.clear();
    this.mode = 'continuous';

    for (const order of leftovers) {
      if (order.market) {
        this.stats.cancelled += 1;
        events.push({ kind: 'cancel', orderId: order.id, qty: order.remaining, reason: 'market remainder after auction' });
        continue;
      }
      this.execute(
        {
          id: order.id,
          client: order.client,
          side: order.side,
          type: 'limit',
          tif: 'GTC',
          qty: order.remaining,
          price: order.price,
        },
        events
      );
    }

    // A leftover that trades can trigger a stop, exactly as any other trade
    // does, so the auction settles stops before it returns.
    this.settleStops(events);

    events.unshift({
      kind: 'auction',
      price: clearing,
      volume,
      orders: result.candidates.length,
      candidates: result.candidates.map((candidate) => ({ price: candidate.price, volume: candidate.volume })),
    });
    return events;
  }

  auctionInput(): AuctionOrderInput[] {
    return this.auctionOrders.map((order) => ({ ...order }));
  }

  // ---------------------------------------------------------------- main path

  private execute(request: OrderRequest, events: EngineEvent[]): void {
    if (this.halted) {
      this.stats.rejected += 1;
      events.push({ kind: 'reject', orderId: request.id, reason: 'venue halted' });
      return;
    }
    if (!Number.isFinite(request.qty) || request.qty <= 0 || Math.floor(request.qty) !== request.qty) {
      this.stats.rejected += 1;
      events.push({ kind: 'reject', orderId: request.id, reason: 'quantity must be a positive whole number' });
      return;
    }
    if (this.index.has(request.id) || this.stopIndex.has(request.id) || this.auctionIndex.has(request.id)) {
      this.stats.rejected += 1;
      events.push({ kind: 'reject', orderId: request.id, reason: 'duplicate order id' });
      return;
    }

    if (request.type === 'stop' || request.type === 'stop-limit') {
      const stopPrice = request.stopPrice ?? 0;
      if (stopPrice <= 0) {
        this.stats.rejected += 1;
        events.push({ kind: 'reject', orderId: request.id, reason: 'stop needs a trigger price' });
        return;
      }
      const stop: StopOrder = {
        id: request.id,
        client: request.client,
        side: request.side,
        qty: request.qty,
        kind: request.type === 'stop' ? 'market' : 'limit',
        stopPrice,
        limitPrice: request.price ?? stopPrice,
        tif: request.tif,
        display: request.displayQty ?? 0,
      };
      this.stops.push(stop);
      this.stopIndex.set(request.id, stop);
      this.stats.accepted += 1;
      events.push({
        kind: 'ack',
        orderId: request.id,
        seq: this.seq++,
        detail: `${request.type} armed at ${stopPrice}`,
      });
      return;
    }

    if (this.mode === 'auction') {
      const market = request.type === 'market';
      const price = market ? (request.side === 'buy' ? Infinity : -Infinity) : request.price ?? 0;
      if (!market && price <= 0) {
        this.stats.rejected += 1;
        events.push({ kind: 'reject', orderId: request.id, reason: 'limit needs a price' });
        return;
      }
      const queued: AuctionOrderInput = {
        id: request.id,
        client: request.client,
        side: request.side,
        qty: request.qty,
        remaining: request.qty,
        price,
        market,
        seq: this.seq++,
      };
      this.auctionOrders.push(queued);
      this.auctionIndex.set(request.id, queued);
      this.stats.accepted += 1;
      events.push({ kind: 'ack', orderId: request.id, seq: queued.seq, detail: 'queued in auction' });
      events.push({
        kind: 'rest',
        orderId: request.id,
        price: market ? 0 : price,
        qty: request.qty,
        seq: queued.seq,
        display: request.qty,
      });
      return;
    }

    const market = request.type === 'market';
    if (!market && (!request.price || request.price <= 0)) {
      this.stats.rejected += 1;
      events.push({ kind: 'reject', orderId: request.id, reason: 'limit needs a price' });
      return;
    }

    const limit = market
      ? request.side === 'buy'
        ? Number.POSITIVE_INFINITY
        : Number.NEGATIVE_INFINITY
      : (request.price as number);
    const tif: TimeInForce = market ? 'IOC' : request.tif;

    if (tif === 'FOK' && this.fillable(request.side, limit) < request.qty) {
      this.stats.rejected += 1;
      events.push({
        kind: 'reject',
        orderId: request.id,
        reason: `FOK unfillable: ${this.fillable(request.side, limit)} of ${request.qty} available`,
      });
      return;
    }

    this.stats.accepted += 1;
    events.push({ kind: 'ack', orderId: request.id, seq: this.seq++, detail: `${request.side} ${request.qty}` });

    const taker: Taker = {
      id: request.id,
      client: request.client,
      side: request.side,
      qty: request.qty,
      remaining: request.qty,
      price: limit,
      type: market ? 'market' : 'limit',
      tif,
    };

    this.match(taker, events);

    if (taker.remaining <= 0) return;

    if (market || tif === 'IOC' || tif === 'FOK') {
      this.stats.cancelled += 1;
      events.push({
        kind: 'cancel',
        orderId: request.id,
        qty: taker.remaining,
        reason: market ? 'no liquidity at market' : `${tif} remainder`,
      });
      return;
    }

    const idx = this.allocate(request, request.side, limit);
    if (idx < 0) {
      this.stats.rejected += 1;
      events.push({ kind: 'reject', orderId: request.id, reason: 'book full' });
      return;
    }
    const slot = this.slots[idx];
    this.stats.rested += 1;
    events.push({
      kind: 'rest',
      orderId: request.id,
      price: limit,
      qty: taker.remaining,
      seq: slot.seq,
      display: slot.display || slot.remaining,
    });
  }

  private match(taker: Taker, events: EngineEvent[]): void {
    const prices = taker.side === 'buy' ? this.askPrices : this.bidPrices;
    const levels = taker.side === 'buy' ? this.askLevels : this.bidLevels;
    let guard = 0;

    while (taker.remaining > 0 && prices.length > 0 && guard++ < 10000) {
      const best = prices[0];
      const crossing =
        taker.type === 'market' || (taker.side === 'buy' ? taker.price >= best : taker.price <= best);
      if (!crossing) break;
      const level = levels.get(best);
      if (!level || level.count === 0) {
        prices.shift();
        continue;
      }

      if (this.allocation === 'pro-rata' && level.count > 1) {
        this.allocateProRata(taker, level, events);
      } else {
        this.sweepFifo(taker, level, events);
      }
    }
  }

  private sweepFifo(taker: Taker, level: Level, events: EngineEvent[]): void {
    let guard = 0;
    while (taker.remaining > 0 && level.head >= 0 && guard++ < 100000) {
      const makerIdx = level.head;
      const maker = this.slots[makerIdx];

      if (this.stp === 'cancel-resting' && maker.client === taker.client) {
        const qty = maker.remaining;
        this.detach(makerIdx);
        maker.status = 'cancelled';
        this.release(makerIdx);
        this.stats.cancelled += 1;
        events.push({ kind: 'cancel', orderId: maker.id, qty, reason: 'self-trade prevention' });
        continue;
      }

      const filled = this.executeFill(taker, makerIdx, taker.remaining, events, false);
      if (filled === 0) break;
      if (level.count === 0) return;
    }
  }

  /**
   * Pro-rata: the incoming quantity is shared in proportion to what each resting
   * order has at the level, then the rounding residual goes in time priority.
   * Icebergs are treated as a single size here, which is what pro-rata venues
   * effectively do — they do not let a hidden slice refresh mid-allocation.
   */
  private allocateProRata(taker: Taker, level: Level, events: EngineEvent[]): void {
    const ids: number[] = [];
    let cursor = level.head;
    let guard = 0;
    while (cursor >= 0 && guard++ < 100000) {
      ids.push(cursor);
      cursor = this.slots[cursor].next;
    }
    const total = level.qty;
    if (total <= 0 || ids.length === 0) return;
    const take = Math.min(taker.remaining, total);
    const shares = new Map<number, number>();
    let allocated = 0;
    for (const idx of ids) {
      const share = Math.floor((take * this.slots[idx].remaining) / total);
      shares.set(idx, share);
      allocated += share;
    }
    let residual = take - allocated;
    for (const idx of ids) {
      if (residual <= 0) break;
      const room = this.slots[idx].remaining - (shares.get(idx) ?? 0);
      const add = Math.min(room, residual);
      shares.set(idx, (shares.get(idx) ?? 0) + add);
      residual -= add;
    }
    for (const idx of ids) {
      if (taker.remaining <= 0) break;
      const qty = shares.get(idx) ?? 0;
      if (qty > 0) this.executeFill(taker, idx, qty, events, true);
    }
  }

  private executeFill(
    taker: Taker,
    makerIdx: number,
    wanted: number,
    events: EngineEvent[],
    ignoreDisplay: boolean
  ): number {
    const maker = this.slots[makerIdx];
    const level = this.levelOf(maker.side, maker.level);
    if (!level) return 0;
    const visible = maker.peak > 0 && !ignoreDisplay ? maker.display : maker.remaining;
    const fill = Math.min(wanted, maker.remaining, taker.remaining, visible);
    if (fill <= 0) return 0;

    taker.remaining -= fill;
    maker.remaining -= fill;
    level.qty -= fill;

    const trade = this.recordTrade(taker.id, taker.client, taker.side, maker, fill, 'continuous');
    events.push({ kind: 'fill', orderId: taker.id, trade, remaining: taker.remaining });

    maker.status = maker.remaining === 0 ? 'filled' : 'partial';
    if (maker.remaining === 0) {
      this.detach(makerIdx);
      this.release(makerIdx);
      return fill;
    }
    if (maker.peak > 0) {
      maker.display = Math.max(0, maker.display - fill);
      maker.hidden = maker.remaining - maker.display;
      if (maker.display === 0 && maker.hidden > 0) {
        this.refreshIceberg(makerIdx, events);
      }
    }
    return fill;
  }

  /** A refreshed slice goes to the back of the queue: that is the price of hiding size. */
  private refreshIceberg(slotIdx: number, events: EngineEvent[]): void {
    const slot = this.slots[slotIdx];
    const level = this.levelOf(slot.side, slot.level);
    if (!level) return;
    slot.display = Math.min(slot.peak, slot.hidden);
    slot.hidden -= slot.display;
    // Unlink and re-append without changing the level's quantity or count.
    if (slot.prev >= 0) this.slots[slot.prev].next = slot.next;
    else level.head = slot.next;
    if (slot.next >= 0) this.slots[slot.next].prev = slot.prev;
    else level.tail = slot.prev;
    slot.prev = level.tail;
    slot.next = -1;
    if (level.tail >= 0) this.slots[level.tail].next = slotIdx;
    else level.head = slotIdx;
    level.tail = slotIdx;
    slot.seq = this.seq++;
    events.push({ kind: 'iceberg', orderId: slot.id, display: slot.display, hidden: slot.hidden });
  }

  // ------------------------------------------------------------------- stops

  private queueCrossedStops(price: number): void {
    if (this.stops.length === 0) return;
    for (let i = this.stops.length - 1; i >= 0; i -= 1) {
      const stop = this.stops[i];
      const crossed = stop.side === 'buy' ? price >= stop.stopPrice : price <= stop.stopPrice;
      if (!crossed) continue;
      this.stops.splice(i, 1);
      this.stopIndex.delete(stop.id);
      this.pendingStops.push(stop);
    }
  }

  private settleStops(events: EngineEvent[]): void {
    let guard = 0;
    while (this.pendingStops.length > 0 && guard++ < 1000) {
      const stop = this.pendingStops.shift() as StopOrder;
      events.push({
        kind: 'trigger',
        orderId: stop.id,
        stopPrice: stop.stopPrice,
        lastPrice: this.lastPrice,
      });
      const request: OrderRequest = {
        id: stop.id,
        client: stop.client,
        side: stop.side,
        type: stop.kind === 'market' ? 'market' : 'limit',
        tif: stop.tif,
        qty: stop.qty,
        price: stop.kind === 'limit' ? stop.limitPrice : undefined,
        displayQty: stop.display > 0 ? stop.display : undefined,
      };
      this.execute(request, events);
    }
  }

  // -------------------------------------------------------------- book plumbing

  private allocate(request: OrderRequest, side: Side, price: number): number {
    const idx = this.newSlot();
    const slot = this.slots[idx];
    slot.id = request.id;
    slot.client = request.client;
    slot.side = side;
    slot.price = price;
    slot.qty = request.qty;
    slot.remaining = request.qty;
    slot.peak = request.displayQty && request.displayQty > 0 ? Math.min(request.displayQty, request.qty) : 0;
    slot.display = slot.peak;
    slot.hidden = slot.remaining - slot.display;
    slot.seq = this.seq++;
    slot.status = 'resting';
    slot.active = true;
    this.index.set(slot.id, idx);
    this.restSlot(idx, side, price);
    return idx;
  }

  private newSlot(): number {
    const idx = this.free.length > 0 ? (this.free.pop() as number) : this.slots.length;
    if (idx === this.slots.length) {
      this.slots.push({
        id: 0,
        client: '',
        side: 'buy',
        price: 0,
        qty: 0,
        remaining: 0,
        peak: 0,
        display: 0,
        hidden: 0,
        level: 0,
        prev: -1,
        next: -1,
        seq: 0,
        status: 'new',
        active: true,
        resting: false,
      });
    }
    const slot = this.slots[idx];
    slot.active = true;
    slot.resting = false;
    slot.prev = -1;
    slot.next = -1;
    slot.level = 0;
    return idx;
  }

  private release(idx: number): void {
    const slot = this.slots[idx];
    this.index.delete(slot.id);
    slot.active = false;
    slot.resting = false;
    slot.hidden = 0;
    slot.display = 0;
    slot.peak = 0;
    this.free.push(idx);
  }

  private restSlot(idx: number, side: Side, price: number): void {
    const map = side === 'buy' ? this.bidLevels : this.askLevels;
    let level = map.get(price);
    if (!level) {
      level = { price, side, head: -1, tail: -1, qty: 0, count: 0 };
      map.set(price, level);
      this.insertPrice(side, price);
    }
    const slot = this.slots[idx];
    slot.level = price;
    slot.prev = level.tail;
    slot.next = -1;
    if (level.tail >= 0) this.slots[level.tail].next = idx;
    else level.head = idx;
    level.tail = idx;
    level.qty += slot.remaining;
    level.count += 1;
    slot.resting = true;
  }

  private detach(idx: number): void {
    const slot = this.slots[idx];
    if (!slot.resting) return;
    const level = this.levelOf(slot.side, slot.level);
    const previous = slot.prev;
    const next = slot.next;
    slot.resting = false;
    slot.prev = -1;
    slot.next = -1;
    slot.level = 0;
    if (!level) return;
    if (previous >= 0) this.slots[previous].next = next;
    else level.head = next;
    if (next >= 0) this.slots[next].prev = previous;
    else level.tail = previous;
    level.count -= 1;
    level.qty -= slot.remaining;
    if (level.count === 0) {
      const map = level.side === 'buy' ? this.bidLevels : this.askLevels;
      map.delete(level.price);
      this.removePrice(level.side, level.price);
    }
  }

  private levelOf(side: Side, price: number): Level | undefined {
    return (side === 'buy' ? this.bidLevels : this.askLevels).get(price);
  }

  private insertPrice(side: Side, price: number): void {
    const prices = side === 'buy' ? this.bidPrices : this.askPrices;
    let low = 0;
    let high = prices.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const before = side === 'buy' ? prices[mid] > price : prices[mid] < price;
      if (before) low = mid + 1;
      else high = mid;
    }
    prices.splice(low, 0, price);
  }

  private removePrice(side: Side, price: number): void {
    const prices = side === 'buy' ? this.bidPrices : this.askPrices;
    const at = prices.indexOf(price);
    if (at >= 0) prices.splice(at, 1);
  }

  // --------------------------------------------------------------- inspection

  private recordTrade(
    takerId: number,
    takerClient: string,
    takerSide: Side,
    maker: MakerRef,
    qty: number,
    kind: 'continuous' | 'auction'
  ): Trade {
    this.tradeSeq += 1;
    this.lastPrice = maker.price;
    this.stats.matched += 1;
    this.stats.trades += 1;
    this.stats.volume += qty;
    this.stats.notional += qty * maker.price;
    const trade: Trade = {
      id: this.tradeSeq,
      seq: this.tradeSeq,
      price: maker.price,
      qty,
      takerId,
      makerId: maker.id,
      takerClient,
      makerClient: maker.client,
      aggressor: takerSide,
      kind,
    };
    this.trades.push(trade);
    if (this.trades.length > TRADE_HISTORY) this.trades.shift();
    this.queueCrossedStops(maker.price);
    return trade;
  }

  private fillable(side: Side, limit: number): number {
    const prices = side === 'buy' ? this.askPrices : this.bidPrices;
    const levels = side === 'buy' ? this.askLevels : this.bidLevels;
    let total = 0;
    for (const price of prices) {
      if (Number.isFinite(limit) && (side === 'buy' ? price > limit : price < limit)) break;
      const level = levels.get(price);
      if (level) total += level.qty;
    }
    return total;
  }

  bestBid(): number {
    return this.bidPrices.length > 0 ? this.bidPrices[0] : 0;
  }

  bestAsk(): number {
    return this.askPrices.length > 0 ? this.askPrices[0] : 0;
  }

  restingCount(): number {
    return this.index.size;
  }

  queueAt(side: Side, price: number, limit = 12): QueueEntryView[] {
    const level = this.levelOf(side, price);
    if (!level) return [];
    const out: QueueEntryView[] = [];
    let cursor = level.head;
    while (cursor >= 0 && out.length < limit) {
      const slot = this.slots[cursor];
      out.push({
        id: slot.id,
        client: slot.client,
        qty: slot.qty,
        remaining: slot.remaining,
        display: slot.peak > 0 ? slot.display : slot.remaining,
        hidden: slot.hidden,
        seq: slot.seq,
        status: slot.status,
      });
      cursor = slot.next;
    }
    return out;
  }

  snapshot(depth = 12): BookSnapshot {
    const bids: LevelView[] = [];
    const asks: LevelView[] = [];
    for (let i = 0; i < Math.min(depth, this.bidPrices.length); i += 1) {
      const level = this.bidLevels.get(this.bidPrices[i]);
      if (level) bids.push({ price: level.price, qty: level.qty, orders: level.count });
    }
    for (let i = 0; i < Math.min(depth, this.askPrices.length); i += 1) {
      const level = this.askLevels.get(this.askPrices[i]);
      if (level) asks.push({ price: level.price, qty: level.qty, orders: level.count });
    }

    let bidQty = 0;
    let askQty = 0;
    for (const price of this.bidPrices) bidQty += this.bidLevels.get(price)?.qty ?? 0;
    for (const price of this.askPrices) askQty += this.askLevels.get(price)?.qty ?? 0;

    let resting = 0;
    for (const price of this.bidPrices) resting += this.bidLevels.get(price)?.count ?? 0;
    for (const price of this.askPrices) resting += this.askLevels.get(price)?.count ?? 0;

    const bestBid = this.bestBid();
    const bestAsk = this.bestAsk();
    const mid = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : this.lastPrice;
    const spread = bestBid > 0 && bestAsk > 0 ? bestAsk - bestBid : 0;
    const totalQty = bidQty + askQty;

    return {
      symbol: this.symbol,
      tickSize: this.tickSize,
      mode: this.mode,
      bestBid,
      bestAsk,
      spread,
      mid,
      lastPrice: this.lastPrice,
      bids,
      asks,
      bidQty,
      askQty,
      imbalance: totalQty > 0 ? (bidQty - askQty) / totalQty : 0,
      restingOrders: resting,
      stops: this.stops.length + this.pendingStops.length,
      seq: this.seq,
      trades: this.stats.trades,
      volume: this.stats.volume,
    };
  }

  /** FNV-1a over the whole book: identical state gives an identical digest. */
  digest(): string {
    let hash = 0x811c9dc5;
    const mix = (value: number) => {
      hash ^= value & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= (value >>> 8) & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= (value >>> 16) & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= (value >>> 24) & 0xff;
      hash = Math.imul(hash, 0x01000193);
    };
    mix(this.seq);
    mix(this.tradeSeq);
    mix(this.lastPrice);
    mix(this.trades.length);
    const sideDigest = (prices: number[], levels: Map<number, Level>) => {
      mix(prices.length);
      for (const price of prices) {
        const level = levels.get(price);
        if (!level) continue;
        mix(price);
        mix(level.qty);
        mix(level.count);
        let cursor = level.head;
        let guard = 0;
        while (cursor >= 0 && guard++ < 1000) {
          mix(this.slots[cursor].id);
          mix(this.slots[cursor].seq);
          cursor = this.slots[cursor].next;
        }
      }
    };
    sideDigest(this.bidPrices, this.bidLevels);
    sideDigest(this.askPrices, this.askLevels);
    mix(this.stops.length);
    mix(this.auctionOrders.length);
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  /**
   * Everything the design promises, checked against the live book. The lab shows
   * the length of this list, and the tests assert it is empty after every step.
   */
  invariants(): string[] {
    const problems: string[] = [];
    const liveSlots = new Set<number>();

    const checkSide = (side: Side) => {
      const prices = side === 'buy' ? this.bidPrices : this.askPrices;
      const levels = side === 'buy' ? this.bidLevels : this.askLevels;
      let previous = side === 'buy' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
      for (const price of prices) {
        const ordered = side === 'buy' ? price < previous : price > previous;
        if (!ordered) problems.push(`${side}: prices out of order at ${price}`);
        previous = price;
        const level = levels.get(price);
        if (!level) {
          problems.push(`${side}: price ${price} has no level`);
          continue;
        }
        if (level.qty <= 0 || level.count <= 0) problems.push(`${side}: empty level left at ${price}`);
        let cursor = level.head;
        let back = -1;
        let count = 0;
        let qty = 0;
        let guard = 0;
        while (cursor >= 0 && guard++ <= level.count + 2) {
          const slot = this.slots[cursor];
          if (!slot.active) problems.push(`${side}: released slot ${cursor} still queued`);
          if (!slot.resting) problems.push(`${side}: queue holds a non-resting order ${slot.id}`);
          if (slot.prev !== back) problems.push(`${side}: broken prev link at order ${slot.id}`);
          if (slot.side !== side) problems.push(`${side}: wrong-side order ${slot.id} in level ${price}`);
          if (slot.level !== price) problems.push(`${side}: order ${slot.id} points at ${slot.level}, queued at ${price}`);
          if (slot.remaining <= 0) problems.push(`${side}: zero-remaining order ${slot.id} queued`);
          if (slot.peak > 0 && slot.display + slot.hidden !== slot.remaining) {
            problems.push(`${side}: iceberg ${slot.id} size mismatch`);
          }
          liveSlots.add(cursor);
          qty += slot.remaining;
          count += 1;
          back = cursor;
          cursor = slot.next;
        }
        if (count !== level.count) problems.push(`${side}: level ${price} says ${level.count} orders, queue has ${count}`);
        if (qty !== level.qty) problems.push(`${side}: level ${price} says ${level.qty} qty, queue has ${qty}`);
        if (level.tail !== back) problems.push(`${side}: level ${price} tail is wrong`);
      }
    };

    checkSide('buy');
    checkSide('sell');

    for (const id of this.index.keys()) {
      const idx = this.index.get(id) as number;
      if (!this.slots[idx].active || !this.slots[idx].resting) {
        problems.push(`index still holds order ${id}`);
      }
    }
    if (liveSlots.size !== this.index.size) {
      problems.push(`${liveSlots.size} resting orders vs ${this.index.size} in the index`);
    }

    const bestBid = this.bestBid();
    const bestAsk = this.bestAsk();
    if (bestBid > 0 && bestAsk > 0 && bestBid >= bestAsk) {
      problems.push(`crossed book: ${bestBid} bid vs ${bestAsk} ask`);
    }
    return problems;
  }

  /** Total quantity resting, used by the reconciliation checks in the tests. */
  totalQty(): number {
    let total = 0;
    for (const price of this.bidPrices) total += this.bidLevels.get(price)?.qty ?? 0;
    for (const price of this.askPrices) total += this.askLevels.get(price)?.qty ?? 0;
    return total;
  }

  get orderSequence(): number {
    return this.seq;
  }
}
