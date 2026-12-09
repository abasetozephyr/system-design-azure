import { fmtCompact, fmtInt, fmtSec } from '../ui/format';

const NUMBERS = [
  { label: 'Trips per day', value: '25M', note: '289/s mean, 3,000/s design peak' },
  { label: 'Drivers online at peak', value: '8M', note: '2M location writes a second' },
  { label: 'Rider sessions at peak', value: '6M', note: 'WebSocket, sticky, reconnectable' },
  { label: 'Dispatch decisions', value: '3,000/s', note: '2 s batched rounds per cell' },
  { label: 'Routed ETAs', value: '15,000/s', note: 'top five per request, not fifty' },
  { label: 'Live state', value: '~1 GB', note: 'the whole global fleet, in memory' },
  { label: 'Pickup ETA p50', value: '4.2 min', note: 'the number the design is judged on' },
  { label: 'Match time p50', value: '9 s', note: 'p95 45 s when supply is short' },
];

const FLOW = [
  { step: 'Tap', detail: 'quote checked', cost: 'one request' },
  { step: 'Trip', detail: 'durable first', cost: '12 ms' },
  { step: 'Cell', detail: 'ring search', cost: '2 ms' },
  { step: 'ETA', detail: 'top 5 routed', cost: '12 ms' },
  { step: 'Offer', detail: 'lease on accept', cost: '9 s (human)' },
  { step: 'Ride', detail: 'settled once', cost: 'one ledger row' },
];

const CARDS = [
  {
    title: 'The cell is the unit of scale',
    body: 'Not the city and not the user. An H3 hexagon of 0.7 km² is small enough that the optimal assignment is microseconds and big enough to shard, price and fail over on. Every scaling number in this kit is cells per shard.',
  },
  {
    title: 'Real time and the record are two planes',
    body: 'Dispatch reads 1 GB of state in memory and never a database. The trip record is durable before the first offer. Mixing the two is the classic failure: a ride path whose availability is the analytics stack’s availability.',
  },
  {
    title: 'Batching is fairness, not optimisation',
    body: 'Assigning a cell’s two seconds of demand as a set minimises total wait. Assigning riders in arrival order gives the first rider the only car at the kerb and the tenth a 20-minute wait.',
  },
  {
    title: 'The driver’s acceptance is the real dispatch',
    body: 'A declined offer is a cost the cost function must model. That is why the p95 match time is 45 s while the platform’s own contribution is 143 ms.',
  },
];

const DOCS = [
  {
    label: 'The written design',
    href: 'https://github.com/abasetozephyr/system-design-azure/blob/main/ride-hailing/system-design.md',
    detail: 'requirements, estimation, indexes, dispatch, surge, state machine, failure, scale',
  },
  {
    label: 'The Azure deployment design',
    href: 'https://github.com/abasetozephyr/system-design-azure/blob/main/ride-hailing/azure-deployment-design.md',
    detail: 'five pillars, critical flows, runbooks, geo-pods, module tree, scorecard',
  },
  {
    label: 'The interactive request flow',
    href: 'https://github.com/abasetozephyr/system-design-azure/blob/main/ride-hailing/azure-ride-flow.html',
    detail: 'a ride, resource by resource, with a capacity what-if',
  },
];

export function OverviewPage() {
  return (
    <section className="page-body">
      <div className="hero">
        <div className="hero-copy">
          <span className="eyebrow">Ride-hailing · marketplace and location</span>
          <h1>Eight million cars, one decision every forty milliseconds</h1>
          <p>
            A ride-hailing platform, designed end to end: where every car is right
            now, how the near ones are found, how the batch is assigned, how a
            shortage is priced, and how a trip stays correct from a tap to a
            receipt. Everything on this site runs the same engine the written
            design describes — the map, the dispatch strategies and the state
            machine are real code, not slides.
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
            25 million trips a day is {fmtCompact(25_000_000 / 86_400)} requests a
            second on average and about 3,000 at the global evening peak. The
            location firehose is the larger number by three orders of magnitude:{' '}
            {fmtCompact(2_500_000)} writes a second, because every online driver
            reports every four seconds.
          </p>
          <p>
            The whole live state of that fleet is about one gigabyte. This system is
            small in bytes and enormous in coordination — ordering, ownership and
            failure are the hard parts, not volume. That is why the design is about
            leases, cells and idempotency rather than about a bigger database.
          </p>
        </div>
        <div className="panel">
          <h3>What is hard, and what is merely large</h3>
          <p>
            The hard part is the decision: one driver, one trip, a lease that
            cannot be taken twice, inside a {fmtSec(0.18)} budget, while the city
            around it changes. It is hard because the answer is a market, and a
            market has a price, a forecast and a human who can say no.
          </p>
          <p>
            The large part is the record: {fmtInt(1_000_000_000)} trip events a
            day, 68 TB of trips over three years, 52 TB of breadcrumbs. It scales
            out with cheap processes and it is allowed to lag by minutes.
          </p>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span className="eyebrow">How to read this kit</span>
          <span className="panel-note">six labs, two documents, one flow</span>
        </div>
        <ol className="steps-list">
          <li>
            <strong>Ride lab</strong> — send a request, run a dispatch round, and
            watch the trip walk its state machine to a settled fare. Start here.
          </li>
          <li>
            <strong>Dispatch</strong> — the same snapshot through nearest,
            batched, optimal and auction, with the cost of each.
          </li>
          <li>
            <strong>Geo index</strong> — grid, quadtree and hexagons over the same
            points, measured: what each query scans.
          </li>
          <li>
            <strong>Architecture</strong> — the whole platform, clickable, with
            seven scenarios from a ride to a regional failover.
          </li>
          <li>
            <strong>Scale</strong> — the capacity arithmetic with sliders: fleet,
            writes, partitions, regions and cost.
          </li>
          <li>
            <strong>On Azure</strong> — the mapping, the footprint and the
            runbooks with their RTO and RPO.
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
