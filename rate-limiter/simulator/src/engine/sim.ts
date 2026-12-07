import type { Config, Metrics, Reason, TickRow, Tier, Trace, TraceHop } from './types';
import { arrivals, mulberry32, zipf } from './rng';
import { spend, type Cell } from './algorithms';
import { decisionHeaders, gatewayHeaders, wafHeaders } from './headers';

export const TICK_MS = 100;
/** The lab runs at most this many decisions per second, so it stays responsive on a phone. */
export const MAX_RPS = 8000;

interface PodState {
  tenantCells: Map<number, Cell>;
  keyCells: Map<string, Cell>;
  lastRefill: Map<number, number>;
  skewMs: number;
}

const REASONS: Reason[] = [
  'none',
  'waf_ip',
  'gateway_plan',
  'tenant_budget',
  'key_rate',
  'strict_closed',
  'origin_overloaded',
];

function emptyMetrics(): Metrics {
  const deniedBy = {} as Record<Reason, number>;
  for (const r of REASONS) deniedBy[r] = 0;
  return {
    decisions: 0,
    allowed: 0,
    denied: 0,
    units: 0,
    deniedBy,
    redisOps: 0,
    leaseRefills: 0,
    failedOpenUnits: 0,
    originRejected: 0,
  };
}

/**
 * The simulator. One tick advances virtual time, injects arrivals and runs each
 * one through the four tiers of the design: WAF, gateway, limiter, origin.
 *
 * Deterministic: the same seed and the same config produce the same run, which
 * is what makes a challenge checkable.
 */
export class Sim {
  cfg: Config;
  timeMs = 0;
  metrics: Metrics;
  history: TickRow[] = [];
  traces: Trace[] = [];
  private seed: number;
  private rnd: () => number;
  private pods: PodState[] = [];
  private gatewayCounters = new Map<number, Cell>();
  private wafWindows = new Map<number, { window: number; count: number; blockedUntil: number }>();
  private seq = 1;
  private latencies: number[] = [];
  private lastOriginRejected = 0;

  constructor(cfg: Config, seed = 7) {
    this.cfg = cfg;
    this.seed = seed;
    this.rnd = mulberry32(seed);
    this.metrics = emptyMetrics();
    this.rebuild();
  }

  private rebuild(): void {
    this.pods = [];
    for (let i = 0; i < this.cfg.pods; i += 1) {
      this.pods.push({
        tenantCells: new Map(),
        keyCells: new Map(),
        lastRefill: new Map(),
        skewMs: (this.rnd() * 2 - 1) * this.cfg.clockSkewMs,
      });
    }
  }

  /** Apply a config change. Structural changes (pod count) rebuild the fleet and lose its cells. */
  setConfig(next: Config): void {
    const structural = next.pods !== this.cfg.pods;
    this.cfg = next;
    if (structural) {
      this.rebuild();
      return;
    }
    for (const pod of this.pods) {
      pod.skewMs = Math.sign(pod.skewMs) * Math.min(Math.abs(pod.skewMs), next.clockSkewMs);
    }
  }

  reset(): void {
    this.timeMs = 0;
    this.metrics = emptyMetrics();
    this.history = [];
    this.traces = [];
    this.gatewayCounters.clear();
    this.wafWindows.clear();
    this.latencies = [];
    this.seq = 1;
    this.lastOriginRejected = 0;
    this.rnd = mulberry32(this.seed);
    this.rebuild();
  }

  /** Serving pods per tenant: the fleet spread the design assumes in its lease bound. */
  get servingPods(): number {
    return Math.max(1, Math.min(this.cfg.pods, 8));
  }

  /** Lease size in units: two seconds of a tenant's contracted rate, split over its serving pods. */
  get leaseUnits(): number {
    return Math.max(1, Math.round((2 * this.cfg.tenantRate) / this.servingPods));
  }

  /** The computed worst case: every serving pod holding a full lease, then Redis dies. */
  get overAdmissionMs(): number {
    const units = this.servingPods * this.leaseUnits;
    return (units / Math.max(1, this.cfg.tenantRate)) * 1000;
  }

  tick(dtMs = TICK_MS): void {
    this.timeMs += dtMs;
    const cfg = this.cfg;
    const wanted = arrivals(this.rnd, Math.min(cfg.rps, MAX_RPS), dtMs);
    const count = Math.min(600, wanted);
    const scale = count > 0 ? wanted / count : 0;

    let allowed = 0;
    let units = 0;
    let redisOps = 0;
    const deniedBy: Record<string, number> = {};

    for (let i = 0; i < count; i += 1) {
      const before = this.metrics.redisOps;
      const trace = this.decide(false);
      redisOps += this.metrics.redisOps - before;
      if (trace.allowed) {
        allowed += 1;
        units += trace.cost;
      } else {
        deniedBy[trace.reason] = (deniedBy[trace.reason] ?? 0) + 1;
      }
      this.remember(trace);
    }

    // The origin: a bounded concurrent service with a 20 ms service time.
    const capacity = Math.max(1, Math.round((cfg.originConcurrency * dtMs) / 20));
    let rejected = 0;
    if (allowed > capacity) {
      rejected = allowed - capacity;
      allowed -= rejected;
      this.metrics.allowed -= rejected;
      this.metrics.denied += rejected;
      this.metrics.deniedBy.origin_overloaded += rejected;
      this.metrics.originRejected += rejected;
      deniedBy.origin_overloaded = (deniedBy.origin_overloaded ?? 0) + rejected;
    }
    this.lastOriginRejected = rejected;

    const overUnits = Math.max(0, units - (cfg.tenantRate * dtMs) / 1000);
    if (cfg.redisDown) this.metrics.failedOpenUnits += units;

    const p99 = this.percentile(99);
    this.history.push({
      t: Math.round(this.timeMs),
      decisions: Math.round(count * scale),
      allowed: Math.round(allowed * scale),
      denied: Math.round((count - allowed) * scale),
      redisOps: Math.round(redisOps * scale),
      originRequests: Math.round(allowed * scale),
      p99,
      overUnits: Math.round(overUnits * scale),
    });
    if (this.history.length > 300) this.history.shift();
  }

  /** Run one request on demand, for the request builder. */
  send(opts: { strict?: boolean; cost?: number } = {}): Trace {
    const trace = this.decide(true, opts.strict, opts.cost);
    const capacity = Math.max(1, Math.round((this.cfg.originConcurrency * 20) / 20));
    const inFlight = Math.round((this.cfg.rps * 0.02) / 1);
    if (trace.allowed && inFlight > capacity) {
      const denied: Trace = {
        ...trace,
        allowed: false,
        decidedBy: 'gateway',
        reason: 'origin_overloaded',
        tier: 'origin',
        status: 503,
        retryAfterMs: 1000,
        headers: gatewayHeaders(this.cfg.gatewayPlanRps, 0, 1000),
        hops: [
          ...trace.hops,
          { tier: 'origin', decision: 'deny', latencyMs: 0.4, note: 'Origin queue full: 503 concurrency_limited' },
        ],
      };
      this.metrics.allowed -= 1;
      this.metrics.denied += 1;
      this.metrics.deniedBy.origin_overloaded += 1;
      this.traces.unshift(denied);
      return denied;
    }
    this.traces.unshift(trace);
    if (this.traces.length > 25) this.traces.pop();
    return trace;
  }

  private remember(trace: Trace): void {
    this.latencies.push(trace.latencyMs);
    if (this.latencies.length > 500) this.latencies.shift();
    if (this.traces.length < 25 || !trace.allowed) {
      this.traces.unshift(trace);
      if (this.traces.length > 25) this.traces.pop();
    }
  }

  private percentile(p: number): number {
    if (this.latencies.length === 0) return 0;
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return Math.round(sorted[idx] * 100) / 100;
  }

  private decide(keep: boolean, forceStrict?: boolean, forceCost?: number): Trace {
    const cfg = this.cfg;
    const now = this.timeMs;
    const id = this.seq;
    this.seq += 1;

    const tenantIndex = zipf(this.rnd, cfg.tenants, 2.2);
    const ip = 1 + Math.floor(this.rnd() * Math.max(1, cfg.ipsInPlay));
    const cost = forceCost ?? cfg.cost;
    const strict = forceStrict ?? this.rnd() < cfg.strictShare;

    const hops: TraceHop[] = [];
    let latency = 0;
    let remainingTenant = cfg.tenantRate;
    let remainingKey = cfg.keyRate;

    this.metrics.decisions += 1;

    const emit = (
      allowed: boolean,
      decidedBy: Trace['decidedBy'],
      reason: Reason,
      tier: Tier,
      retryAfterMs: number,
      note: string,
    ): Trace => {
      latency = Math.round(latency * 100) / 100;
      const status = allowed ? 200 : decidedBy === 'waf' ? 403 : decidedBy === 'gateway' && tier === 'origin' ? 503 : 429;
      const headers =
        decidedBy === 'waf'
          ? wafHeaders()
          : decidedBy === 'gateway'
            ? gatewayHeaders(cfg.gatewayPlanRps, remainingTenant, retryAfterMs)
            : decisionHeaders({
                tenantRate: cfg.tenantRate,
                keyRate: cfg.keyRate,
                remainingTenant,
                remainingKey,
                resetSec: 1,
                deny: !allowed,
                retryAfterMs,
                policyGeneration: 'bundle-20260209-4',
              });
      const trace: Trace = {
        id,
        at: Math.round(now),
        tenant: 't-' + String(tenantIndex).padStart(4, '0'),
        ip: '203.0.113.' + (ip % 250),
        cost,
        strict,
        allowed,
        decidedBy,
        reason,
        tier,
        latencyMs: latency,
        status,
        headers,
        hops: hops.concat([{ tier, decision: allowed ? 'allow' : 'deny', latencyMs: latency, note }]),
        retryAfterMs,
      };
      if (allowed) {
        this.metrics.allowed += 1;
        this.metrics.units += cost;
      } else {
        this.metrics.denied += 1;
        this.metrics.deniedBy[reason] += 1;
      }
      if (keep) this.latencies.push(latency);
      return trace;
    };

    // Tier 0: the edge. Something in front of the WAF is served by Azure; this is the first tier.
    latency += 0.25;
    if (cfg.wafEnabled) {
      const window = Math.floor(now / 300_000);
      const state = this.wafWindows.get(ip) ?? { window, count: 0, blockedUntil: 0 };
      if (state.blockedUntil > now) {
        hops.push({ tier: 'waf', decision: 'deny', latencyMs: latency, note: 'IP blocked for 15 minutes' });
        return emit(false, 'waf', 'waf_ip', 'waf', Math.max(1, state.blockedUntil - now), 'WAF per-IP rule: still in the 15-minute block');
      }
      if (state.window !== window) {
        state.window = window;
        state.count = 0;
      }
      state.count += 1;
      if (state.count > cfg.wafPerIpPer5Min) {
        state.blockedUntil = now + 900_000;
        this.wafWindows.set(ip, state);
        hops.push({ tier: 'waf', decision: 'deny', latencyMs: latency, note: 'Per-IP limit exceeded: blocked 15 minutes' });
        return emit(false, 'waf', 'waf_ip', 'waf', 900_000, 'WAF per-IP rule tripped: 403 before any origin request');
      }
      this.wafWindows.set(ip, state);
      hops.push({ tier: 'waf', decision: 'allow', latencyMs: latency, note: 'WAF managed rules pass' });
    } else {
      hops.push({ tier: 'waf', decision: 'skip', latencyMs: latency, note: 'WAF rules disabled in this lab' });
    }

    // Tier 1: the gateway, per replica, and approximate by construction.
    latency += 0.35;
    const replica = Math.floor(this.rnd() * Math.max(1, cfg.gatewayReplicas));
    const gwCell = this.gatewayCounters.get(replica) ?? {};
    this.gatewayCounters.set(replica, gwCell);
    const gw = spend(gwCell, now, 'fixedWindow', cfg.gatewayPlanRps, 1, cost);
    if (!gw.allowed) {
      hops.push({ tier: 'gateway', decision: 'deny', latencyMs: latency, note: 'Plan counter on replica ' + replica });
      return emit(false, 'gateway', 'gateway_plan', 'gateway', gw.retryAfterMs, 'Tier 1 plan limit on gateway replica ' + replica);
    }
    hops.push({
      tier: 'gateway',
      decision: 'allow',
      latencyMs: latency,
      note: 'JWT ok, plan counter on replica ' + replica,
    });

    // Tier 2: the limiter, with a lease and a pod-local cell.
    latency += 0.35;
    const podIdx = (tenantIndex * 7 + Math.floor(this.rnd() * this.servingPods)) % Math.max(1, cfg.pods);
    const pod = this.pods[podIdx] ?? {
      tenantCells: new Map<number, Cell>(),
      keyCells: new Map<string, Cell>(),
      lastRefill: new Map<number, number>(),
      skewMs: 0,
    };
    const podNow = now + pod.skewMs;
    const share = cfg.tenantRate / this.servingPods;
    const capShare = cfg.redisDown ? cfg.emergencyCapShare : 1;
    const burst = cfg.redisDown ? 1 : Math.max(1, 2 * share);

    const lastRefill = pod.lastRefill.get(tenantIndex);
    if (lastRefill === undefined || now - lastRefill >= cfg.leaseTtlMs) {
      pod.lastRefill.set(tenantIndex, now);
      if (!cfg.redisDown) {
        this.metrics.redisOps += 1;
        this.metrics.leaseRefills += 1;
        latency += 0.1;
        hops.push({ tier: 'limiter', decision: 'allow', latencyMs: latency, note: 'Lease granted from Redis (1 op)' });
      } else {
        hops.push({ tier: 'limiter', decision: 'allow', latencyMs: latency, note: 'Redis down: emergency cap, no grant' });
      }
    }

    let tenantCell = pod.tenantCells.get(tenantIndex);
    if (!tenantCell) {
      tenantCell = {};
      pod.tenantCells.set(tenantIndex, tenantCell);
    }
    const tenantDecision = spend(tenantCell, podNow, cfg.algorithm, share * capShare, burst, cost);
    remainingTenant = tenantDecision.remaining * this.servingPods;
    if (!tenantDecision.allowed) {
      hops.push({ tier: 'limiter', decision: 'deny', latencyMs: latency, note: 'Tenant budget spent on pod ' + podIdx });
      return emit(
        false,
        cfg.redisDown ? 'failopen' : 'lease',
        'tenant_budget',
        'limiter',
        tenantDecision.retryAfterMs,
        'Tenant budget exhausted on pod ' + podIdx,
      );
    }

    const keyIndex = Math.floor(this.rnd() * 4);
    const keySlot = 'k:' + tenantIndex + ':' + keyIndex;
    let keyCell = pod.keyCells.get(keySlot);
    if (!keyCell) {
      keyCell = {};
      pod.keyCells.set(keySlot, keyCell);
    }
    const keyShare = cfg.keyRate / this.servingPods;
    const keyDecision = spend(
      keyCell,
      podNow,
      cfg.algorithm,
      Math.max(0.001, keyShare * capShare),
      Math.max(1, 2 * keyShare),
      cost,
    );
    remainingKey = keyDecision.remaining * this.servingPods;
    if (!keyDecision.allowed) {
      hops.push({ tier: 'limiter', decision: 'deny', latencyMs: latency, note: 'Key cell on pod ' + podIdx });
      return emit(
        false,
        cfg.redisDown ? 'failopen' : 'lease',
        'key_rate',
        'limiter',
        keyDecision.retryAfterMs,
        'Per-key limit on pod ' + podIdx + ': a local cell, exact only to the lease',
      );
    }

    // The strict path: one round trip, and it fails closed when Redis is down.
    if (strict) {
      if (cfg.redisDown) {
        hops.push({ tier: 'limiter', decision: 'deny', latencyMs: latency, note: 'Strict route: fails closed' });
        return emit(false, 'failclosed', 'strict_closed', 'limiter', 1000, 'Strict route cannot be evaluated: fail closed, not open');
      }
      this.metrics.redisOps += 1;
      latency += cfg.redisLatencyMs + 0.4;
      let quota = pod.keyCells.get('q:' + tenantIndex);
      if (!quota) {
        quota = {};
        pod.keyCells.set('q:' + tenantIndex, quota);
      }
      const q = spend(quota, now, 'fixedWindow', cfg.tenantRate, 1, cost);
      if (!q.allowed) {
        hops.push({ tier: 'redis', decision: 'deny', latencyMs: latency, note: 'Quota window exhausted (strict)' });
        return emit(false, 'strict', 'strict_closed', 'limiter', q.retryAfterMs, 'Strict quota exhausted: exact, one round trip');
      }
      hops.push({
        tier: 'redis',
        decision: 'allow',
        latencyMs: latency,
        note: 'EVALSHA on the tenant hash tag (1 op)',
      });
    }

    latency += 0.6;
    hops.push({ tier: 'limiter', decision: 'allow', latencyMs: latency, note: 'Lease and local cells allow' });
    return emit(true, strict ? 'strict' : cfg.redisDown ? 'failopen' : 'lease', 'none', 'limiter', 0, 'Admitted');
  }
}
