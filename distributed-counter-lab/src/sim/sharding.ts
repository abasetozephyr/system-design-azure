import { RPS_PER_POD, tierById } from '../data/tiers';

/**
 * This lab is pinned to the 100k baseline (tier 02): 30k peak RPS across three
 * regions. There is deliberately no peak or region slider — the step-up tier
 * lives on the architecture map, and a lab with one fixed premise is easier to
 * reason about than one with two hidden free variables.
 */
export const BASELINE_TIER = tierById('t2');
export const PEAK_RPS = BASELINE_TIER.rpsPeak;
export const REGIONS = BASELINE_TIER.regionCount;
export const DEFAULT_SHARDS = 16;

export interface ShardInputs {
  shardsPerRegion: number;
  /** Cost of one atomic counter operation, in milliseconds. */
  serviceMs: number;
  /** 0 = perfectly uniform, 1 = one shard takes all traffic. */
  skew: number;
  /** Batch one write per pod per second instead of one per request. */
  batched: boolean;
}

export const BASELINE_INPUTS: ShardInputs = {
  shardsPerRegion: DEFAULT_SHARDS,
  serviceMs: 0.2,
  skew: 0,
  batched: true,
};

export type ShardStatus = 'comfortable' | 'hot' | 'overloaded';

export interface ShardModel {
  shardsPerRegion: number;
  writesTotal: number;
  writesPerRegion: number;
  maxWeight: number;
  writesPerShard: number[];
  utilization: number[];
  maxUtilization: number;
  p99: number;
  achievedTotal: number;
  readKeys: number;
  headroom: number;
  status: ShardStatus;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Traffic weights for a pool of N shards. At skew 0 every shard gets 1/N.
 * At skew 1 shard 0 gets everything. This models a hot tenant or route.
 */
export function shardWeights(shards: number, skew: number): number[] {
  const n = Math.max(1, Math.round(shards));
  const s = Math.min(1, Math.max(0, skew));
  if (n === 1) return [1];

  const base = 1 / n;
  const hot = base + s * (1 - base);
  const rest = (1 - hot) / (n - 1);
  return [hot, ...Array.from({ length: n - 1 }, () => rest)];
}

/**
 * M/M/1 p99 sojourn time. A teaching approximation, not a Redis benchmark:
 * the shape is what matters, not the absolute number.
 */
export function p99Latency(utilization: number, serviceMs: number): number {
  if (utilization >= 1) return Number.POSITIVE_INFINITY;
  const rho = Math.max(utilization, 0.001);
  return Math.max(serviceMs, (serviceMs * Math.log(100 * rho)) / (1 - rho));
}

export function modelShards(inputs: ShardInputs): ShardModel {
  const shardsPerRegion = clampInt(inputs.shardsPerRegion, 1, 64);
  const serviceMs = Math.min(10, Math.max(0.02, inputs.serviceMs));
  const serviceSec = serviceMs / 1_000;

  // Batched mode sends one message per pod per second; unbatched mode sends
  // one counter write per request. That ratio is the biggest lever in the lab.
  const writesTotal = inputs.batched
    ? Math.ceil(PEAK_RPS / RPS_PER_POD)
    : PEAK_RPS;
  const writesPerRegion = writesTotal / REGIONS;
  const weights = shardWeights(shardsPerRegion, inputs.skew);
  const writesPerShard = weights.map((weight) => writesPerRegion * weight);
  const utilization = writesPerShard.map((writes) => writes * serviceSec);
  const maxUtilization = Math.max(...utilization);
  const p99 = Math.max(
    ...utilization.map((rho) => p99Latency(rho, serviceMs)),
  );
  const maxWeight = Math.max(...weights);

  // The pool can sustain 1 / (s * maxWeight) writes per region before its
  // hottest shard saturates, regardless of headroom on the other shards.
  const capacityTotal = (1 / serviceSec / maxWeight) * REGIONS;

  const status: ShardStatus =
    maxUtilization >= 1
      ? 'overloaded'
      : maxUtilization >= 0.75
        ? 'hot'
        : 'comfortable';

  return {
    shardsPerRegion,
    writesTotal,
    writesPerRegion,
    maxWeight,
    writesPerShard,
    utilization,
    maxUtilization,
    p99,
    achievedTotal: Math.min(writesTotal, capacityTotal),
    readKeys: REGIONS * shardsPerRegion,
    headroom: Math.max(0, 1 - maxUtilization),
    status,
  };
}
