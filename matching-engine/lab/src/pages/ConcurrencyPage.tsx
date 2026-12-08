import { useEffect, useRef, useState } from 'react';
import type { NodeStats, StageNs } from '../engine/sequencer';
import { BASELINE_PIPELINE, PipelineSim, type TickReport } from '../sim/pipeline';
import { fmtCompact, fmtInt, fmtNs } from '../ui/format';
import { Stat } from '../ui/Stat';

const STAGES: { key: keyof StageNs; label: string; note: string }[] = [
  { key: 'gateway', label: 'Gateway', note: 'session, entitlement, throttle' },
  { key: 'risk', label: 'Pre-trade risk', note: 'size, notional, price band' },
  { key: 'sequence', label: 'Sequencer', note: 'one order for everyone' },
  { key: 'journal', label: 'Journal', note: 'append, group commit' },
  { key: 'engine', label: 'Matching', note: 'the single writer' },
  { key: 'publish', label: 'Publish', note: 'market data delta' },
];

export function ConcurrencyPage() {
  const [arrivals, setArrivals] = useState(BASELINE_PIPELINE.arrivalsPerSecond);
  const [capacity, setCapacity] = useState(BASELINE_PIPELINE.enginePerSecond);
  const [running, setRunning] = useState(true);
  const simRef = useRef<PipelineSim | null>(null);
  if (simRef.current === null) simRef.current = new PipelineSim();
  const sim = simRef.current;

  const [report, setReport] = useState<TickReport>(() => sim.latest());
  const [stats, setStats] = useState<NodeStats>(() => ({ ...sim.node.stats }));
  const [stage, setStage] = useState<StageNs>(() => sim.node.latestStage());
  const [history, setHistory] = useState<number[]>([]);
  const [note, setNote] = useState(
    'Every command on this page goes through the same sequencer, ring and two replicas the design uses. Only the clock is compressed.'
  );

  const totals = useRef({ offered: 0, admitted: 0, applied: 0, shed: 0 });

  useEffect(() => {
    sim.config.arrivalsPerSecond = arrivals;
  }, [sim, arrivals]);

  useEffect(() => {
    sim.config.enginePerSecond = capacity;
  }, [sim, capacity]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      const tick = sim.tick(150);
      totals.current.offered += tick.arrivals;
      totals.current.admitted += tick.admitted;
      totals.current.applied += tick.applied;
      totals.current.shed += tick.shedAtGateway;
      setReport(tick);
      setStats({ ...sim.node.stats });
      setStage(sim.node.latestStage());
      setHistory((previous) => [...previous.slice(-47), tick.pending]);
    }, 150);
    return () => window.clearInterval(timer);
  }, [sim, running]);

  const oversubscribed = arrivals > capacity;

  const gap = () => {
    sim.node.injectGap();
    setNote(
      'One command is dropped on the way to the standby. The primary keeps trading; the standby now has a hole in its sequence. This is the failure a digest comparison finds before a customer does.'
    );
  };

  const repair = () => {
    const repaired = sim.node.repair();
    setStats({ ...sim.node.stats });
    setNote(
      repaired === 0
        ? 'Nothing to repair: the standby is already at the primary sequence.'
        : `Replayed ${repaired} missing command${repaired === 1 ? '' : 's'} from the journal. Both digests match again, and no order was lost because the journal had it.`
    );
  };

  const failover = () => {
    const result = sim.node.failover();
    setStats({ ...sim.node.stats });
    setReport(sim.latest());
    setNote(
      result.lost === 0
        ? 'Primary killed. The standby is promoted with the same state and the same sequence: the outage is a flag swap, and the ring buffer was never on disk.'
        : `Primary killed with a lagging standby: ${result.lost} command${result.lost === 1 ? '' : 's'} of RPO. The journal still has them, so the runbook is replay, then accept orders.`
    );
  };

  const resync = () => {
    const result = sim.node.resync();
    setStats({ ...sim.node.stats });
    setNote(
      `Replayed the journal into both engines (${fmtInt(result.commands)} commands). Digest ${result.digest}: the state is a pure function of the command stream.`
    );
  };

  const replay = () => {
    const result = sim.node.replay();
    setNote(
      result.ok
        ? `Replay of ${fmtInt(result.commands)} journaled commands reproduces digest ${result.digest}. That is the whole correctness argument for a stateful engine.`
        : `Replay mismatch: journal ${result.digest}, live ${result.primary}. In production this stops the release and the incident starts with the journal, not the code.`
    );
  };

  const killSwitch = () => {
    const next = !sim.node.limits.killSwitch;
    sim.node.limits.killSwitch = next;
    setStats({ ...sim.node.stats });
    setNote(
      next
        ? 'Kill switch on: every new order is rejected at the risk tier, and the book is left exactly as it was. Cancels are still accepted — a client must always be able to get out.'
        : 'Kill switch off: new orders are admitted again and the sequence continues without a gap.'
    );
  };

  const restart = () => {
    sim.reset({ ...sim.config });
    totals.current = { offered: 0, admitted: 0, applied: 0, shed: 0 };
    setReport(sim.latest());
    setStats({ ...sim.node.stats });
    setStage(sim.node.latestStage());
    setHistory([]);
    setNote('A fresh engine and a fresh journal. The sequence starts at zero again.');
  };

  const maxHistory = Math.max(1, ...history);
  const digestsMatch = report.primaryDigest === report.secondaryDigest;

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <div className="eyebrow">Interactive · the sequencer, the ring and two replicas</div>
          <h1>Concurrency &amp; correctness</h1>
          <p className="lede">
            A matching engine is not a database with a lock: it is one thread and an
            ordered command stream. Push the offered rate above what the thread can
            match and watch which of the three honest answers — shed, throttle or
            queue — the design chooses. Then break replication and heal it.
          </p>
        </div>
        <div className="head-controls">
          <button type="button" className="mini-btn" onClick={() => setRunning(!running)}>
            {running ? 'Pause flow' : 'Resume flow'}
          </button>
          <button type="button" className="mini-btn" onClick={restart}>
            Fresh engine
          </button>
        </div>
      </div>

      <div className="panel">
        <div className="control-grid">
          <label className="range">
            <span>
              Offered <strong>{fmtInt(arrivals)} orders/s</strong>
            </span>
            <input
              type="range"
              min={0}
              max={400_000}
              step={10_000}
              value={arrivals}
              onChange={(event) => setArrivals(Number(event.target.value))}
            />
          </label>
          <label className="range">
            <span>
              Engine capacity <strong>{fmtInt(capacity)} commands/s</strong>
            </span>
            <input
              type="range"
              min={20_000}
              max={300_000}
              step={10_000}
              value={capacity}
              onChange={(event) => setCapacity(Number(event.target.value))}
            />
          </label>
          <div className="verdict" data-status={oversubscribed ? 'over' : 'ok'}>
            <strong>{oversubscribed ? 'Over capacity' : 'Inside capacity'}</strong>
            <span>
              {oversubscribed
                ? `The gateway shelves what the engine cannot take: ${fmtCompact(totals.current.shed)} shed so far.`
                : `Headroom ${fmtInt(capacity - arrivals)} commands/s before the ring starts to fill.`}
            </span>
          </div>
        </div>
      </div>

      <div className="stat-row">
        <Stat
          label="Admitted"
          value={`${fmtCompact(report.admitted)}/tick`}
          hint={`${fmtCompact(totals.current.admitted)} total · ${fmtCompact(stats.rejected)} rejected by risk`}
        />
        <Stat
          label="Applied"
          value={`${fmtCompact(report.applied)}/tick`}
          hint={`${fmtCompact(totals.current.applied)} commands matched`}
        />
        <Stat
          label="Gateway queue"
          value={fmtInt(report.pending)}
          hint={`shed at cap: ${fmtCompact(totals.current.shed)}`}
          tone={report.pending > 5_000 ? 'warn' : 'muted'}
        />
        <Stat
          label="Ring depth"
          value={fmtInt(report.ring)}
          hint={`high water ${fmtInt(stats.ringHighWater)} of 8,192`}
          tone={report.ring > 5_000 ? 'bad' : report.ring > 1_000 ? 'warn' : 'good'}
        />
        <Stat
          label="Command latency"
          value={fmtNs(stage.total)}
          hint="modelled: gateway to publish"
        />
        <Stat
          label="Replicas"
          value={digestsMatch ? 'identical' : 'diverged'}
          hint={`${report.primaryDigest} / ${report.secondaryDigest}`}
          tone={digestsMatch ? 'good' : 'bad'}
        />
      </div>

      <div className="pipeline-panel panel">
        <div className="panel-head">
          <span className="eyebrow">One ordered stream</span>
          <span className="panel-note">
            ring {fmtInt(report.ring)} in flight · sequence {fmtInt(stats.commands)}
          </span>
        </div>
        <div className="pipeline">
          {STAGES.map((item, index) => (
            <div key={item.key} className="pipeline-stage">
              <div className="stage-top">
                <span className="stage-index">0{index + 1}</span>
                <span className="stage-name">{item.label}</span>
              </div>
              <span className="stage-time">{fmtNs(stage[item.key])}</span>
              <span className="stage-note">{item.note}</span>
              <span
                className="stage-bar"
                style={{ width: `${Math.max(4, Math.min(100, (stage[item.key] / stage.total) * 100))}%` }}
              />
            </div>
          ))}
        </div>

        <div className="ring-block">
          <div className="ring-head">
            <span className="eyebrow">Sequencer ring</span>
            <span className="panel-note">
              fixed slots · the gateway is shed when they are full
            </span>
          </div>
          <div className="ring">
            {Array.from({ length: 24 }).map((_, index) => {
              const seq = sim.node.ringView(24)[index];
              return (
                <span
                  key={index}
                  className={`ring-slot ${seq === undefined ? 'is-empty' : 'is-full'}`}
                  title={seq === undefined ? 'empty slot' : `sequence ${seq}`}
                >
                  {seq === undefined ? '' : seq}
                </span>
              );
            })}
          </div>
          <div className="ring-spark">
            {history.map((value, index) => (
              <span
                key={index}
                style={{ height: `${Math.max(2, (value / maxHistory) * 100)}%` }}
                title={`${value} waiting at the gateway`}
              />
            ))}
          </div>
          <p className="panel-note">
            The sparkline is the gateway queue, not the ring: a queue that grows is
            a latency problem you have chosen to hide, which is why the design sheds
            instead.
          </p>
        </div>
      </div>

      <div className="replica-grid">
        <div className="panel replica">
          <div className="panel-head">
            <span className="eyebrow">Engine A · primary</span>
            <span className="panel-note">publishes market data</span>
          </div>
          <div className="replica-digest">{report.primaryDigest}</div>
          <ul className="steps-list">
            <li>Owns the book and emits trades, acks and deltas.</li>
            <li>Appends every command to the journal before it is answered.</li>
            <li>Pinned to a core; no other process shares the socket.</li>
          </ul>
        </div>
        <div className={`panel replica ${digestsMatch ? '' : 'is-diverged'}`}>
          <div className="panel-head">
            <span className="eyebrow">Engine B · standby</span>
            <span className="panel-note">applies, publishes nothing</span>
          </div>
          <div className="replica-digest">{report.secondaryDigest}</div>
          <ul className="steps-list">
            <li>Consumes the same sequence and produces the same state.</li>
            <li>Suppresses output, so a failover swaps a flag, not a role.</li>
            <li>Checks its digest against A every few seconds: that is the alarm.</li>
          </ul>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span className="eyebrow">Break it, then heal it</span>
          <span className="panel-note">the four operations that matter</span>
        </div>
        <div className="quick-row">
          <button type="button" className="mini-btn" onClick={gap}>
            Drop one command
          </button>
          <button type="button" className="mini-btn" onClick={repair}>
            Repair from journal
          </button>
          <button type="button" className="mini-btn" onClick={failover}>
            Kill primary
          </button>
          <button type="button" className="mini-btn" onClick={resync}>
            Replay and resync
          </button>
          <button type="button" className="mini-btn" onClick={replay}>
            Verify replay
          </button>
          <button type="button" className="mini-btn" onClick={killSwitch}>
            Toggle kill switch
          </button>
        </div>
        <div className="verdict" data-status={digestsMatch ? 'ok' : 'over'}>
          <strong>{digestsMatch ? 'Both replicas agree' : 'Replicas diverged'}</strong>
          <span>{note}</span>
        </div>
        <div className="formula-grid">
          <div>
            <span>Gaps detected</span>
            <code>{fmtInt(stats.gaps)}</code>
          </div>
          <div>
            <span>Journal</span>
            <code>{fmtCompact(stats.journalBytes)} B · {fmtInt(stats.commands)} commands</code>
          </div>
          <div>
            <span>Failovers</span>
            <code>{fmtInt(stats.failovers)}</code>
          </div>
          <div>
            <span>Shed at gateway</span>
            <code>{fmtCompact(totals.current.shed)}</code>
          </div>
        </div>
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>Why one thread, when the load is enormous</h3>
          <p>
            Two threads that both mutate one book need locks, and a lock is a queue
            with a scheduler in front of it. One thread per symbol removes the lock,
            removes the cache-line ping-pong and makes the order of commands the only
            thing that matters. The price is that a symbol cannot exceed one core, so
            capacity is bought by sharding symbols, not by adding threads.
          </p>
          <p>
            Everything before the engine is stateless and scales out: gateways,
            risk checks, market data distributors. Everything after it is a log:
            journal, trade capture, clearing. The engine is the smallest part and the
            only part that is hard.
          </p>
        </div>
        <div className="panel">
          <h3>Why the digest is the correctness test</h3>
          <p>
            The state is a pure function of the command stream, so a state hash is a
            complete check: same inputs, same digest, or a bug. This is stronger and
            far cheaper than comparing a book row by row, and it is what tells you a
            release changed behaviour before the market opens.
          </p>
          <p>
            It is also the failover test. A standby that applies the same sequence
            and reports the same digest is a standby that can be promoted; one that
            does not is a standby that would have become a second, different market.
          </p>
        </div>
        <div className="panel">
          <h3>What queues and what refuses</h3>
          <p>
            The journal is the only thing allowed to queue, because it is a
            sequential write with a group commit and its depth is measured in
            microseconds. The gateway queue and the engine ring are fixed and short:
            when they are full the client is told to retry. Growing them moves the
            failure from "rejected" to "filled late", and a late fill in a market is
            worse than a rejection.
          </p>
          <p>
            After a failover the sequence continues from the journal, never from zero.
            A client with a session sequence must be able to ask "what did I miss",
            and the answer is a gap fill from the same log.
          </p>
        </div>
        <div className="panel">
          <h3>The tail is the whole design</h3>
          <p>
            Every hop here has a fixed cost and a tail: a page fault, a group commit
            that waits for one more record, a NIC that coalesces interrupts, a
            scheduler that preempts at the wrong moment. The design removes the
            avoidable ones (no GC, no allocation on the hot path, no syscall per
            message, no lock) and measures the rest, because a mean of 8 µs with a
            p99 of 4 ms is a system that loses money once a second.
          </p>
        </div>
      </div>
    </section>
  );
}
