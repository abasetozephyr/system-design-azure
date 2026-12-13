import { CITY } from './city';
import { distance, type Point } from './types';

export interface RoadNode { id: number; pos: Point; }
export interface RoadEdge { a: number; b: number; speed: number; traffic: number; }

/**
 * A small Manhattan-ish road graph over the lab city: a grid of nodes every
 * 100 units, edges between neighbours. Travel time = Dijkstra over edge
 * lengths / (speed × traffic). Production uses contraction hierarchies;
 * the lab keeps Dijkstra so the invariant "routed ≥ straight-line" is checkable.
 */
export class RoadGraph {
  readonly nodes: RoadNode[] = [];
  private edges: RoadEdge[] = [];
  private adj = new Map<number, { to: number; w: number }[]>();
  private gridW = 11; // 0..10 columns at 100-unit spacing

  constructor() {
    const spacing = 100;
    for (let r = 0; r <= 6; r += 1) {
      for (let c = 0; c <= 10; c += 1) {
        const id = r * this.gridW + c;
        this.nodes.push({ id, pos: { x: c * spacing, y: r * spacing } });
      }
    }
    const link = (a: number, b: number) => {
      const e = { a, b, speed: 42, traffic: 1 };
      this.edges.push(e);
      const w = () => distance(this.nodes[a].pos, this.nodes[b].pos) / (e.speed * e.traffic);
      this.pushAdj(a, { to: b, w: w() });
      this.pushAdj(b, { to: a, w: w() });
    };
    for (let r = 0; r <= 6; r += 1) {
      for (let c = 0; c <= 10; c += 1) {
        const id = r * this.gridW + c;
        if (c < 10) link(id, id + 1);
        if (r < 6) link(id, id + this.gridW);
      }
    }
  }

  private pushAdj(from: number, e: { to: number; w: number }) {
    let list = this.adj.get(from);
    if (!list) { list = []; this.adj.set(from, list); }
    list.push(e);
  }

  setTraffic(factor: number): void {
    // Rebuild weights with a global live-traffic factor (rain, rush hour).
    this.adj.clear();
    for (const e of this.edges) {
      e.traffic = factor;
      const w = distance(this.nodes[e.a].pos, this.nodes[e.b].pos) / (e.speed * e.traffic);
      this.pushAdj(e.a, { to: e.b, w });
      this.pushAdj(e.b, { to: e.a, w });
    }
  }

  nearestNode(p: Point): number {
    let best = 0, bestD = Infinity;
    for (const n of this.nodes) {
      const d = distance(n.pos, p);
      if (d < bestD) { bestD = d; best = n.id; }
    }
    return best;
  }

  /** Dijkstra travel seconds between two points (snapped to nearest nodes). */
  travelSec(a: Point, b: Point): number {
    const src = this.nearestNode(a);
    const dst = this.nearestNode(b);
    const distMap = new Map<number, number>();
    const done = new Set<number>();
    distMap.set(src, 0);
    // simple array-as-heap for lab scale
    const heap: [number, number][] = [[0, src]];
    while (heap.length) {
      let mi = 0;
      for (let i = 1; i < heap.length; i += 1) if (heap[i][0] < heap[mi][0]) mi = i;
      const [d, u] = heap.splice(mi, 1)[0];
      if (done.has(u)) continue;
      done.add(u);
      if (u === dst) break;
      const du = distMap.get(u) ?? Infinity;
      for (const e of this.adj.get(u) ?? []) {
        const nd = du + e.w;
        if (nd < (distMap.get(e.to) ?? Infinity)) {
          distMap.set(e.to, nd);
          heap.push([nd, e.to]);
        }
      }
      void d;
    }
    return distMap.get(dst) ?? Infinity;
  }

  /** Highway-ish vertical arterials used by the map drawing. */
  arterials(): { a: Point; b: Point }[] {
    return [
      { a: { x: 300, y: 0 }, b: { x: 300, y: CITY.height } },
      { a: { x: 700, y: 0 }, b: { x: 700, y: CITY.height } },
      { a: { x: 0, y: 350 }, b: { x: CITY.width, y: 350 } },
    ];
  }
}
