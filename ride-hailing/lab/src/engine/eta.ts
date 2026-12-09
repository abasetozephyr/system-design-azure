/**
 * The router: one Dijkstra from the rider, not fifty from the drivers.
 *
 * That inversion is the design's cheapest trick: a dispatch decision needs the
 * cost from one pickup to many cars, so the search runs once from the pickup
 * and every car reads the same cost array. Routing fifty candidates separately
 * would be fifty times the work for the same answer.
 *
 * A city production router would be a contraction hierarchy over this same
 * graph with turn costs; the lab keeps plain Dijkstra because the graph is 425
 * nodes and the shape of the answer is what matters here.
 */
import { CITY, NODE_COLS, NODE_ROWS, nodeAt, nearestNode } from './city';
import type { Point } from './types';

interface Edge {
  to: number;
  meters: number;
  sec: number;
}

/** A tiny binary heap: enough for Dijkstra on 425 nodes, no dependency. */
class Heap {
  private ids: number[] = [];
  private keys: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  push(id: number, key: number): void {
    this.ids.push(id);
    this.keys.push(key);
    let i = this.ids.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.keys[parent] <= this.keys[i]) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  pop(): { id: number; key: number } | null {
    if (this.ids.length === 0) return null;
    const top = { id: this.ids[0], key: this.keys[0] };
    const lastId = this.ids.pop() as number;
    const lastKey = this.keys.pop() as number;
    if (this.ids.length > 0) {
      this.ids[0] = lastId;
      this.keys[0] = lastKey;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.ids.length && this.keys[left] < this.keys[smallest]) smallest = left;
        if (right < this.ids.length && this.keys[right] < this.keys[smallest]) smallest = right;
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    const id = this.ids[a];
    this.ids[a] = this.ids[b];
    this.ids[b] = id;
    const key = this.keys[a];
    this.keys[a] = this.keys[b];
    this.keys[b] = key;
  }
}

export class CityRouter {
  readonly adjacency: Edge[][];
  private cache = new Map<number, Float64Array>();

  constructor() {
    const count = NODE_COLS * NODE_ROWS;
    this.adjacency = Array.from({ length: count }, () => [] as Edge[]);

    const link = (a: number, b: number, speed: number) => {
      const pa = nodeAt(a);
      const pb = nodeAt(b);
      const meters = Math.hypot(pa.x - pb.x, pa.y - pb.y);
      const sec = meters / ((speed * 1000) / 3600);
      this.adjacency[a].push({ to: b, meters, sec });
      this.adjacency[b].push({ to: a, meters, sec });
    };

    for (let row = 0; row < NODE_ROWS; row += 1) {
      for (let col = 0; col < NODE_COLS; col += 1) {
        const id = row * NODE_COLS + col;
        if (col + 1 < NODE_COLS) {
          link(id, id + 1, col % 4 === 0 || row % 4 === 0 ? 45 : 25);
        }
        if (row + 1 < NODE_ROWS) {
          link(id, id + NODE_COLS, col % 4 === 0 || row % 4 === 0 ? 45 : 25);
        }
      }
    }
  }

  /** Seconds from one node to every other, by Dijkstra with a binary heap. */
  fromNode(source: number): Float64Array {
    const cached = this.cache.get(source);
    if (cached) return cached;

    const dist = new Float64Array(this.adjacency.length).fill(Number.POSITIVE_INFINITY);
    const seen = new Uint8Array(this.adjacency.length);
    const heap = new Heap();
    dist[source] = 0;
    heap.push(source, 0);

    while (heap.size > 0) {
      const top = heap.pop();
      if (!top) break;
      const node = top.id;
      if (seen[node]) continue;
      seen[node] = 1;
      for (const edge of this.adjacency[node]) {
        const next = dist[node] + edge.sec;
        if (next < dist[edge.to]) {
          dist[edge.to] = next;
          heap.push(edge.to, next);
        }
      }
    }

    // A city with 425 nodes has one cache entry per node: 425 × 425 floats is
    // 1.4 MB, so the whole router's answer space fits in memory.
    if (this.cache.size > 600) this.cache.clear();
    this.cache.set(source, dist);
    return dist;
  }

  /** Seconds from a point to every intersection: one search, many readers. */
  etasFrom(p: Point): Float64Array {
    return this.fromNode(nearestNode(p));
  }

  eta(from: Point, to: Point): number {
    const source = nearestNode(from);
    const target = nearestNode(to);
    return this.fromNode(source)[target] + this.walk(from, to);
  }

  /**
   * The walk to and from the nearest intersection is real: a kerb-to-kerb
   * ETA of zero is the classic "why is my driver 40 m away and 3 minutes
   * out" bug.
   */
  private walk(from: Point, to: Point): number {
    const a = nodeAt(nearestNode(from));
    const b = nodeAt(nearestNode(to));
    const meters = Math.hypot(from.x - a.x, from.y - a.y) + Math.hypot(to.x - b.x, to.y - b.y);
    return meters / ((25 * 1000) / 3600);
  }

  /** The polyline of a route, from the origin to the destination. */
  route(from: Point, to: Point): Point[] {
    const source = nearestNode(from);
    const target = nearestNode(to);
    const dist = this.fromNode(source);
    const nodes: Point[] = [];
    let node = target;
    let guard = 0;
    while (node !== source && guard < 400) {
      nodes.push(nodeAt(node));
      let best = -1;
      let bestSec = Number.POSITIVE_INFINITY;
      for (const edge of this.adjacency[node]) {
        // Walk back along whichever neighbour the cost array says we came from.
        const candidate = dist[edge.to] + edge.sec;
        if (Math.abs(candidate - dist[node]) < 1e-6 && edge.to !== node && bestSec > dist[edge.to]) {
          bestSec = dist[edge.to];
          best = edge.to;
        }
      }
      if (best < 0) break;
      node = best;
      guard += 1;
    }
    nodes.push(nodeAt(source));
    nodes.reverse();
    return [from, ...nodes, to];
  }

  /** Trip duration in seconds, including a 12% allowance for traffic. */
  tripSeconds(from: Point, to: Point): number {
    const seconds = this.eta(from, to) * 1.12;
    return Math.max(120, Math.min(4 * 3600, seconds));
  }

  get nodeCount(): number {
    return this.adjacency.length;
  }

  get edgeCount(): number {
    return this.adjacency.reduce((sum, edges) => sum + edges.length, 0) / 2;
  }

  get extent(): { width: number; height: number } {
    return { width: CITY.width, height: CITY.height };
  }
}
