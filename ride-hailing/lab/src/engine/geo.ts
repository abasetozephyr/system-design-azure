/**
 * Three spatial indexes over the same points, so the lab can measure them
 * rather than argue about them.
 *
 * - `GridIndex` is the dispatch index: uniform cells, one map write per
 *   position update, ring search with an early stop.
 * - `QuadTree` is the index a country-scale "places" dataset would use:
 *   adaptive cells, O(log n) insert, deep in a dense core.
 * - `HexIndex` is the index the pricing and forecasting layers use: uniform
 *   neighbours, no corner artefacts, a k-ring that is a true distance ring.
 */
import { CITY, distance } from './city';
import type { Point } from './types';

export interface IndexedPoint {
  id: number;
  pos: Point;
}

export interface QueryStats {
  ids: number[];
  /** Points the index actually had to look at. */
  scanned: number;
  /** Cells (or nodes) the query touched. */
  cells: number;
}

/**
 * A uniform grid. `upsert` is O(1) and that is the whole point: 2.5M position
 * updates a second cannot afford a tree rebalance, and they do not need one.
 */
export class GridIndex {
  readonly cellSize: number;
  private places = new Map<number, { pos: Point; cell: string }>();
  private cells = new Map<string, Set<number>>();

  constructor(cellSize: number) {
    this.cellSize = cellSize;
  }

  private key(p: Point): string {
    return `${Math.floor(p.x / this.cellSize)}:${Math.floor(p.y / this.cellSize)}`;
  }

  upsert(id: number, pos: Point): void {
    const existing = this.places.get(id);
    const key = this.key(pos);
    if (existing) {
      if (existing.cell !== key) {
        this.cells.get(existing.cell)?.delete(id);
        this.addToCell(id, key);
      }
      existing.pos = pos;
      existing.cell = key;
      return;
    }
    this.places.set(id, { pos, cell: key });
    this.addToCell(id, key);
  }

  remove(id: number): void {
    const existing = this.places.get(id);
    if (!existing) return;
    this.cells.get(existing.cell)?.delete(id);
    this.places.delete(id);
  }

  private addToCell(id: number, key: string): void {
    let set = this.cells.get(key);
    if (!set) {
      set = new Set<number>();
      this.cells.set(key, set);
    }
    set.add(id);
  }

  /** Every point within `radius`, with what it cost to find them. */
  query(centre: Point, radius: number): QueryStats {
    const size = this.cellSize;
    const minCol = Math.floor((centre.x - radius) / size);
    const maxCol = Math.floor((centre.x + radius) / size);
    const minRow = Math.floor((centre.y - radius) / size);
    const maxRow = Math.floor((centre.y + radius) / size);
    const ids: number[] = [];
    let scanned = 0;
    let cells = 0;

    for (let col = minCol; col <= maxCol; col += 1) {
      for (let row = minRow; row <= maxRow; row += 1) {
        const set = this.cells.get(`${col}:${row}`);
        cells += 1;
        if (!set) continue;
        for (const id of set) {
          scanned += 1;
          const place = this.places.get(id);
          if (place && distance(place.pos, centre) <= radius) ids.push(id);
        }
      }
    }

    return { ids, scanned, cells };
  }

  /** The ring search: expand until `k` candidates, then stop. */
  nearest(centre: Point, k: number, maxRadius: number): QueryStats {
    const step = this.cellSize;
    let radius = step;
    let last: QueryStats = { ids: [], scanned: 0, cells: 0 };
    while (radius <= maxRadius) {
      const result = this.query(centre, radius);
      last = {
        ids: result.ids,
        scanned: last.scanned + result.scanned,
        cells: last.cells + result.cells,
      };
      if (last.ids.length >= k) break;
      radius += step;
    }
    return last;
  }

  get size(): number {
    return this.places.size;
  }

  get cellCount(): number {
    return this.cells.size;
  }

  entries(): { id: number; pos: Point }[] {
    return [...this.places.entries()].map(([id, place]) => ({ id, pos: place.pos }));
  }
}

interface QuadNode {
  x: number;
  y: number;
  w: number;
  h: number;
  points: IndexedPoint[];
  children?: QuadNode[];
}

/** A quadtree: better shape for skewed data, worse insert for moving data. */
export class QuadTree {
  private root: QuadNode;
  private capacity: number;
  private maxDepth: number;

  constructor(width = CITY.width, height = CITY.height, capacity = 8, maxDepth = 9) {
    this.root = { x: 0, y: 0, w: width, h: height, points: [] };
    this.capacity = capacity;
    this.maxDepth = maxDepth;
  }

  insert(id: number, pos: Point): void {
    this.insertInto(this.root, { id, pos }, 0);
  }

  private insertInto(node: QuadNode, point: IndexedPoint, depth: number): void {
    if (!contains(node, point.pos)) return;
    if (!node.children) {
      node.points.push(point);
      if (node.points.length > this.capacity && depth < this.maxDepth) {
        this.subdivide(node);
        const moved = node.points;
        node.points = [];
        for (const candidate of moved) this.insertInto(node, candidate, depth + 1);
      }
      return;
    }
    for (const child of node.children) {
      if (contains(child, point.pos)) {
        this.insertInto(child, point, depth + 1);
        return;
      }
    }
  }

  private subdivide(node: QuadNode): void {
    const halfW = node.w / 2;
    const halfH = node.h / 2;
    node.children = [
      { x: node.x, y: node.y, w: halfW, h: halfH, points: [] },
      { x: node.x + halfW, y: node.y, w: halfW, h: halfH, points: [] },
      { x: node.x, y: node.y + halfH, w: halfW, h: halfH, points: [] },
      { x: node.x + halfW, y: node.y + halfH, w: halfW, h: halfH, points: [] },
    ];
  }

  query(centre: Point, radius: number): QueryStats {
    const ids: number[] = [];
    let scanned = 0;
    let cells = 0;
    const visit = (node: QuadNode) => {
      if (!intersects(node, centre, radius)) return;
      cells += 1;
      for (const point of node.points) {
        scanned += 1;
        if (distance(point.pos, centre) <= radius) ids.push(point.id);
      }
      if (node.children) for (const child of node.children) visit(child);
    };
    visit(this.root);
    return { ids, scanned, cells };
  }

  get depth(): number {
    const walk = (node: QuadNode): number => {
      if (!node.children) return 1;
      return 1 + Math.max(...node.children.map(walk));
    };
    return walk(this.root);
  }
}

function contains(node: QuadNode, p: Point): boolean {
  return p.x >= node.x && p.x <= node.x + node.w && p.y >= node.y && p.y <= node.y + node.h;
}

function intersects(node: QuadNode, centre: Point, radius: number): boolean {
  const closestX = Math.max(node.x, Math.min(centre.x, node.x + node.w));
  const closestY = Math.max(node.y, Math.min(centre.y, node.y + node.h));
  return Math.hypot(closestX - centre.x, closestY - centre.y) <= radius;
}

/** Flat-topped axial hexagons: H3's shape, at the lab's scale. */
export interface Axial {
  q: number;
  r: number;
}

export function hexFromPoint(p: Point, size: number): Axial {
  const q = ((Math.sqrt(3) / 3) * p.x - (1 / 3) * p.y) / size;
  const r = ((2 / 3) * p.y) / size;
  return roundAxial(q, r);
}

export function roundAxial(q: number, r: number): Axial {
  const s = -q - r;
  let rq = Math.round(q);
  let rr = Math.round(r);
  const rs = Math.round(s);
  const dq = Math.abs(rq - q);
  const dr = Math.abs(rr - r);
  const ds = Math.abs(rs - s);
  if (dq > dr && dq > ds) rq = -rr - rs;
  else if (dr > ds) rr = -rq - rs;
  return { q: rq, r: rr };
}

export function axialCentre(hex: Axial, size: number): Point {
  return {
    x: size * (Math.sqrt(3) * hex.q + (Math.sqrt(3) / 2) * hex.r),
    y: size * (1.5 * hex.r),
  };
}

export function hexDistance(a: Axial, b: Axial): number {
  return (Math.abs(a.q - b.q) + Math.abs(a.r - b.r) + Math.abs(a.q + a.r - b.q - b.r)) / 2;
}

export function hexCorners(centre: Point, size: number): Point[] {
  const points: Point[] = [];
  for (let i = 0; i < 6; i += 1) {
    const angle = (Math.PI / 180) * (60 * i - 30);
    points.push({ x: centre.x + size * Math.cos(angle), y: centre.y + size * Math.sin(angle) });
  }
  return points;
}

/**
 * A hex index. The query is a true ring, which is why pricing uses hexagons:
 * a square grid's "ring" is a square, and a surge boundary that follows a
 * square is visible on a map.
 */
export class HexIndex {
  readonly size: number;
  private places = new Map<number, { pos: Point; hex: string }>();
  private cells = new Map<string, Set<number>>();

  constructor(size: number) {
    this.size = size;
  }

  upsert(id: number, pos: Point): void {
    const hex = hexFromPoint(pos, this.size);
    const key = `${hex.q}:${hex.r}`;
    const existing = this.places.get(id);
    if (existing) {
      if (existing.hex !== key) {
        this.cells.get(existing.hex)?.delete(id);
        this.addToCell(id, key);
      }
      existing.pos = pos;
      existing.hex = key;
      return;
    }
    this.places.set(id, { pos, hex: key });
    this.addToCell(id, key);
  }

  private addToCell(id: number, key: string): void {
    let set = this.cells.get(key);
    if (!set) {
      set = new Set<number>();
      this.cells.set(key, set);
    }
    set.add(id);
  }

  query(centre: Point, radius: number): QueryStats {
    const centreHex = hexFromPoint(centre, this.size);
    const rings = Math.max(1, Math.ceil(radius / (1.5 * this.size)));
    const ids: number[] = [];
    let scanned = 0;
    let cells = 0;

    for (let dq = -rings; dq <= rings; dq += 1) {
      const from = Math.max(-rings, -dq - rings);
      const to = Math.min(rings, -dq + rings);
      for (let dr = from; dr <= to; dr += 1) {
        const set = this.cells.get(`${centreHex.q + dq}:${centreHex.r + dr}`);
        cells += 1;
        if (!set) continue;
        for (const id of set) {
          scanned += 1;
          const place = this.places.get(id);
          if (place && distance(place.pos, centre) <= radius) ids.push(id);
        }
      }
    }

    return { ids, scanned, cells };
  }

  get count(): number {
    return this.places.size;
  }
}
