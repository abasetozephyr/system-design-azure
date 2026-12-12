import { Channel, Priority, User } from './types';

export type PrefVerdict =
  | { allowed: true }
  | { allowed: false; kind: 'suppressed'; reason: string }
  | { allowed: false; kind: 'scheduled'; reason: string; atSec: number };

const DAY_SEC = 86_400;

/**
 * Preference evaluation — the gate every delivery passes before it may be
 * queued, and again when it leaves the queue (system-design.md §9):
 *
 * 1. A channel opt-out suppresses for every priority. Opting out of push
 *    means no push, even transactional; the sender must pick another channel.
 * 2. P0 (security / payment-critical) bypasses quiet hours and the daily cap.
 * 3. Quiet hours defer non-P0 to the end of the window instead of dropping.
 * 4. The daily cap suppresses non-P0 once the user has had enough today.
 */
export function evaluatePrefs(
  user: User,
  channel: Channel,
  priority: Priority,
  nowSec: number,
): PrefVerdict {
  if (user.prefs.optOut[channel]) {
    return {
      allowed: false,
      kind: 'suppressed',
      reason: `opted out of ${channel}`,
    };
  }
  if (priority !== 'P0') {
    const quiet = quietWindowOffset(user, nowSec);
    if (quiet !== null) {
      return {
        allowed: false,
        kind: 'scheduled',
        reason: 'quiet hours',
        atSec: nowSec + quiet,
      };
    }
    if (user.prefs.sentToday >= user.prefs.dailyCap) {
      return {
        allowed: false,
        kind: 'suppressed',
        reason: `daily cap (${user.prefs.dailyCap}/day) reached`,
      };
    }
  }
  return { allowed: true };
}

/**
 * Seconds until local quiet hours end, or null if the user is not in their
 * window at `nowSec`. Windows may wrap midnight (22:00–07:00).
 */
export function quietWindowOffset(user: User, nowSec: number): number | null {
  const localMin = localMinuteOfDay(user, nowSec);
  const { quietStartMin: start, quietEndMin: end } = user.prefs;
  if (start === end) return null;
  const inWindow =
    start < end ? localMin >= start && localMin < end : localMin >= start || localMin < end;
  if (!inWindow) return null;
  const endTodayMin = start < end ? end : localMin >= start ? end + 1440 : end;
  return Math.max(1, (endTodayMin - localMin) * 60);
}

export function localMinuteOfDay(user: User, nowSec: number): number {
  const utcMin = Math.floor(nowSec / 60);
  const local = utcMin + user.tzOffsetMin;
  return ((local % 1440) + 1440) % 1440;
}

/** Is this instant inside the user's local quiet window? (Display helper.) */
export function inQuietHours(user: User, nowSec: number): boolean {
  return quietWindowOffset(user, nowSec) !== null;
}

export function formatMinuteOfDay(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Sim-clock seconds to the next local midnight (cap resets). */
export function secsUntilLocalMidnight(user: User, nowSec: number): number {
  const localMin = localMinuteOfDay(user, nowSec);
  return (1440 - localMin) * 60;
}

export { DAY_SEC };
