import { useState } from 'react';
import { BASELINE, computeCapacity, type CapacityInput } from '../engine/capacity';
import { Stat } from '../ui/Stat';
import { fmtInt, fmtCompact } from '../ui/format';

export function ScalePage() {
  const [input, setInput] = useState<CapacityInput>({ ...BASELINE });
  const c = computeCapacity(input);

  const checks = [
    ['Placements within design envelope (< 6,000/s)', c.burstPlacementsPerSec < 6000, `${fmtInt(c.burstPlacementsPerSec)}/s`],
    ['Location writes manageable in Redis cells (< 150k/s)', c.locationWritesPerSec < 150_000, `${fmtInt(c.locationWritesPerSec)}/s`],
    ['Browse reads mostly cacheable (< 250k/s)', c.browseReadsPerSec < 250_000, `${fmtInt(c.browseReadsPerSec)}/s`],
    ['In-flight orders fit live Redis set (< 5M)', c.inFlightOrders < 5_000_000, fmtCompact(c.inFlightOrders)],
  ] as const;

  return (
    <div>
      <p className="eyebrow">Chapter 06 · Scale</p>
      <h1>The arithmetic, with sliders.</h1>
      <p className="lede">
        The numbers in <code>system-design.md</code> §3 and §17, as a model you can argue
        with. Every output is checked against the design envelope; push a slider past a
        threshold and the corresponding check goes red — that is the capacity conversation
        a real design review has.
      </p>

      <div className="panel">
        <div className="sliders">
          <label className="slider-row">Registered users
            <input type="range" min={50_000_000} max={1_000_000_000} step={10_000_000} value={input.registeredUsers}
              onChange={(e) => setInput({ ...input, registeredUsers: Number(e.target.value) })} />
            <span>{fmtCompact(input.registeredUsers)}</span>
          </label>
          <label className="slider-row">Daily-active share of registered
            <input type="range" min={0.04} max={0.3} step={0.01} value={input.dauShare}
              onChange={(e) => setInput({ ...input, dauShare: Number(e.target.value) })} />
            <span>{(input.dauShare * 100).toFixed(0)}% → {fmtCompact(c.dau)} DAU</span>
          </label>
          <label className="slider-row">Orders per daily-active user
            <input type="range" min={0.2} max={1.5} step={0.05} value={input.ordersPerDau}
              onChange={(e) => setInput({ ...input, ordersPerDau: Number(e.target.value) })} />
            <span>{input.ordersPerDau.toFixed(2)}</span>
          </label>
          <label className="slider-row">Dinner-hour share of the day
            <input type="range" min={0.08} max={0.35} step={0.01} value={input.dinnerHourShare}
              onChange={(e) => setInput({ ...input, dinnerHourShare: Number(e.target.value) })} />
            <span>{(input.dinnerHourShare * 100).toFixed(0)}%</span>
          </label>
          <label className="slider-row">Minute-burst factor
            <input type="range" min={1} max={4} step={0.1} value={input.burstFactor}
              onChange={(e) => setInput({ ...input, burstFactor: Number(e.target.value) })} />
            <span>{input.burstFactor.toFixed(1)}×</span>
          </label>
          <label className="slider-row">Couriers online at peak
            <input type="range" min={50_000} max={1_000_000} step={10_000} value={input.couriersOnlinePeak}
              onChange={(e) => setInput({ ...input, couriersOnlinePeak: Number(e.target.value) })} />
            <span>{fmtCompact(input.couriersOnlinePeak)}</span>
          </label>
          <label className="slider-row">Courier GPS cadence (seconds)
            <input type="range" min={2} max={15} step={1} value={input.fixIntervalSec}
              onChange={(e) => setInput({ ...input, fixIntervalSec: Number(e.target.value) })} />
            <span>{fmtInt(input.fixIntervalSec)} s → {fmtInt(c.locationWritesPerSec)}/s writes</span>
          </label>
        </div>
      </div>

      <div className="stat-grid">
        <Stat label="Orders / day" value={fmtCompact(c.ordersPerDay)} hint={`${fmtCompact(c.dau)} DAU`} />
        <Stat label="Peak-hour placements" value={`${fmtInt(c.peakHourOrdersPerSec)}/s`} hint="average within the hour" />
        <Stat label="Burst placements" value={`${fmtInt(c.burstPlacementsPerSec)}/s`} hint="the 19:30 minute" tone="warn" />
        <Stat label="Browse reads" value={`${fmtInt(c.browseReadsPerSec)}/s`} hint={`${input.browsePerOrder} per order, ≥98% cached`} />
        <Stat label="Location writes" value={`${fmtInt(c.locationWritesPerSec)}/s`} hint="latest-fix only in Redis" />
        <Stat label="Orders in flight" value={fmtCompact(c.inFlightOrders)} hint="burst × 9 min cycle" />
      </div>

      <div className="panel">
        <h3>Design-envelope checks</h3>
        {checks.map(([label, ok, value]) => (
          <div className="check-row" key={label}>
            <span className={`badge ${ok ? 'badge-on_the_way' : 'badge-down'}`}>{ok ? 'within' : 'over'}</span>
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
        <p className="muted" style={{ marginTop: 10 }}>
          “Over” does not mean impossible — it means the next design conversation starts:
          split the hot city, raise the burst headroom in the autoscaler, or lengthen the
          GPS cadence while parked. The baseline (500M registered) sits inside every envelope.
        </p>
      </div>
    </div>
  );
}
