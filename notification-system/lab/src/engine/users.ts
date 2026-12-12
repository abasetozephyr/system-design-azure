import { Rng } from './rng';
import { Preferences, User } from './types';

export interface UserFactoryOptions {
  /** Fraction of users opted out of push (the most common real-world opt-out). */
  pushOptOutRate?: number;
  /** Typical daily cap for non-P0 sends. */
  dailyCap?: number;
  /** Seed for deterministic factories in tests. */
  seed?: number;
}

/**
 * A deterministic small population standing in for the 150M registered
 * users of system-design.md §3. Timezones span the planet so quiet hours
 * are visible on the Send lab's clock whatever the visitor's own zone is.
 */
export function buildUsers(count: number, opts: UserFactoryOptions = {}): User[] {
  const rng = new Rng(opts.seed ?? 7);
  const pushOptOutRate = opts.pushOptOutRate ?? 0.15;
  const dailyCap = opts.dailyCap ?? 5;
  const locales = ['en-US', 'en-GB', 'es-ES', 'pt-BR', 'de-DE', 'fr-FR', 'ja-JP', 'hi-IN', 'ar-EG'];
  const users: User[] = [];
  for (let id = 0; id < count; id += 1) {
    const tzOffsetMin = rng.int(-720, 840);
    // Quiet window 22:00-07:00 local for most; a few night-shift users invert it.
    const nightShift = rng.float() < 0.08;
    const prefs: Preferences = {
      optOut: {
        push: rng.float() < pushOptOutRate,
        inbox: rng.float() < 0.01,
        email: rng.float() < 0.25,
        sms: rng.float() < 0.7,
        realtime: false,
      },
      quietStartMin: nightShift ? 8 * 60 : 22 * 60,
      quietEndMin: nightShift ? 16 * 60 : 7 * 60,
      dailyCap: rng.float() < 0.1 ? dailyCap * 2 : dailyCap,
      sentToday: 0,
    };
    users.push({
      id,
      name: `user-${id}`,
      followers: 0,
      celebrity: false,
      locale: locales[id % locales.length],
      tzOffsetMin,
      prefs,
    });
  }
  return users;
}

/** Mark the graph's largest authors as celebrities (display + hybrid tests). */
export function markCelebrities(
  users: User[],
  followerCounts: Map<number, number>,
  threshold: number,
): void {
  for (const user of users) {
    const followers = followerCounts.get(user.id) ?? 0;
    user.followers = followers;
    user.celebrity = followers > threshold;
  }
}
