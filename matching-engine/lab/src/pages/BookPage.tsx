import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LatencyHistogram } from '../engine/latency';
import { OrderBook } from '../engine/orderBook';
import type {
  BookSnapshot,
  EngineEvent,
  OrderRequest,
  Side,
  TimeInForce,
  Trade,
} from '../engine/types';
import { MarketSimulator, SYMBOLS, symbolByTicker } from '../sim/market';
import { fmtInt, fmtPct, fmtPrice, fmtPriceShort, fmtUs } from '../ui/format';
import { Stat } from '../ui/Stat';

type Preset = 'liquid' | 'thin' | 'iceberg' | 'stops' | 'sweep';

interface Engine {
  book: OrderBook;
  sim: MarketSimulator;
  nextId: number;
}

/**
 * A bring-up for each scenario: seeded liquidity, or a deliberately awkward
 * book. The market maker ids come from the simulator, so the user's ids start
 * high enough never to collide with them.
 */
function buildEngine(ticker: string, preset: Preset): Engine {
  const spec = symbolByTicker(ticker);
  const book = new OrderBook({
    symbol: spec.ticker,
    tickSize: spec.tickSize,
    referencePrice: spec.price,
    allocation: 'fifo',
  });
  const seed = 0x51a7 + spec.ticker.length * 31 + preset.length;
  const sim = new MarketSimulator(book, spec, seed);

  if (preset === 'thin') {
    for (let step = 0; step < 3; step += 1) {
      book.submit({
        id: 9_000 + step,
        client: 'MM-VIRTU',
        side: 'sell',
        type: 'limit',
        tif: 'GTC',
        qty: 300 + step * 150,
        price: spec.price + 9 + step,
      });
      book.submit({
        id: 9_100 + step,
        client: 'MM-JANE',
        side: 'buy',
        type: 'limit',
        tif: 'GTC',
        qty: 300 + step * 150,
        price: spec.price - 9 - step,
      });
    }
  } else {
    sim.seed();
  }

  if (preset === 'iceberg') {
    const best = book.bestAsk() || spec.price + 1;
    book.submit({
      id: 9_901,
      client: 'ICEBERG-01',
      side: 'sell',
      type: 'limit',
      tif: 'GTC',
      qty: 8_000,
      price: best,
      displayQty: 400,
    });
  }

  if (preset === 'stops') {
    const bids = book.snapshot(8).bids;
    const trigger = bids[3] ? bids[3].price : spec.price - 6;
    book.submit({
      id: 9_902,
      client: 'YOU',
      side: 'sell',
      type: 'stop',
      tif: 'IOC',
      qty: 1_200,
      stopPrice: trigger,
    });
  }

  return { book, sim, nextId: 10_000_000 };
}

function explain(events: EngineEvent[], tickSize: number): string[] {
  const lines: string[] = [];
  for (const event of events.slice(0, 9)) {
    if (event.kind === 'ack') {
      lines.push(`ack · order ${event.orderId} · sequence ${event.seq}`);
    } else if (event.kind === 'fill') {
      lines.push(
        `fill ${fmtInt(event.trade.qty)} @ ${fmtPrice(event.trade.price, tickSize)} · maker ${event.trade.makerClient} · ${fmtInt(event.remaining)} left`
      );
    } else if (event.kind === 'rest') {
      lines.push(
        `rest ${fmtInt(event.qty)} @ ${fmtPrice(event.price, tickSize)} · queue position ready`
      );
    } else if (event.kind === 'cancel') {
      lines.push(`cancel ${fmtInt(event.qty)} · ${event.reason}`);
    } else if (event.kind === 'reject') {
      lines.push(`reject · ${event.reason}`);
    } else if (event.kind === 'trigger') {
      lines.push(
        `stop fired at ${fmtPrice(event.lastPrice, tickSize)} (trigger ${fmtPrice(event.stopPrice, tickSize)})`
      );
    } else if (event.kind === 'iceberg') {
      lines.push(`iceberg slice refreshed: ${fmtInt(event.display)} shown, ${fmtInt(event.hidden)} hidden`);
    }
  }
  return lines;
}

export function BookPage() {
  const [ticker, setTicker] = useState('ACME');
  const [preset, setPreset] = useState<Preset>('liquid');
  const [nonce, setNonce] = useState(0);
  const [rate, setRate] = useState(400);
  const [side, setSide] = useState<Side>('buy');
  const [type, setType] = useState<'limit' | 'market'>('limit');
  const [tif, setTif] = useState<TimeInForce>('GTC');
  const [priceInput, setPriceInput] = useState<number>(0);
  const [qtyInput, setQtyInput] = useState(300);
  const [picked, setPicked] = useState<{ side: Side; price: number } | null>(null);
  const [log, setLog] = useState<string[]>([
    'The book is seeded. Send an order, or lift an offer from the ladder.',
  ]);

  const engine = useMemo(() => buildEngine(ticker, preset), [ticker, preset, nonce]);
  const spec = symbolByTicker(ticker);
  const latency = useRef(new LatencyHistogram(400));
  const lastResting = useRef<number | null>(null);

  const [snapshot, setSnapshot] = useState<BookSnapshot>(() => engine.book.snapshot(10));
  const [tape, setTape] = useState<Trade[]>([]);
  const [metrics, setMetrics] = useState({ orders: 0, trades: 0, us: 0, p99: 0, invariants: 0 });

  const refresh = useCallback(() => {
    setSnapshot(engine.book.snapshot(10));
    setTape(engine.book.trades.slice(-14).reverse());
    setMetrics({
      orders: engine.book.orderSequence,
      trades: engine.book.stats.trades,
      us: latency.current.mean,
      p99: latency.current.percentile(99),
      invariants: engine.book.invariants().length,
    });
  }, [engine]);

  useEffect(() => {
    latency.current.reset();
    setPicked(null);
    setLog([
      'The book is seeded. Send an order, or lift an offer from the ladder.',
    ]);
    refresh();
  }, [engine, refresh]);

  useEffect(() => {
    const best = engine.book.bestAsk() || engine.book.bestBid() || spec.price;
    setPriceInput(best);
  }, [engine, spec.price]);

  useEffect(() => {
    if (rate === 0) return;
    const each = Math.max(1, Math.round(rate / 8));
    const timer = window.setInterval(() => {
      const started = performance.now();
      engine.sim.step(each);
      const measured = ((performance.now() - started) * 1000) / each;
      latency.current.record(measured);
      refresh();
    }, 125);
    return () => window.clearInterval(timer);
  }, [engine, rate, refresh]);

  const send = (
    request: Omit<OrderRequest, 'id' | 'client'> & { client?: string }
  ) => {
    const id = engine.nextId++;
    const events = engine.book.submit({ ...request, id, client: request.client ?? 'YOU' });
    setLog(explain(events, spec.tickSize));
    const resting = events.find((event) => event.kind === 'rest');
    lastResting.current = resting && resting.kind === 'rest' ? resting.orderId : null;
    refresh();
  };

  const cancelMine = () => {
    if (lastResting.current === null) {
      setLog(['No resting order of yours in the book.']);
      return;
    }
    const events = engine.book.cancel(lastResting.current);
    setLog(explain(events, spec.tickSize));
    lastResting.current = null;
    refresh();
  };

  const best = snapshot.bestBid || snapshot.bestAsk || spec.price;
  const maxQty = Math.max(
    1,
    ...snapshot.bids.map((level) => level.qty),
    ...snapshot.asks.map((level) => level.qty)
  );
  const pickedQueue =
    picked === null ? [] : engine.book.queueAt(picked.side, picked.price, 8);
  const spread = snapshot.bestBid > 0 && snapshot.bestAsk > 0 ? snapshot.bestAsk - snapshot.bestBid : 0;

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <div className="eyebrow">Interactive · one symbol, one engine thread</div>
          <h1>The matching lab</h1>
          <p className="lede">
            Three market makers quote, takers cross the spread, an iceberg works in the
            dark and a stop waits off the touch. Every fill below is produced by the
            same engine that runs in the tests: a price-time priority book, not an
            animation of one.
          </p>
        </div>
        <div className="head-controls">
          <label className="field">
            <span>Symbol</span>
            <select value={ticker} onChange={(event) => setTicker(event.target.value)}>
              {SYMBOLS.map((symbol) => (
                <option key={symbol.ticker} value={symbol.ticker}>
                  {symbol.ticker} — {symbol.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Flow</span>
            <select
              value={preset}
              onChange={(event) => setPreset(event.target.value as Preset)}
            >
              <option value="liquid">Liquid book</option>
              <option value="thin">Thin book</option>
              <option value="iceberg">Iceberg at the touch</option>
              <option value="stops">Stop waiting below</option>
              <option value="sweep">Deep book to sweep</option>
            </select>
          </label>
          <button
            type="button"
            className="mini-btn"
            onClick={() => setNonce((value) => value + 1)}
          >
            Reset book
          </button>
        </div>
      </div>

      <div className="stat-row">
        <Stat
          label="Best bid"
          value={fmtPrice(snapshot.bestBid, spec.tickSize)}
          hint={`${fmtInt(snapshot.bidQty)} shares across ${snapshot.bids.length} levels`}
          tone="good"
        />
        <Stat
          label="Best ask"
          value={fmtPrice(snapshot.bestAsk, spec.tickSize)}
          hint={`${fmtInt(snapshot.askQty)} shares across ${snapshot.asks.length} levels`}
          tone="bad"
        />
        <Stat
          label="Spread"
          value={spread > 0 ? `${spread} tick${spread === 1 ? '' : 's'}` : '—'}
          hint={`imbalance ${fmtPct(snapshot.imbalance, 0)}`}
        />
        <Stat
          label="Resting orders"
          value={fmtInt(snapshot.restingOrders)}
          hint={`${fmtInt(snapshot.stops)} stops armed · seq ${fmtInt(snapshot.seq)}`}
        />
        <Stat
          label="Measured"
          value={fmtUs(metrics.us)}
          hint={`per order · p99 ${fmtUs(metrics.p99)} · in this browser`}
        />
        <Stat
          label="Engine checks"
          value={metrics.invariants === 0 ? 'all pass' : `${metrics.invariants} broken`}
          hint={`digest ${engine.book.digest()}`}
          tone={metrics.invariants === 0 ? 'good' : 'bad'}
        />
      </div>

      <div className="book-grid">
        <div className="panel ladder-panel">
          <div className="panel-head">
            <span className="eyebrow">Order book · {ticker}</span>
            <span className="panel-note">price · size · orders</span>
          </div>
          <div className="ladder">
            {snapshot.asks
              .slice(0, 8)
              .reverse()
              .map((level) => (
                <button
                  key={`ask-${level.price}`}
                  type="button"
                  className={`ladder-row ask ${picked?.side === 'sell' && picked.price === level.price ? 'is-picked' : ''}`}
                  onClick={() => setPicked({ side: 'sell', price: level.price })}
                >
                  <span className="ladder-bar">
                    <i style={{ width: `${Math.max(3, (level.qty / maxQty) * 100)}%` }} />
                  </span>
                  <span className="ladder-price">{fmtPriceShort(level.price, spec.tickSize)}</span>
                  <span className="ladder-qty">{fmtInt(level.qty)}</span>
                  <span className="ladder-count">{level.orders}</span>
                </button>
              ))}
            <div className="ladder-spread">
              <span>
                {snapshot.bestBid > 0 && snapshot.bestAsk > 0
                  ? `${fmtPriceShort(snapshot.bestAsk, spec.tickSize)} / ${fmtPriceShort(snapshot.bestBid, spec.tickSize)}`
                  : 'one-sided book'}
              </span>
              <em>
                {spread > 0 ? `${spread} tick spread` : 'no spread yet'} · last{' '}
                {fmtPriceShort(snapshot.lastPrice, spec.tickSize)}
              </em>
            </div>
            {snapshot.bids.slice(0, 8).map((level) => (
              <button
                key={`bid-${level.price}`}
                type="button"
                className={`ladder-row bid ${picked?.side === 'buy' && picked.price === level.price ? 'is-picked' : ''}`}
                onClick={() => setPicked({ side: 'buy', price: level.price })}
              >
                <span className="ladder-bar">
                  <i style={{ width: `${Math.max(3, (level.qty / maxQty) * 100)}%` }} />
                </span>
                <span className="ladder-price">{fmtPriceShort(level.price, spec.tickSize)}</span>
                <span className="ladder-qty">{fmtInt(level.qty)}</span>
                <span className="ladder-count">{level.orders}</span>
              </button>
            ))}
          </div>
          <div className="ladder-foot">
            <label className="range">
              <span>
                Market flow <strong>{rate === 0 ? 'paused' : `${fmtInt(rate)}/s`}</strong>
              </span>
              <input
                type="range"
                min={0}
                max={4000}
                step={100}
                value={rate}
                onChange={(event) => setRate(Number(event.target.value))}
              />
            </label>
            <p className="panel-note">
              Synthetic flow from the simulator. The book is the real engine; the
              latency is measured in this browser, so treat it as a shape, not a
              number from a colo cage.
            </p>
          </div>
        </div>

        <div className="panel ticket-panel">
          <div className="panel-head">
            <span className="eyebrow">Order ticket</span>
            <span className="panel-note">client YOU</span>
          </div>
          <div className="seg">
            <button
              type="button"
              className={side === 'buy' ? 'is-on buy' : ''}
              onClick={() => setSide('buy')}
            >
              Buy
            </button>
            <button
              type="button"
              className={side === 'sell' ? 'is-on sell' : ''}
              onClick={() => setSide('sell')}
            >
              Sell
            </button>
          </div>
          <div className="seg">
            {(['limit', 'market'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={type === kind ? 'is-on' : ''}
                onClick={() => setType(kind)}
              >
                {kind === 'limit' ? 'Limit' : 'Market'}
              </button>
            ))}
          </div>
          <label className="field">
            <span>Price {type === 'market' ? '(market ignores price)' : `· ${fmtPrice(priceInput, spec.tickSize)}`}</span>
            <input
              type="number"
              min={1}
              step={1}
              value={priceInput}
              disabled={type === 'market'}
              onChange={(event) => setPriceInput(Number(event.target.value))}
            />
          </label>
          <label className="field">
            <span>Quantity</span>
            <input
              type="number"
              min={1}
              step={100}
              value={qtyInput}
              onChange={(event) => setQtyInput(Number(event.target.value))}
            />
          </label>
          <div className="seg">
            {(['GTC', 'IOC', 'FOK'] as const).map((force) => (
              <button
                key={force}
                type="button"
                className={tif === force ? 'is-on' : ''}
                onClick={() => setTif(force)}
              >
                {force}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`send-btn ${side === 'buy' ? 'buy' : 'sell'}`}
            onClick={() =>
              send({
                side,
                type,
                tif,
                qty: Math.max(1, Math.round(qtyInput)),
                price: type === 'market' ? undefined : Math.max(1, Math.round(priceInput)),
              })
            }
          >
            {side === 'buy' ? 'Send buy' : 'Send sell'} {fmtInt(qtyInput)}
          </button>
          <div className="quick-row">
            <button
              type="button"
              className="mini-btn"
              onClick={() =>
                send({
                  side: 'buy',
                  type: 'market',
                  tif: 'IOC',
                  qty: 2_000,
                })
              }
            >
              Sweep 2,000
            </button>
            <button
              type="button"
              className="mini-btn"
              onClick={() =>
                send({
                  side: 'buy',
                  type: 'limit',
                  tif: 'GTC',
                  qty: 400,
                  price: Math.max(1, best),
                })
              }
            >
              Join the bid
            </button>
            <button type="button" className="mini-btn" onClick={cancelMine}>
              Cancel mine
            </button>
          </div>
          <p className="panel-note">
            FOK is checked against the whole book before a single share moves, so a
            rejected FOK leaves the digest unchanged. IOC fills what it can and
            cancels the rest.
          </p>
        </div>

        <div className="panel tape-panel">
          <div className="panel-head">
            <span className="eyebrow">Trades</span>
            <span className="panel-note">{fmtInt(snapshot.trades)} prints</span>
          </div>
          <ul className="tape">
            {tape.length === 0 && <li className="tape-empty">No trades yet.</li>}
            {tape.map((trade) => (
              <li key={trade.id} className={trade.aggressor === 'buy' ? 'is-buy' : 'is-sell'}>
                <span className="tape-price">{fmtPriceShort(trade.price, spec.tickSize)}</span>
                <span className="tape-qty">{fmtInt(trade.qty)}</span>
                <span className="tape-side">{trade.aggressor}</span>
                <span className="tape-client">{trade.takerClient}</span>
              </li>
            ))}
          </ul>
          <div className="panel-head queue-head">
            <span className="eyebrow">
              Queue {picked ? `· ${picked.side === 'buy' ? 'bids' : 'asks'} ${fmtPrice(picked.price, spec.tickSize)}` : ''}
            </span>
            <span className="panel-note">time priority</span>
          </div>
          {picked === null ? (
            <p className="panel-note">
              Pick a price in the ladder to see the resting orders in the order the
              engine will fill them.
            </p>
          ) : (
            <ul className="queue">
              {pickedQueue.map((entry, index) => (
                <li key={entry.id}>
                  <span className="queue-rank">{index + 1}</span>
                  <span className="queue-client">{entry.client}</span>
                  <span className="queue-qty">{fmtInt(entry.remaining)}</span>
                  {entry.hidden > 0 && (
                    <span className="queue-hidden">
                      {fmtInt(entry.display)} shown · {fmtInt(entry.hidden)} hidden
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="panel log-panel">
        <div className="panel-head">
          <span className="eyebrow">What the engine did with your order</span>
          <span className="panel-note">event by event, in order</span>
        </div>
        <ol className="event-log">
          {log.map((line, index) => (
            <li key={`${line}-${index}`}>{line}</li>
          ))}
        </ol>
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>Why the fill went to that order</h3>
          <p>
            The engine compares prices first and arrival sequence second. Two orders at
            the same price keep their queue: the earlier one fills first, and a cancel
            in the middle of that queue is two pointer writes because the queue links
            live inside the order slots. New size at a worse price joins the back of
            its level, and a limit that crosses never joins the book at all.
          </p>
          <p className="panel-note">
            One thread mutates this book. The flow slider is a load test of that
            thread, not a thread pool.
          </p>
        </div>
        <div className="panel">
          <h3>Try these, in this order</h3>
          <ol className="steps-list">
            <li>Send a limit far from the touch, then pick its price and watch the queue.</li>
            <li>Set FOK for more than the book holds and watch the digest stay put.</li>
            <li>Pick the iceberg preset, then sweep 2,000 and watch the slice refresh.</li>
            <li>Pick the stop preset, then send a market sell and watch it fire.</li>
            <li>Raise the flow to 4,000/s and watch the measured latency, not the ladder.</li>
          </ol>
        </div>
      </div>
    </section>
  );
}
