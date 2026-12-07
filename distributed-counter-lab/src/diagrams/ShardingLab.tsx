import { useEffect, useMemo, useRef, useState } from 'react';
import { RPS_PER_POD, formatInt } from '../data/tiers';
import {
  BASELINE_INPUTS,
  PEAK_RPS,
  REGIONS,
  modelShards,
  type ShardInputs,
} from '../sim/sharding';

const STATUS_LABEL = {
  comfortable: 'Comfortable',
  hot: 'Hot',
  overloaded: 'Overloaded',
} as const;

function formatUtilization(rho: number): string {
  if (rho >= 1) return `${(rho * 100).toFixed(0)}%`;
  if (rho < 0.01) return `${(rho * 100).toFixed(3)}%`;
  return `${(rho * 100).toFixed(1)}%`;
}

function formatLatency(ms: number): string {
  if (!Number.isFinite(ms)) return 'overloaded';
  return ms < 10 ? `${ms.toFixed(2)} ms` : `${Math.round(ms)} ms`;
}

function formatRate(n: number): string {
  if (n < 100) return n.toFixed(2);
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(n);
}

function shardState(rho: number): 'idle' | 'busy' | 'hot' | 'over' {
  if (rho >= 1) return 'over';
  if (rho >= 0.75) return 'hot';
  if (rho >= 0.3) return 'busy';
  return 'idle';
}

function Metric({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint: string;
}) {
  return (
    <div className="metric">
      <span className="metric-label">{label}</span>
      <span className="metric-value">{value}</span>
      <span className="metric-hint">{hint}</span>
    </div>
  );
}

export function ShardingLab() {
  const [inputs, setInputs] = useState<ShardInputs>(BASELINE_INPUTS);
  const [reading, setReading] = useState(false);
  const readTimer = useRef<number | null>(null);

  const model = useMemo(() => modelShards(inputs), [inputs]);

  const hottest = Math.max(...model.writesPerShard);
  const hotIndex = model.writesPerShard.indexOf(hottest);

  const update = (patch: Partial<ShardInputs>) =>
    setInputs((previous) => ({ ...previous, ...patch }));

  const readTotal = () => {
    setReading(true);
    if (readTimer.current !== null) window.clearTimeout(readTimer.current);
    readTimer.current = window.setTimeout(() => {
      setReading(false);
      readTimer.current = null;
    }, 900);
  };

  useEffect(
    () => () => {
      if (readTimer.current !== null) window.clearTimeout(readTimer.current);
    },
    [],
  );

  const verdict =
    model.status === 'comfortable'
      ? `The busiest shard is at ${formatUtilization(model.maxUtilization)} of one service thread. ${(model.headroom * 100).toFixed(1)}% headroom — add shards for bursts and hot keys, not for this rate.`
      : model.status === 'hot'
        ? `The busiest shard is at ${formatUtilization(model.maxUtilization)} and p99 is ${formatLatency(model.p99)}. Add shards, batch more, or shed load before it saturates.`
        : `The busiest shard needs ${formatUtilization(model.maxUtilization)} of one thread. The queue never drains; only ${formatInt(Math.round(model.achievedTotal))} of ${formatInt(model.writesTotal)} writes/s can be sustained.`;

  return (
    <section className="shard-lab" aria-labelledby="shard-lab-title">
      <div className="shard-lab-head">
        <div>
          <div className="eyebrow">Interactive · one region's shard pool</div>
          <h3 id="shard-lab-title">Stress the counter</h3>
        </div>
        <div className="preset-row">
          <button
            type="button"
            className="preset"
            onClick={() => setInputs(BASELINE_INPUTS)}
          >
            Baseline
          </button>
          <button
            type="button"
            className="preset"
            onClick={() => setInputs({ ...BASELINE_INPUTS, batched: false })}
          >
            No batching
          </button>
          <button
            type="button"
            className="preset"
            onClick={() =>
              setInputs({ ...BASELINE_INPUTS, batched: false, shardsPerRegion: 1 })
            }
          >
            Single shard
          </button>
          <button
            type="button"
            className="preset"
            onClick={() => setInputs({ ...BASELINE_INPUTS, batched: false, skew: 1 })}
          >
            Hot shard
          </button>
        </div>
      </div>

      <div className="lab-controls">
        <label className="control">
          <span>
            Shards / region <strong>{inputs.shardsPerRegion}</strong>
          </span>
          <input
            type="range"
            min={1}
            max={64}
            step={1}
            value={inputs.shardsPerRegion}
            onChange={(event) =>
              update({ shardsPerRegion: Number(event.target.value) })
            }
          />
        </label>
        <label className="control">
          <span>
            Service time <strong>{inputs.serviceMs.toFixed(2)} ms</strong>
          </span>
          <input
            type="range"
            min={0.05}
            max={2}
            step={0.05}
            value={inputs.serviceMs}
            onChange={(event) =>
              update({ serviceMs: Number(event.target.value) })
            }
          />
        </label>
        <label className="control">
          <span>
            Busiest share <strong>{(model.maxWeight * 100).toFixed(1)}%</strong>
          </span>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={Math.round(inputs.skew * 100)}
            onChange={(event) =>
              update({ skew: Number(event.target.value) / 100 })
            }
          />
        </label>
        <label className="control">
          <span>
            Batching <strong>{inputs.batched ? 'on' : 'off'}</strong>
          </span>
          <span className="control-check">
            <input
              type="checkbox"
              checked={inputs.batched}
              onChange={(event) => update({ batched: event.target.checked })}
            />
            one write / pod / second
          </span>
        </label>
      </div>

      <div className="shard-metrics">
        <Metric
          label="Writes / second"
          value={formatInt(model.writesTotal)}
          hint={
            inputs.batched
              ? `${formatInt(PEAK_RPS)} requests batched`
              : 'one write per request'
          }
        />
        <Metric
          label="Busiest shard"
          value={`${hottest < 10 ? hottest.toFixed(1) : formatInt(Math.round(hottest))}/s`}
          hint={`shard ${hotIndex + 1} of ${model.shardsPerRegion}`}
        />
        <Metric
          label="Utilization"
          value={formatUtilization(model.maxUtilization)}
          hint={
            model.status === 'overloaded'
              ? 'over capacity'
              : `${(model.headroom * 100).toFixed(1)}% headroom`
          }
        />
        <Metric
          label="p99 apply"
          value={formatLatency(model.p99)}
          hint="M/M/1 shape, not an SLA"
        />
      </div>

      <div className="verdict" data-status={model.status}>
        <strong>{STATUS_LABEL[model.status]}</strong>
        <span>{verdict}</span>
      </div>

      <div className="shard-pool-head">
        <span className="eyebrow">Shard pool · one region</span>
        <button type="button" className="mini-btn" onClick={readTotal}>
          Read the total
        </button>
      </div>
      <div className={`shard-grid ${reading ? 'is-reading' : ''}`}>
        {model.utilization.map((rho, index) => (
          <div
            key={index}
            className="shard-cell"
            data-state={shardState(rho)}
            title={`Shard ${index + 1}: ${model.writesPerShard[index].toFixed(1)} writes/s · ρ ${rho.toFixed(3)}`}
          >
            <span
              className="shard-fill"
              style={{ height: `${Math.max(4, Math.min(100, rho * 100))}%` }}
            />
            <span className="shard-index">{index + 1}</span>
          </div>
        ))}
      </div>
      <div className="shard-legend">
        <span>
          <i data-state="idle" /> &lt;30%
        </span>
        <span>
          <i data-state="busy" /> 30–75%
        </span>
        <span>
          <i data-state="hot" /> 75–100%
        </span>
        <span>
          <i data-state="over" /> over 100%
        </span>
      </div>
      <div className={`readout ${reading ? 'is-on' : ''}`} aria-live="polite">
        {reading
          ? `Summing ${model.shardsPerRegion} keys … one regional total`
          : `Read cost: ${model.shardsPerRegion} key ${model.shardsPerRegion === 1 ? 'read' : 'reads'} per regional total · ${model.readKeys} for the global total`}
      </div>

      <div className="formula-grid">
        <div>
          <span>Writes / s</span>
          <code>
            {inputs.batched
              ? `ceil(${formatInt(PEAK_RPS)} / ${RPS_PER_POD}) = ${formatInt(model.writesTotal)}`
              : formatInt(model.writesTotal)}
          </code>
        </div>
        <div>
          <span>Busiest shard</span>
          <code>
            {formatRate(model.writesPerRegion)} × {model.maxWeight.toFixed(4)} ={' '}
            {formatRate(hottest)}/s
          </code>
        </div>
        <div>
          <span>Utilization</span>
          <code>
            {formatRate(hottest)} × {(inputs.serviceMs / 1_000).toFixed(4)} s ={' '}
            {formatUtilization(model.maxUtilization)}
          </code>
        </div>
        <div>
          <span>Read fan-out</span>
          <code>
            {model.shardsPerRegion} × {REGIONS} = {model.readKeys} keys
          </code>
        </div>
      </div>

      <p className="lab-note">
        Latency is an M/M/1 approximation, not a Redis benchmark. Use the shape
        — the knee is where the busiest shard crosses roughly 50–75%
        utilization — rather than the absolute number. A real INCR is
        sub-millisecond; the point is that one key still serializes.
      </p>
    </section>
  );
}
