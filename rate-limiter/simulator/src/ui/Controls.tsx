import type { Algorithm, Config } from '../engine/types';
import { PRESETS } from '../engine/presets';
import { n } from '../engine/format';

interface Props {
  cfg: Config;
  update: (patch: Partial<Config>) => void;
  onPreset: (id: string) => void;
  overAdmissionMs: number;
  leaseUnits: number;
  servingPods: number;
}

const ALGORITHMS: { id: Algorithm; label: string }[] = [
  { id: 'gcra', label: 'GCRA (default)' },
  { id: 'tokenBucket', label: 'Token bucket' },
  { id: 'slidingWindowCounter', label: 'Sliding window counter' },
  { id: 'fixedWindow', label: 'Fixed window' },
];

function Field(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix?: string;
  onChange: (value: number) => void;
  hint?: string;
}) {
  return (
    <label className="field">
      <span className="head">
        <span>{props.label}</span>
        <b>
          {n(props.value)}
          {props.suffix ? ' ' + props.suffix : ''}
        </b>
      </span>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
      {props.hint && <span style={{ fontSize: 10.5, color: '#5c6d93' }}>{props.hint}</span>}
    </label>
  );
}

export default function Controls({ cfg, update, onPreset, overAdmissionMs, leaseUnits, servingPods }: Props) {
  return (
    <div className="card">
      <h3>Controls</h3>
      <p className="muted">The presets are the chapters of the design; every slider is a decision from it.</p>

      <div className="row-actions" style={{ marginBottom: 12 }}>
        {PRESETS.map((preset) => (
          <button key={preset.id} onClick={() => onPreset(preset.id)} title={preset.summary}>
            {preset.name}
          </button>
        ))}
      </div>

      <h4>Demand</h4>
      <Field label="Decisions per second" value={cfg.rps} min={500} max={8000} step={100} suffix="/s"
        onChange={(rps) => update({ rps })} hint="The lab runs up to 8,000/s; the design point is 40,000/s." />
      <Field label="Burstiness" value={Math.round(cfg.burstiness * 100)} min={0} max={100} step={5} suffix="%"
        onChange={(v) => update({ burstiness: v / 100 })} hint="0% is a smooth arrival process; 100% clumps arrivals into spikes." />
      <Field label="Distinct caller IPs" value={cfg.ipsInPlay} min={10} max={20000} step={10}
        onChange={(ipsInPlay) => update({ ipsInPlay })} hint="Few IPs at high load is what an attack looks like from the edge." />
      <Field label="Cost per request (units)" value={cfg.cost} min={1} max={50} step={1}
        onChange={(cost) => update({ cost })} hint="Weighted cost: one GCRA cell serves a 1-byte call or a 5,000-token one." />
      <Field label="Strict share" value={Math.round(cfg.strictShare * 100)} min={0} max={100} step={1} suffix="%"
        onChange={(v) => update({ strictShare: v / 100 })} hint="Money and quota routes pay one Redis round trip per decision." />

      <h4>Contract</h4>
      <Field label="Tenant rate" value={cfg.tenantRate} min={200} max={8000} step={100} suffix="/s"
        onChange={(tenantRate) => update({ tenantRate })} />
      <Field label="Per-key rate" value={cfg.keyRate} min={10} max={1200} step={10} suffix="/s"
        onChange={(keyRate) => update({ keyRate })} />
      <Field label="Tenants" value={cfg.tenants} min={1} max={400} step={1}
        onChange={(tenants) => update({ tenants })} hint="Power-law traffic: the first tenants carry most of the load." />

      <h4>Fleet and state</h4>
      <Field label="Limiter pods" value={cfg.pods} min={1} max={60} step={1} onChange={(pods) => update({ pods })} />
      <span className="head" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: '#8fa2cc', marginBottom: 3 }}>
        <span>Algorithm</span>
        <b style={{ color: '#e9efff' }}>{cfg.algorithm}</b>
      </span>
      <select value={cfg.algorithm} onChange={(e) => update({ algorithm: e.target.value as Algorithm })} style={{ marginBottom: 10 }}>
        {ALGORITHMS.map((a) => (
          <option key={a.id} value={a.id}>
            {a.label}
          </option>
        ))}
      </select>
      <Field label="Lease TTL" value={cfg.leaseTtlMs} min={500} max={10000} step={250} suffix="ms"
        onChange={(leaseTtlMs) => update({ leaseTtlMs })} hint="A crash re-admits at most its lease, released by this TTL." />
      <Field label="Redis latency (p99)" value={cfg.redisLatencyMs * 10} min={5} max={200} step={5}
        onChange={(v) => update({ redisLatencyMs: v / 10 })} hint={'Strict decisions pay ' + cfg.redisLatencyMs.toFixed(1) + ' ms of Redis.'} />
      <Field label="Clock skew" value={cfg.clockSkewMs} min={0} max={500} step={5} suffix="ms"
        onChange={(clockSkewMs) => update({ clockSkewMs })} hint="Local cells run on the pod clock; the scripts clamp it." />
      <Field label="Gateway replicas" value={cfg.gatewayReplicas} min={1} max={40} step={1}
        onChange={(gatewayReplicas) => update({ gatewayReplicas })} />
      <Field label="Gateway plan (per replica)" value={cfg.gatewayPlanRps} min={50} max={8000} step={50} suffix="/s"
        onChange={(gatewayPlanRps) => update({ gatewayPlanRps })}
        hint={'Fleet admits up to ' + n(cfg.gatewayReplicas * cfg.gatewayPlanRps) + '/s: ' + cfg.gatewayReplicas + '× the configured limit.'} />
      <Field label="Emergency cap" value={Math.round(cfg.emergencyCapShare * 100)} min={0} max={100} step={5} suffix="%"
        onChange={(v) => update({ emergencyCapShare: v / 100 })} hint="The share of the plan that survives a Redis outage." />
      <Field label="Origin concurrency" value={cfg.originConcurrency} min={5} max={400} step={5}
        onChange={(originConcurrency) => update({ originConcurrency })} hint="At a 20 ms service time, this bounds the origin's admitted rate." />

      <h4>Failures</h4>
      <label className="toggle">
        <input type="checkbox" checked={cfg.wafEnabled} onChange={(e) => update({ wafEnabled: e.target.checked })} />
        WAF rules on (tier 0)
      </label>
      <label className="toggle">
        <input type="checkbox" checked={cfg.redisDown} onChange={(e) => update({ redisDown: e.target.checked })} />
        Redis down (tier 2 degraded)
      </label>

      <h4>Derived</h4>
      <dl className="kv">
        <dt>Serving pods</dt>
        <dd>{servingPods} per tenant, so the lease is split {servingPods} ways</dd>
        <dt>Lease size</dt>
        <dd>{n(leaseUnits)} units, two seconds of a tenant’s share</dd>
        <dt>Worst case</dt>
        <dd style={{ color: overAdmissionMs > 2100 ? '#ff9b9b' : '#38d39f' }}>
          {(overAdmissionMs / 1000).toFixed(2)} s of the contract after any single failure
        </dd>
      </dl>
    </div>
  );
}
