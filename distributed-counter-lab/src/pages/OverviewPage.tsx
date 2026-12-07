import { TIERS, formatInt, type TierId } from '../data/tiers';
import { Stat } from '../ui/Stat';

interface Props {
  onPickTier: (id: TierId) => void;
}

const TAG: Partial<Record<TierId, string>> = {
  t2: 'baseline',
  t3: 'step up',
};

export function OverviewPage({ onPickTier }: Props) {
  return (
    <>
      <section className="hero">
        <div className="eyebrow">System design lab · Azure · slice 01</div>
        <h1>
          Count every request from every region,
          <span> without a single counter.</span>
        </h1>
        <p className="hero-lede">
          100,000 people are using your site right now, on three continents.
          Their requests land on different machines in different regions. There
          is no one place to increment — so the design has to make many partial
          counts add up to one honest total.
        </p>
        <div className="hero-actions">
          <a className="btn btn--primary" href="#/architecture">
            Open the architecture map
          </a>
          <a className="btn" href="#/crdt">
            Play with the CRDT merge
          </a>
          <a className="btn btn--ghost" href="#/sharding">
            Stress the counter
          </a>
        </div>
        <div className="stat-row">
          <Stat label="Concurrent users" value="100,000" hint="your baseline" />
          <Stat label="Average RPS" value="10,000" hint="0.1 req/s per user" />
          <Stat label="Peak RPS" value="30,000" hint="3× burst" />
          <Stat label="Active regions" value="3" hint="EU · US · APAC" />
          <Stat label="p95 freshness" value="1.8 s" hint="request → dashboard" />
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <div className="eyebrow">The shape in three ideas</div>
          <h2>What makes the number survivable</h2>
        </div>
        <div className="principles">
          <article className="principle">
            <span className="principle-num">01</span>
            <h3>One durable write</h3>
            <p>
              The request path only adds to memory. One batch per pod per second
              is the only write that has to survive. Counters, dashboards and
              corrections are derived from that log and can be replayed.
            </p>
          </article>
          <article className="principle">
            <span className="principle-num">02</span>
            <h3>Merge, don't coordinate</h3>
            <p>
              Each region counts locally. The global value is the sum of
              per-region maxima, so two regions incrementing at the same moment
              both survive. No lock, no quorum, no cross-region write on the
              request path.
            </p>
          </article>
          <article className="principle">
            <span className="principle-num">03</span>
            <h3>Truth has a second materialization</h3>
            <p>
              Data Explorer recomputes the exact total from the log every minute.
              The dashboard shows the fast view plus a correction latch, and never
              moves backwards in front of a user.
            </p>
          </article>
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <div className="eyebrow">The scale ladder</div>
          <h2>Same algorithm, more geography</h2>
          <p className="section-sub">
            Click a tier to load it into the architecture map. Your baseline is
            tier 02; the 50k-RPS step-up is tier 03.
          </p>
        </div>
        <div className="ladder">
          <div className="ladder-head">
            <span>Tier</span>
            <span>Design</span>
            <span>Avg RPS</span>
            <span>Peak RPS</span>
            <span>Regions</span>
            <span />
          </div>
          {TIERS.map((tier) => (
            <button
              key={tier.id}
              type="button"
              className={`ladder-row ${tier.id === 't2' ? 'is-baseline' : ''}`}
              onClick={() => onPickTier(tier.id)}
            >
              <span className="ladder-tier">
                0{tier.index}
                {TAG[tier.id] && <em>{TAG[tier.id]}</em>}
              </span>
              <span className="ladder-name">
                <strong>{tier.label}</strong>
                <small>{tier.name}</small>
              </span>
              <span className="ladder-num">{formatInt(tier.rpsAvg)}</span>
              <span className="ladder-num">{formatInt(tier.rpsPeak)}</span>
              <span className="ladder-num">{tier.regionCount}</span>
              <span className="ladder-go">→</span>
            </button>
          ))}
        </div>
      </section>

      <section className="slice">
        <div>
          <div className="eyebrow">In this slice</div>
          <h3>Architecture map, CRDT lab + sharding lab</h3>
          <p>
            The map shows the log-first shape at four scale tiers, with every
            component inspectable. The CRDT lab lets you partition three
            replicas, write to both sides, and watch the merge converge without
            a coordinator. The sharding lab puts the 100k baseline's write rate
            through a pool of keys and shows where contention actually bites.
          </p>
        </div>
        <div>
          <div className="eyebrow">Next in the full build</div>
          <ul className="next-list">
            <li>Failure injection: region, zone, cache</li>
            <li>Windows, late events and reconciliation</li>
            <li>Azure region and zone topology</li>
            <li>Capacity and cost calculator</li>
            <li>Full markdown design docs and Bicep</li>
          </ul>
        </div>
      </section>
    </>
  );
}
