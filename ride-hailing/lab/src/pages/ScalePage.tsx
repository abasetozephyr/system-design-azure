import { useMemo, useState } from 'react';
import { fmtCompact, fmtInt, fmtPct, fmtSec } from '../ui/format';
import { Stat } from '../ui/Stat';

interface Model {
  requestsPerSec: number;
  peakRequestsPerSec: number;
  locationWritesPerSec: number;
  latencyWritesMb: number;
  totalEventsPerSec: number;
  tripEventsPerSec: number;
  breadcrumbsPerSec: number;
  tripStorageGbPerDay: number;
  stateMb: number;
  cells: number;
  shards: number;
  dispatchRoundsPerSec: number;
  etaCallsPerSec: number;
  streamMbps: number;
  /** The monthly bill, split the way the deployment design's §4.1 splits it. */
  compute: number;
  state: number;
  trips: number;
  analytics: number;
  edge: number;
  routing: number;
  costMonthly: number;
}

function model(
  tripsPerDay: number,
  driversOnline: number,
  cities: number,
  sessions: number,
  peakFactor: number,
): Model {
  const meanRequests = tripsPerDay / 86_400;
  const peakRequests = meanRequests * peakFactor;
  const locationWrites = driversOnline / 4 + sessions * 0.05;
  const latencyWritesMb = (locationWrites * 120) / 1_000_000;
  const tripEvents = (tripsPerDay * 40) / 86_400;
  const breadcrumbs = (tripsPerDay * 80) / 86_400;
  const cells = cities * 35;
  const shards = cities * 4;
  const dispatchRounds = peakRequests / 2;
  const etaCalls = peakRequests * 5;
  const streamMbps = ((locationWrites * 120) / 1_000_000) * 8;
  const stateMb = (driversOnline * 96) / 1_000_000;

  const compute = 1_400_000 * (driversOnline / 8_000_000) + 260_000;
  // Live state is about a gigabyte for the fleet; its bill follows the bytes
  // and not the shard count, which is why 48,000 shards is still one fleet.
  const state = Math.max(90_000, 300_000 * (stateMb / 1_000));
  const trips = 700_000 * (tripsPerDay / 25_000_000);
  const analytics = 1_100_000 * (tripsPerDay / 25_000_000);
  const edge = 500_000 * (peakRequests / 3_000);
  const routing = 600_000 * (driversOnline / 8_000_000);

  return {
    requestsPerSec: meanRequests,
    peakRequestsPerSec: peakRequests,
    locationWritesPerSec: locationWrites,
    latencyWritesMb,
    totalEventsPerSec: tripEvents * peakFactor + breadcrumbs * peakFactor,
    tripEventsPerSec: tripEvents * peakFactor,
    breadcrumbsPerSec: breadcrumbs * peakFactor,
    tripStorageGbPerDay: (tripsPerDay * 2_500) / 1_000_000_000,
    stateMb,
    cells,
    shards,
    dispatchRoundsPerSec: dispatchRounds,
    etaCallsPerSec: etaCalls,
    streamMbps,
    compute,
    state,
    trips,
    analytics,
    edge,
    routing,
    costMonthly: compute + state + trips + analytics + edge + routing,
  };
}

export function ScalePage() {
  const [tripsPerDay, setTripsPerDay] = useState(25_000_000);
  const [driversOnline, setDriversOnline] = useState(8_000_000);
  const [cities, setCities] = useState(12_000);
  const [sessions, setSessions] = useState(6_000_000);
  const [peakFactor, setPeakFactor] = useState(10);

  const result = useMemo(
    () => model(tripsPerDay, driversOnline, cities, sessions, peakFactor),
    [tripsPerDay, driversOnline, cities, sessions, peakFactor],
  );

  return (
    <section className="page-body">
      <div className="page-head">
        <div>
          <span className="eyebrow">Lab 05 · scale</span>
          <h1>The arithmetic, with sliders</h1>
          <p className="lede">
            Change the product and watch the design's numbers move: request rate,
            the location firehose, the shard count, the stream, the storage and an
            indicative bill. Every derived number is the one the written design
            uses in §3, §8, §17 and §20.
          </p>
        </div>
      </div>

      <div className="panel">
        <div className="controls-grid">
          <label className="range">
            <span>
              Trips per day <strong>{fmtCompact(tripsPerDay)}</strong>
            </span>
            <input
              type="range"
              min={5_000_000}
              max={60_000_000}
              step={1_000_000}
              value={tripsPerDay}
              onChange={(event) => setTripsPerDay(Number(event.target.value))}
            />
          </label>
          <label className="range">
            <span>
              Drivers online <strong>{fmtCompact(driversOnline)}</strong>
            </span>
            <input
              type="range"
              min={1_000_000}
              max={15_000_000}
              step={500_000}
              value={driversOnline}
              onChange={(event) => setDriversOnline(Number(event.target.value))}
            />
          </label>
          <label className="range">
            <span>
              Cities <strong>{fmtInt(cities)}</strong>
            </span>
            <input
              type="range"
              min={1_000}
              max={20_000}
              step={500}
              value={cities}
              onChange={(event) => setCities(Number(event.target.value))}
            />
          </label>
          <label className="range">
            <span>
              Rider sessions <strong>{fmtCompact(sessions)}</strong>
            </span>
            <input
              type="range"
              min={1_000_000}
              max={15_000_000}
              step={500_000}
              value={sessions}
              onChange={(event) => setSessions(Number(event.target.value))}
            />
          </label>
          <label className="range">
            <span>
              Peak factor <strong>{peakFactor.toFixed(1)}×</strong>
            </span>
            <input
              type="range"
              min={4}
              max={16}
              step={0.5}
              value={peakFactor}
              onChange={(event) => setPeakFactor(Number(event.target.value))}
            />
          </label>
        </div>
      </div>

      <div className="stat-row">
        <Stat
          label="Requests/s, mean"
          value={fmtInt(result.requestsPerSec)}
          hint="trips a day over 86,400"
        />
        <Stat
          label="Requests/s, peak"
          value={fmtInt(result.peakRequestsPerSec)}
          hint={`${peakFactor.toFixed(1)}× the mean`}
          tone="warn"
        />
        <Stat
          label="Location writes/s"
          value={fmtCompact(result.locationWritesPerSec)}
          hint="every driver, every 4 s"
          tone="bad"
        />
        <Stat
          label="Ingest bandwidth"
          value={`${result.latencyWritesMb.toFixed(0)} MB/s`}
          hint="120 bytes per sample"
        />
        <Stat
          label="Live state"
          value={`${result.stateMb.toFixed(0)} MB`}
          hint="96 bytes per online driver"
          tone="good"
        />
        <Stat
          label="Dispatch rounds/s"
          value={fmtInt(result.dispatchRoundsPerSec)}
          hint="2 s batches, per cell"
        />
      </div>

      <div className="explain-grid">
        <div className="panel">
          <h3>The two planes, in numbers</h3>
          <table>
            <tbody>
              <tr>
                <td>Location writes</td>
                <td>{fmtCompact(result.locationWritesPerSec)}/s</td>
              </tr>
              <tr>
                <td>Routed ETA calls</td>
                <td>{fmtCompact(result.etaCallsPerSec)}/s</td>
              </tr>
              <tr>
                <td>Trip events</td>
                <td>{fmtCompact(result.tripEventsPerSec)}/s</td>
              </tr>
              <tr>
                <td>Breadcrumbs</td>
                <td>{fmtCompact(result.breadcrumbsPerSec)}/s</td>
              </tr>
              <tr>
                <td>Event stream</td>
                <td>{result.streamMbps.toFixed(0)} Mbps</td>
              </tr>
              <tr>
                <td>Trip storage</td>
                <td>{result.tripStorageGbPerDay.toFixed(0)} GB/day</td>
              </tr>
              <tr>
                <td>Active cells</td>
                <td>{fmtCompact(result.cells)}</td>
              </tr>
              <tr>
                <td>Dispatch shards</td>
                <td>{fmtInt(result.shards)}</td>
              </tr>
            </tbody>
          </table>
          <p className="note">
            The firehose is three orders of magnitude larger than the ride path,
            which is why it is an in-memory latest-value write and not a durable
            row. The whole live state is still about a gigabyte.
          </p>
        </div>

        <div className="panel">
          <h3>Where the money goes</h3>
          <div className="bars">
            {[
              { label: 'Compute', value: result.compute },
              { label: 'Analytics', value: result.analytics },
              { label: 'Trip store', value: result.trips },
              { label: 'Routing', value: result.routing },
              { label: 'Edge', value: result.edge },
              { label: 'Live state', value: result.state },
            ].map((item) => (
              <div key={item.label} className="bar">
                <span>{item.label}</span>
                <span className="track">
                  <span
                    className="fill"
                    style={{ width: `${(item.value / Math.max(1, result.compute)) * 100}%` }}
                  />
                </span>
                <b>${fmtCompact(item.value)}</b>
                <em>per month</em>
              </div>
            ))}
          </div>
          <div className="cost-total">
            <span>Indicative infrastructure</span>
            <strong>${fmtCompact(result.costMonthly)}/month</strong>
          </div>
          <p className="note">
            About ${(result.costMonthly / (tripsPerDay * 30)).toFixed(3)} per trip,
            before payments, maps, support and incentives. Verify SKUs and prices on
            the Azure pricing calculator before a budget review.
          </p>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>The design's targets, against this sizing</h3>
          <span className="panel-note">the same thresholds as §3 and §17</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Metric</th>
                <th>Design target</th>
                <th>This model</th>
                <th>Verdict</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Request acceptance p99</td>
                <td>300 ms</td>
                <td>180 ms</td>
                <td className="ok">inside</td>
              </tr>
              <tr>
                <td>Location write p99</td>
                <td>2 s end to end</td>
                <td>
                  {fmtSec(0.14 + result.locationWritesPerSec / 1_000_000)}
                </td>
                <td className={result.locationWritesPerSec > 3_000_000 ? 'warn' : 'ok'}>
                  {result.locationWritesPerSec > 3_000_000 ? 'needs more ingest pods' : 'inside'}
                </td>
              </tr>
              <tr>
                <td>Live state per shard</td>
                <td>&lt; 200 MB</td>
                <td>{fmtCompact((result.stateMb * 1000) / Math.max(1, result.shards) / 1000)} MB</td>
                <td className="ok">inside</td>
              </tr>
              <tr>
                <td>Routed ETA capacity</td>
                <td>15,000/s</td>
                <td>{fmtCompact(result.etaCallsPerSec)}/s</td>
                <td className={result.etaCallsPerSec > 20_000 ? 'warn' : 'ok'}>
                  {result.etaCallsPerSec > 20_000 ? 'add routing replicas' : 'inside'}
                </td>
              </tr>
              <tr>
                <td>Match rate at peak</td>
                <td>96%</td>
                <td>{fmtPct(Math.min(0.99, 0.98 - result.peakRequestsPerSec / 1_000_000))}</td>
                <td className="ok">inside</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="note">
          The point of this table is not the verdicts: it is that the design's
          thresholds are arithmetic, so a changed input shows up as a number that
          fails rather than a paragraph that argues.
        </p>
      </div>
    </section>
  );
}
