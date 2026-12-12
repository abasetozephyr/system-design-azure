import { Delivery, Priority } from './types';

/**
 * Priority + delay queue: the TS twin of the per-priority intrusive linked
 * lists and the delay heap in internals.md §6. Three FIFO lanes (P0 is
 * always drained first — a P2 can never overtake a waiting P0) plus a
 * min-heap of scheduled entries keyed by `nextAttemptAt` (quiet-hours
 * deferrals and retry backoff). The `DelayQueue` in Java is the same heap.
 */

interface HeapEntry {
  at: number;
  seq: number;
  delivery: Delivery;
}

const LANE_ORDER: Priority[] = ['P0', 'P1', 'P2'];

export class PriorityDelayQueue {
  private lanes: Record<Priority, Delivery[]> = { P0: [], P1: [], P2: [] };
  private heads: Record<Priority, number> = { P0: 0, P1: 0, P2: 0 };
  private heap: HeapEntry[] = [];
  private seq = 0;
  private dlqList: Delivery[] = [];

  get readyCount(): number {
    return LANE_ORDER.reduce((sum, p) => sum + this.laneLength(p), 0);
  }

  get scheduledCount(): number {
    return this.heap.length;
  }

  get dlqCount(): number {
    return this.dlqList.length;
  }

  get total(): number {
    return this.readyCount + this.scheduledCount + this.dlqList.length;
  }

  private laneLength(p: Priority): number {
    return this.lanes[p].length - this.heads[p];
  }

  enqueue(delivery: Delivery): void {
    delivery.status = delivery.status === 'scheduled' ? 'scheduled' : 'queued';
    this.lanes[delivery.priority].push(delivery);
  }

  schedule(delivery: Delivery, atSec: number): void {
    delivery.status = 'scheduled';
    delivery.nextAttemptAt = atSec;
    this.seq += 1;
    this.heap.push({ at: atSec, seq: this.seq, delivery });
    this.bubbleUp(this.heap.length - 1);
  }

  addToDlq(delivery: Delivery): void {
    delivery.status = 'dlq';
    delivery.history.push('moved to DLQ after exhausting retries');
    this.dlqList.push(delivery);
  }

  get dlq(): Delivery[] {
    return [...this.dlqList];
  }

  /** Move every scheduled entry due at `nowSec` into its priority lane. */
  private promoteDue(nowSec: number): void {
    while (this.heap.length > 0 && this.heap[0].at <= nowSec) {
      const entry = this.popHeapTop();
      entry.delivery.status = 'queued';
      this.lanes[entry.delivery.priority].push(entry.delivery);
    }
  }

  /** Next ready delivery (highest priority lane first), or null. */
  popReady(nowSec: number): Delivery | null {
    this.promoteDue(nowSec);
    for (const priority of LANE_ORDER) {
      if (this.laneLength(priority) > 0) {
        const delivery = this.lanes[priority][this.heads[priority]];
        this.heads[priority] += 1;
        if (this.heads[priority] === this.lanes[priority].length) {
          this.lanes[priority] = [];
          this.heads[priority] = 0;
        }
        return delivery;
      }
    }
    return null;
  }

  peekReady(nowSec: number): Delivery | null {
    this.promoteDue(nowSec);
    for (const priority of LANE_ORDER) {
      if (this.laneLength(priority) > 0) return this.lanes[priority][this.heads[priority]];
    }
    return null;
  }

  /** Snapshot for the Queues page visual: lane keys and upcoming scheduled times. */
  snapshot(limit = 8): {
    lanes: Record<Priority, string[]>;
    scheduled: { key: string; atSec: number }[];
  } {
    const lanes = { P0: [] as string[], P1: [] as string[], P2: [] as string[] };
    for (const priority of LANE_ORDER) {
      lanes[priority] = this.lanes[priority]
        .slice(this.heads[priority], this.heads[priority] + limit)
        .map((d) => d.key);
    }
    const scheduled = [...this.heap]
      .sort((a, b) => a.at - b.at)
      .slice(0, limit)
      .map((e) => ({ key: e.delivery.key, atSec: e.at }));
    return { lanes, scheduled };
  }

  private comesBefore(a: HeapEntry, b: HeapEntry): boolean {
    return a.at < b.at || (a.at === b.at && a.seq < b.seq);
  }

  private bubbleUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.comesBefore(this.heap[i], this.heap[parent])) break;
      [this.heap[i], this.heap[parent]] = [this.heap[parent], this.heap[i]];
      i = parent;
    }
  }

  private popHeapTop(): HeapEntry {
    const top = this.heap[0];
    const last = this.heap.pop() as HeapEntry;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.heap.length && this.comesBefore(this.heap[left], this.heap[smallest])) {
          smallest = left;
        }
        if (right < this.heap.length && this.comesBefore(this.heap[right], this.heap[smallest])) {
          smallest = right;
        }
        if (smallest === i) break;
        [this.heap[i], this.heap[smallest]] = [this.heap[smallest], this.heap[i]];
        i = smallest;
      }
    }
    return top;
  }
}
