import { useRef, useState } from 'react';
import { NotificationPipeline } from '../engine/pipeline';
import { backoffCeiling } from '../engine/retry';
import { buildUsers } from '../engine/users';
import { Stat } from '../ui/Stat';
import { fmtInt } from '../ui/format';

export function QueuePage() {
  const ref = useRef<NotificationPipeline | null>(null);
  if (!ref.current) {
    ref.current = new NotificationPipeline({ users: buildUsers(40, { seed: 41 }), seed: 41, startSec: 43_200 });
  }
  const pipeline = ref.current;
  const [, setTick] = useState(0);
  const bump = () => setTick((t) => t + 1);
  const seqRef = useRef(0);

  const flood = () => {
    const ids = [...pipeline.users.keys()];
    const send = (priority: 'P0' | 'P1' | 'P2') => {
      seqRef.current += 1;
      pipeline.submit({
        idempotencyKey: `flood-${priority}-${seqRef.current}`, title: priority, body: 'x',
        channels: ['push'], priority, recipientIds: ids, kind: 'broadcast',
      });
    };
    // P2s first, deliberately: P0 must still win the lanes.
    send('P2'); send('P2'); send('P1'); send('P0');
    bump();
  };

  const stats = pipeline.stats();
  const snapshot = pipeline.queue.snapshot(6);

  return (
    <div>
      <p className="eyebrow">Chapter 03 · Queues & retries</p>
      <h1>Priority is a lane, delay is a heap.</h1>
      <p className="lede">
        Ready work drains P0 → P1 → P2 from three FIFO lanes, so growth traffic can never
        overtake a security alert. Future work — quiet-hours deferrals, backoff retries,
        provider-throttle waits — sits in a min-heap keyed by due time. In Java these are
        intrusive per-priority lists plus a <code>DelayQueue</code>; see internals.md §6.
      </p>

      <div className="controls">
        <button type="button" className="btn primary" onClick={flood}>
          Flood: 2×P2, 1×P1, 1×P0 to all users
        </button>
        <button type="button" className="btn" onClick={() => { pipeline.process(); bump(); }}>Process ready</button>
        <button type="button" className="btn" onClick={() => { pipeline.advance(60); bump(); }}>Advance 60 s</button>
        <button type="button" className="btn ghost" onClick={() => {
          ref.current = new NotificationPipeline({ users: buildUsers(40, { seed: 41 }), seed: 41, startSec: 43_200 });
          seqRef.current = 0; bump();
        }}>Reset</button>
      </div>

      <div className="stat-grid">
        <Stat label="Submitted" value={fmtInt(stats.submitted)} />
        <Stat label="Delivered" value={fmtInt(stats.delivered)} tone="good" />
        <Stat label="Ready" value={fmtInt(pipeline.queue.readyCount)} />
        <Stat label="Scheduled" value={fmtInt(pipeline.queue.scheduledCount)} hint="delay heap" />
        <Stat label="DLQ" value={fmtInt(pipeline.queue.dlqCount)} tone={pipeline.queue.dlqCount ? 'bad' : 'muted'} />
      </div>

      <h2>Lanes and heap</h2>
      <div className="lane-grid">
        {(['P0', 'P1', 'P2'] as const).map((p) => (
          <div className="panel" key={p}>
            <strong>{p} lane ({pipeline.queue.readyCount && snapshot.lanes[p].length ? '…' : 'FIFO'})</strong>
            {snapshot.lanes[p].length === 0 ? <p className="muted">empty</p> : (
              <ul className="key-list">{snapshot.lanes[p].map((k) => <li key={k}>{k}</li>)}</ul>
            )}
          </div>
        ))}
        <div className="panel">
          <strong>Delay heap</strong>
          {snapshot.scheduled.length === 0 ? <p className="muted">nothing scheduled</p> : (
            <ul className="key-list">
              {snapshot.scheduled.map((s) => <li key={s.key}>{s.key} @ t={fmtInt(s.atSec)}s</li>)}
            </ul>
          )}
        </div>
      </div>

      <h2>Backoff ceilings (base 1 s, cap 60 s)</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Attempt</th><th>Ceiling</th><th>Actual delay</th><th>Note</th></tr></thead>
          <tbody>
            {[1, 2, 3, 4, 5, 6, 7].map((attempt) => (
              <tr key={attempt}>
                <td>{attempt}</td>
                <td>{fmtInt(backoffCeiling(attempt, 1, 60))} s</td>
                <td>uniform(0, ceiling)</td>
                <td>{attempt >= 5 ? 'retry budget nearly spent' : 'full jitter spreads the herd'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        Full jitter matters at recovery: when a provider comes back, ten thousand workers
        retrying at the same instant would re-create the outage. The provider side has its
        own guards — a token bucket caps the rate we offer, and a circuit breaker stops us
        offering anything for 30 s after five consecutive failures, then admits one probe.
      </p>
    </div>
  );
}
