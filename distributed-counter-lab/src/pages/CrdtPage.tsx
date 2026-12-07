import { CrdtLab } from '../diagrams/CrdtLab';

const CODE = `// merge is max per slot; the sum happens once, at read time
const merge = (a, b) =>
  Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .map((k) => [k, Math.max(a[k] ?? 0, b[k] ?? 0)])
  );

const value = (c) =>
  Object.values(c).reduce((sum, n) => sum + n, 0);`;

export function CrdtPage() {
  return (
    <>
      <section className="page-head">
        <div className="eyebrow">02 · Algorithms</div>
        <h1>Merge, don't coordinate</h1>
        <p className="lede">
          A G-Counter is one integer per region. Each region only ever writes its
          own slot. Merging two states takes the max of each slot, and the total
          is the sum. Those two lines of arithmetic are what let three continents
          count without a leader, a lock, or a cross-region round trip.
        </p>
      </section>

      <CrdtLab />

      <section className="section two-col">
        <article className="panel">
          <div className="eyebrow">Why max, not sum</div>
          <h3>Max makes replay harmless</h3>
          <p>
            If merge summed states, delivering the same update twice would double
            the count. Max is idempotent: merging a state you already have changes
            nothing. The sum happens once, at read time, over slots that each
            belong to exactly one region.
          </p>
          <p className="panel-note">
            Worked example: EU is at 12,408 and writes +1,000 during a partition;
            US writes +500. Merge takes max per slot, then sums:{' '}
            <strong>13,408 + 9,451 + 5,127 = 27,986</strong>. No increment is lost
            and none is counted twice.
          </p>
        </article>

        <article className="panel">
          <div className="eyebrow">What Azure does for you</div>
          <h3>Managed Redis already implements the merge</h3>
          <p>
            Azure Managed Redis active geo-replication uses CRDTs for counters:
            <code> INCR</code> and <code>INCRBY</code> from any member region are
            merged, and increments from every region sum. Up to five caches can
            form one active-active group.
          </p>
          <p>
            Reads are local. That is the point: a user in Singapore is never
            waiting on a write in Virginia. Replication is eventually consistent
            and has no sync-time SLA, which is acceptable for a display counter
            and not for billing.
          </p>
          <a
            className="text-link"
            href="https://learn.microsoft.com/en-us/azure/redis/how-to-active-geo-replication"
            target="_blank"
            rel="noreferrer"
          >
            Active geo-replication documentation →
          </a>
        </article>
      </section>

      <section className="section two-col">
        <article className="panel panel--warn">
          <div className="eyebrow">Where it is the wrong tool</div>
          <h3>Never for balances, quotas or hard limits</h3>
          <p>
            A CRDT is available and partition-tolerant. It converges; it does not
            enforce invariants. Two partitions can both decrement a PN-Counter
            below zero, or both admit the last request under a quota. Use a lease,
            a single-writer partition or a consensus-backed store when the rule
            must never be exceeded — and accept the coordination latency.
          </p>
        </article>

        <article className="panel">
          <div className="eyebrow">The fine print</div>
          <h3>What the Azure feature requires</h3>
          <ul className="bullet-list">
            <li>Redis 7.4 and a Memory Optimized or Balanced tier.</li>
            <li>
              Identical configuration in every member: SKU, capacity, eviction
              policy, clustering, modules, TLS.
            </li>
            <li>
              Active geo-replication and persistence cannot both be enabled on the
              same cache.
            </li>
            <li>
              No sync-time SLA. Show <code>as of</code> and drift in the dashboard
              so eventual consistency is visible, not hidden.
            </li>
          </ul>
        </article>
      </section>

      <section className="section">
        <div className="section-head">
          <div className="eyebrow">The whole algorithm</div>
          <h2>Two functions, one honest total</h2>
        </div>
        <pre className="code">
          <code>{CODE}</code>
        </pre>
        <p className="section-sub">
          The production version adds shard keys, minute buckets, batch
          deduplication and a correction latch. The merge itself does not change.
        </p>
      </section>
    </>
  );
}
