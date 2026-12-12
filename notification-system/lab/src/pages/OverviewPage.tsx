import { BASELINE_CAPACITY, computeCapacity } from '../engine/capacity';
import { Stat } from '../ui/Stat';
import { fmtCompact, fmtInt } from '../ui/format';

const CHAPTERS = [
  ['01', 'Send lab', 'Trigger a send, a broadcast, a duplicate storm or a provider outage and watch one notification walk dedup → prefs → queue → provider → receipt on a fake clock.'],
  ['02', 'Fan-out', 'The same follower graph under fan-out-on-write, on-read and hybrid. The celebrity threshold is a slider; the crossover is measured, not asserted.'],
  ['03', 'Queues & retries', 'Priority lanes, the delay heap, exponential backoff with jitter, token buckets and the circuit breaker — each one driven by the engine.'],
  ['04', 'Internals', 'The consistent-hash ring, the bounded LRU dedup window and the Bloom pre-filter, live. Every demo names its Java twin in internals.md.'],
  ['05', 'Architecture', 'The whole platform as a clickable map: a transactional push, a 30M broadcast, a celebrity post, a provider outage and a region failover.'],
  ['06', 'Scale', 'The capacity arithmetic with sliders, checked against the thresholds named in system-design.md §3.'],
  ['07', 'On Azure', 'Each component mapped to the Azure service that carries it, with the reason, the failure mode, runbooks and the scorecard.'],
] as const;

export function OverviewPage() {
  const cap = computeCapacity(BASELINE_CAPACITY);
  return (
    <div>
      <p className="eyebrow">Notification system · system design</p>
      <h1>One event, thirty million phones.</h1>
      <p className="lede">
        A notification platform for 150M registered users: every send is deduplicated, checked
        against the recipient's preferences, queued by priority, throttled by the provider quota
        that actually applies, and receipted per channel. This lab runs the real pipeline — the
        pages call the engine, they do not illustrate it.
      </p>
      <div className="stat-grid">
        <Stat label="Registered users" value="150M" hint="40M DAU" />
        <Stat label="Events / day" value="4B" hint={`${fmtCompact(cap.avgEventsPerSec)}/s average`} />
        <Stat label="Peak events" value={`${fmtInt(cap.peakEventsPerSec)}/s`} hint="§3 estimation" />
        <Stat label="Push / day" value="1.2B" hint={`${fmtInt(cap.peakPushPerSec)}/s at peak`} />
        <Stat label="Live connections" value="8M" hint={`${cap.gatewayNodes} gateway nodes`} />
        <Stat label="Largest broadcast" value="30M" hint="inside one hour" tone="warn" />
      </div>
      <h2>The chapters</h2>
      <div className="chapter-list">
        {CHAPTERS.map(([num, title, body]) => (
          <div className="chapter" key={num}>
            <span className="chapter-num">{num}</span>
            <div>
              <strong>{title}</strong>
              <p>{body}</p>
            </div>
          </div>
        ))}
      </div>
      <h2>Reading order</h2>
      <ol className="reading-order">
        <li><code>system-design.md</code> §1–§5 — the problem, requirements, estimation and the shape of the system.</li>
        <li><strong>Send lab</strong> — run one send end to end while reading §§6–7 and §§9–11.</li>
        <li><code>system-design.md</code> §7–§10 with the <strong>Fan-out</strong> chapter open: write, read, hybrid.</li>
        <li><code>internals.md</code> — the same structures in Java, compilable, next to the <strong>Internals</strong> chapter.</li>
        <li><strong>Architecture</strong> and <strong>Scale</strong>, then <code>azure-deployment-design.md</code> with <strong>On Azure</strong>.</li>
      </ol>
      <div className="controls" aria-label="Related design materials">
        <a className="btn" href="https://github.com/abasetozephyr/system-design-azure/blob/main/notification-system/system-design.md" target="_blank" rel="noreferrer">System design</a>
        <a className="btn" href="https://github.com/abasetozephyr/system-design-azure/blob/main/notification-system/internals.md" target="_blank" rel="noreferrer">Java internals</a>
        <a className="btn" href="https://github.com/abasetozephyr/system-design-azure/blob/main/notification-system/NotificationEngine.java" target="_blank" rel="noreferrer">Java source</a>
        <a className="btn" href="https://github.com/abasetozephyr/system-design-azure/blob/main/notification-system/azure-deployment-design.md" target="_blank" rel="noreferrer">Azure design</a>
        <a className="btn" href="./azure-notification-flow.html">Interactive flow</a>
      </div>
      <p className="note">
        Latency and rates in the lab are simulated on a seeded fake clock and labelled as such.
        The design's budgets in <code>system-design.md</code> §2.2 are the production targets; the
        lab does not claim to be a benchmark of them.
      </p>
    </div>
  );
}
