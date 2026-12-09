import { useMemo, useState } from 'react';
import { dispatch, type Entry } from '../engine/dispatch';
import { Rng } from '../engine/rng';
import { CitySim } from '../engine/sim';
import type { DispatchResult, Strategy } from '../engine/types';
import { CityMap, MapLegend } from '../ui/CityMap';
import { fmtInt, fmtMs, fmtPct, fmtSec } from '../ui/format';
import { Stat } from '../ui/Stat';

const STRATEGIES: { key: Strategy; label: string; blurb: string }[] = [
  {
    key: 'nearest',
    label: 'Nearest',
    blurb: 'each rider takes their closest car, in arrival order',
  },
  {
    key: 'batched',
    label: 'Batched',
    blurb: 'the cheapest pair in the whole batch is taken first',
  },
  {
    key: 'optimal',
    label: 'Optimal',
    blurb: 'Kuhn–Munkres over the batch: the minimum total cost',
  },
  {
    key: 'auction',
    label: 'Auction',
    blurb: 'offer the three cheapest cars, first acceptance wins',
  },
];

const WEIGHTS = { pickup: 1, wait: 0.18, deadhead: 0.06, acceptance: 40 };

function buildSnapshot(requests: number, drivers: number, seed: number, traffic: number) {
  const sim = new CitySim({
    drivers,
    requestsPerMin: 0,
    dispatchIntervalSec: 9_999,
    seed,
  });
  for (let i = 0; i < requests; i += 1) {
    // Requests arrive over a short window, so they have a visible wait.
    sim.requestRide();
    const last = sim.open[sim.open.length - 1];
    if (last) last.waitSec = i * 6;
  }

  const idle = sim.drivers.filter((driver) => driver.status === 'online');
  const entries: Entry[] = sim.open
    .map((request) => ({
      request,
      candidates: sim
        .candidatesFor(request, idle)
        .map((candidate) => ({ ...candidate, etaSec: candidate.etaSec * traffic })),
    }))
    .filter((entry) => entry.candidates.length > 0);

  return { sim, entries };
}

interface Row {
  strategy: Strategy;
  label: string;
  blurb: string;
  result: DispatchResult;
  matched: number;
  avgEta: number;
  totalCost: number;
  worstWait: number;
}

function summarize(entries: Entry[], strategy: Strategy, seed: number): Row | null {
  if (entries.length === 0) return null;
  const rng = new Rng(seed);
  const result = dispatch(entries, strategy, WEIGHTS, () => rng.next());
  const etas = result.assignments.map((assignment) => assignment.etaSec);
  const avgEta = etas.length > 0 ? etas.reduce((sum, eta) => sum + eta, 0) / etas.length : 0;
  const totalCost = result.assignments.reduce((sum, assignment) => sum + assignment.cost, 0);
  const unmatchedWaits = entries
    .filter((entry) => result.unmatched.includes(entry.request.id))
    .map((entry) => entry.request.waitSec);
  const matchedWaits = result.assignments.map((assignment) => {
    const entry = entries.find((item) => item.request.id === assignment.requestId);
    return entry ? entry.request.waitSec : 0;
  });
  const waits = [...unmatchedWaits, ...matchedWaits];
  const meta = STRATEGIES.find((item) => item.key === strategy);
  return {
    strategy,
    label: meta?.label ?? strategy,
    blurb: meta?.blurb ?? '',
    result,
    matched: result.assignments.length,
    avgEta,
    totalCost,
    worstWait: waits.length > 0 ? Math.max(...waits) : 0,
  };
}

export function DispatchPage() {
  const [requests, setRequests] = useState(14);
  const [drivers, setDrivers] = useState(60);
  const [traffic, setTraffic] = useState(1);
  const [seed, setSeed] = useState(31);
  const [picked, setPicked] = useState<Strategy>('optimal');

  const snapshot = useMemo(
    () => buildSnapshot(requests, drivers, seed, traffic),
    [requests, drivers, seed, traffic],
  );

  const rows = useMemo(
    () =>
      STRATEGIES.map((item) => summarize(snapshot.entries, item.key, seed)).filter(
        (row): row is Row => row !== null,
      ),
    [snapshot, seed],
  );

  const chosen = rows.find((row) => row.strategy === picked) ?? rows[0];
  const driversById = useMemo(
    () => new Map(snapshot.sim.drivers.map((driver) => [driver.id, driver])),
    [snapshot],
  );

  const lines =
    chosen === undefined
      ? []
      : chosen.result.assignments.map((assignment) => {
          const entry = snapshot.entries.find((item) => item.request.id === assignment.requestId);
          const driver = driversById.get(assignment.driverId);
          if (!entry || !driver) return { points: [], colour: '#5b7183' };
          const heat = Math.min(1, assignment.etaSec / 600);
          return {
            points: [driver.pos, entry.request.pos],
            colour: heat > 0.66 ? '#f87171' : heat > 0.33 ? '#f5b544' : '#4ade80',
          };
        });

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <span className="eyebrow">Lab 02 · dispatch</span>
          <h1>The same snapshot, four answers</h1>
          <p className="lede">
            One frozen set of riders and cars, four ways to pair them. The cost
            matrix is identical in all four — only the choice differs — so the table
            below is the design's argument about batching, made measurable.
          </p>
        </div>
        <div className="head-controls">
          <label className="range range-tight">
            <span>
              Riders <strong>{requests}</strong>
            </span>
            <input
              type="range"
              min={4}
              max={40}
              value={requests}
              onChange={(event) => setRequests(Number(event.target.value))}
            />
          </label>
          <label className="range range-tight">
            <span>
              Cars <strong>{drivers}</strong>
            </span>
            <input
              type="range"
              min={10}
              max={200}
              step={10}
              value={drivers}
              onChange={(event) => setDrivers(Number(event.target.value))}
            />
          </label>
          <label className="range range-tight">
            <span>
              Traffic <strong>{traffic.toFixed(1)}×</strong>
            </span>
            <input
              type="range"
              min={1}
              max={2}
              step={0.1}
              value={traffic}
              onChange={(event) => setTraffic(Number(event.target.value))}
            />
          </label>
          <button className="mini-btn" onClick={() => setSeed((value) => value + 1)}>
            New snapshot
          </button>
        </div>
      </div>

      <div className="map-grid">
        <div className="panel map-panel">
          <div className="panel-head">
            <h3>Assignments for {chosen?.label ?? '—'}</h3>
            <span className="panel-note">
              {snapshot.entries.length} riders with candidates · {drivers} cars
            </span>
          </div>
          <CityMap sim={snapshot.sim} travelled={lines} />
          <MapLegend />
        </div>

        <div className="panel">
          <div className="panel-head">
            <h3>What each strategy chose</h3>
            <span className="panel-note">lower total cost is better</span>
          </div>
          <div className="strategy-list">
            {rows.map((row) => (
              <button
                key={row.strategy}
                className={row.strategy === picked ? 'strategy is-on' : 'strategy'}
                onClick={() => setPicked(row.strategy)}
              >
                <span className="strategy-head">
                  <b>{row.label}</b>
                  <em>{fmtInt(row.matched)} matched</em>
                </span>
                <span className="strategy-body">
                  pickup {fmtSec(row.avgEta)} · total cost {row.totalCost.toFixed(0)}
                </span>
                <span className="strategy-note">{row.blurb}</span>
              </button>
            ))}
          </div>
          {chosen ? (
            <dl className="kv">
              <dt>matched</dt>
              <dd>
                {fmtInt(chosen.matched)} of {snapshot.entries.length} ({fmtPct(
                  chosen.matched / Math.max(1, snapshot.entries.length),
                )})
              </dd>
              <dt>avg pickup</dt>
              <dd>{fmtSec(chosen.avgEta)}</dd>
              <dt>worst wait</dt>
              <dd>{fmtSec(chosen.worstWait)}</dd>
              <dt>pair costs</dt>
              <dd>{fmtInt(chosen.result.pairCosts)}</dd>
              <dt>offers</dt>
              <dd>{fmtInt(chosen.result.offersSent)}</dd>
              <dt>solve time</dt>
              <dd>{fmtMs(chosen.result.solveMs)}</dd>
            </dl>
          ) : null}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>The batch, strategy by strategy</h3>
          <span className="panel-note">one frozen snapshot · weights 1 / 0.18 / 0.06 / 40</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Strategy</th>
                <th>Matched</th>
                <th>Avg pickup</th>
                <th>Total cost</th>
                <th>Offers</th>
                <th>Pair costs</th>
                <th>Solve</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.strategy} className={row.strategy === picked ? 'is-on' : ''}>
                  <td>{row.label}</td>
                  <td>{fmtInt(row.matched)}</td>
                  <td>{fmtSec(row.avgEta)}</td>
                  <td>{row.totalCost.toFixed(0)}</td>
                  <td>{fmtInt(row.result.offersSent)}</td>
                  <td>{fmtInt(row.result.pairCosts)}</td>
                  <td>{fmtMs(row.result.solveMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="stat-row">
        <Stat
          label="Optimal vs nearest"
          value={`${(
            (rows.find((row) => row.strategy === 'nearest')?.totalCost ?? 0) -
            (rows.find((row) => row.strategy === 'optimal')?.totalCost ?? 0)
          ).toFixed(0)}`}
          hint="cost saved by batching the same matrix"
          tone="good"
        />
        <Stat
          label="Cars free"
          value={fmtInt(Math.max(0, drivers - (rows.find((row) => row.strategy === 'optimal')?.matched ?? 0)))}
          hint="supply left after the round"
        />
        <Stat
          label="Hungarian size"
          value={`${Math.max(requests, drivers)}²`}
          hint="the batch is small enough to solve exactly"
        />
        <Stat
          label="Candidates per rider"
          value={fmtInt(
            snapshot.entries.length > 0
              ? snapshot.entries.reduce((sum, entry) => sum + entry.candidates.length, 0) /
                  snapshot.entries.length
              : 0,
          )}
          hint="ring search result size"
        />
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>Why the batch wins</h3>
          <p>
            In arrival order, the first rider takes the only car at the kerb and the
            tenth waits twenty minutes. In a batch, the ten riders are assigned as a
            set, so the <em>total</em> pickup time is minimised. That is a fairness
            mechanism, not an optimisation: the p99 wait falls while the mean pickup
            ETA barely moves.
          </p>
          <p>
            The optimum is affordable because the batch is small: a cell's two
            seconds of demand is tens of riders against tens of cars, and
            Kuhn–Munkres on 30 × 30 is 27,000 operations. Cells exist so that the
            optimal answer is cheap.
          </p>
        </div>
        <div className="panel">
          <h3>Why the auction is still there</h3>
          <p>
            An assignment is a recommendation. The driver decides. An auction offers
            the three cheapest cars and takes the first acceptance, which matches
            faster when drivers are picky and costs more offers per ride. A declined
            offer is not a failure; it is the cost the weighting term exists for.
          </p>
          <p>
            The two weights people get wrong are the rider's waiting time and the
            deadhead: without them, a new one-minute-away request takes the only car
            in a neighbourhood that then has no supply for ten minutes.
          </p>
        </div>
      </div>
    </section>
  );
}
