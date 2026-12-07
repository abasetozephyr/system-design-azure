/** Seeded PRNG (mulberry32), so a run is reproducible and a challenge is checkable. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Power-law index in [0, n). With s > 1 it is skewed to the low indexes, which
 * is what makes tenant 0 a whale: a small number of tenants carry most traffic.
 */
export function zipf(rnd: () => number, n: number, s: number): number {
  if (n <= 1) return 0;
  return Math.min(n - 1, Math.floor(Math.pow(rnd(), s) * n));
}

/** Poisson arrival count for a tick of dtMs at rps, by normal approximation. */
export function arrivals(rnd: () => number, rps: number, dtMs: number): number {
  const mean = (rps * dtMs) / 1000;
  if (mean <= 0) return 0;
  // Box-Muller, clamped so a tick never goes negative.
  const u1 = Math.max(1e-9, rnd());
  const u2 = rnd();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(0, Math.round(mean + z * Math.sqrt(mean)));
}
