import { hash32 } from './rng';

/**
 * Bounded idempotency store: an access-order LRU, the TS twin of the Java
 * `LinkedHashMap` with `accessOrder = true` in internals.md §3. A `Map`
 * preserves insertion order, so delete-then-set on touch keeps the most
 * recently used key last and eviction removes the first key — O(1) either way.
 *
 * The bound is the point: an unbounded dedup table grows forever. Keys that
 * fall out of the window can be accepted a second time, which is why the
 * design pairs this with a durable ledger (system-design.md §12).
 */
export class DedupStore {
  private readonly map = new Map<string, true>();
  readonly capacity: number;

  constructor(capacity: number) {
    if (capacity < 1) throw new Error('dedup capacity must be >= 1');
    this.capacity = capacity;
  }

  get size(): number {
    return this.map.size;
  }

  /** Returns true the first time a key is seen (accept it), false for duplicates. */
  checkAndAdd(key: string): boolean {
    if (this.map.has(key)) {
      // Touch: move to the most-recent end.
      this.map.delete(key);
      this.map.set(key, true);
      return false;
    }
    this.map.set(key, true);
    if (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value as string;
      this.map.delete(oldest);
    }
    return true;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Keys oldest-first, for the Internals page visual. */
  keysOldestFirst(): string[] {
    return [...this.map.keys()];
  }
}

/**
 * Bloom filter: a probabilistic pre-filter in front of the exact store.
 * `mayContain` can false-positive (cost: one wasted exact lookup) but never
 * false-negative. internals.md §3 covers when each layer earns its place.
 */
export class BloomFilter {
  private readonly bits: Uint8Array;
  private readonly hashCount: number;
  readonly bitCount: number;

  constructor(bitCount = 1 << 16, hashCount = 4) {
    this.bitCount = bitCount;
    this.hashCount = hashCount;
    this.bits = new Uint8Array(Math.ceil(bitCount / 8));
  }

  private positions(key: string): number[] {
    const h1 = hash32(key);
    const h2 = hash32(`#${key}`) | 1;
    const out: number[] = [];
    for (let i = 0; i < this.hashCount; i += 1) {
      out.push((h1 + i * h2) % this.bitCount);
    }
    return out;
  }

  add(key: string): void {
    for (const pos of this.positions(key)) {
      this.bits[pos >> 3] |= 1 << (pos & 7);
    }
  }

  mayContain(key: string): boolean {
    return this.positions(key).every((pos) => (this.bits[pos >> 3] & (1 << (pos & 7))) !== 0);
  }
}
