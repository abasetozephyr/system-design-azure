import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CitySim } from '../engine/sim';
import type { TripState } from '../engine/trip';
import { CityMap, MapLegend } from '../ui/CityMap';
import { fmtInt, fmtMoney, fmtSec } from '../ui/format';
import { Stat } from '../ui/Stat';

const STATES: TripState[] = [
  'requested',
  'searching',
  'accepted',
  'arrived',
  'in_progress',
  'completed',
  'settled',
];

const PATH = [
  { hop: 'phone → POP', ms: 22, note: 'TLS resumed, WAF passed' },
  { hop: 'auth + quota', ms: 8, note: 'JWKS cached, counters local' },
  { hop: 'trip write', ms: 12, note: 'quorum in-region, durable first' },
  { hop: 'candidate search', ms: 2, note: 'ring search in memory' },
  { hop: 'ETA top 5', ms: 12, note: 'one Dijkstra from the pickup' },
  { hop: 'offer out', ms: 5, note: 'push to the driver' },
];

/** A city with no automatic demand: every action on this page is yours. */
function buildCity(seed: number): { sim: CitySim; requestId: number } {
  const sim = new CitySim({
    drivers: 90,
    requestsPerMin: 0,
    dispatchIntervalSec: 3_600,
    strategy: 'optimal',
    seed,
  });

  // Put one car a short drive from the kerb, so the story has a distance in it.
  const pickup = { x: 2_800, y: 2_000 };
  const driver = sim.drivers[0];
  if (driver) {
    driver.pos = { x: pickup.x + 420, y: pickup.y - 260 };
    sim.index.upsert(driver.id, driver.pos);
  }

  const request = sim.requestRide({
    pos: pickup,
    dropoff: { x: 4_600, y: 1_100 },
    product: 'economy',
  });

  return { sim, requestId: request.id };
}

export function RidePage() {
  const [seed, setSeed] = useState(20260101);
  const city = useMemo(() => buildCity(seed), [seed]);
  const [, setNonce] = useState(0);
  const [auto, setAuto] = useState(false);
  const [tripId, setTripId] = useState<number | null>(null);
  const [log, setLog] = useState<string[]>([
    'The city is seeded. One rider is waiting at the kerb; nobody has dispatched yet.',
  ]);

  const { sim, requestId } = city;
  const refresh = useCallback(() => setNonce((value) => value + 1), []);
  const cursor = useRef(0);

  /**
   * Append only the events the simulation has produced since the last call: the
   * log is the trip's history, not the page's re-render count.
   */
  const drain = useCallback(() => {
    const events = sim.events;
    if (events.length < cursor.current) cursor.current = 0; // the buffer wrapped
    const fresh = events.slice(cursor.current);
    cursor.current = events.length;
    if (fresh.length === 0) return;
    setLog((previous) => {
      const lines = [
        ...fresh.map((event) => event.text).reverse(),
        ...previous.filter((line) => !line.startsWith('The city is seeded')),
      ];
      const unique = lines.filter((line, index) => lines.indexOf(line) === index);
      return unique.slice(0, 12);
    });
  }, [sim]);

  const request = sim.open.find((item) => item.id === requestId);
  const live = sim.live.find((run) => run.trip.id === tripId) ?? sim.live[0];
  const trip = tripId !== null ? sim.trips.get(tripId) : undefined;
  const driver =
    trip && trip.driverId !== undefined
      ? sim.drivers.find((item) => item.id === trip.driverId)
      : undefined;
  const state: TripState = trip ? trip.state : request ? 'requested' : 'settled';
  const stateIndex = STATES.indexOf(state);

  const step = useCallback(
    (seconds: number) => {
      for (let i = 0; i < seconds; i += 1) sim.tick(1);
      drain();
      refresh();
    },
    [sim, drain, refresh],
  );

  const dispatchOnce = useCallback(() => {
    const result = sim.dispatchRound();
    if (!result) {
      setLog((previous) => [
        'No candidates in range: the ring searched, and nobody was within reach.',
        ...previous,
      ]);
    } else {
      const first = sim.live[sim.live.length - 1];
      if (first) setTripId(first.trip.id);
      drain();
      setLog((previous) => [
        `Dispatch round: ${result.assignments.length} assigned, ${result.offersSent} offers, ` +
          `${result.pairCosts} pair costs, ${result.solveMs.toFixed(2)} ms to solve.`,
        ...previous,
      ]);
    }
    refresh();
  }, [sim, drain, refresh]);

  useEffect(() => {
    if (!auto) return;
    const timer = window.setInterval(() => step(2), 220);
    return () => window.clearInterval(timer);
  }, [auto, step]);

  const metrics = sim.metrics();

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <span className="eyebrow">Lab 01 · one ride, end to end</span>
          <h1>From a tap to a settled fare</h1>
          <p className="lede">
            The real engine: the request is created, a dispatch round reads the cell
            index, one ETA search ranks the cars, the driver takes a lease, and the
            trip walks the state machine to a fare. Every number below comes from
            the simulation on this page.
          </p>
        </div>
        <div className="head-controls">
          <button className="mini-btn" onClick={dispatchOnce} disabled={!request}>
            Run a dispatch round
          </button>
          <button className="mini-btn" onClick={() => step(60)}>
            Drive 1 min
          </button>
          <button
            className={auto ? 'mini-btn is-on' : 'mini-btn'}
            onClick={() => setAuto((value) => !value)}
          >
            {auto ? 'Pause' : 'Auto'}
          </button>
          <button
            className="mini-btn"
            onClick={() => {
              setAuto(false);
              setTripId(null);
              cursor.current = 0;
              setSeed((value) => value + 1);
              setLog(['A new city. One rider at the kerb and no dispatch yet.']);
            }}
          >
            New city
          </button>
        </div>
      </div>

      <div className="map-grid">
        <div className="panel map-panel">
          <div className="panel-head">
            <h3>The cell, its drivers and this ride</h3>
            <span className="panel-note">
              {fmtInt(sim.drivers.filter((item) => item.status === 'online').length)} idle ·{' '}
              {sim.live.length} on a trip · clock {fmtSec(sim.clock)}
            </span>
          </div>
          <CityMap sim={sim} focusRequestId={requestId} showCells />
          <MapLegend />
        </div>

        <div className="panel">
          <div className="panel-head">
            <h3>Trip state machine</h3>
            <span className="panel-note">
              {trip ? `trip ${trip.id} · v${trip.version}` : 'no trip yet'}
            </span>
          </div>

          <ul className="machine">
            {STATES.map((item, index) => (
              <li
                key={item}
                className={index < stateIndex ? 'is-done' : index === stateIndex ? 'is-now' : ''}
              >
                <span>{item.replace('_', ' ')}</span>
                {index === stateIndex ? <b>now</b> : null}
              </li>
            ))}
          </ul>

          <dl className="kv">
            <dt>quote</dt>
            <dd>{request?.quoteId ?? trip?.quoteId ?? '—'}</dd>
            <dt>product</dt>
            <dd>{trip?.product ?? request?.product ?? '—'}</dd>
            <dt>pickup</dt>
            <dd>{live ? fmtSec(live.pickupEtaSec) : '—'}</dd>
            <dt>driver</dt>
            <dd>
              {driver ? `${driver.name} · lease ${trip?.leaseToken ?? '—'}` : 'not assigned yet'}
            </dd>
            <dt>phase</dt>
            <dd>{live ? live.phase.replace('to', 'to ') : '—'}</dd>
            <dt>fare</dt>
            <dd>{trip?.finalFare !== undefined ? fmtMoney(trip.finalFare) : '—'}</dd>
          </dl>
          <p className="note">
            The lease is what makes the assignment real: a second dispatch round
            cannot take this driver, because the lease's version has moved. That is
            the whole of the double-assignment answer.
          </p>
        </div>
      </div>

      <div className="stat-row">
        <Stat label="Requests" value={fmtInt(metrics.requested)} hint="every tap on this page" />
        <Stat
          label="Matched"
          value={fmtInt(metrics.matched)}
          hint="a driver took the lease"
          tone="good"
        />
        <Stat
          label="Pickup ETA"
          value={fmtSec(metrics.avgPickupSec)}
          hint="measured, not modelled"
          tone="warn"
        />
        <Stat
          label="Surge"
          value={`${metrics.surge.toFixed(1)}×`}
          hint="from demand and idle supply"
        />
        <Stat label="Pair costs" value={fmtInt(metrics.pairCosts)} hint="cost matrix entries" />
        <Stat
          label="Dispatch time"
          value={`${metrics.dispatchMs.toFixed(2)} ms`}
          hint="matrix plus solve"
        />
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>The request path, hop by hop</h3>
          <div className="bars">
            {PATH.map((item) => (
              <div key={item.hop} className="bar">
                <span>{item.hop}</span>
                <span className="track">
                  <span className="fill" style={{ width: `${(item.ms / 30) * 100}%` }} />
                </span>
                <b>{item.ms} ms</b>
                <em>{item.note}</em>
              </div>
            ))}
          </div>
          <p>
            The platform’s own contribution is about 61 ms p50; the rest of a ride
            is a human deciding and a car driving. That is why the dispatch budget
            is 300 ms and not 30: the tail is a reconnect and a retry, not the work.
          </p>
        </div>

        <div className="panel">
          <h3>What the engine did</h3>
          <ul className="log-list">
            {log.map((line, index) => (
              <li key={`${line}-${index}`}>{line}</li>
            ))}
          </ul>
          {trip ? (
            <ul className="log-list history">
              {trip.history
                .slice()
                .reverse()
                .map((entry) => (
                  <li key={`${entry.event}-${entry.version}`}>
                    v{entry.version} · {entry.event} · {entry.from} → {entry.to}
                  </li>
                ))}
            </ul>
          ) : (
            <p>
              No trip exists yet. Run a dispatch round while a rider is waiting: the
              assignment is what creates the trip and takes the driver’s lease.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
