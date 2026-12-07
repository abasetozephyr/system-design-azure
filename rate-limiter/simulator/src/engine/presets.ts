import type { Config } from './types';

/** The defaults are the design: 2,000/s contract, 2,400/s demand, a 5% strict share. */
export const DEFAULTS: Config = {
  rps: 2400,
  burstiness: 0.3,
  pods: 12,
  gatewayReplicas: 4,
  gatewayPlanRps: 1000,
  tenantRate: 2000,
  keyRate: 120,
  cost: 1,
  algorithm: 'gcra',
  leaseTtlMs: 2000,
  redisLatencyMs: 1.5,
  clockSkewMs: 0,
  strictShare: 0.05,
  wafEnabled: true,
  wafPerIpPer5Min: 1000,
  originConcurrency: 60,
  ipsInPlay: 20000,
  tenants: 40,
  redisDown: false,
  emergencyCapShare: 0.3,
};

export interface Preset {
  id: string;
  name: string;
  summary: string;
  patch: Partial<Config>;
}

export const PRESETS: Preset[] = [
  {
    id: 'steady',
    name: 'Steady fleet',
    summary: '2,400 decisions/s against a 2,000/s contract: the limiter denies the excess and the origin never sees it.',
    patch: { ...DEFAULTS },
  },
  {
    id: 'burst',
    name: 'Burst at the boundary',
    summary: 'A fixed window at 100/s per key, with demand just under the limit: watch the boundary admit twice the limit.',
    patch: { ...DEFAULTS, algorithm: 'fixedWindow', keyRate: 100, rps: 1600, tenantRate: 4000, strictShare: 0.02 },
  },
  {
    id: 'gateway',
    name: 'Tier-1 illusion',
    summary: 'Ten gateway replicas each counting the same "plan": the fleet admits ten times the limit until tier 2 stops it.',
    patch: { ...DEFAULTS, gatewayReplicas: 10, gatewayPlanRps: 300, tenantRate: 3000, rps: 3600 },
  },
  {
    id: 'strict',
    name: 'Strict customers',
    summary: 'Every request is on a money route, so every decision pays a Redis round trip — and every quota is exact.',
    patch: { ...DEFAULTS, strictShare: 0.6, redisLatencyMs: 1.5, rps: 2400 },
  },
  {
    id: 'outage',
    name: 'Redis outage',
    summary: 'The counter store is gone: leases keep serving, strict routes fail closed, and the cap bounds what is admitted.',
    patch: { ...DEFAULTS, redisDown: true, rps: 2400 },
  },
  {
    id: 'attack',
    name: 'Attack at the edge',
    summary: '20 IPs at 8,000/s: the per-IP WAF rule is what stops it, and nothing past the edge is billable.',
    patch: { ...DEFAULTS, rps: 8000, burstiness: 1, ipsInPlay: 20, tenantRate: 6000, gatewayPlanRps: 3000 },
  },
  {
    id: 'whale',
    name: 'Whale tenant',
    summary: 'Four tenants, one of them most of the traffic: fairness is a tenant budget, not a per-key limit.',
    patch: { ...DEFAULTS, tenants: 4, burstiness: 0.8, rps: 4000, tenantRate: 3500 },
  },
  {
    id: 'wide',
    name: 'Many small tenants',
    summary: '400 tenants, most of them idle: the cost is in the cells, not in the requests, and no tenant can borrow another’s.',
    patch: { ...DEFAULTS, tenants: 400, burstiness: 0.2, rps: 3000, tenantRate: 2600 },
  },
];
