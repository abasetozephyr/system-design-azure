import { useState } from 'react';
import { BASELINE_CAPACITY, CapacityInputs, computeCapacity } from '../engine/capacity';
import { Stat } from '../ui/Stat';
import { fmtCompact, fmtInt } from '../ui/format';

function Slider({ label, value, min, max, step, format, onChange }: {
  label: string; value: number; min: number; max: number; step: number;
  format: (v: number) => string; onChange: (v: number) => void;
}) {
  return (
    <label className="slider-row">
      <span>{label} <strong>{format(value)}</strong></span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

export function ScalePage() {
  const [input, setInput] = useState<CapacityInputs>(BASELINE_CAPACITY);
  const result = computeCapacity(input);
  const set = (patch: Partial<CapacityInputs>) => setInput((prev) => ({ ...prev, ...patch }));

  return (
    <div>
      <p className="eyebrow">Chapter 06 · Scale</p>
      <h1>The arithmetic, with sliders. Push it until a check fails.</h1>
      <p className="lede">
        One table of inputs — the same numbers as <code>system-design.md</code> §3 — and pure
        arithmetic out. The baseline passes every threshold the design names; find the slider
        position where it stops.
      </p>

      <div className="panel sliders">
        <Slider label="Events per day" value={input.eventsPerDay} min={500_000_000} max={10_000_000_000} step={100_000_000}
          format={(v) => fmtCompact(v)} onChange={(v) => set({ eventsPerDay: v })} />
        <Slider label="Push per day" value={input.pushPerDay} min={200_000_000} max={6_000_000_000} step={100_000_000}
          format={(v) => fmtCompact(v)} onChange={(v) => set({ pushPerDay: v })} />
        <Slider label="Peak concurrent connections" value={input.peakConcurrentConnections} min={1_000_000} max={30_000_000} step={500_000}
          format={(v) => fmtCompact(v)} onChange={(v) => set({ peakConcurrentConnections: v })} />
        <Slider label="Broadcast recipients" value={input.broadcastRecipients} min={1_000_000} max={100_000_000} step={1_000_000}
          format={(v) => fmtCompact(v)} onChange={(v) => set({ broadcastRecipients: v })} />
        <Slider label="Broadcast window (seconds)" value={input.broadcastWindowSec} min={600} max={14_400} step={300}
          format={(v) => fmtInt(v)} onChange={(v) => set({ broadcastWindowSec: v })} />
        <Slider label="Peak factor (peak ÷ average)" value={input.peakFactor} min={2} max={10} step={0.2}
          format={(v) => `${v.toFixed(1)}×`} onChange={(v) => set({ peakFactor: v })} />
        <Slider label="Inbox retention (days)" value={input.retentionDays} min={7} max={365} step={7}
          format={(v) => `${fmtInt(v)}d`} onChange={(v) => set({ retentionDays: v })} />
      </div>

      <div className="stat-grid">
        <Stat label="Avg events" value={`${fmtCompact(result.avgEventsPerSec)}/s`} />
        <Stat label="Peak events" value={`${fmtCompact(result.peakEventsPerSec)}/s`} tone={result.peakEventsPerSec > 500_000 ? 'bad' : 'good'} />
        <Stat label="Peak push" value={`${fmtCompact(result.peakPushPerSec)}/s`} tone={result.peakPushPerSec > 350_000 ? 'bad' : 'good'} />
        <Stat label="Peak inbox writes" value={`${fmtCompact(result.peakInboxWritesPerSec)}/s`} />
        <Stat label="Peak email" value={`${fmtCompact(result.peakEmailPerSec)}/s`} />
        <Stat label="Broadcast drain" value={`${fmtCompact(result.broadcastPerSec)}/s`} hint={`inside ${fmtInt(input.broadcastWindowSec)}s`} />
        <Stat label="Gateway nodes" value={fmtInt(result.gatewayNodes)} hint="1M connections each" />
        <Stat label="Inbox storage" value={`${fmtInt(result.inboxStoragerequiredGB)} GB`} hint={`${fmtCompact(result.inboxBytesPerDay)} B/day × ${input.retentionDays}d`} />
      </div>

      <h2>Threshold checks (system-design.md §3)</h2>
      <div className="panel">
        {result.checks.map((check) => (
          <div className="check-row" key={check.label}>
            <span className={`badge ${check.ok ? 'badge-delivered' : 'badge-dlq'}`}>{check.ok ? 'pass' : 'fail'}</span>
            <span>{check.label}</span>
            <strong>{check.value}</strong>
          </div>
        ))}
      </div>
      <p className="note">
        Defaults are the baseline from the plan: 150M registered, 40M DAU, 4B events/day,
        1.2B pushes/day, one 30M broadcast per hour at most. Raise push volume (or shrink the
        broadcast window) and the provider budget check fails first — which is why the design
        paces broadcasts by construction rather than by hope.
      </p>
      <div className="controls">
        <button type="button" className="btn" onClick={() => setInput(BASELINE_CAPACITY)}>Reset to baseline</button>
      </div>
    </div>
  );
}
