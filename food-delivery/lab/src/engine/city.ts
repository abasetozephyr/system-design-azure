import { distance, mulberry32, type Point } from './types';

export const CITY = { width: 1000, height: 700 } as const;

/** The hero restaurant for the order lab, plus a scatter of neighbours. */
export const RESTAURANTS: { name: string; pos: Point; cuisine: string }[] = [
  { name: 'Olive & Ash', pos: { x: 420, y: 300 }, cuisine: 'Mediterranean' },
  { name: 'Noodle Theory', pos: { x: 210, y: 180 }, cuisine: 'Ramen' },
  { name: 'Casa Fuego', pos: { x: 700, y: 220 }, cuisine: 'Mexican' },
  { name: 'Monsoon House', pos: { x: 560, y: 520 }, cuisine: 'Indian' },
  { name: 'Bao Bar', pos: { x: 300, y: 540 }, cuisine: 'Taiwanese' },
  { name: 'Stack Burger Co.', pos: { x: 780, y: 480 }, cuisine: 'Burgers' },
];

export interface CourierSeed { id: number; pos: Point; acceptance: number; }

export function seedCouriers(count: number, seed = 7): CourierSeed[] {
  const rnd = mulberry32(seed);
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    pos: { x: 20 + rnd() * (CITY.width - 40), y: 20 + rnd() * (CITY.height - 40) },
    acceptance: 0.55 + rnd() * 0.45,
  }));
}

/** Straight-line seconds at lab speed (units are metres-ish; 8 u/s ≈ cycling pace in miniature). */
export function straightSeconds(a: Point, b: Point, unitsPerSec = 40): number {
  return distance(a, b) / unitsPerSec;
}
