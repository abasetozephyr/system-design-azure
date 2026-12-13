import { useEffect, useMemo, useRef, useState } from 'react';
import { LiveSim, type GlobalSnapshot, type ScenarioName } from '../engine/livesim';
import { Stat } from '../ui/Stat';
import { fmtInt, fmtCompact, fmtPct } from '../ui/format';

function Sparkline({ data }: { data: number[] }) {
  if (data.length < 2) return <p className="muted">collecting…</p>;
  const max = Math.max(...data) * 1.1;
  const min = Math.min(...data) * 0.85;
  const w = 600, h = 80;
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * w},${h - ((v - min) / Math.max(max - min, 1)) * h}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label="Placements per second over the last two minutes">
      <polyline points={pts} fill="none" stroke="#f5b544" strokeWidth={2} />
    </svg>
  );
}

export function DashboardPage() {
  const simRef = useRef<LiveSim | null>(null);
  if (!simRef.current) simRef.current = new LiveSim();
  const [snap, setSnap] = useState<GlobalSnapshot | null>(null);
  const [scenario, setScenario] = useState<ScenarioName>('normal');
  const [running, setRunning] = useState(true);

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setSnap(simRef.current!.step()), 1000);
    setSnap(simRef.current.step());
    return () => window.clearInterval(id);
  }, [running]);

  const history = useMemo(() => (snap ? simRef.current!.placementsHistory() : []), [snap]);

  const apply = (s: ScenarioName) => {
    setScenario(s);
    simRef.current!.setScenario(s);
    setSnap(simRef.current!.step());
  };

  const maxRegionPlacements = snap ? Math.max(1, ...snap.regions.map((r) => r.placementsPerSec)) : 1;

  return (
    <div>
      <p className="eyebrow">Chapter 01 · Live dashboard</p>
      <h1>The planet, eating — one dashboard.</h1>
      <p className="lede">
        Simulated live traffic in the shape of <code>azure-deployment-design.md</code> §9:
        six regional emitters produce 1-second aggregates; the global view is their exact
        sum (aggregates are additive, so there is no sampling error). Inject a scenario and
        watch the same numbers a production ops team would watch.
      </p>

      <div className="controls" role="group" aria-label="Dashboard controls">
        <button className={scenario === 'normal' ? 'btn primary' : 'btn'} onClick={() => apply('normal')}>Normal traffic</button>
        <button className={scenario === 'rush' ? 'btn primary' : 'btn'} onClick={() => apply('rush')}>Dinner rush ×1.9</button>
        <button className={scenario === 'rain' ? 'btn primary' : 'btn'} onClick={() => apply('rain')}>Rain surge</button>
        <button className={scenario === 'outage' ? 'btn danger' : 'btn'} onClick={() => apply('outage')}>Region outage</button>
        <button className="btn ghost" onClick={() => setRunning((r) => !r)}>{running ? 'Pause' : 'Resume'}</button>
        <span className="clock">{snap ? `tick ${snap.tick} · simulated` : 'starting…'}</span>
      </div>

      {snap ? (
        <>
          <div className="stat-grid">
            <Stat label="Sessions online" value={fmtCompact(snap.sessionsOnline)} hint="all regions" />
            <Stat label="Placements / s" value={fmtInt(snap.placementsPerSec)} hint="global, dinner peak ≈ 4,500" tone={scenario === 'rush' ? 'warn' : 'muted'} />
            <Stat label="Couriers delivering" value={fmtCompact(snap.couriersDelivering)} hint={`of ${fmtCompact(snap.couriersOnline)} online`} tone="good" />
            <Stat label="Median ETA error" value={`${snap.etaErrorMin.toFixed(1)} min`} hint="budget < 3 min" tone={snap.etaErrorMin > 3 ? 'warn' : 'good'} />
            <Stat label="Payment success" value={fmtPct(snap.paymentSuccessRate)} hint="authorize rate" tone="good" />
            <Stat label="Regions down" value={fmtInt(snap.regionsDown)} hint={snap.regionsDown ? 'traffic shifted to survivors' : 'all pods healthy'} tone={snap.regionsDown ? 'bad' : 'good'} />
          </div>

          <div className="panel">
            <h3>Orders by status (global)</h3>
            {Object.entries(snap.ordersByStatus).map(([status, count]) => (
              <div className="bar-row" key={status}>
                <span>{status.replaceAll('_', ' ')}</span>
                <span className="bar-track"><span className="bar-fill" style={{ width: `${Math.min(100, (count / Math.max(1, snap.placementsPerSec * 540)) * 100)}%` }} /></span>
                <span className="bar-value">{fmtCompact(count)}</span>
              </div>
            ))}
            <p className="muted">In-flight pipeline ≈ placements/s × 9 min cycle. “Delivered last minute” is the outflow.</p>
          </div>

          <div className="panel">
            <h3>Placements / second — last 2 minutes</h3>
            <Sparkline data={history} />
          </div>

          <div className="panel">
            <h3>By region — the emitters behind the rollup</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Region</th><th>Status</th><th>Sessions</th><th>Placements/s</th><th>Couriers delivering</th><th>ETA err</th></tr></thead>
                <tbody>
                  {snap.regions.map((r) => (
                    <tr key={r.id}>
                      <td>{r.name}</td>
                      <td><span className={`badge ${r.healthy ? 'badge-on_the_way' : 'badge-down'}`}>{r.healthy ? 'healthy' : 'DOWN'}</span></td>
                      <td>{fmtCompact(r.sessionsOnline)}</td>
                      <td>{fmtInt(r.placementsPerSec)}</td>
                      <td>{fmtCompact(r.couriersDelivering)}</td>
                      <td>{r.healthy ? `${r.etaErrorMin.toFixed(1)} min` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div aria-hidden="true">
              {snap.regions.map((r) => (
                <div className="bar-row" key={`bar-${r.id}`}>
                  <span>{r.name}</span>
                  <span className="bar-track"><span className={`bar-fill${r.healthy ? '' : ' down'}`} style={{ width: `${(r.placementsPerSec / maxRegionPlacements) * 100}%` }} /></span>
                  <span className="bar-value">{fmtInt(r.placementsPerSec)}/s</span>
                </div>
              ))}
            </div>
            <p className="muted">
              During the outage, North Europe reads zero and its share lands on the survivors —
              the global total dips only slightly, which is exactly what a working Front Door
              failover looks like on this screen. In production (Azure design §9) these same
              aggregates arrive over Event Hubs and roll up in Stream Analytics.
            </p>
          </div>
        </>
      ) : null}
    </div>
  );
}
