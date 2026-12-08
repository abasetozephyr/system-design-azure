import { describe, expect, it } from 'vitest';
import { computeUncross } from './auction';
import { OrderBook } from './orderBook';
import { TradingNode } from './sequencer';
import { mulberry32 } from './rng';
import { MarketSimulator, symbolByTicker } from '../sim/market';
import type { Allocation, OrderRequest } from './types';

function makeBook(allocation: Allocation = 'fifo', stp: 'off' | 'cancel-resting' = 'off'): OrderBook {
  return new OrderBook({ symbol: 'TEST', tickSize: 1, referencePrice: 100, allocation, stp });
}

function order(
  id: number,
  side: 'buy' | 'sell',
  price: number,
  qty: number,
  extra: Partial<OrderRequest> = {}
): OrderRequest {
  return {
    id,
    client: `client-${id}`,
    side,
    type: 'limit',
    tif: 'GTC',
    qty,
    price,
    ...extra,
  };
}

function market(id: number, side: 'buy' | 'sell', qty: number): OrderRequest {
  return { id, client: `client-${id}`, side, type: 'market', tif: 'IOC', qty };
}

describe('price-time priority', () => {
  it('rests orders at the right price and exposes the touch', () => {
    const book = makeBook();
    book.submit(order(1, 'buy', 99, 100));
    book.submit(order(2, 'sell', 101, 200));
    const snapshot = book.snapshot();
    expect(snapshot.bestBid).toBe(99);
    expect(snapshot.bestAsk).toBe(101);
    expect(snapshot.spread).toBe(2);
    expect(snapshot.bids[0]).toEqual({ price: 99, qty: 100, orders: 1 });
    expect(book.invariants()).toEqual([]);
  });

  it('fills the earlier order at the same price first', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 100));
    book.submit(order(2, 'sell', 101, 100));
    book.submit(order(3, 'buy', 101, 150));

    expect(book.trades.map((trade) => [trade.makerId, trade.qty])).toEqual([
      [1, 100],
      [2, 50],
    ]);
    expect(book.queueAt('sell', 101).map((entry) => entry.id)).toEqual([2]);
    expect(book.snapshot().asks[0].qty).toBe(50);
    expect(book.invariants()).toEqual([]);
  });

  it('sweeps several levels with a market order and cancels the rest', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 100));
    book.submit(order(2, 'sell', 102, 100));
    const events = book.submit(market(3, 'buy', 250));

    expect(book.trades.map((trade) => [trade.price, trade.qty])).toEqual([
      [101, 100],
      [102, 100],
    ]);
    const cancelled = events.find((event) => event.kind === 'cancel');
    expect(cancelled && cancelled.kind === 'cancel' ? cancelled.qty : 0).toBe(50);
    expect(book.snapshot().bestAsk).toBe(0);
    expect(book.invariants()).toEqual([]);
  });

  it('cancels the remainder of an IOC order', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 100));
    const events = book.submit(order(2, 'buy', 101, 150, { tif: 'IOC' }));

    expect(book.trades).toHaveLength(1);
    expect(book.snapshot().bestBid).toBe(0);
    expect(events.some((event) => event.kind === 'cancel')).toBe(true);
    expect(book.invariants()).toEqual([]);
  });
});

describe('FOK is all or nothing', () => {
  it('rejects without touching the book', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 100));
    const before = book.digest();
    const events = book.submit(order(2, 'buy', 101, 150, { tif: 'FOK' }));

    expect(events[0].kind).toBe('reject');
    expect(book.digest()).toBe(before);
    expect(book.totalQty()).toBe(100);
    expect(book.invariants()).toEqual([]);
  });

  it('fills completely when the size is there', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 200));
    book.submit(order(2, 'buy', 101, 150, { tif: 'FOK' }));

    expect(book.trades).toHaveLength(1);
    expect(book.snapshot().asks[0].qty).toBe(50);
    expect(book.snapshot().bestBid).toBe(0);
  });
});

describe('cancel and amend', () => {
  it('cancels from the middle of a queue in one step', () => {
    const book = makeBook();
    for (let id = 1; id <= 5; id += 1) book.submit(order(id, 'sell', 101, 100));
    book.cancel(3);

    expect(book.queueAt('sell', 101).map((entry) => entry.id)).toEqual([1, 2, 4, 5]);
    expect(book.snapshot().asks[0].qty).toBe(400);
    expect(book.snapshot().asks[0].orders).toBe(4);
    expect(book.invariants()).toEqual([]);
  });

  it('keeps priority when the size goes down at the same price', () => {
    const book = makeBook();
    book.submit(order(1, 'buy', 99, 500));
    book.submit(order(2, 'buy', 99, 500));
    book.amend(2, { qty: 200 });
    book.submit(order(3, 'sell', 99, 600));

    expect(book.trades.map((trade) => [trade.makerId, trade.qty])).toEqual([
      [1, 500],
      [2, 100],
    ]);
    expect(book.invariants()).toEqual([]);
  });

  it('loses priority when the price changes', () => {
    const book = makeBook();
    book.submit(order(1, 'buy', 99, 400));
    book.submit(order(2, 'buy', 99, 200));
    book.amend(1, { price: 98 });
    book.submit(order(3, 'sell', 99, 100));

    expect(book.trades[0].makerId).toBe(2);
    expect(book.invariants()).toEqual([]);
  });
});

describe('allocation across one price', () => {
  it('shares pro-rata by resting size and then by time', () => {
    const book = makeBook('pro-rata');
    book.submit(order(1, 'sell', 100, 600));
    book.submit(order(2, 'sell', 100, 300));
    book.submit(order(3, 'sell', 100, 100));
    book.submit(order(4, 'buy', 100, 500));

    expect(book.trades.map((trade) => [trade.makerId, trade.qty])).toEqual([
      [1, 300],
      [2, 150],
      [3, 50],
    ]);
    expect(book.snapshot().asks[0].qty).toBe(500);
    expect(book.invariants()).toEqual([]);
  });

  it('gives the whole fill to the first order in FIFO mode', () => {
    const book = makeBook('fifo');
    book.submit(order(1, 'sell', 100, 600));
    book.submit(order(2, 'sell', 100, 300));
    book.submit(order(3, 'buy', 100, 500));
    book.submit(order(4, 'buy', 100, 400));

    expect(book.trades.map((trade) => [trade.makerId, trade.qty])).toEqual([
      [1, 500],
      [1, 100],
      [2, 300],
    ]);
  });
});

describe('iceberg', () => {
  it('shows one slice at a time and goes to the back when it refreshes', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 1_000, { displayQty: 200 }));
    book.submit(order(2, 'buy', 101, 450));

    expect(book.trades.map((trade) => trade.qty)).toEqual([200, 200, 50]);
    const queue = book.queueAt('sell', 101);
    expect(queue[0].display).toBe(150);
    expect(queue[0].hidden).toBe(400);
    expect(queue[0].remaining).toBe(550);
    expect(book.invariants()).toEqual([]);
  });
});

describe('iceberg amend accounting', () => {
  it('re-derives the displayed slice when an amend shrinks the order', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 1_000, { displayQty: 200 }));
    book.amend(1, { qty: 500 });

    const [entry] = book.queueAt('sell', 101);
    expect(entry.remaining).toBe(500);
    expect(entry.display + entry.hidden).toBe(entry.remaining);
    expect(entry.display).toBe(200);
    expect(entry.hidden).toBe(300);
    expect(book.invariants()).toEqual([]);
  });

  it('re-derives the slice when a repricing amend also shrinks the order', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 1_000, { displayQty: 200 }));
    book.amend(1, { price: 102, qty: 450 });

    const [entry] = book.queueAt('sell', 102);
    expect(entry.remaining).toBe(450);
    expect(entry.display + entry.hidden).toBe(entry.remaining);
    expect(entry.display).toBe(200);
    expect(entry.hidden).toBe(250);
    expect(book.invariants()).toEqual([]);
  });

  it('still fills the amended order slice by slice', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 101, 1_000, { displayQty: 200 }));
    book.amend(1, { qty: 500 });
    book.submit(order(2, 'buy', 101, 500));

    expect(book.trades.map((trade) => trade.qty)).toEqual([200, 200, 100]);
    expect(book.totalQty()).toBe(0);
    expect(book.invariants()).toEqual([]);
  });
});

describe('stops', () => {
  it('arms a stop away from the touch and fires it on the trade price', () => {
    const book = makeBook();
    book.submit(order(1, 'buy', 99, 100));
    book.submit(order(2, 'buy', 98, 100));
    book.submit({
      id: 9,
      client: 'stop-desk',
      side: 'sell',
      type: 'stop',
      tif: 'IOC',
      qty: 100,
      stopPrice: 98,
    });
    expect(book.snapshot().stops).toBe(1);

    const events = book.submit(market(3, 'sell', 150));
    expect(events.some((event) => event.kind === 'trigger')).toBe(true);
    expect(book.trades.map((trade) => [trade.price, trade.qty])).toEqual([
      [99, 100],
      [98, 50],
      [98, 50],
    ]);
    expect(book.invariants()).toEqual([]);
  });
});

describe('self-trade prevention', () => {
  it('cancels the resting order instead of trading with itself', () => {
    const book = makeBook('fifo', 'cancel-resting');
    book.submit(order(1, 'sell', 101, 100, { client: 'same' }));
    const events = book.submit(order(2, 'buy', 101, 100, { client: 'same' }));

    expect(book.trades).toHaveLength(0);
    expect(events.some((event) => event.kind === 'cancel')).toBe(true);
    expect(book.snapshot().bestAsk).toBe(0);
    expect(book.invariants()).toEqual([]);
  });
});

describe('auction', () => {
  it('uncrosses at the price with the most volume', () => {
    const orders = [
      { id: 1, client: 'a', side: 'buy' as const, qty: 500, remaining: 500, price: 101, market: false, seq: 1 },
      { id: 2, client: 'b', side: 'buy' as const, qty: 500, remaining: 500, price: 100, market: false, seq: 2 },
      { id: 3, client: 'c', side: 'sell' as const, qty: 300, remaining: 300, price: 99, market: false, seq: 3 },
      { id: 4, client: 'd', side: 'sell' as const, qty: 700, remaining: 700, price: 100, market: false, seq: 4 },
    ];
    const result = computeUncross(orders, 100);
    expect(result.price).toBe(100);
    expect(result.volume).toBe(1_000);
    expect(result.surplus).toBe('none');
  });

  it('breaks a tie on imbalance, then on distance from the reference', () => {
    const result = computeUncross(
      [
        { id: 1, client: 'a', side: 'buy', qty: 100, remaining: 100, price: 101, market: false, seq: 1 },
        { id: 2, client: 'b', side: 'sell', qty: 100, remaining: 100, price: 99, market: false, seq: 2 },
      ],
      100
    );
    expect(result.volume).toBe(100);
    expect(result.price).toBe(99);
  });

  it('prints one price and leaves the rest of the book uncrossed', () => {
    const book = makeBook();
    book.enterAuction();
    book.submit(order(1, 'buy', 101, 500));
    book.submit(order(2, 'buy', 100, 500));
    book.submit(order(3, 'sell', 99, 300));
    book.submit(order(4, 'sell', 100, 700));
    book.submit(order(5, 'sell', 105, 100));

    const events = book.uncross(100);
    const auction = events[0];
    expect(auction.kind).toBe('auction');
    if (auction.kind === 'auction') {
      expect(auction.price).toBe(100);
      expect(auction.volume).toBe(1_000);
    }
    expect(book.trades).toHaveLength(3);
    expect(book.snapshot().bestAsk).toBe(105);
    expect(book.snapshot().bestBid).toBe(0);
    expect(book.invariants()).toEqual([]);
  });
});

describe('auction leftovers and the continuous book', () => {
  it('matches a leftover through the book instead of crossing it', () => {
    const book = makeBook();
    book.submit(order(1, 'sell', 103, 100));
    book.enterAuction();
    book.submit(order(2, 'buy', 105, 100));

    const events = book.uncross(100);

    // The leftover lifts the resting offer rather than resting above it: an
    // auction that ends with a crossed book published a locked market.
    expect(book.trades.map((trade) => [trade.price, trade.qty])).toEqual([[103, 100]]);
    expect(book.snapshot().bestBid).toBe(0);
    expect(book.snapshot().bestAsk).toBe(0);
    expect(events.some((event) => event.kind === 'fill' && event.orderId === 2)).toBe(true);
    expect(book.invariants()).toEqual([]);
  });

  it('leaves the book uncrossed however the leftovers are priced (fuzz)', () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const book = makeBook();
      const rand = mulberry32(seed);
      for (let id = 1; id <= 40; id += 1) {
        book.submit(
          order(id, rand() < 0.5 ? 'buy' : 'sell', 90 + Math.floor(rand() * 20), 100 + Math.floor(rand() * 400))
        );
      }
      book.enterAuction();
      for (let id = 100; id < 160; id += 1) {
        book.submit(
          order(id, rand() < 0.5 ? 'buy' : 'sell', 90 + Math.floor(rand() * 20), 100 + Math.floor(rand() * 400))
        );
      }
      book.uncross(100);

      expect(book.invariants(), `seed ${seed}`).toEqual([]);
    }
  });
});

describe('simulated flow keeps the book bounded', () => {
  it('sheds depth at the cap instead of growing without limit', () => {
    const book = makeBook();
    const sim = new MarketSimulator(book, symbolByTicker('ACME'), 7);
    sim.seed();
    sim.step(12_000);

    expect(book.restingCount()).toBeLessThanOrEqual(sim.maxResting);
    expect(book.restingCount()).toBeGreaterThan(100);
    expect(book.invariants()).toEqual([]);
  });
});

describe('determinism', () => {
  it('gives two books the same digest for the same commands', () => {
    const run = (seed: number): string => {
      const book = makeBook();
      const rand = mulberry32(seed);
      for (let i = 1; i <= 300; i += 1) {
        const side = rand() < 0.5 ? 'buy' : 'sell';
        const price = 95 + Math.floor(rand() * 10);
        book.submit(order(i, side, price, 100 + Math.floor(rand() * 400), { client: `c${Math.floor(rand() * 5)}` }));
        if (rand() < 0.2) book.cancel(i - 5);
        expect(book.invariants()).toEqual([]);
      }
      return book.digest();
    };
    expect(run(11)).toBe(run(11));
  });

  it('keeps the invariants through a fuzz run', () => {
    const book = makeBook();
    const rand = mulberry32(7);
    for (let i = 1; i <= 500; i += 1) {
      const roll = rand();
      if (roll < 0.75) {
        const side = rand() < 0.5 ? 'buy' : 'sell';
        book.submit(
          order(i, side, 90 + Math.floor(rand() * 20), 100 + Math.floor(rand() * 500), {
            tif: rand() < 0.1 ? 'IOC' : 'GTC',
            client: `c${Math.floor(rand() * 8)}`,
          })
        );
      } else if (roll < 0.9) {
        book.cancel(Math.floor(rand() * i));
      } else {
        book.submit(market(i, rand() < 0.5 ? 'buy' : 'sell', 100 + Math.floor(rand() * 300)));
      }
      expect(book.invariants()).toEqual([]);
    }
  });
});

describe('sequencer and replicas', () => {
  const makeNode = (ringCapacity = 4096): TradingNode =>
    new TradingNode({
      symbol: 'TEST',
      tickSize: 1,
      referencePrice: 100,
      ringCapacity,
    });

  it('applies the same commands to both replicas', () => {
    const node = makeNode();
    for (let id = 1; id <= 200; id += 1) {
      node.intake(
        'new',
        order(id, id % 2 === 0 ? 'buy' : 'sell', 98 + (id % 5), 100, { client: `c${id % 6}` }),
        id
      );
    }
    const drained = node.drain(1_000);
    expect(drained.applied).toBe(200);
    expect(node.pending()).toBe(0);
    expect(drained.primaryDigest).toBe(drained.secondaryDigest);
  });

  it('replays the journal into the same state', () => {
    const node = makeNode();
    node.intake('new', order(1, 'buy', 100, 500), 0);
    node.intake('new', order(2, 'sell', 101, 300), 0);
    node.intake('new', order(3, 'sell', 99, 200), 0);
    node.drain(10);
    node.intake('amend', undefined, 0, { orderId: 1, amend: { qty: 200 } });
    node.drain(10);
    node.intake('cancel', undefined, 0, { orderId: 3 });
    node.drain(10);

    const replay = node.replay();
    expect(replay.ok).toBe(true);
    expect(replay.digest).toBe(node.primary.digest());
    expect(replay.commands).toBe(5);
  });

  it('detects a gap on the secondary and heals it from the journal', () => {
    const node = makeNode();
    node.intake('new', order(1, 'buy', 100, 100), 0);
    node.drain(10);
    node.injectGap();
    node.intake('new', order(2, 'sell', 101, 100), 0);
    node.drain(10);

    expect(node.stats.gaps).toBe(1);
    expect(node.primary.digest()).not.toBe(node.secondary.digest());
    expect(node.missingSeqs()).toEqual([2]);

    node.repair();
    expect(node.primary.digest()).toBe(node.secondary.digest());
    expect(node.stats.repaired).toBe(1);
  });

  it('promotes the secondary without losing a command on a clean stream', () => {
    const node = makeNode();
    for (let id = 1; id <= 50; id += 1) {
      node.intake('new', order(id, 'buy', 99, 100), id);
    }
    node.drain(100);
    const before = node.primary.digest();
    const result = node.failover();

    expect(result.lost).toBe(0);
    expect(node.primary.digest()).toBe(before);
    expect(node.primary.digest()).toBe(node.secondary.digest());
  });

  it('shows the RPO of a lagging replica and closes it from the journal', () => {
    const node = makeNode();
    node.intake('new', order(1, 'buy', 100, 100), 0);
    node.drain(10);
    node.injectGap();
    node.intake('new', order(2, 'sell', 101, 100), 0);
    node.drain(10);

    const result = node.failover();
    expect(result.lost).toBe(1);
    expect(node.primary.digest()).not.toBe(node.secondary.digest());

    node.resync();
    expect(node.primary.digest()).toBe(node.secondary.digest());
  });

  it('sheds at the gateway when the ring is full', () => {
    const node = makeNode(4);
    const outcomes = [];
    for (let id = 1; id <= 10; id += 1) {
      outcomes.push(node.intake('new', order(id, 'buy', 99, 100), id));
    }
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(4);
    expect(node.stats.shed).toBe(6);
  });

  it('rejects every order when the kill switch is on', () => {
    const node = makeNode();
    node.limits.killSwitch = true;
    const result = node.intake('new', order(1, 'buy', 100, 100), 0);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('kill switch');
  });

  it('rejects a price outside the band before it reaches the book', () => {
    const node = makeNode();
    const result = node.intake('new', order(1, 'buy', 200, 100), 0);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('band');
  });
});
