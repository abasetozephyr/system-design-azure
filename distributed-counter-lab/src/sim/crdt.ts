/**
 * State-based CRDT counters, the algebra the whole design rests on.
 *
 * A G-Counter (grow-only) is a vector with one slot per replica:
 *   increment(c, "eu", 3)  ->  c.eu += 3
 *   merge(a, b)            ->  max per slot
 *   value(c)               ->  sum of slots
 *
 * merge is commutative, associative and idempotent, so replicas that have
 * seen the same set of updates converge without coordinating, and replaying
 * an update can never double-count it.
 */

export type ReplicaId = string;
export type GCounter = Record<string, number>;

export function emptyCounter(ids: readonly ReplicaId[]): GCounter {
  const counter: GCounter = {};
  for (const id of ids) counter[id] = 0;
  return counter;
}

export function increment(counter: GCounter, id: ReplicaId, by = 1): GCounter {
  if (!Number.isFinite(by) || by < 0) {
    throw new Error('A G-Counter can only grow: increments must be finite and non-negative.');
  }
  return { ...counter, [id]: (counter[id] ?? 0) + by };
}

export function merge(a: GCounter, b: GCounter): GCounter {
  const out: GCounter = { ...a };
  for (const [id, count] of Object.entries(b)) {
    out[id] = Math.max(out[id] ?? 0, count);
  }
  return out;
}

export function mergeAll(counters: readonly GCounter[]): GCounter {
  return counters.reduce<GCounter>((acc, counter) => merge(acc, counter), {});
}

export function value(counter: GCounter): number {
  return Object.values(counter).reduce((sum, count) => sum + count, 0);
}

export function equal(a: GCounter, b: GCounter): boolean {
  const ids = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const id of ids) {
    if ((a[id] ?? 0) !== (b[id] ?? 0)) return false;
  }
  return true;
}

/**
 * True when every slot of `b` is already included in `a`. Merging `b` into
 * `a` is a no-op exactly when `a` dominates `b`. This is what makes a
 * duplicate safe to replay, and what stops one from being used as a catch-up
 * across a partition.
 */
export function dominates(a: GCounter, b: GCounter): boolean {
  for (const [id, count] of Object.entries(b)) {
    if ((a[id] ?? 0) < count) return false;
  }
  return true;
}

export interface PNCounter {
  p: GCounter; // increments
  n: GCounter; // decrements
}

export function emptyPN(ids: readonly ReplicaId[]): PNCounter {
  return { p: emptyCounter(ids), n: emptyCounter(ids) };
}

export function pnAdd(counter: PNCounter, id: ReplicaId, by: number): PNCounter {
  if (!Number.isFinite(by)) throw new Error('PN-Counter deltas must be finite.');
  return by >= 0
    ? { p: increment(counter.p, id, by), n: counter.n }
    : { p: counter.p, n: increment(counter.n, id, -by) };
}

export function pnMerge(a: PNCounter, b: PNCounter): PNCounter {
  return { p: merge(a.p, b.p), n: merge(a.n, b.n) };
}

export function pnMergeAll(counters: readonly PNCounter[]): PNCounter {
  return counters.reduce<PNCounter>(
    (acc, counter) => pnMerge(acc, counter),
    { p: {}, n: {} },
  );
}

export function pnValue(counter: PNCounter): number {
  return value(counter.p) - value(counter.n);
}

export function pnEqual(a: PNCounter, b: PNCounter): boolean {
  return equal(a.p, b.p) && equal(a.n, b.n);
}
