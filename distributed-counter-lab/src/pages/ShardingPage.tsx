import { ShardingLab } from '../diagrams/ShardingLab';
import { Stat } from '../ui/Stat';
import {
  RPS_PER_POD,
  formatCompact,
  formatInt,
  tierById,
} from '../data/tiers';
import { DEFAULT_SHARDS, PEAK_RPS, REGIONS } from '../sim/sharding';

export function ShardingPage() {
  const tier = tierById('t2');
  const batchWrites = Math.ceil(PEAK_RPS / RPS_PER_POD);
  const readKeys = DEFAULT_SHARDS * REGIONS;
  const readsPerDay = readKeys * 86_400;

  return (
    <>
      <section className="page-head">
        <div className="eyebrow">03 · Sharding &amp; contention</div>
        <h1>One key cannot hold 100,000 users</h1>
        <p className="lede">
          At the 100k baseline, each region sees roughly 10,000 requests a second
          at peak. If every request increments one Redis key, that key becomes a
          queue with one server-side thread. The fix is not a bigger counter — it
          is fewer writes and more keys. This lab separates the two levers and
          shows the bill for each.
        </p>
      </section>

      <div className="stat-row">
        <Stat
          label="Concurrent users"
          value={formatInt(tier.users)}
          hint="your baseline"
        />
        <Stat
          label="Peak RPS"
          value={formatInt(PEAK_RPS)}
          hint={`${REGIONS} regions`}
        />
        <Stat
          label="Shards / region"
          value={formatInt(DEFAULT_SHARDS)}
          hint={`${formatInt(readKeys)} keys globally`}
        />
        <Stat
          label="Batch writes"
          value={`${formatInt(batchWrites)} /s`}
          hint="at peak"
        />
      </div>

      <ShardingLab />

      <section className="section two-col">
        <article className="panel">
          <div className="eyebrow">Lever 1 · batching</div>
          <h3>{formatInt(batchWrites)} writes/s instead of {formatInt(PEAK_RPS)}</h3>
          <p>
            Batching changes the unit of work. The request path adds to a per-pod
            cell; once a second, each pod sends one delta. At 30k peak RPS with
            200 RPS per pod, that is 150 deltas a second — not 30,000 counter
            operations. The collector is now two orders of magnitude away from
            its limit.
          </p>
          <ul className="bullet-list">
            <li>30,000 requests/s become 150 batch writes/s at peak.</li>
            <li>One durable Event Hubs write per pod per second.</li>
            <li>
              Trade: up to 1 s of freshness, plus a bounded loss window if a pod
              dies before it flushes. Dedupe on a batch id so a replay cannot
              double count.
            </li>
          </ul>
        </article>

        <article className="panel">
          <div className="eyebrow">Lever 2 · sharding</div>
          <h3>{formatInt(DEFAULT_SHARDS)} keys instead of 1</h3>
          <p>
            Sharding splits one hot key into N independent counters; the total is
            their sum. At 16 shards per region, the busiest key sees 1/16 of the
            traffic, and one slow shard slows only its share. It does not
            serialize the rest of the pool.
          </p>
          <ul className="bullet-list">
            <li>~625 writes/s per key at peak, per-request; 3.1/s with batching.</li>
            <li>Reads fan out: a regional total is the sum of 16 keys.</li>
            <li>
              Trade: a hot tenant can still land on one shard. Hash the hot
              dimension, not the endpoint, and salt a known heavy tenant.
            </li>
          </ul>
        </article>
      </section>

      <section className="section">
        <div className="section-head">
          <div className="eyebrow">The read tax</div>
          <h2>Sharding scales writes and taxes reads</h2>
          <p className="section-sub">
            A shard total is cheap if one process computes it and everyone reads
            the result. It is expensive if every viewer recomputes it.
          </p>
        </div>
        <div className="two-col">
          <article className="panel">
            <h3>One total, {formatInt(readKeys)} keys</h3>
            <p>
              The aggregator sums 16 keys per region and publishes one total. At
              once per second, 3 regions × 16 shards is 48 key reads — about 4.1
              million reads a day. That is background noise for Redis, and it
              keeps the dashboard on one small number.
            </p>
            <div className="stat-row stat-row--compact">
              <Stat
                label="Keys per global sum"
                value={formatInt(readKeys)}
                hint={`${REGIONS} × ${DEFAULT_SHARDS}`}
              />
              <Stat
                label="Reads / day"
                value={formatCompact(readsPerDay)}
                hint="once per second"
              />
            </div>
          </article>

          <article className="panel panel--warn">
            <div className="eyebrow">Never per viewer</div>
            <h3>4.8M reads/s is more than the traffic</h3>
            <p>
              100,000 viewers each summing 48 raw shards once a second would ask
              Redis for 4.8 million key reads a second — more than the 30,000
              requests being counted. The counter would be stressed by people
              looking at it.
            </p>
            <p className="panel-note">
              Pre-aggregate in the collector, then push deltas over Web PubSub.
              The dashboard reads one total, not the shard pool.
            </p>
          </article>
        </div>
      </section>

      <section className="section two-col">
        <article className="panel">
          <div className="eyebrow">What breaks first</div>
          <h3>Four failure modes, in order</h3>
          <ul className="bullet-list">
            <li>
              <strong>A single counter.</strong> At ~5,000 ops/s with 0.2 ms per
              op, 10,000 RPS per region is 2× over capacity. The queue grows; the
              number stops moving.
            </li>
            <li>
              <strong>A hot shard.</strong> One tenant or route at 50% of traffic
              saturates the pool even at 16 shards while the other 15 keys idle.
            </li>
            <li>
              <strong>A polling dashboard.</strong> Read amplification, not write
              contention, becomes the load.
            </li>
            <li>
              <strong>Unbatched writes.</strong> 30,000 counter ops/s for the same
              count. Batching is the 200× lever; sharding is the 16× one.
            </li>
          </ul>
        </article>

        <article className="panel">
          <div className="eyebrow">What to do at 100k</div>
          <h3>The baseline recipe</h3>
          <ul className="bullet-list">
            <li>Batch first: 150 writes/s at peak.</li>
            <li>Shard 16 ways per region for headroom and hot-key isolation.</li>
            <li>Hash on request id or tenant, not on endpoint.</li>
            <li>Pre-aggregate once per second; push deltas to dashboards.</li>
            <li>Keep the raw log as truth; the shards are a serving view.</li>
          </ul>
          <p className="panel-note">
            At the baseline the pool is ~0.06% utilized with batching. Sixteen
            shards is insurance, not a throughput requirement: the same pool is
            ~12.5% utilized if batching is removed at 0.2 ms. The shard count
            buys burst room and limits the blast radius of one hot key.
          </p>
        </article>
      </section>

      <footer className="sources">
        <span>Read next</span>
        <a
          href="https://learn.microsoft.com/en-us/azure/redis/how-to-active-geo-replication"
          target="_blank"
          rel="noreferrer"
        >
          Managed Redis active geo-replication
        </a>
        <a
          href="https://learn.microsoft.com/en-us/samples/azure-samples/cosmos-db-design-patterns/distributed-counter"
          target="_blank"
          rel="noreferrer"
        >
          Distributed counter / sharded counter pattern
        </a>
        <a
          href="https://learn.microsoft.com/en-us/azure/event-hubs/event-hubs-scalability"
          target="_blank"
          rel="noreferrer"
        >
          Event Hubs throughput and batching
        </a>
      </footer>
    </>
  );
}
