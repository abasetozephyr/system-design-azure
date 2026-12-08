/**
 * A fixed-size latency histogram. Values are microseconds.
 *
 * The point of showing percentiles from a small ring buffer rather than a mean:
 * a trading system is judged by its worst millisecond, and a mean hides the
 * pause, the GC-free claim being false, or the one command that waited behind
 * a snapshot.
 */
export class LatencyHistogram {
  private values: number[] = [];
  private cursor = 0;

  constructor(private readonly capacity = 512) {}

  record(value: number): void {
    if (!Number.isFinite(value)) return;
    if (this.values.length < this.capacity) {
      this.values.push(value);
    } else {
      this.values[this.cursor] = value;
    }
    this.cursor = (this.cursor + 1) % this.capacity;
  }

  get count(): number {
    return this.values.length;
  }

  get mean(): number {
    if (this.values.length === 0) return 0;
    let total = 0;
    for (const value of this.values) total += value;
    return total / this.values.length;
  }

  percentile(p: number): number {
    if (this.values.length === 0) return 0;
    const sorted = [...this.values].sort((a, b) => a - b);
    const at = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
    return sorted[at];
  }

  reset(): void {
    this.values = [];
    this.cursor = 0;
  }
}
