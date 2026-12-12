import { useMemo, useState } from 'react';
import { BloomFilter, DedupStore } from '../engine/dedup';
import { ConsistentHashRing } from '../engine/hashing';
import { Stat } from '../ui/Stat';
import { fmtInt } from '../ui/format';

const JAVA_MAP: [string, string, string][] = [
  ['Presence registry', 'ConcurrentHashMap<Long, Set<Session>>', 'Which gateway owns this user’s live connection'],
  ['Dedup window', 'LinkedHashMap (accessOrder) as bounded LRU', 'Idempotency keys, evicted oldest-first'],
  ['Bloom pre-filter', 'java.util.BitSet + seeded hashes', 'Cheap “definitely new” answer before the exact store'],
  ['Shard / gateway placement', 'TreeMap<Long, Node> consistent-hash ring', 'Walk clockwise from hash(key); 1/N moves on join'],
  ['Priority lanes', 'intrusive lists / ArrayDeque per lane', 'P0 drains first; O(1) enqueue and dequeue'],
  ['Delay heap', 'DelayQueue (JDK) / PriorityBlockingQueue', 'Quiet-hours deferrals and retry backoff'],
  ['Provider quota', 'lazy-refill token bucket (AtomicLong state)', 'APNs/FCM/ACS rate, no timer thread'],
  ['Counters', 'LongAdder', 'Delivered / suppressed / DLQ tallies under contention'],
];

export function InternalsPage() {
  const [nodes, setNodes] = useState<string[]>(['gw-1', 'gw-2', 'gw-3']);
  const [probeKey, setProbeKey] = useState('user-42');
  const keys = useMemo(() => Array.from({ length: 3000 }, (_, i) => `user-${i}`), []);

  const ring = useMemo(() => {
    const r = new ConsistentHashRing(128);
    nodes.forEach((n) => r.addNode(n));
    return r;
  }, [nodes]);
  const distribution = ring.distribution(keys);
  const maxShare = Math.max(...distribution.values()) / keys.length;

  const [dedup] = useState(() => new DedupStore(6));
  const [bloom] = useState(() => new BloomFilter(1 << 12, 4));
  const [dedupKey, setDedupKey] = useState('evt-1');
  const [dedupMsg, setDedupMsg] = useState('Not submitted yet.');
  const [, setTick] = useState(0);

  const submitDedup = () => {
    const accepted = dedup.checkAndAdd(dedupKey);
    bloom.add(dedupKey);
    setDedupMsg(
      accepted
        ? `accepted "${dedupKey}" (first sighting)` : `duplicate — "${dedupKey}" suppressed`,
    );
    setTick((t) => t + 1);
  };

  const addNode = () => setNodes((prev) => [...prev, `gw-${prev.length + 1}`]);
  const removeNode = () =>
    setNodes((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));

  return (
    <div>
      <p className="eyebrow">Chapter 04 · Internals</p>
      <h1>The structures, live. Their Java twins beside them.</h1>
      <p className="lede">
        <code>internals.md</code> writes this system in Java — one compilable file, every
        structure justified against the obvious alternative. The demos here are the same
        algorithms in TypeScript, so you can poke them.
      </p>

      <h2>Consistent-hash ring: 3,000 user keys over {nodes.length} gateways</h2>
      <div className="controls">
        <button type="button" className="btn" onClick={addNode}>Add gateway</button>
        <button type="button" className="btn" onClick={removeNode}>Remove gateway</button>
        <label>
          Lookup
          <input value={probeKey} onChange={(e) => setProbeKey(e.target.value)} />
        </label>
        <span className="clock">{probeKey || '—'} → <strong>{ring.lookup(probeKey || 'x')}</strong></span>
      </div>
      <div className="stat-grid">
        <Stat label="Gateways" value={fmtInt(nodes.length)} />
        <Stat label="Largest share" value={`${(maxShare * 100).toFixed(1)}%`} hint="uniform would be 33⅓% at 3 nodes" tone={maxShare < 0.45 ? 'good' : 'warn'} />
        <Stat label="Keys moved on join" value="≈1/N" hint="not all keys — see tests" />
      </div>
      <div className="panel">
        {[...distribution.entries()].map(([node, count]) => (
          <div className="bar-row" key={node}>
            <span className="bar-label">{node}</span>
            <span className="bar-track"><span className="bar-fill" style={{ width: `${(count / keys.length) * 100}%` }} /></span>
            <span className="bar-value">{fmtInt(count)}</span>
          </div>
        ))}
      </div>

      <h2>Bounded dedup window (capacity 6, access-order LRU)</h2>
      <div className="controls">
        <label>
          Idempotency key
          <input value={dedupKey} onChange={(e) => setDedupKey(e.target.value)} />
        </label>
        <button type="button" className="btn primary" onClick={submitDedup}>Submit</button>
        <span className="clock">{dedupMsg}</span>
      </div>
      <div className="panel">
        <strong>Window, oldest → newest:</strong>{' '}
        {dedup.size === 0 ? <span className="muted">empty</span> : (
          <span className="key-chips">{dedup.keysOldestFirst().map((k) => <code key={k}>{k}</code>)}</span>
        )}
        <p className="muted">
          Bloom filter says “{dedupKey}” {bloom.mayContain(dedupKey) ? 'may have been seen' : 'was definitely never seen'}
          {' '}— a false positive costs one exact lookup; a false negative would cost a duplicate push.
        </p>
      </div>

      <h2>Java structure → lab twin</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Job</th><th>Java (internals.md)</th><th>Why this one</th></tr></thead>
          <tbody>
            {JAVA_MAP.map(([job, java, why]) => (
              <tr key={job}><td>{job}</td><td><code>{java}</code></td><td>{why}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
