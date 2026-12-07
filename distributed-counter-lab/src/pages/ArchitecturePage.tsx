import { ArchitectureMap } from '../diagrams/ArchitectureMap';
import {
  PEAK_FACTOR,
  RPS_PER_USER,
  TIERS,
  formatCompact,
  formatInt,
  sizingFor,
  type Tier,
  type TierId,
} from '../data/tiers';
import { Stat } from '../ui/Stat';

interface Props {
  tier: Tier;
  onTier: (id: TierId) => void;
}

export function ArchitecturePage({ tier, onTier }: Props) {
  const sizing = sizingFor(tier);

  return (
    <>
      <section className="page-head">
        <div className="eyebrow">01 · Architecture</div>
        <h1>The shape of the system</h1>
        <p className="lede">
          Requests are counted locally, batched into a durable log, merged into
          regional CRDT counters, and corrected against an authoritative
          recompute. Nothing on the request path waits for a counter service, and
          no region has to write to another region.
        </p>
      </section>

      <div className="tier-select" role="group" aria-label="Scale tier">
        {TIERS.map((option) => (
          <button
            key={option.id}
            type="button"
            className={`tier-btn ${tier.id === option.id ? 'is-active' : ''}`}
            aria-pressed={tier.id === option.id}
            onClick={() => onTier(option.id)}
          >
            <span className="tier-btn-num">0{option.index}</span>
            <span className="tier-btn-label">{option.label}</span>
            <span className="tier-btn-meta">
              {formatCompact(option.rpsAvg)} RPS · {option.regionCount} region
              {option.regionCount > 1 ? 's' : ''}
            </span>
          </button>
        ))}
      </div>

      <div className="tier-summary">
        <div className="tier-copy">
          <h2>
            {tier.label} · {tier.name}
          </h2>
          <p>{tier.description}</p>
          <p className="tier-changes">{tier.changes}</p>
        </div>
        <div className="stat-row stat-row--compact">
          <Stat label="Concurrent users" value={formatInt(tier.users)} />
          <Stat label="Avg RPS" value={formatInt(tier.rpsAvg)} />
          <Stat label="Peak RPS" value={formatInt(tier.rpsPeak)} />
          <Stat label="Regions" value={String(tier.regionCount)} />
          <Stat label="p95 freshness" value={`${tier.freshnessP95} s`} />
        </div>
      </div>

      <p className="derivation">
        {formatInt(tier.users)} users × {RPS_PER_USER} req/s ={' '}
        <strong>{formatInt(tier.rpsAvg)} RPS average</strong>; × {PEAK_FACTOR}{' '}
        peak factor = <strong>{formatInt(tier.rpsPeak)} RPS peak</strong>.
      </p>

      <ArchitectureMap tier={tier} />

      <section className="section">
        <div className="section-head">
          <div className="eyebrow">Read it in four steps</div>
          <h2>Follow one request's count</h2>
        </div>
        <div className="steps">
          <article className="step">
            <span className="step-num">1</span>
            <h3>Add locally</h3>
            <p>
              The API handler increments a padded per-worker cell. No network
              call, no lock, no shared counter service. A counting outage cannot
              become a site outage.
            </p>
          </article>
          <article className="step">
            <span className="step-num">2</span>
            <h3>Flush one batch</h3>
            <p>
              Once a second, the accumulated delta becomes one message:{' '}
              <code>batchId</code>, window, count, dimensions. At 30k peak RPS
              this is ~150 messages/s, not 30,000.
            </p>
          </article>
          <article className="step">
            <span className="step-num">3</span>
            <h3>Merge regionally</h3>
            <p>
              The aggregator applies the batch idempotently to sharded Redis
              keys. Geo-replication merges concurrent increments across regions;
              the local read is the sum of the slots.
            </p>
          </article>
          <article className="step">
            <span className="step-num">4</span>
            <h3>Correct from the log</h3>
            <p>
              Data Explorer recomputes the exact total. A drift correction is
              added to the fast view, never subtracted from what a user has
              already seen.
            </p>
          </article>
        </div>
      </section>

      <section className="section two-col">
        <article className="panel">
          <div className="eyebrow">Honest sizing</div>
          <h3>You are nowhere near the cache's ceiling</h3>
          <p>
            At {formatInt(tier.rpsPeak)} peak RPS, batching turns{' '}
            {formatInt(tier.rpsPeak)} counter writes per second into{' '}
            {formatInt(sizing.batchesPerSecond)} batch writes per second across{' '}
            {tier.regionCount} region{tier.regionCount > 1 ? 's' : ''}.
          </p>
          <div className="compare">
            <div>
              <span>{sizing.batchedOpsPerShard}</span>
              <small>Redis ops per shard per second, with batching</small>
            </div>
            <div>
              <span>{formatInt(sizing.unbatchedOpsPerShard)}</span>
              <small>if you incremented once per request</small>
            </div>
          </div>
          <p className="panel-note">
            The hard parts in this system are geography, region failure and
            exactness — not raw cache throughput. Sharding here is headroom, not
            necessity.
          </p>
        </article>

        <article className="panel">
          <div className="eyebrow">The step up</div>
          <h3>50k RPS changes geography, not the algorithm</h3>
          <p>
            Tier 03 runs 50,000 RPS sustained (150,000 peak) across five regions
            and still fits in 2 throughput units and 32 partitions per regional
            hub, because it is still sending batches.
          </p>
          <ul className="bullet-list">
            <li>
              More regions shorten the first hop and shrink the blast radius of a
              regional failure.
            </li>
            <li>
              An edge tally at Front Door adds a third opinion and drives 1:10
              sampling for high-cardinality dimensions.
            </li>
            <li>
              Shard pools grow to 32 keys per region; the merge stays a
              component-wise max.
            </li>
          </ul>
        </article>
      </section>

      <footer className="sources">
        <span>Verified against Azure docs:</span>
        <a
          href="https://learn.microsoft.com/en-us/azure/redis/how-to-active-geo-replication"
          target="_blank"
          rel="noreferrer"
        >
          Managed Redis active geo-replication
        </a>
        <a
          href="https://learn.microsoft.com/en-us/azure/event-hubs/event-hubs-scalability"
          target="_blank"
          rel="noreferrer"
        >
          Event Hubs throughput units
        </a>
        <a
          href="https://learn.microsoft.com/en-us/azure/reliability/reliability-container-apps"
          target="_blank"
          rel="noreferrer"
        >
          Container Apps zone redundancy
        </a>
      </footer>
    </>
  );
}
