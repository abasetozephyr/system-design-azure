import type { Algorithm } from './types';

/** One counter cell. GCRA keeps a single number; the others keep a couple. */
export interface Cell {
  tatMs?: number;
  tokens?: number;
  lastMs?: number;
  windows?: Record<number, number>;
}

export interface Decision {
  allowed: boolean;
  retryAfterMs: number;
  /** Units still available in this cell, for the RateLimit header. */
  remaining: number;
}

const WINDOW_MS = 1000;

/**
 * Spend `cost` units against one cell.
 *
 * GCRA is the default in the design: one float, no window id, no boundary, and
 * a weighted cost is one multiplication of the emission interval.
 */
export function spend(
  cell: Cell,
  nowMs: number,
  algorithm: Algorithm,
  ratePerSec: number,
  burst: number,
  cost: number,
): Decision {
  const rate = Math.max(0.001, ratePerSec);
  const safeBurst = Math.max(1, burst);

  if (algorithm === 'gcra') {
    const emission = 1000 / rate;
    const tau = (safeBurst - 1) * emission;
    let tat = cell.tatMs ?? nowMs;
    if (tat < nowMs) tat = nowMs;
    const nextAllow = tat + emission * cost - tau;
    if (nextAllow <= nowMs) {
      cell.tatMs = tat + emission * cost;
      const remaining = Math.max(0, Math.floor((nowMs - (cell.tatMs - tau)) / emission) + 1);
      return { allowed: true, retryAfterMs: 0, remaining };
    }
    return { allowed: false, retryAfterMs: Math.ceil(nextAllow - nowMs), remaining: 0 };
  }

  if (algorithm === 'tokenBucket') {
    let tokens = cell.tokens ?? safeBurst;
    const last = cell.lastMs ?? nowMs;
    const elapsed = Math.max(0, nowMs - last);
    tokens = Math.min(safeBurst, tokens + (elapsed / 1000) * rate);
    if (tokens >= cost) {
      cell.tokens = tokens - cost;
      cell.lastMs = nowMs;
      return { allowed: true, retryAfterMs: 0, remaining: Math.floor(cell.tokens) };
    }
    cell.tokens = tokens;
    cell.lastMs = nowMs;
    return {
      allowed: false,
      retryAfterMs: Math.ceil(((cost - tokens) / rate) * 1000),
      remaining: 0,
    };
  }

  if (algorithm === 'slidingWindowCounter') {
    const cur = Math.floor(nowMs / WINDOW_MS);
    const frac = (nowMs - cur * WINDOW_MS) / WINDOW_MS;
    const w = cell.windows ?? (cell.windows = {});
    const prev = w[cur - 1] ?? 0;
    const here = w[cur] ?? 0;
    const estimate = prev * (1 - frac) + here;
    if (estimate + cost <= rate) {
      w[cur] = here + cost;
      for (const k of Object.keys(w)) {
        if (Number(k) < cur - 1) delete w[Number(k)];
      }
      return {
        allowed: true,
        retryAfterMs: 0,
        remaining: Math.max(0, Math.floor(rate - estimate - cost)),
      };
    }
    const wait = Math.ceil(((estimate + cost - rate) / rate) * WINDOW_MS);
    return { allowed: false, retryAfterMs: Math.max(1, wait), remaining: 0 };
  }

  const cur = Math.floor(nowMs / WINDOW_MS);
  const w = cell.windows ?? (cell.windows = {});
  const used = w[cur] ?? 0;
  if (used + cost <= rate) {
    w[cur] = used + cost;
    for (const k of Object.keys(w)) {
      if (Number(k) < cur) delete w[Number(k)];
    }
    return { allowed: true, retryAfterMs: 0, remaining: Math.max(0, Math.floor(rate - used - cost)) };
  }
  return {
    allowed: false,
    retryAfterMs: Math.max(1, (cur + 1) * WINDOW_MS - nowMs),
    remaining: 0,
  };
}

/**
 * Deterministic probe used by the challenges: 800 requests every 0.5 ms across a
 * one-second boundary, counting what is admitted in the 400 ms that straddle the
 * boundary. A fixed window can admit close to two windows' worth there; GCRA
 * cannot, because it has no window to burst across.
 */
export function probeBoundary(algorithm: Algorithm, ratePerSec: number, burst: number): number {
  const cell: Cell = {};
  const start = 60_000 - 300;
  let admitted = 0;
  for (let i = 0; i < 800; i += 1) {
    const now = start + i * 0.5;
    const decision = spend(cell, now, algorithm, ratePerSec, burst, 1);
    if (decision.allowed && now >= 59_800) admitted += 1;
  }
  return admitted;
}
