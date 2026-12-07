import { describe, expect, it } from 'vitest';
import {
  dominates,
  emptyCounter,
  equal,
  increment,
  merge,
  mergeAll,
  pnAdd,
  pnMergeAll,
  pnValue,
  value,
} from './crdt';

const IDS = ['eu', 'us', 'apac'] as const;

function replicaA() {
  let c = emptyCounter(IDS);
  c = increment(c, 'eu', 7);
  c = increment(c, 'eu', 5);
  return c; // { eu: 12, us: 0, apac: 0 }
}

function replicaB() {
  let c = emptyCounter(IDS);
  c = increment(c, 'us', 3);
  return c; // { eu: 0, us: 3, apac: 0 }
}

function replicaC() {
  let c = emptyCounter(IDS);
  c = increment(c, 'apac', 20);
  return c;
}

describe('G-Counter merge algebra', () => {
  it('combines disjoint increments without losing any', () => {
    const merged = mergeAll([replicaA(), replicaB(), replicaC()]);
    expect(value(merged)).toBe(12 + 3 + 20);
    expect(merged).toEqual({ eu: 12, us: 3, apac: 20 });
  });

  it('is commutative', () => {
    const a = replicaA();
    const b = replicaB();
    expect(merge(a, b)).toEqual(merge(b, a));
  });

  it('is associative', () => {
    const a = replicaA();
    const b = replicaB();
    const c = replicaC();
    expect(merge(merge(a, b), c)).toEqual(merge(a, merge(b, c)));
  });

  it('is idempotent, so a replayed delta cannot double-count', () => {
    const a = replicaA();
    const b = replicaB();
    const once = merge(a, b);
    const twice = merge(merge(a, b), b);
    expect(twice).toEqual(once);
    expect(value(twice)).toBe(value(once));
  });

  it('distinguishes a duplicate from a catch-up', () => {
    const base = emptyCounter(IDS);
    const ahead = increment(base, 'eu', 5);
    expect(dominates(ahead, base)).toBe(true);
    expect(dominates(base, ahead)).toBe(false);
    expect(dominates(merge(ahead, base), ahead)).toBe(true);
  });

  it('never decreases when a stale state arrives', () => {
    const fresh = merge(replicaA(), replicaB());
    const stale = replicaA();
    expect(value(merge(fresh, stale))).toBe(value(fresh));
  });

  it('does not mutate its inputs', () => {
    const a = replicaA();
    const before = { ...a };
    merge(a, replicaB());
    expect(a).toEqual(before);
  });

  it('converges after a partition heals, with concurrent writes on both sides', () => {
    // Partition: EU writes 1,000 locally while US writes 500 locally.
    const eu = increment(emptyCounter(IDS), 'eu', 1_000);
    const us = increment(emptyCounter(IDS), 'us', 500);

    // Each side only knows itself while partitioned.
    expect(value(eu)).toBe(1_000);
    expect(value(us)).toBe(500);

    // Heal: both states are exchanged and merged in either order.
    const healed = merge(eu, us);
    expect(value(healed)).toBe(1_500);
    expect(equal(merge(healed, eu), healed)).toBe(true);
    expect(equal(merge(healed, us), healed)).toBe(true);
  });

  it('rejects negative G-Counter increments', () => {
    expect(() => increment(emptyCounter(IDS), 'eu', -1)).toThrow(/non-negative/);
  });
});

describe('PN-Counter', () => {
  it('supports decrements and merges both vectors', () => {
    let a = { p: emptyCounter(IDS), n: emptyCounter(IDS) };
    a = pnAdd(a, 'eu', 100);
    a = pnAdd(a, 'eu', -30);

    let b = { p: emptyCounter(IDS), n: emptyCounter(IDS) };
    b = pnAdd(b, 'us', 50);
    b = pnAdd(b, 'us', -10);

    expect(pnValue(a)).toBe(70);
    expect(pnValue(b)).toBe(40);
    expect(pnValue(pnMergeAll([a, b]))).toBe(110);
  });

  it('can converge to a negative value, which is why it is wrong for balances', () => {
    let a = { p: emptyCounter(IDS), n: emptyCounter(IDS) };
    a = pnAdd(a, 'eu', -500); // allowed by the data type
    expect(pnValue(a)).toBe(-500);
  });
});
