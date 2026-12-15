import { useEffect, useReducer, useState } from 'react';
import { capacity, scenarios, type Workload } from './capacity';
import { REGIONS, REGION_NAME, type Region, type Score, type Snapshot } from './dashboard';
import { BASE_TIME, BroadcastLab } from './simulator';
import systemDesign from '../../system-design.md?url';
import javaInternals from '../../internals.md?url';
import azureDeployment from '../../azure-deployment-design.md?url';
const integer = new Intl.NumberFormat('en-US');
const utc = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmt = (n: number) => integer.format(n);
const at = (seconds: number) => `${utc.format(BASE_TIME + seconds * 1000)} UTC`;
function units(value: number, suffix: string) {
  const scale = [1, 1e3, 1e6, 1e9, 1e12, 1e15, 1e18];
  let i = 0;
  while (i < scale.length - 1 && value >= scale[i + 1]) i++;
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value / scale[i])} ${['', 'k', 'M', 'G', 'T', 'P', 'E'][i]}${suffix}`;
}
const path = [
  ['SOURCE', 'Camera / OBS', 'Encode once and send from Europe over RTMPS, SRT, or browser WHIP.'],
  ['INGEST', 'EU media cell', 'Hold one publisher lease. A native encoder builds the bitrate ladder, then a packager makes CMAF parts.'],
  ['ORIGIN', 'Origin shield', 'Coalesce concurrent cache misses. Serve new playlist pointers only when their parts are readable.'],
  ['FAN-OUT', 'CDN edges', 'Healthy US and Australian edges fetch and cache the same immutable parts close to their viewers.'],
  ['PLAYBACK', 'US + AU players', 'Players choose a rendition using bandwidth and buffer depth. No global counter is on the media path.'],
] as const;
const streamLabel = (id: string) => id === 'cross-0' ? 'Atlantic Sessions' : id === 'second-0' ? 'Studio After Hours' : id;
const accountLabel = (id: string) => id === 'shared-0' ? 'Atlantic Studio' : id;

function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return <div className="metric"><div className="eyebrow">{label}</div><strong>{value}</strong>{hint && <small>{hint}</small>}</div>;
}

function Ranks({ items, account = false }: { items: readonly Score[]; account?: boolean }) {
  return <ol className="ranks">{items.map((row) => <li key={row.id}><span>{account ? accountLabel(row.id) : streamLabel(row.id)}</span><strong>{fmt(row.viewers)}</strong></li>)}</ol>;
}

function Reader({ region, snapshot, stale }: { region: string; snapshot: Snapshot; stale: boolean }) {
  return <div className="reader">
    <div className="reader-head"><h3>{region}</h3><span className={`tag ${stale ? 'warn' : 'ok'}`}>{stale ? 'STALE' : 'CURRENT'}</span></div>
    <p className="reader-meta"><code>{snapshot.id}</code><span>As of {at(snapshot.asOf)}</span></p>
    <p><strong>{fmt(snapshot.viewers)}</strong> sessions · <strong>{fmt(snapshot.active)}</strong> live streams</p>
    <Ranks items={snapshot.streams.slice(0, 3)} />
  </div>;
}

function CapacityLab() {
  const [preset, setPreset] = useState<keyof typeof scenarios>('viewers');
  const [work, setWork] = useState<Workload>(scenarios.viewers);
  const model = capacity(work);
  const fields: { field: keyof Workload; title: string; max: number; step?: number }[] = [
    { field: 'viewers', title: 'Concurrent viewers', max: 2e9 },
    { field: 'broadcasters', title: 'Concurrent broadcasters', max: 2e9 },
    { field: 'watchMbps', title: 'Playback (Mb/s)', max: 100, step: 0.1 },
    { field: 'ingestMbps', title: 'Source (Mb/s)', max: 100, step: 0.1 },
    { field: 'recordFraction', title: 'Sources recorded (%)', max: 100 },
  ];
  return <section id="capacity" className="section panel">
    <div className="eyebrow">03 / Capacity model</div><h2>What does one billion mean?</h2>
    <p>A billion people watching stresses CDN delivery. A billion people publishing stresses ingest, encoders and storage—even if most streams have no audience.</p>
    <div className="controls">{(Object.keys(scenarios) as (keyof typeof scenarios)[]).map((key) =>
      <button key={key} aria-pressed={preset === key} onClick={() => { setPreset(key); setWork(scenarios[key]); }}>1B {key}</button>)}
    </div>
    <div className="fields">{fields.map(({ field, title, max, step }) => {
      const factor = field === 'recordFraction' ? 100 : 1;
      return <label key={field}>{title}<input type="number" min={0} max={max} step={step ?? 1} value={Math.round(work[field] * factor * 100) / 100} onChange={(event) => {
        const raw = event.target.valueAsNumber;
        setWork((old) => ({ ...old, [field]: Number.isFinite(raw) ? Math.min(max, Math.max(0, raw)) / factor : 0 }));
      }} /></label>;
    })}</div>
    <div className="metrics capacity">
      <Metric label="CDN delivery" value={units(model.egressBps, 'b/s')} hint="To players" />
      <Metric label="Publisher ingest" value={units(model.ingestBps, 'b/s')} hint="From cameras" />
      <Metric label="Source recording" value={units(model.archiveBytesPerHour, 'B/h')} hint="Before replication" />
      <Metric label="Heartbeat rate" value={units(model.heartbeatsPerSecond, 'events/s')} hint="One every 10 s" />
      <Metric label="Part requests" value={units(model.partsPerSecond, 'req/s')} hint="500 ms muxed parts" />
      <Metric label="Playlist requests" value={units(model.playlistsPerSecond, 'req/s')} hint="One reload per part, illustrative" />
      <Metric label="Hot source buffer" value={units(model.hotBytes, 'B')} hint="If every source retained 12 s" />
    </div>
    <p className="small">Decimal units. Payload only: no protocol overhead, retries or extra audio tracks. These are model outputs, not measured cloud capacity.</p>
  </section>;
}

export function App() {
  const [lab] = useState(() => new BroadcastLab());
  const [running, setRunning] = useState(true);
  const [isAccounts, setAccounts] = useState(false);
  const [region, setRegion] = useState<Region>('eu');
  const [step, setStep] = useState<number | null>(null);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const act = (change: () => void) => { change(); refresh(); };
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => { lab.tick(); refresh(); }, 1000);
    return () => window.clearInterval(timer);
  }, [lab, running]);
  const snap = lab.snapshot;
  const h = snap.health;
  const activeStep = step ?? lab.seconds % path.length;
  const missing = lab.stale ? lab.coordinator.missing.map((r) => REGION_NAME[r]).join(', ') : '';
  return <>
    <header className="header"><div className="shell header-inner">
      <a className="brand" href="../"><span className="mark" aria-hidden="true">▶</span> SYSTEM DESIGN / AZURE</a>
      <nav aria-label="Lab sections"><a href="#dashboard">Dashboard</a><a href="#delivery">Delivery</a><a href="#capacity">Capacity</a><a href="#guides">Guides</a></nav>
    </div></header>
    <main className="shell">
      <section className="hero">
        <div><p className="eyebrow accent">SYSTEM DESIGN LAB / 010</p><h1>Global live streaming</h1>
          <p className="lede">Follow video from a European camera to viewers around the world. Then cut regional telemetry and see how one global leaderboard stays consistent.</p>
          <div className="hero-actions"><a className="primary" href="#dashboard">Open dashboard <span aria-hidden="true">↓</span></a><a href="#delivery">Trace a broadcast <span aria-hidden="true">↗</span></a></div>
        </div>
        <div className="hero-readout" aria-label="Illustrative design targets">
          <p className="eyebrow">DESIGN MODELS <span>NOT BENCHMARKS</span></p>
          <p><strong>1B</strong> viewers <span>3 Pb/s delivery</span></p>
          <p><strong>1B</strong> broadcasters <span>4 Pb/s ingest</span></p>
          <p><strong>2–5 s</strong> target <span>LL-HLS glass to glass</span></p>
        </div>
      </section>

      <section className="section panel" id="dashboard">
        <div className="section-head"><div><div className="eyebrow">01 / Global telemetry</div><h2>Live operations</h2></div><span className="tag quiet"><span className="dot" /> SIMULATED TRAFFIC</span></div>
        <div className="controls">
          <button onClick={() => setRunning(!running)}>{running ? 'Pause clock' : 'Resume clock'}</button>
          <button onClick={() => act(() => lab.tick())}>+1 second</button>
          <button aria-pressed={lab.viral} onClick={() => act(() => { lab.viral = !lab.viral; lab.note = lab.viral ? 'Viral event queued for the next cut.' : 'Viral traffic ends at the next cut.'; })}>Viral stream</button>
          <button onClick={() => act(() => lab.duplicate())}>Duplicate batch</button>
          <button disabled={lab.reordering} onClick={() => act(() => lab.reorderNext())}>Reorder EU batches</button>
          <label className="sr-only" htmlFor="outage-region">Reporting region</label>
          <select id="outage-region" value={region} onChange={(e) => setRegion(e.target.value as Region)} disabled={Boolean(lab.offline)}>{REGIONS.map((r) => <option value={r} key={r}>{REGION_NAME[r]}</option>)}</select>
          <button className="fault" onClick={() => act(() => lab.offline ? lab.reconnect() : lab.setOutage(region))}>{lab.offline ? 'Reconnect reports' : 'Cut reporting'}</button>
        </div>
        <p className="event" role="status">{lab.note}</p>
        <div className="metrics summary">
          <Metric label="Active streams" value={fmt(snap.active)} />
          <Metric label="Playback sessions" value={fmt(snap.viewers)} />
          <Metric label="Snapshot age" value={`${lab.age} s`} hint={`Clock: ${at(lab.seconds)}`} />
          <Metric label="Simulated media part" value={`#${fmt(lab.mediaPart)}`} hint="Independent of reports" />
        </div>
        <div className={`sync ${lab.stale ? 'stale' : ''}`}><strong>{lab.stale ? 'Holding the last complete global snapshot' : 'Both readers have the same complete global snapshot'}</strong><span>{missing ? `Missing from next cut: ${missing}. No partial counts published.` : 'One authoritative version, not one ranking per CDN region.'}</span></div>
        <div className="readers"><Reader region="US reader" snapshot={snap} stale={lab.stale} /><Reader region="Australian reader" snapshot={snap} stale={lab.stale} /></div>
        <div className="details-grid">
          <div><h3>Global leaderboard</h3>
            <div className="controls"><button aria-pressed={!isAccounts} onClick={() => setAccounts(false)}>Top 50 streams</button><button aria-pressed={isAccounts} onClick={() => setAccounts(true)}>Top 20 accounts</button></div>
            <div className="list-box" tabIndex={0} role="region" aria-label={isAccounts ? 'Ranked accounts and stream breakdown' : 'Ranked streams'}>{isAccounts ? <ol className="account-list">{snap.accounts.map((account) => <li key={account.id}><details><summary>{accountLabel(account.id)} <strong>{fmt(account.viewers)}</strong></summary><Ranks items={account.streams} /></details></li>)}</ol> : <Ranks items={snap.streams} />}</div>
          </div>
          <div><h3>Playback and reporting health</h3><div className="metrics health">
            <Metric label="Mean startup" value={h.starts ? `${Math.round(h.startupMs / h.starts)} ms` : '—'} />
            <Metric label="Rebuffer ratio" value={h.deliverySeconds ? `${(100 * h.rebufferSeconds / h.deliverySeconds).toFixed(2)}%` : '—'} />
            <Metric label="CDN cache hit" value={h.requests ? `${(100 * h.hits / h.requests).toFixed(1)}%` : '—'} />
            <Metric label="Ingest errors / cut" value={fmt(h.ingestErrors)} />
          </div><ul className="region-list">{REGIONS.map((r) => <li key={r}><strong>{REGION_NAME[r]}</strong><span>{fmt(snap.viewersByRegion[r])} sessions · {lab.offline === r ? 'reports paused' : 'reporting online'}</span></li>)}</ul></div>
        </div>
      </section>

      <section className="section panel" id="delivery">
        <div className="section-head"><div><div className="eyebrow">02 / Media path</div><h2>From camera to CDN</h2></div><span className="tag ok">PART #{fmt(lab.mediaPart)}</span></div>
        <div className="trace">{path.map(([tag, label], i) => <button key={tag} aria-pressed={activeStep === i} onClick={() => setStep(i)}><small>{`0${i + 1} / ${tag}`}</small><b>{label}</b></button>)}</div>
        <p className="trace-detail">{path[activeStep][2]}</p>
        <button onClick={() => { setStep(null); setRunning(true); }}>Follow live trace</button>
        <p className="small">This is an animated trace, not a live video player. A reporting outage does not interrupt the media path.</p>
      </section>
      <CapacityLab />
      <section className="section panel" id="guides"><div className="eyebrow">04 / Reference</div><h2>Read the design</h2><div className="guide-grid">
        <a href={systemDesign} download="system-design.md">System design <small>Media, routing, storage, and consistency · Markdown</small></a>
        <a href={javaInternals} download="java-internals.md">Java internals <small>Session expiry, replay, exact top K · Markdown</small></a>
        <a href={azureDeployment} download="azure-deployment-design.md">Azure deployment <small>Cells, capacity gates, and runbooks · Markdown</small></a>
      </div></section>
    </main>
    <footer className="shell footer"><a href="../">← All system design labs</a><span>Global live streaming / educational simulation</span></footer>
  </>;
}
