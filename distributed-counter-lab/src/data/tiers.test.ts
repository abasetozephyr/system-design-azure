import { describe, expect, it } from 'vitest';
import {
  PEAK_FACTOR,
  RPS_PER_USER,
  TIERS,
  formatCompact,
  sizingFor,
  tierById,
} from './tiers';

describe('scale tiers', () => {
  it('keeps the 100k-concurrent-user baseline internally consistent', () => {
    const baseline = tierById('t2');
    expect(baseline.users).toBe(100_000);
    expect(baseline.rpsAvg).toBe(baseline.users * RPS_PER_USER); // 10,000
    expect(baseline.rpsPeak).toBe(baseline.rpsAvg * PEAK_FACTOR); // 30,000
    expect(baseline.regionCount).toBe(3);
  });

  it('keeps the 50k-RPS step-up internally consistent', () => {
    const stepUp = tierById('t3');
    expect(stepUp.rpsAvg).toBe(50_000);
    expect(stepUp.rpsPeak).toBe(150_000);
    expect(stepUp.regionCount).toBe(5);
  });

  it('increases traffic monotonically across the ladder', () => {
    for (let i = 1; i < TIERS.length; i += 1) {
      expect(TIERS[i].rpsAvg).toBeGreaterThan(TIERS[i - 1].rpsAvg);
      expect(TIERS[i].rpsPeak).toBeGreaterThan(TIERS[i - 1].rpsPeak);
    }
  });
});

describe('derived sizing', () => {
  it('sizes the baseline at ~150 pods and 2 throughput units', () => {
    const s = sizingFor(tierById('t2'));
    expect(s.pods).toBe(150); // 30,000 peak RPS / 200 RPS per pod
    expect(s.podsPerRegion).toBe(50);
    expect(s.batchesPerSecond).toBe(150);
    expect(s.eventHubTUs).toBe(2);
    expect(s.partitions).toBe(32);
  });

  it('shows that batching removes ~99% of the counter write load', () => {
    const s = sizingFor(tierById('t2'));
    expect(s.batchedOpsPerShard).toBeLessThan(5);
    expect(s.unbatchedOpsPerShard).toBeGreaterThan(500);
  });

  it('sizes the step-up without changing the counter shape', () => {
    const s = sizingFor(tierById('t3'));
    expect(s.pods).toBe(750);
    expect(s.batchesPerSecond).toBe(750);
    expect(s.eventHubTUs).toBe(2); // 750 batches/s < 1,000 events/s per TU
    expect(s.partitions).toBe(32);
  });
});

describe('formatting', () => {
  it('formats large counts compactly', () => {
    expect(formatCompact(100_000)).toBe('100K');
    expect(formatCompact(50_000)).toBe('50K');
  });
});
