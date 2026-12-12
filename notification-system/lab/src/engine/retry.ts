import { Rng } from './rng';

/**
 * Exponential backoff with full jitter (internals.md §8):
 *   ceiling(attempt) = min(cap, base * 2^(attempt-1))
 *   delay            = uniform(0, ceiling)
 * Full jitter spreads retries so a provider outage does not return as a
 * synchronised thundering herd the second it recovers.
 */
export function backoffCeiling(attempt: number, baseSec: number, capSec: number): number {
  const exponential = baseSec * 2 ** Math.max(0, attempt - 1);
  return Math.min(capSec, exponential);
}

export function backoffDelay(
  attempt: number,
  baseSec: number,
  capSec: number,
  rng: Rng,
): number {
  const ceiling = backoffCeiling(attempt, baseSec, capSec);
  return Math.max(0.1, rng.float() * ceiling);
}
