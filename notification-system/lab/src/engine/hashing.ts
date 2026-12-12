import { hash32 } from './rng';

/**
 * Consistent-hash ring with virtual nodes: the TS twin of the Java
 * `ConsistentHashRing` in internals.md §4. `lookup(key)` walks clockwise
 * from the key's position to the first virtual node; adding or removing a
 * node moves roughly 1/N of the keys, not all of them.
 */
export class ConsistentHashRing {
  private ring = new Map<number, string>(); // position -> node id
  private sorted: number[] = [];
  private readonly vnodesPerNode: number;

  constructor(vnodesPerNode = 128) {
    this.vnodesPerNode = vnodesPerNode;
  }

  get nodeCount(): number {
    return new Set(this.ring.values()).size;
  }

  addNode(nodeId: string): void {
    for (let i = 0; i < this.vnodesPerNode; i += 1) {
      const pos = hash32(`${nodeId}#${i}`);
      this.ring.set(pos, nodeId);
    }
    this.sorted = [...this.ring.keys()].sort((a, b) => a - b);
  }

  removeNode(nodeId: string): void {
    for (const [pos, owner] of this.ring) {
      if (owner === nodeId) this.ring.delete(pos);
    }
    this.sorted = [...this.ring.keys()].sort((a, b) => a - b);
  }

  lookup(key: string): string {
    if (this.sorted.length === 0) throw new Error('lookup on an empty ring');
    const pos = hash32(key);
    // Binary search for the first position >= pos, wrapping to the start.
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.sorted[mid] < pos) lo = mid + 1;
      else hi = mid;
    }
    const at = lo === this.sorted.length ? 0 : lo;
    return this.ring.get(this.sorted[at]) as string;
  }

  /** Keys per node, for balance checks in the lab and the tests. */
  distribution(keys: Iterable<string>): Map<string, number> {
    const counts = new Map<string, number>();
    for (const key of keys) {
      const owner = this.lookup(key);
      counts.set(owner, (counts.get(owner) ?? 0) + 1);
    }
    return counts;
  }
}
