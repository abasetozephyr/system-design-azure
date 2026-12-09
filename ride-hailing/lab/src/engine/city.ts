/**
 * The city and its road graph.
 *
 * The city is a grid of streets 250 m apart, with every fourth street an
 * arterial. That is enough structure to make an ETA interesting — an arterial
 * detour beats a local shortcut — and small enough (425 intersections, 800
 * edges) that a full Dijkstra is microseconds.
 *
 * Coordinates are metres. The origin is the north-west corner; y grows south.
 */
import type { Point } from './types';

export const CITY = {
  width: 6_000,
  height: 4_000,
  /** Distance between parallel streets. */
  block: 250,
  /** Edge of a dispatch cell: half a kilometre. */
  cellSize: 500,
};

export const NODE_COLS = Math.round(CITY.width / CITY.block) + 1;
export const NODE_ROWS = Math.round(CITY.height / CITY.block) + 1;

/** Arterials are every fourth street in both directions: 45 km/h vs 25 km/h. */
function isArterial(index: number): boolean {
  return index % 4 === 0;
}

function speedKmh(col: number, row: number): number {
  return isArterial(col) || isArterial(row) ? 45 : 25;
}

export function nodeId(col: number, row: number): number {
  return row * NODE_COLS + col;
}

export function nodeAt(id: number): Point {
  return { x: (id % NODE_COLS) * CITY.block, y: Math.floor(id / NODE_COLS) * CITY.block };
}

export function nearestNode(p: Point): number {
  const col = Math.max(0, Math.min(NODE_COLS - 1, Math.round(p.x / CITY.block)));
  const row = Math.max(0, Math.min(NODE_ROWS - 1, Math.round(p.y / CITY.block)));
  return nodeId(col, row);
}

export function cellKey(p: Point, size = CITY.cellSize): string {
  return `${Math.floor(p.x / size)}:${Math.floor(p.y / size)}`;
}

export function cellCentre(key: string, size = CITY.cellSize): Point {
  const [cx, cy] = key.split(':').map(Number);
  return { x: (cx + 0.5) * size, y: (cy + 0.5) * size };
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function clampToCity(p: Point): Point {
  return {
    x: Math.max(0, Math.min(CITY.width, p.x)),
    y: Math.max(0, Math.min(CITY.height, p.y)),
  };
}

export function lerp(a: Point, b: Point, t: number): Point {
  const k = Math.max(0, Math.min(1, t));
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
}

/**
 * A random point inside the city, with a mild bias towards the centre where
 * the demand is: a uniform city would make every ETA look the same.
 */
export function randomPoint(rand: () => number): Point {
  const cx = CITY.width / 2;
  const cy = CITY.height / 2;
  const r = Math.sqrt(rand()) * 0.5;
  const theta = rand() * Math.PI * 2;
  return clampToCity({
    x: cx + Math.cos(theta) * r * CITY.width,
    y: cy + Math.sin(theta) * r * CITY.height,
  });
}
