import { describe, expect, it } from 'vitest';
import {
  BASELINE_INPUTS,
  DEFAULT_SHARDS,
  PEAK_RPS,
  REGIONS,
  modelShards,
  p99Latency,
  shardWeights,
} from './sharding';

describe('100k-user sharding baseline', () => {
  it('is pinned to tier 02: 30k peak RPS across three regions', () => {
    expect(PEAK_RPS).toBe(30_000);
    expect(REGIONS).toBe(3);
    expect(DEFAULT_SHARDS).toBe(16);
    const model = modelShards(BASELINE_INPUTS);
    expect(model.writesTotal).toBe(150);
    expect(model.writesPerRegion).toBe(50);
    expect(model.readKeys).toBe(48);
  });

  it('leaves the pool almost idle with 16 shards per region', () => {
    const model = modelShards(BASELINE_INPUTS);
    expect(model.maxUtilization).toBeCloseTo(0.000625, 6);
    expect(model.status).toBe('comfortable');
    expect(model.p99).toBeCloseTo(0.2, 5);
    expect(model.headroom).toBeGreaterThan(0.99);
  });

  it('shows that batching is a far bigger lever than sharding', () => {
    const batched = modelShards(BASELINE_INPUTS);
    const unbatched = modelShards({ ...BASELINE_INPUTS, batched: false });
    expect(unbatched.writesTotal / batched.writesTotal).toBe(200);
    // At 0.2 ms per op, 16 shards absorb per-request traffic comfortably,
    // but the store sees 200x more operations.
    expect(unbatched.maxUtilization).toBeCloseTo(0.125, 5);
    expect(unbatched.status).toBe('comfortable');
  });

  it('cannot put 10k RPS through one shard at 0.2 ms', () => {
    const model = modelShards({
      ...BASELINE_INPUTS,
      batched: false,
      shardsPerRegion: 1,
    });
    expect(model.maxUtilization).toBeCloseTo(2, 5);
    expect(model.status).toBe('overloaded');
    expect(model.achievedTotal).toBe(15_000); // 5k ops/s per region
    expect(model.p99).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('hot shards and read fan-out', () => {
  it('gives one shard all traffic at full skew', () => {
    const weights = shardWeights(16, 1);
    expect(weights[0]).toBe(1);
    expect(weights.slice(1).every((weight) => weight === 0)).toBe(true);

    const model = modelShards({
      ...BASELINE_INPUTS,
      batched: false,
      skew: 1,
    });
    expect(model.maxWeight).toBe(1);
    expect(model.maxUtilization).toBeCloseTo(2, 5);
  });

  it('saturates the pool when one shard takes half the traffic', () => {
    const model = modelShards({
      ...BASELINE_INPUTS,
      batched: false,
      skew: 0.5,
    });
    expect(model.maxWeight).toBeGreaterThan(0.5);
    expect(model.maxUtilization).toBeGreaterThan(0.5);
  });

  it('reduces the busiest shard as shards are added, but raises read fan-out', () => {
    const eight = modelShards({
      ...BASELINE_INPUTS,
      batched: false,
      shardsPerRegion: 8,
    });
    const thirtyTwo = modelShards({
      ...BASELINE_INPUTS,
      batched: false,
      shardsPerRegion: 32,
    });
    expect(thirtyTwo.maxUtilization).toBeLessThan(eight.maxUtilization);
    expect(thirtyTwo.readKeys).toBeGreaterThan(eight.readKeys);
  });

  it('counts three regions of shards in the fan-out', () => {
    expect(modelShards({ ...BASELINE_INPUTS, shardsPerRegion: 64 }).readKeys).toBe(
      REGIONS * 64,
    );
  });
});

describe('latency model', () => {
  it('never returns less than the service time', () => {
    expect(p99Latency(0, 2)).toBe(2);
    expect(p99Latency(0.0001, 2)).toBe(2);
  });

  it('returns infinity at or above saturation', () => {
    expect(p99Latency(1, 0.2)).toBe(Number.POSITIVE_INFINITY);
    expect(p99Latency(2, 0.2)).toBe(Number.POSITIVE_INFINITY);
  });

  it('grows as utilization approaches one', () => {
    expect(p99Latency(0.9, 1)).toBeGreaterThan(p99Latency(0.5, 1));
  });
});
