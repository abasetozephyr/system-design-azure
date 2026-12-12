import { Rng } from './rng';

/**
 * The follower graph for the fan-out lab. Small-world version of the
 * production graph: most users follow a handful of accounts, a few hubs
 * are followed by a double-digit share of everyone. That skew — not the
 * average — is what decides fan-out-on-write vs fan-out-on-read.
 */
export interface SocialGraph {
  userCount: number;
  /** followersOf.get(authorId) = list of user ids who receive the author's posts. */
  followersOf: Map<number, number[]>;
  /** follows.get(userId) = list of author ids the user follows. */
  follows: Map<number, number[]>;
}

export function buildSocialGraph(userCount: number, rng: Rng): SocialGraph {
  const followersOf = new Map<number, number[]>();
  const follows = new Map<number, number[]>();
  for (let i = 0; i < userCount; i += 1) {
    followersOf.set(i, []);
    follows.set(i, []);
  }
  // ~3% of users are hubs; everyone follows hubs with high probability and
  // ordinary users with low probability. Deterministic under the seed.
  const hubs = new Set<number>();
  const hubCount = Math.max(1, Math.round(userCount * 0.03));
  while (hubs.size < hubCount) hubs.add(rng.int(0, userCount - 1));

  for (let user = 0; user < userCount; user += 1) {
    const targets = new Set<number>();
    for (const hub of hubs) {
      if (hub !== user && rng.float() < 0.55) targets.add(hub);
    }
    const ordinaryFollows = rng.int(2, 10);
    let guard = 0;
    while (targets.size < ordinaryFollows && guard < ordinaryFollows * 20 + 10) {
      guard += 1;
      const candidate = rng.int(0, userCount - 1);
      if (candidate !== user) targets.add(candidate);
    }
    for (const author of targets) {
      follows.get(user)?.push(author);
      followersOf.get(author)?.push(user);
    }
  }
  return { userCount, followersOf, follows };
}

export type FanoutStrategy = 'write' | 'read' | 'hybrid';

export interface FanoutResult {
  recipientIds: number[];
  /** Inbox rows written at post time. 0 on the read path. */
  writes: number;
  /** Authors whose posts this user must merge at read time (read path). */
  readMerges: number;
}

export function fanoutPost(
  graph: SocialGraph,
  authorId: number,
  strategy: FanoutStrategy,
  celebrityThreshold: number,
): FanoutResult {
  const followers = graph.followersOf.get(authorId) ?? [];
  const onRead =
    strategy === 'read' || (strategy === 'hybrid' && followers.length > celebrityThreshold);
  if (onRead) {
    // One row in the author's outbox; every follower merges it into their
    // timeline each time they open the inbox.
    return { recipientIds: [...followers], writes: 1, readMerges: followers.length };
  }
  return { recipientIds: [...followers], writes: followers.length, readMerges: 0 };
}

/**
 * Cost of one inbox open under each strategy, in "rows touched":
 * write-path: just the user's own inbox page.
 * read-path: own inbox plus the latest posts of every celebrity followed.
 */
export function inboxReadCost(
  graph: SocialGraph,
  userId: number,
  strategy: FanoutStrategy,
  celebrityThreshold: number,
  postsPerAuthor = 5,
): number {
  const PAGE = 20;
  if (strategy === 'write') return PAGE;
  const followed = graph.follows.get(userId) ?? [];
  const celebrityFollowed = followsAreCelebrity(graph, followed, celebrityThreshold);
  if (strategy === 'read') return PAGE + followed.length * postsPerAuthor;
  return PAGE + celebrityFollowed * postsPerAuthor;
}

function followsAreCelebrity(
  graph: SocialGraph,
  followed: number[],
  celebrityThreshold: number,
): number {
  return followed.filter(
    (author) => (graph.followersOf.get(author)?.length ?? 0) > celebrityThreshold,
  ).length;
}

/**
 * The crossover, in closed form. Fan-out-on-write costs F writes per post;
 * fan-out-on-read costs 1 write + R * (posts merged per open) where R is
 * the follower count reading the timeline. Hybrid wins when the celebrity's
 * F is so large that hand-copying dominates, while their readers are few
 * enough per post that merging is cheap. Used by the Scale page.
 */
export function crossoverFollowers(
  readsPerPost: number,
  postsMergedPerOpen: number,
): number {
  // write cost = F; read cost = 1 + readsPerPost * postsMergedPerOpen (amortised per post, x1 open each)
  // crossover where F = 1 + readsPerPost * postsMergedPerOpen
  return Math.max(1, Math.round(1 + readsPerPost * postsMergedPerOpen));
}
