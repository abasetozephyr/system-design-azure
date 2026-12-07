import { useState } from 'react';
import type { Config, Trace } from '../engine/types';
import type { Sim } from '../engine/sim';
import { ms } from '../engine/format';

interface Props {
  sim: Sim;
  cfg: Config;
  onChange: () => void;
}

export default function RequestBuilder({ sim, cfg, onChange }: Props) {
  const [strict, setStrict] = useState(false);
  const [cost, setCost] = useState(1);
  const [result, setResult] = useState<Trace | null>(null);

  const send = () => {
    const trace = sim.send({ strict, cost });
    setResult(trace);
    onChange();
  };

  const body = result
    ? JSON.stringify(
        {
          decisionId: 'd-' + result.id,
          allowed: result.allowed,
          decidedBy: result.decidedBy,
          policyGeneration: 'bundle-20260209-4',
          deniedBy: result.allowed ? null : result.reason,
          retryAfterMs: result.retryAfterMs,
          costUnits: result.cost,
          tenantId: result.tenant,
        },
        null,
        2,
      )
    : '';

  return (
    <div className="card">
      <h3>One request, end to end</h3>
      <p className="muted">
        Send a single decision through the live fleet and read the response the way a client would: status line,
        headers, body. It spends real units from the same cells the lab is running on.
      </p>

      <div className="grid2">
        <label className="toggle" style={{ marginBottom: 4 }}>
          <input type="checkbox" checked={strict} onChange={(e) => setStrict(e.target.checked)} />
          Strict route (money or quota)
        </label>
        <label className="field">
          <span className="head">
            <span>Cost in units</span>
            <b>{cost}</b>
          </span>
          <input type="range" min={1} max={50} step={1} value={cost} onChange={(e) => setCost(Number(e.target.value))} />
        </label>
      </div>

      <div className="row-actions" style={{ marginBottom: 12 }}>
        <button className="primary" onClick={send}>
          Send request
        </button>
        <button className="ghost" onClick={() => setResult(null)}>
          Clear
        </button>
        <span style={{ fontSize: 11.5, color: '#5c6d93' }}>
          {strict ? 'pays one Redis round trip, fails closed' : 'lease path, no network'}
        </span>
      </div>

      {result && (
        <>
          <pre className="headers">
            <span className={result.allowed ? 'status' : 'bad'}>
              {'HTTP/1.1 ' + result.status + ' ' + (result.allowed ? 'OK' : result.status === 403 ? 'Forbidden' : result.status === 503 ? 'Service Unavailable' : 'Too Many Requests')}
            </span>
            {'\nContent-Type: application/json\n'}
            {result.headers.join('\n')}
            {'\n\n'}
            {body}
          </pre>
          <p className="note">
            Added latency {ms(result.latencyMs)} · decided by <code>{result.decidedBy}</code>
            {result.allowed ? '' : ' · reasons: ' + result.reason} · {result.strict ? 'strict' : 'lease'} path · tenant {result.tenant}
          </p>
        </>
      )}

      <h4>Why the tiers differ</h4>
      <dl className="kv">
        <dt>Tier 0</dt>
        <dd>A per-IP rule in Front Door: 1,000 requests per 5 minutes, then a 15-minute block, for {cfg.wafPerIpPer5Min} configured.</dd>
        <dt>Tier 1</dt>
        <dd>
          {cfg.gatewayReplicas} gateway replicas each counting up to {cfg.gatewayPlanRps}/s: the fleet admits up to{' '}
          {cfg.gatewayReplicas * cfg.gatewayPlanRps}/s, which is why it cannot be the product limit.
        </dd>
        <dt>Tier 2</dt>
        <dd>
          A lease of {sim.leaseUnits} units per pod, then a local {cfg.algorithm} cell; strict routes pay {cfg.redisLatencyMs.toFixed(1)} ms
          of Redis and fail closed when it is down.
        </dd>
      </dl>
    </div>
  );
}
