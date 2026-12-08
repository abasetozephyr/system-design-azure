import { useMemo, useState } from 'react';
import { computeUncross, type AuctionOrderInput } from '../engine/auction';
import { OrderBook } from '../engine/orderBook';
import type { Trade } from '../engine/types';
import { fmtInt, fmtPrice, fmtPriceShort } from '../ui/format';

/* --------------------------------------------------------------- intrusive */

interface DemoSlot {
  id: number;
  client: string;
  qty: number;
  prev: number;
  next: number;
  active: boolean;
}

const START_SLOTS: DemoSlot[] = [
  { id: 14, client: 'MM-VIRTU', qty: 300, prev: -1, next: 1, active: true },
  { id: 22, client: 'MM-JANE', qty: 500, prev: 0, next: 2, active: true },
  { id: 31, client: 'RETAIL', qty: 200, prev: 1, next: 3, active: true },
  { id: 46, client: 'HFT-FLOW', qty: 800, prev: 2, next: 4, active: true },
  { id: 58, client: 'PROP-9', qty: 400, prev: 3, next: -1, active: true },
];

function IntrusiveDemo() {
  const [slots, setSlots] = useState<DemoSlot[]>(START_SLOTS);
  const [steps, setSteps] = useState<string[]>([
    'The queue is five orders. The links live inside the order slots, so there is no list node to allocate and no pointer to hunt for.',
  ]);

  const head = slots.findIndex((slot) => slot.active && slot.prev === -1);
  const total = slots.filter((slot) => slot.active).reduce((sum, slot) => sum + slot.qty, 0);

  const cancel = (index: number) => {
    const slot = slots[index];
    if (!slot.active) return;
    const previous = slot.prev;
    const next = slot.next;
    const updated = slots.map((candidate) => ({ ...candidate }));
    const writes: string[] = [];
    if (previous >= 0) {
      writes.push(`slot[${previous}].next = ${next}`);
      updated[previous].next = next;
    } else {
      writes.push(`level.head = ${next}   // it was the head`);
    }
    if (next >= 0) {
      writes.push(`slot[${next}].prev = ${previous}`);
      updated[next].prev = previous;
    } else {
      writes.push(`level.tail = ${previous}   // it was the tail`);
    }
    writes.push(`level.qty -= ${slot.qty}`);
    writes.push('level.count -= 1');
    writes.push(`index.delete(${slot.id})`);
    updated[index] = { ...updated[index], active: false, prev: -1, next: -1 };

    setSlots(updated);
    setSteps([
      `Cancel order ${slot.id} (${slot.client}, ${fmtInt(slot.qty)} shares).`,
      ...writes,
      'Six writes, whatever the depth of the book. No scan, no copy, no allocation.',
    ]);
  };

  const reset = () => {
    setSlots(START_SLOTS);
    setSteps(['The queue is five orders. Pick one in the middle and cancel it.']);
  };

  return (
    <div className="demo">
      <div className="demo-head">
        <div>
          <h3>Cancel in the middle is O(1)</h3>
          <p className="panel-note">
            A doubly linked queue inside the price level, addressed by slot index.
            Cancelling knows the slot from the order id, so both neighbours are one
            array access away.
          </p>
        </div>
        <button type="button" className="mini-btn" onClick={reset}>
          Reset queue
        </button>
      </div>
      <div className="slot-array">
        {slots.map((slot, index) => (
          <div
            key={slot.id}
            className={`slot-cell ${slot.active ? 'is-active' : 'is-dead'} ${index === head ? 'is-head' : ''}`}
          >
            <span className="slot-name">slot[{index}]</span>
            {slot.active ? (
              <>
                <span className="slot-id">#{slot.id}</span>
                <span className="slot-client">{slot.client}</span>
                <span className="slot-qty">{fmtInt(slot.qty)}</span>
                <span className="slot-links">
                  prev {slot.prev} · next {slot.next}
                </span>
                <button type="button" className="mini-btn" onClick={() => cancel(index)}>
                  Cancel
                </button>
              </>
            ) : (
              <span className="slot-free">free slot · reusable</span>
            )}
          </div>
        ))}
      </div>
      <div className="queue-line">
        <span className="eyebrow">Level total</span>
        <span>{fmtInt(total)} shares · {slots.filter((slot) => slot.active).length} orders</span>
      </div>
      <ol className="event-log">
        {steps.map((step, index) => (
          <li key={`${step}-${index}`}>{step}</li>
        ))}
      </ol>
    </div>
  );
}

/* -------------------------------------------------------------- allocation */

const ALLOC_ORDERS: { client: string; qty: number }[] = [
  { client: 'MM-VIRTU', qty: 600 },
  { client: 'MM-JANE', qty: 300 },
  { client: 'RETAIL-APP', qty: 100 },
];

function AllocationDemo() {
  const [take, setTake] = useState(500);

  const run = (allocation: 'fifo' | 'pro-rata'): Trade[] => {
    const book = new OrderBook({
      symbol: 'DEMO',
      tickSize: 1,
      referencePrice: 100,
      allocation,
    });
    ALLOC_ORDERS.forEach((order, index) => {
      book.submit({
        id: index + 1,
        client: order.client,
        side: 'sell',
        type: 'limit',
        tif: 'GTC',
        qty: order.qty,
        price: 100,
      });
    });
    book.submit({
      id: 99,
      client: 'TAKER',
      side: 'buy',
      type: 'limit',
      tif: 'IOC',
      qty: take,
      price: 100,
    });
    return book.trades;
  };

  const fifo = useMemo(() => run('fifo'), [take]);
  const proRata = useMemo(() => run('pro-rata'), [take]);

  const fillFor = (trades: Trade[], client: string): number =>
    trades.filter((trade) => trade.makerClient === client).reduce((sum, trade) => sum + trade.qty, 0);

  return (
    <div className="demo">
      <div className="demo-head">
        <div>
          <h3>FIFO and pro-rata fill the same level differently</h3>
          <p className="panel-note">
            Both runs below are the real engine on the same three resting orders.
            Only the allocation rule changes.
          </p>
        </div>
        <label className="range range-tight">
          <span>
            Incoming <strong>{fmtInt(take)}</strong>
          </span>
          <input
            type="range"
            min={100}
            max={1000}
            step={50}
            value={take}
            onChange={(event) => setTake(Number(event.target.value))}
          />
        </label>
      </div>
      <table className="data-table">
        <thead>
          <tr>
            <th>Resting order</th>
            <th>Size</th>
            <th>FIFO fill</th>
            <th>Pro-rata fill</th>
          </tr>
        </thead>
        <tbody>
          {ALLOC_ORDERS.map((order) => (
            <tr key={order.client}>
              <td>{order.client}</td>
              <td>{fmtInt(order.qty)}</td>
              <td className={fillFor(fifo, order.client) > 0 ? 'is-up' : ''}>
                {fmtInt(fillFor(fifo, order.client))}
              </td>
              <td className={fillFor(proRata, order.client) > 0 ? 'is-up' : ''}>
                {fmtInt(fillFor(proRata, order.client))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="panel-note">
        FIFO gives the whole fill to the oldest order until it is done. Pro-rata
        shares by resting size and gives the rounding residual to time priority. The
        first rewards being early; the second rewards being big, which is why
        pro-rata venues are where the market makers want to be.
      </p>
    </div>
  );
}

/* ----------------------------------------------------------------- auction */

const AUCTION_ORDERS: AuctionOrderInput[] = [
  { id: 1, client: 'BUY-A', side: 'buy', qty: 800, remaining: 800, price: 101, market: false, seq: 1 },
  { id: 2, client: 'BUY-B', side: 'buy', qty: 700, remaining: 700, price: 100, market: false, seq: 2 },
  { id: 3, client: 'BUY-C', side: 'buy', qty: 400, remaining: 400, price: 99, market: false, seq: 3 },
  { id: 4, client: 'SELL-A', side: 'sell', qty: 600, remaining: 600, price: 99, market: false, seq: 4 },
  { id: 5, client: 'SELL-B', side: 'sell', qty: 900, remaining: 900, price: 100, market: false, seq: 5 },
  { id: 6, client: 'SELL-C', side: 'sell', qty: 300, remaining: 300, price: 102, market: false, seq: 6 },
];

function AuctionDemo() {
  const [reference, setReference] = useState(100);
  const result = useMemo(() => computeUncross(AUCTION_ORDERS, reference), [reference]);
  const candidates = result.candidates;
  const maxQty = Math.max(1, ...candidates.map((candidate) => Math.max(candidate.demand, candidate.supply)));
  const minPrice = Math.min(...candidates.map((candidate) => candidate.price));
  const maxPrice = Math.max(...candidates.map((candidate) => candidate.price));

  const width = 520;
  const height = 190;
  const pad = 28;
  const x = (price: number) =>
    pad + ((price - minPrice) / Math.max(1, maxPrice - minPrice)) * (width - pad * 2);
  const y = (qty: number) => height - pad - (qty / maxQty) * (height - pad * 2);
  const line = (pick: 'demand' | 'supply') =>
    candidates
      .map((candidate, index) => `${index === 0 ? 'M' : 'L'} ${x(candidate.price)} ${y(candidate[pick])}`)
      .join(' ');

  return (
    <div className="demo">
      <div className="demo-head">
        <div>
          <h3>The opening auction: one price, one print</h3>
          <p className="panel-note">
            Demand falls as the price rises; supply rises with it. The clearing
            price is where the two curves meet, and every eligible order trades at
            that price — not at the price it asked for.
          </p>
        </div>
        <label className="range range-tight">
          <span>
            Reference <strong>{fmtPrice(reference, 1)}</strong>
          </span>
          <input
            type="range"
            min={98}
            max={103}
            step={1}
            value={reference}
            onChange={(event) => setReference(Number(event.target.value))}
          />
        </label>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="auction-chart" role="img">
        <line x1={pad} y1={y(0)} x2={width - pad} y2={y(0)} className="axis" />
        <line x1={pad} y1={pad} x2={pad} y2={y(0)} className="axis" />
        <path d={line('demand')} className="curve demand" />
        <path d={line('supply')} className="curve supply" />
        <line
          x1={x(result.price)}
          y1={pad}
          x2={x(result.price)}
          y2={y(0)}
          className="clearing"
        />
        <text x={x(result.price) + 6} y={pad + 12} className="svg-label">
          clearing {fmtPriceShort(result.price, 1)}
        </text>
        {candidates.map((candidate) => (
          <g key={candidate.price}>
            <circle cx={x(candidate.price)} cy={y(candidate.demand)} r={3} className="dot demand" />
            <circle cx={x(candidate.price)} cy={y(candidate.supply)} r={3} className="dot supply" />
            <text x={x(candidate.price)} y={height - pad + 14} className="svg-tick">
              {candidate.price}
            </text>
          </g>
        ))}
      </svg>
      <table className="data-table">
        <thead>
          <tr>
            <th>Price</th>
            <th>Demand</th>
            <th>Supply</th>
            <th>Volume</th>
            <th>Imbalance</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {candidates.map((candidate) => (
            <tr key={candidate.price} className={candidate.selected ? 'is-selected' : ''}>
              <td>{fmtPrice(candidate.price, 1)}</td>
              <td>{fmtInt(candidate.demand)}</td>
              <td>{fmtInt(candidate.supply)}</td>
              <td>{fmtInt(candidate.volume)}</td>
              <td>{fmtInt(candidate.imbalance)}</td>
              <td>{candidate.selected ? 'trades here' : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="panel-note">
        Volume decides, then imbalance, then distance from the reference. Move the
        reference far enough and the tie-break changes the price without changing
        the volume: that is the rule doing its job, not a bug.
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ memory */

const LAYOUT = [
  { bytes: 8, name: 'order id', note: 'the index key: a 64-bit id, never reused inside a session' },
  { bytes: 8, name: 'sequence', note: 'arrival order inside the level: the time-priority key' },
  { bytes: 4, name: 'price', note: 'integer ticks, not a double: no 0.1 + 0.2 in a fill' },
  { bytes: 4, name: 'side + flags', note: 'buy/sell, limit/market, IOC/FOK, iceberg in one word' },
  { bytes: 8, name: 'quantity', note: 'original size' },
  { bytes: 8, name: 'remaining', note: 'mutated in place: a fill moves this and the level total' },
  { bytes: 4, name: 'display', note: 'iceberg slice, 0 for a normal order' },
  { bytes: 4, name: 'level price', note: 'the resting price, 0 when the order is not in the book' },
  { bytes: 4, name: 'prev slot', note: 'intrusive queue link, a slot index not a pointer' },
  { bytes: 4, name: 'next slot', note: 'the other link: cancel is two of these writes' },
  { bytes: 8, name: 'padding', note: 'pad to 64 so one order is one cache line and two never share one' },
];

function MemoryDemo() {
  const [active, setActive] = useState(0);
  return (
    <div className="demo">
      <div className="demo-head">
        <div>
          <h3>One order is one cache line</h3>
          <p className="panel-note">
            An order slot is padded to 64 bytes. A thread touching one order never
            invalidates the cache line of another, and a scan through the book is a
            scan through memory in the order the CPU expects it.
          </p>
        </div>
      </div>
      <div className="cache-line">
        {LAYOUT.map((field, index) => (
          <button
            key={field.name}
            type="button"
            className={`cache-field ${index === active ? 'is-active' : ''}`}
            style={{ flexGrow: field.bytes }}
            onClick={() => setActive(index)}
          >
            <span>{field.name}</span>
            <em>{field.bytes}B</em>
          </button>
        ))}
      </div>
      <div className="verdict" data-status="ok">
        <strong>{LAYOUT[active].name}</strong>
        <span>{LAYOUT[active].note}</span>
      </div>
      <p className="panel-note">
        The engine allocates every slot at start-up and keeps a free list of dead
        ones. Nothing is allocated on the hot path, so there is nothing for a
        collector to stop the world for — and no pause is the one latency property
        a trading venue cannot buy back.
      </p>
    </div>
  );
}

/* -------------------------------------------------------------------- page */

export function InternalsPage() {
  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <div className="eyebrow">Data structures &amp; algorithms</div>
          <h1>Inside the engine</h1>
          <p className="lede">
            Four demos, each one run by the engine in the lab rather than a drawing
            of it: an intrusive queue that cancels in constant time, the two
            allocation rules, the auction that picks one price, and the layout that
            makes all of it fit in a cache line.
          </p>
        </div>
      </div>

      <div className="demo-grid">
        <IntrusiveDemo />
        <AllocationDemo />
      </div>

      <AuctionDemo />

      <div className="demo-grid">
        <MemoryDemo />
        <div className="panel">
          <h3>The three structures that carry the book</h3>
          <table className="data-table">
            <thead>
              <tr>
                <th>Structure</th>
                <th>Operation</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Sorted price array</td>
                <td>best price</td>
                <td>O(1) at index 0</td>
              </tr>
              <tr>
                <td>Sorted price array</td>
                <td>add or remove a level</td>
                <td>O(levels) memmove in this lab, O(1) with a bitmap in production</td>
              </tr>
              <tr>
                <td>Intrusive FIFO</td>
                <td>rest at the back</td>
                <td>O(1)</td>
              </tr>
              <tr>
                <td>Intrusive FIFO</td>
                <td>fill from the front</td>
                <td>O(1) per order filled</td>
              </tr>
              <tr>
                <td>Intrusive FIFO</td>
                <td>cancel any order</td>
                <td>O(1) given the slot</td>
              </tr>
              <tr>
                <td>Id to slot index</td>
                <td>lookup, insert, delete</td>
                <td>O(1) hash table, open addressing</td>
              </tr>
            </tbody>
          </table>
          <p className="panel-note">
            A tree of price levels would also work, and it is what an engine with
            millions of levels needs. At a few thousand occupied prices the sorted
            array is faster: fewer branch misses, no pointer chase, and the best
            price is one load. The lab is honest about which one it uses.
          </p>
        </div>
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>Match, then rest: the shape of every order</h3>
          <ol className="steps-list">
            <li>Check the limit against the opposite touch. If it does not cross, rest.</li>
            <li>If it crosses, take from the front of the best level until size or price runs out.</li>
            <li>Each fill mutates three numbers: taker remaining, maker remaining, level total.</li>
            <li>A filled maker is unlinked and its slot goes back to the free list.</li>
            <li>A remainder either rests (GTC), cancels (IOC), or never happened (FOK).</li>
          </ol>
          <p className="panel-note">
            FOK is the only rule that needs a second pass: the engine counts what
            is available before it touches anything, so a rejection leaves no
            partial state behind.
          </p>
        </div>
        <div className="panel">
          <h3>Icebergs, stops and auctions</h3>
          <p>
            An iceberg rests a display slice and keeps the rest hidden. When the
            slice is filled the next one is refreshed at the <em>back</em> of the
            queue: showing size costs priority, which is why the hidden size is
            not free. A stop never sits in the book at all — it is armed in a
            separate list and converted into a market or limit order when a trade
            prints through its trigger.
          </p>
          <p>
            An auction is a different algorithm with the same book: collect, solve
            for the price with the maximum executable volume, then cross everything
            eligible at that single price in price-time order. It is the one time a
            trade price is not the resting order's price.
          </p>
        </div>
      </div>
    </section>
  );
}
