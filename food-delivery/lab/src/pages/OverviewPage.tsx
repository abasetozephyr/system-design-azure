import { computeCapacity, BASELINE } from '../engine/capacity';
import { Stat } from '../ui/Stat';
import { fmtCompact, fmtInt } from '../ui/format';

const CHAPTERS = [
  ['01', 'Live dashboard', 'Worldwide simulated traffic ticking every second: sessions online, orders by status, couriers delivering — rolled up exactly from six regional emitters. Inject a dinner rush, rain, or a region outage.'],
  ['02', 'Order lab', 'Place one order on a live city map and walk it placed → accepted → preparing → ready → picked up → delivered through the real state machine, kitchen queue and road router.'],
  ['03', 'Dispatch', 'Freeze one snapshot of ready orders and couriers; run nearest, batched-greedy, Hungarian-optimal and auction over the same cost matrix. The table is the design\'s argument, measured.'],
  ['04', 'Geo & ETA', 'Query the uniform-grid index the way dispatch does — candidates scanned vs cells touched — and watch prep + routed travel ETA move with traffic.'],
  ['05', 'Architecture', 'The whole platform as a clickable map with four walked paths: place order, dinner-rush dispatch, live tracking, and a region failing at 19:30.'],
  ['06', 'Scale', 'The capacity arithmetic with sliders for 500M registered users, checked against the thresholds named in system-design.md §3 and §17.'],
  ['07', 'On Azure', 'Every component mapped to its Azure service and the reason, the geo-pod topology, the one-dashboard telemetry pipeline, runbooks and the scorecard.'],
] as const;

export function OverviewPage() {
  const cap = computeCapacity(BASELINE);
  return (
    <div>
      <p className="eyebrow">Food delivery · system design</p>
      <h1>From tap to door, for half a billion accounts.</h1>
      <p className="lede">
        A DoorDash / Swiggy / Zomato-class platform: browse near you, place an order
        (idempotently, in one durable transaction), a kitchen prepares it, dispatch
        matches a courier in batched rounds, and the customer watches that courier
        move live. This lab runs the real engines the design describes — the pages
        call the code, they do not illustrate it.
      </p>
      <div className="stat-grid">
        <Stat label="Registered users" value="500M" hint={`${fmtCompact(cap.dau)} daily active at peak`} />
        <Stat label="Orders / peak day" value={fmtCompact(cap.ordersPerDay)} hint="40M baseline" />
        <Stat label="Peak placements" value={`${fmtInt(cap.burstPlacementsPerSec)}/s`} hint="dinner-minute burst" tone="warn" />
        <Stat label="Couriers online" value={`${fmtCompact(BASELINE.couriersOnlinePeak)}`} hint={`${fmtInt(cap.locationWritesPerSec)}/s location fixes`} />
        <Stat label="Orders in flight" value={fmtCompact(cap.inFlightOrders)} hint="at the dinner peak" />
        <Stat label="Browse reads" value={`${fmtInt(cap.browseReadsPerSec)}/s`} hint="≥98% from cache" />
      </div>
      <h2>The chapters</h2>
      <div className="chapter-list">
        {CHAPTERS.map(([num, title, body]) => (
          <div className="chapter" key={num}>
            <span className="chapter-num">{num}</span>
            <div><strong>{title}</strong><p>{body}</p></div>
          </div>
        ))}
      </div>
      <h2>Reading order</h2>
      <ol className="reading-order">
        <li><code>system-design.md</code> §1–§6 — the problem, the numbers, and every backend component.</li>
        <li><strong>Order lab</strong> and <strong>Live dashboard</strong> — one order walked end to end, then the whole planet ticking.</li>
        <li><code>system-design.md</code> §8–§11 with <strong>Dispatch</strong> and <strong>Geo &amp; ETA</strong> open; <code>internals.md</code> for the Java twins.</li>
        <li><strong>Architecture</strong> and <strong>Scale</strong>, then <code>azure-deployment-design.md</code> with <strong>On Azure</strong>.</li>
      </ol>
      <div className="controls" aria-label="Related design materials">
        <a className="btn" href="https://github.com/abasetozephyr/system-design-azure/blob/main/food-delivery/system-design.md" target="_blank" rel="noreferrer">System design</a>
        <a className="btn" href="https://github.com/abasetozephyr/system-design-azure/blob/main/food-delivery/internals.md" target="_blank" rel="noreferrer">Java internals</a>
        <a className="btn" href="https://github.com/abasetozephyr/system-design-azure/blob/main/food-delivery/FoodDeliveryEngine.java" target="_blank" rel="noreferrer">Java source</a>
        <a className="btn" href="https://github.com/abasetozephyr/system-design-azure/blob/main/food-delivery/azure-deployment-design.md" target="_blank" rel="noreferrer">Azure design</a>
        <a className="btn" href="./azure-food-flow.html">Interactive flow</a>
      </div>
      <p className="note">
        “500M concurrent users” is read the honest way (design §3.1): 500M <i>registered</i>,
        ~12M peak concurrent sessions. Latency and rates in the lab are simulated on a
        seeded clock and labelled as such; the production budgets are in
        <code> system-design.md</code> §2.2.
      </p>
    </div>
  );
}
