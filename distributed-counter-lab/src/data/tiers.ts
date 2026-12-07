export type TierId = 't0' | 't1' | 't2' | 't3';
export type RegionId = 'eu' | 'us' | 'apac' | 'usw' | 'jp';

export interface Region {
  id: RegionId;
  name: string;
  short: string;
  city: string;
}

export const REGIONS: readonly Region[] = [
  { id: 'eu', name: 'West Europe', short: 'EU', city: 'Amsterdam' },
  { id: 'us', name: 'East US 2', short: 'US-E', city: 'Virginia' },
  { id: 'apac', name: 'Southeast Asia', short: 'APAC', city: 'Singapore' },
  { id: 'usw', name: 'West US 3', short: 'US-W', city: 'Phoenix' },
  { id: 'jp', name: 'Japan East', short: 'APAC-N', city: 'Tokyo' },
];

export interface Tier {
  id: TierId;
  index: number;
  label: string;
  name: string;
  users: number;
  rpsAvg: number;
  rpsPeak: number;
  regionCount: number;
  shards: number;
  freshnessP95: number;
  description: string;
  changes: string;
}

/**
 * Scale ladder. Every tier assumes the same per-user request rate:
 * 0.1 API requests/second (one call every 10 s per active user) and a 3x
 * peak-to-average factor. Keep the derived numbers in the copy honest.
 */
export const TIERS: readonly Tier[] = [
  {
    id: 't0',
    index: 0,
    label: 'Prototype',
    name: 'Single region',
    users: 1_000,
    rpsAvg: 100,
    rpsPeak: 300,
    regionCount: 1,
    shards: 1,
    freshnessP95: 2.5,
    description:
      'One region, one counter key, dashboard polls every 2 s. Correct until the cache restarts or the region fails.',
    changes: 'The starting point: a single Redis key and no log.',
  },
  {
    id: 't1',
    index: 1,
    label: 'Log-first',
    name: 'Single region, crash-safe',
    users: 10_000,
    rpsAvg: 1_000,
    rpsPeak: 3_000,
    regionCount: 1,
    shards: 8,
    freshnessP95: 2.2,
    description:
      'Batched deltas make the counter crash-safe and replayable, but a regional outage still stops the count.',
    changes: 'Adds Event Hubs, a stream aggregator, ADX truth and a reconciler.',
  },
  {
    id: 't2',
    index: 2,
    label: 'Your baseline',
    name: '100k concurrent users',
    users: 100_000,
    rpsAvg: 10_000,
    rpsPeak: 30_000,
    regionCount: 3,
    shards: 16,
    freshnessP95: 1.8,
    description:
      'Three active regions, CRDT counters that merge concurrent increments, and an authoritative recompute from the log. Survives losing a region.',
    changes: 'Adds two regions and CRDT geo-replication. No cross-region write on the request path.',
  },
  {
    id: 't3',
    index: 3,
    label: 'Step up',
    name: '50k RPS sustained',
    users: 500_000,
    rpsAvg: 50_000,
    rpsPeak: 150_000,
    regionCount: 5,
    shards: 32,
    freshnessP95: 1.9,
    description:
      'The step up: 50k RPS sustained. Five regions, an edge tally at Front Door for sampling and cross-checks, more partitions, a bigger ADX cluster.',
    changes: 'Adds regions and edge counting. The counter shape does not change.',
  },
];

export const DEFAULT_TIER: TierId = 't2';

export const RPS_PER_USER = 0.1;
export const PEAK_FACTOR = 3;
export const RPS_PER_POD = 200;
export const MIN_REPLICAS_PER_REGION = 3;

export interface Sizing {
  pods: number;
  podsPerRegion: number;
  batchesPerSecond: number;
  eventHubTUs: number;
  partitions: number;
  rpsPerRegionPeak: number;
  batchedOpsPerShard: number;
  unbatchedOpsPerShard: number;
}

export function tierById(id: TierId): Tier {
  const tier = TIERS.find((candidate) => candidate.id === id);
  if (!tier) throw new Error(`Unknown tier: ${id}`);
  return tier;
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

export function sizingFor(tier: Tier): Sizing {
  const pods = Math.ceil(tier.rpsPeak / RPS_PER_POD);
  const podsPerRegion = Math.ceil(pods / tier.regionCount);
  const batchesPerSecond = pods; // one flush per pod per second
  const eventHubTUs = Math.max(2, Math.ceil(batchesPerSecond / 1_000));
  const partitions = Math.min(32, Math.max(8, nextPowerOfTwo(podsPerRegion)));
  const rpsPerRegionPeak = Math.ceil(tier.rpsPeak / tier.regionCount);

  return {
    pods,
    podsPerRegion,
    batchesPerSecond,
    eventHubTUs,
    partitions,
    rpsPerRegionPeak,
    batchedOpsPerShard: round(batchesPerSecond / tier.regionCount / tier.shards, 1),
    // What the same shards would absorb if the collector did not batch.
    unbatchedOpsPerShard: round(rpsPerRegionPeak / tier.shards, 0),
  };
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function formatInt(n: number): string {
  return new Intl.NumberFormat('en-US').format(n);
}

export function formatCompact(n: number): string {
  return new Intl.NumberFormat('en-US', {
    notation: 'compact',
    maximumFractionDigits: n >= 1_000_000 ? 1 : 0,
  }).format(n);
}
