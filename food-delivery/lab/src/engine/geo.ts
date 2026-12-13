import { distance, type Point } from './types';

export interface QueryStats { ids: number[]; scanned: number; cells: number; }

/** Uniform grid — O(1) upsert, ring search. Twin of FoodDeliveryEngine.java §1. */
export class GridIndex {
  readonly cellSize: number;
  private places = new Map<number, { pos: Point; cell: string }>();
  private cells = new Map<string, Set<number>>();

  constructor(cellSize: number) { this.cellSize = cellSize; }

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
      existing.pos = pos; existing.cell = key;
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
    if (!set) { set = new Set<number>(); this.cells.set(key, set); }
    set.add(id);
  }

  query(centre: Point, radius: number): QueryStats {
    const size = this.cellSize;
    const minCol = Math.floor((centre.x - radius) / size);
    const maxCol = Math.floor((centre.x + radius) / size);
    const minRow = Math.floor((centre.y - radius) / size);
    const maxRow = Math.floor((centre.y + radius) / size);
    const ids: number[] = [];
    let scanned = 0, cells = 0;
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

  nearest(centre: Point, k: number, maxRadius: number): QueryStats {
    let radius = this.cellSize;
    let last: QueryStats = { ids: [], scanned: 0, cells: 0 };
    while (radius <= maxRadius) {
      const r = this.query(centre, radius);
      last = { ids: r.ids, scanned: last.scanned + r.scanned, cells: last.cells + r.cells };
      if (last.ids.length >= k) break;
      radius += this.cellSize;
    }
    return last;
  }

  get size(): number { return this.places.size; }
  at(id: number): Point | undefined { return this.places.get(id)?.pos; }
  entries(): { id: number; pos: Point }[] {
    return [...this.places.entries()].map(([id, v]) => ({ id, pos: v.pos }));
  }
}
