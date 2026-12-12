import { useRef, useState } from 'react';
import { NotificationPipeline } from '../engine/pipeline';
import { Channel, Priority } from '../engine/types';
import { buildUsers } from '../engine/users';
import { Stat } from '../ui/Stat';
import { fmtClock, fmtInt } from '../ui/format';

const CHANNELS: Channel[] = ['push', 'inbox', 'email', 'sms', 'realtime'];

export function SendLabPage() {
  const pipelineRef = useRef<NotificationPipeline | null>(null);
  if (!pipelineRef.current) {
    pipelineRef.current = new NotificationPipeline({ users: buildUsers(60, { seed: 21 }), seed: 21, startSec: 43_200 });
  }
  const pipeline = pipelineRef.current;
  const [, setTick] = useState(0);
  const bump = () => setTick((t) => t + 1);
  const [priority, setPriority] = useState<Priority>('P1');
  const [channel, setChannel] = useState<Channel>('push');
  const [outage, setOutage] = useState(false);
  const counterRef = useRef(0);

  const stats = pipeline.stats();
  const snapshot = pipeline.queue.snapshot(6);
  const deliveries = pipeline.deliveries.slice(-24).reverse();

  const nextKey = () => {
    counterRef.current += 1;
    return `evt-${counterRef.current}`;
  };

  const sendTriggered = () => {
    pipeline.submit({
      idempotencyKey: nextKey(), title: 'Payment received', body: 'You were paid.',
      channels: [channel], priority, recipientIds: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], kind: 'triggered',
    });
    pipeline.process();
    bump();
  };

  const sendBroadcast = () => {
    const all = [...pipeline.users.keys()];
    pipeline.submit({
      idempotencyKey: nextKey(), title: 'Sale ends tonight', body: '50% off.',
      channels: [channel], priority: 'P2', recipientIds: all, kind: 'broadcast',
    });
    pipeline.process();
    bump();
  };

  const duplicateStorm = () => {
    const key = nextKey();
    for (let i = 0; i < 5; i += 1) {
      pipeline.submit({
        idempotencyKey: key, title: 'Retry storm', body: 'same key five times',
        channels: [channel], priority, recipientIds: [0, 1, 2], kind: 'triggered',
      });
    }
    pipeline.process();
    bump();
  };

  const toggleOutage = () => {
    const next = !outage;
    setOutage(next);
    pipeline.providers.push.failureRate = next ? 1 : 0;
    pipeline.providers.inbox.failureRate = next ? 1 : 0;
    pipeline.providers.email.failureRate = next ? 1 : 0;
    pipeline.providers.sms.failureRate = next ? 1 : 0;
    pipeline.providers.realtime.failureRate = next ? 1 : 0;
    bump();
  };

  const jumpToNext = () => {
    const at = pipeline.nextScheduledAt();
    if (at !== null) pipeline.advance(Math.max(0, at - pipeline.nowSec));
    bump();
  };

  const reset = () => {
    pipelineRef.current = new NotificationPipeline({ users: buildUsers(60, { seed: 21 }), seed: 21, startSec: 43_200 });
    setOutage(false);
    counterRef.current = 0;
    bump();
  };

  return (
    <div>
      <p className="eyebrow">Chapter 01 · Send lab</p>
      <h1>Send one, watch every gate it passes.</h1>
      <p className="lede">
        Each send walks the real pipeline: event-level dedup, per-user preference check,
        priority lane, provider token bucket and circuit breaker, then a receipt. The clock is
        fake and seeded — quiet hours, caps, backoff and the DLQ all play out against it.
      </p>

      <div className="controls">
        <label>
          Priority
          <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
            <option value="P0">P0 · critical (bypasses quiet hours & caps)</option>
            <option value="P1">P1 · transactional</option>
            <option value="P2">P2 · growth (throttled, deferrable)</option>
          </select>
        </label>
        <label>
          Channel
          <select value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
            {CHANNELS.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
      </div>

      <div className="controls">
        <button type="button" className="btn primary" onClick={sendTriggered}>Send to 10 users</button>
        <button type="button" className="btn" onClick={sendBroadcast}>Broadcast to all 60 (P2)</button>
        <button type="button" className="btn" onClick={duplicateStorm}>Duplicate storm ×5</button>
        <button type="button" className={outage ? 'btn danger' : 'btn'} onClick={toggleOutage}>
          {outage ? 'Heal providers' : 'Kill providers (100% failure)'}
        </button>
      </div>

      <div className="controls">
        <span className="clock">clock {fmtClock(pipeline.nowSec)} · t={fmtInt(pipeline.nowSec)}s</span>
        <button type="button" className="btn" onClick={() => { pipeline.advance(10); bump(); }}>+10 s</button>
        <button type="button" className="btn" onClick={() => { pipeline.advance(3600); bump(); }}>+1 h</button>
        <button type="button" className="btn" onClick={jumpToNext}>Fast-forward to next due</button>
        <button type="button" className="btn ghost" onClick={reset}>Reset lab</button>
      </div>

      <div className="stat-grid">
        <Stat label="Deliveries" value={fmtInt(stats.submitted)} />
        <Stat label="Delivered" value={fmtInt(stats.delivered)} tone="good" />
        <Stat label="Suppressed" value={fmtInt(stats.suppressed)} hint="opt-out / cap" tone="warn" />
        <Stat label="In DLQ" value={fmtInt(stats.dlq)} hint="retries exhausted" tone={stats.dlq > 0 ? 'bad' : 'muted'} />
        <Stat label="Queued / scheduled" value={fmtInt(stats.queuedOrScheduled)} />
        <Stat label="Ready now" value={fmtInt(pipeline.queue.readyCount)} hint={`${pipeline.queue.scheduledCount} scheduled`} />
      </div>

      <h2>Queue lanes right now</h2>
      <div className="lane-grid">
        {(['P0', 'P1', 'P2'] as Priority[]).map((p) => (
          <div className="panel" key={p}>
            <strong>{p} lane</strong>
            {snapshot.lanes[p].length === 0 ? <p className="muted">empty</p> : (
              <ul className="key-list">{snapshot.lanes[p].map((k) => <li key={k}>{k}</li>)}</ul>
            )}
          </div>
        ))}
        <div className="panel">
          <strong>Delay heap (next due)</strong>
          {snapshot.scheduled.length === 0 ? <p className="muted">nothing scheduled</p> : (
            <ul className="key-list">
              {snapshot.scheduled.map((s) => <li key={s.key}>{s.key} @ t={fmtInt(s.atSec)}s</li>)}
            </ul>
          )}
        </div>
      </div>

      <h2>Event log</h2>
      <div className="panel log-panel">
        {pipeline.log.length === 0 ? <p className="muted">No sends yet. Try “Send to 10 users”, then the duplicate storm.</p> : (
          <ul className="log-list">
            {[...pipeline.log].slice(-30).reverse().map((entry, i) => (
              <li key={`${entry.atSec}-${i}`}><span className="log-time">t={fmtInt(entry.atSec)}s</span> {entry.message}</li>
            ))}
          </ul>
        )}
      </div>

      <h2>Latest deliveries</h2>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Key</th><th>Channel</th><th>Pri</th><th>Status</th><th>Attempts</th><th>Last step</th></tr></thead>
          <tbody>
            {deliveries.map((d) => (
              <tr key={d.key}>
                <td>{d.key}</td><td>{d.channel}</td><td>{d.priority}</td>
                <td><span className={`badge badge-${d.status}`}>{d.status}</span></td>
                <td>{d.attempts}</td>
                <td>{d.suppressReason ?? d.history[d.history.length - 1]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        Try this: set the clock near a user's quiet hours with <strong>+1 h</strong> steps until a P1
        defers, then send the same event as P0 — it bypasses the window. Kill the providers and
        watch attempts land in the DLQ after five tries; throttling (small burst) reschedules
        without burning attempts.
      </p>
    </div>
  );
}
