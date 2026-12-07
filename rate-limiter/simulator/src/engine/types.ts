export type Algorithm = 'gcra' | 'tokenBucket' | 'slidingWindowCounter' | 'fixedWindow';

export type Tier = 'waf' | 'gateway' | 'limiter' | 'origin' | 'none';

export type Reason =
  | 'none'
  | 'waf_ip'
  | 'gateway_plan'
  | 'tenant_budget'
  | 'key_rate'
  | 'strict_closed'
  | 'origin_overloaded';

export interface Config {
  /** Decisions per second the fleet is asked for. The lab runs up to 8000 so it stays responsive. */
  rps: number;
  /** 0 = smooth arrivals, 1 = bursty (clumped) arrivals. */
  burstiness: number;
  pods: number;
  gatewayReplicas: number;
  /** Plan limit enforced per gateway replica, in units per second. */
  gatewayPlanRps: number;
  /** Contracted tenant rate, in units per second, across the fleet. */
  tenantRate: number;
  /** Per API key rate, in units per second (enforced by the pod-local cell). */
  keyRate: number;
  cost: number;
  algorithm: Algorithm;
  leaseTtlMs: number;
  redisLatencyMs: number;
  clockSkewMs: number;
  strictShare: number;
  wafEnabled: boolean;
  wafPerIpPer5Min: number;
  originConcurrency: number;
  /** Distinct caller IPs in play. Few IPs at high load is what an attack looks like. */
  ipsInPlay: number;
  tenants: number;
  redisDown: boolean;
  emergencyCapShare: number;
}

export interface TraceHop {
  tier: string;
  decision: 'allow' | 'deny' | 'skip';
  latencyMs: number;
  note: string;
}

export interface Trace {
  id: number;
  at: number;
  tenant: string;
  ip: string;
  cost: number;
  strict: boolean;
  allowed: boolean;
  decidedBy: 'lease' | 'strict' | 'gateway' | 'waf' | 'failopen' | 'failclosed';
  reason: Reason;
  tier: Tier;
  latencyMs: number;
  status: number;
  headers: string[];
  hops: TraceHop[];
  retryAfterMs: number;
}

export interface Metrics {
  decisions: number;
  allowed: number;
  denied: number;
  units: number;
  deniedBy: Record<Reason, number>;
  redisOps: number;
  leaseRefills: number;
  failedOpenUnits: number;
  originRejected: number;
}

export interface TickRow {
  t: number;
  decisions: number;
  allowed: number;
  denied: number;
  redisOps: number;
  originRequests: number;
  p99: number;
  overUnits: number;
}
