import { useMemo, useState } from 'react';
import { buildSocialGraph, FanoutStrategy, fanoutPost, inboxReadCost } from '../engine/fanout';
import { Rng } from '../engine/rng';
import { Stat } from '../ui/Stat';
import { fmtInt } from '../ui/format';

const USER_COUNT = 400;

export function FanoutPage() {
  const graph = useMemo(() => buildSocialGraph(USER_COUNT, new Rng(31)), []);
  const [threshold, setThreshold] = useState(150);
  const [strategy, setStrategy] = useState<FanoutStrategy>('hybrid');

  const ranked = useMemo(
    () => [...graph.followersOf.entries()].sort((a, b) => b[1].length - a[1].length),
    [graph],
  );
  const celebrity = ranked[0];
  const ordinary = ranked.find(([, f]) => f.length > 3 && f.length < 60) ?? ranked[ranked.length - 1];

  const writesFor = (authorId: number, s: FanoutStrategy) =>
    fanoutPost(graph, authorId, s, threshold).writes;

  const avgRead = (s: FanoutStrategy) =>
    Array.from({ length: 50 }, (_, i) => inboxReadCost(graph, i * 7 % USER_COUNT, s, threshold))
      .reduce((a, b) => a + b, 0) / 50;

  const totalWrites = (s: FanoutStrategy) =>
    ranked.reduce((sum, [author]) => sum + writesFor(author, s), 0);

  return (
    <div>
      <p className="eyebrow">Chapter 02 · Fan-out</p>
      <h1>Who pays for a post: the author, or every reader?</h1>
      <p className="lede">
        Fan-out-on-write copies a post into every follower's inbox at post time — one celebrity
        post is a write storm. Fan-out-on-read defers the copy to inbox-open time — every reader
        pays a merge. Hybrid writes for ordinary authors and reads for celebrities. The graph
        below is seeded and skewed like the production one: a few hubs hold most of the edges.
      </p>

      <div className="controls">
        <label>
          Strategy
          <select value={strategy} onChange={(e) => setStrategy(e.target.value as FanoutStrategy)}>
            <option value="write">Fan-out-on-write</option>
            <option value="read">Fan-out-on-read</option>
            <option value="hybrid">Hybrid (recommended)</option>
          </select>
        </label>
        <label>
          Celebrity threshold: &gt; {fmtInt(threshold)} followers
          <input type="range" min={20} max={300} step={10} value={threshold}
            onChange={(e) => setThreshold(Number(e.target.value))} />
        </label>
      </div>

      <div className="stat-grid">
        <Stat label="Biggest author" value={`u${celebrity[0]}`} hint={`${fmtInt(celebrity[1].length)} followers`} tone="warn" />
        <Stat label="Its post — write path" value={`${fmtInt(writesFor(celebrity[0], 'write'))} writes`} />
        <Stat label="Its post — selected strategy" value={`${fmtInt(writesFor(celebrity[0], strategy))} writes`} hint={strategy === 'write' ? 'the storm' : 'deferred to readers'} />
        <Stat label={`Ordinary author u${ordinary[0]}`} value={`${fmtInt(ordinary[1].length)} followers`} hint={`${fmtInt(writesFor(ordinary[0], strategy))} writes under ${strategy}`} />
        <Stat label="All-author writes — write path" value={fmtInt(totalWrites('write'))} />
        <Stat label="All-author writes — selected" value={fmtInt(totalWrites(strategy))} tone="good" />
        <Stat label="Avg inbox-open cost — write" value={`${avgRead('write').toFixed(0)} rows`} />
        <Stat label="Avg inbox-open cost — selected" value={`${avgRead(strategy).toFixed(0)} rows`} tone={strategy === 'write' ? 'muted' : 'good'} />
      </div>

      <h2>Top authors by followers</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Author</th><th>Followers</th><th>Class</th><th>Writes: write</th><th>Writes: read</th><th>Writes: hybrid</th></tr></thead>
          <tbody>
            {ranked.slice(0, 10).map(([author, followers]) => (
              <tr key={author}>
                <td>u{author}</td><td>{fmtInt(followers.length)}</td>
                <td>{followers.length > threshold ? 'celebrity (read)' : 'ordinary (write)'}</td>
                <td>{fmtInt(fanoutPost(graph, author, 'write', threshold).writes)}</td>
                <td>{fmtInt(fanoutPost(graph, author, 'read', threshold).writes)}</td>
                <td>{fmtInt(fanoutPost(graph, author, 'hybrid', threshold).writes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        The argument in one line: an ordinary post is read by few, so copying it eagerly is
        cheapest; a celebrity post is read by millions, so one outbox row plus a per-open merge
        beats millions of copies. The crossover is derived in <code>system-design.md</code> §8 —
        writes cost F per post, reads cost 1 + (reads per post × posts merged per open).
      </p>
    </div>
  );
}
