/** Deterministic pseudo-random numbers: the same seed replays the same run. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A knocked-down normal-ish sample in [0, 1] with a fat tail, from two uniforms. */
export function tailish(rand: () => number): number {
  const sample = (rand() + rand() + rand()) / 3;
  return rand() > 0.997 ? Math.min(1, sample + 0.75) : sample;
}
