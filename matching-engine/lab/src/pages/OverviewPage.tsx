import { fmtCompact, fmtInt, fmtUs } from '../ui/format';

const NUMBERS = [
  { label: 'Daily active users', value: '500M', note: 'the product, not the peak' },
  { label: 'Orders per day', value: '1.5B', note: '3 per user, 8× at the open' },
  { label: 'Peak order rate', value: '139k/s', note: 'the number an engine is sized for' },
  { label: 'Engine commands', value: '222k/s', note: 'new, amend and cancel' },
  { label: 'Engine shards', value: '32', note: '8,000 symbols, 250 each' },
  { label: 'Matching p99', value: '12 µs', note: 'one thread, no allocation' },
  { label: 'Live sessions', value: '2M', note: '0.4% of daily users at peak' },
  { label: 'Market data', value: '42 Gbps', note: 'the tier that actually scales' },
];

const FLOW = [
  { step: 'Clients', detail: 'mobile, web, FIX', cost: 'one internet hop' },
  { step: 'Edge', detail: 'Front Door + WAF', cost: 'TLS, WAF' },
  { step: 'Risk', detail: 'size, band, kill', cost: 'single-digit µs' },
  { step: 'Sequence', detail: 'one order, journal', cost: 'µs + group commit' },
  { step: 'Engine', detail: 'price-time book', cost: '12 µs p99' },
  { step: 'Fan-out', detail: 'conflated deltas', cost: 'milliseconds' },
];

const CARDS = [
  {
    title: 'One thread owns one book',
    body: 'No lock, no cache-line ping-pong, no two-phase commit. The order of commands is the state, so the second engine runs the same commands and compares a digest.',
  },
  {
    title: 'The journal is the state',
    body: 'A durable append before the ack. Recovery is a replay, not a rebuild; a release is a replay on yesterday’s commands; a dispute is a replay for one order id.',
  },
  {
    title: 'The fan-out is the scale',
    body: 'Order matching is 222k commands/s. Market data is 24M conflated messages/s to 2M sessions. The trading core is the small, hard part; the data tier is the large one.',
  },
  {
    title: 'Geo-redundancy is a routing change',
    body: 'Three availability zones for RPO zero inside a region; a warm second region for RTO in minutes. What is not negotiable is the immutable record both are rebuilt from.',
  },
];

const DOCS = [
  {
    label: 'The written design',
    href: 'https://github.com/abasetozephyr/system-design-azure/blob/main/matching-engine/system-design.md',
    detail: 'requirements, estimation, algorithms, concurrency, correctness, failure, scale',
  },
  {
    label: 'The Azure deployment design',
    href: 'https://github.com/abasetozephyr/system-design-azure/blob/main/matching-engine/azure-deployment-design.md',
    detail: 'Well-Architected pillars, runbooks, module tree, scorecard',
  },
  {
    label: 'The kit’s README',
    href: 'https://github.com/abasetozephyr/system-design-azure/blob/main/matching-engine/README.md',
    detail: 'what is in the kit, reading order, how to run the lab',
  },
];

export function OverviewPage() {
  return (
    <section className="page-body">
      <div className="hero">
        <div className="hero-copy">
          <span className="eyebrow">High-frequency trading · matching engine</span>
          <h1>500 million users, one thread per symbol</h1>
          <p>
            A stock exchange’s matching engine, designed end to end: the order book
            and the data structures under it, the algorithms for stops, icebergs and
            auctions, the sequencer that makes concurrency disappear, and the
            geo-redundant deployment that keeps it available. Everything on this site
            runs the same engine the written design describes — it is a lab, not a
            set of slides.
          </p>
          <div className="flow-strip">
            {FLOW.map((item) => (
              <div key={item.step} className="flow-step">
                <span>{item.step}</span>
                <strong>{item.detail}</strong>
                <em>{item.cost}</em>
              </div>
            ))}
          </div>
        </div>
        <div className="hero-numbers">
          {NUMBERS.map((item) => (
            <div key={item.label} className="hero-number">
              <span>{item.label}</span>
              <strong>{item.value}</strong>
              <em>{item.note}</em>
            </div>
          ))}
        </div>
      </div>

      <div className="card-grid">
        {CARDS.map((card) => (
          <div key={card.title} className="card">
            <h3>{card.title}</h3>
            <p>{card.body}</p>
          </div>
        ))}
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>The numbers this design is sized with</h3>
          <p>
            1.5 billion orders a day is {fmtCompact(1_500_000_000 / 86_400 * 8)} orders per
            second at the open, and {fmtCompact(1_500_000_000 / 86_400 * 8 * 1.6)} engine
            commands once cancels and amends are counted. Spread over 32 shards that is{' '}
            {fmtCompact((1_500_000_000 / 86_400) * 8 * 1.6 / 32)} commands per second per
            engine thread — 3.5% of a 200k/s thread.
          </p>
          <p>
            The rate needs two shards. The design runs 32 for a different reason:
            symbols are the shard key, a hot name needs a core of its own, and a lost
            availability zone must still leave peak capacity behind. Capacity is bought
            for isolation and failure, not for averages.
          </p>
        </div>
        <div className="panel">
          <h3>What is hard, and what is merely large</h3>
          <p>
            The hard part is the engine: a deterministic single-writer state machine
            with a {fmtUs(12)} p99 and an invariant that never moves — no crossed book,
            no lost order, no double fill. It is hard because everything about it is
            order, not throughput, and because a mistake is customer money.
          </p>
          <p>
            The large part is everything else: {fmtInt(2_000_000)} live sessions,{' '}
            {fmtCompact(24_000_000)} market data messages per second, a trade record
            that must survive a region. That part scales out with cheap, replaceable
            processes — and it is still the part that sets the bill.
          </p>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span className="eyebrow">How to read this kit</span>
          <span className="panel-note">six labs, two documents</span>
        </div>
        <ol className="steps-list">
          <li>
            <strong>Matching lab</strong> — send orders, sweep the book, watch the trades,
            the queue at a price and the digest. Start here.
          </li>
          <li>
            <strong>Internals</strong> — four demos on the structures: intrusive cancel,
            FIFO vs pro-rata, auction uncross and the cache-line layout.
          </li>
          <li>
            <strong>Concurrency</strong> — push the offered rate past the engine, break
            replication, heal it, promote a standby.
          </li>
          <li>
            <strong>Architecture</strong> — the whole venue, clickable, with six scenarios
            from a retail order to a regional failover.
          </li>
          <li>
            <strong>Scale &amp; geo-redundancy</strong> — the capacity arithmetic, three
            regions, and where the money goes.
          </li>
          <li>
            <strong>On Azure</strong> — the component mapping, the deployment footprint and
            the failover runbooks with their RTO and RPO.
          </li>
        </ol>
        <div className="link-list">
          {DOCS.map((doc) => (
            <a key={doc.label} href={doc.href} target="_blank" rel="noreferrer">
              {doc.label} · <span>{doc.detail}</span>
            </a>
          ))}
        </div>
      </div>
    </section>
  );
}
