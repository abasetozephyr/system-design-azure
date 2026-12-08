// The documents that become audio, in listening order. Adding a document is one
// entry here; every script reads this list, so nothing else needs changing.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const DOCS = [
  { slug: 'overview', season: 1, title: 'Overview', path: 'README.md' },
  {
    slug: 'leaderboard',
    season: 2,
    title: 'Game leaderboard',
    path: 'realtime-gaming-leaderboard/system-design.md',
  },
  {
    slug: 'leaderboard-flow',
    season: 3,
    title: 'Game leaderboard, the request flow',
    path: 'realtime-gaming-leaderboard/README.md',
  },
  {
    slug: 'rate-limiter',
    season: 4,
    title: 'Rate limiter',
    path: 'rate-limiter/system-design.md',
  },
  {
    slug: 'deployment',
    season: 5,
    title: 'Rate limiter on Azure, the deployment',
    path: 'rate-limiter/azure-deployment-design.md',
  },
  {
    slug: 'rate-limiter-kit',
    season: 6,
    title: 'Rate limiter kit',
    path: 'rate-limiter/README.md',
  },
  {
    slug: 'simulator',
    season: 7,
    title: 'Rate limiter simulator',
    path: 'rate-limiter/simulator/README.md',
  },
  {
    slug: 'counter-lab',
    season: 8,
    title: 'Distributed counter lab',
    path: 'distributed-counter-lab/README.md',
  },
  {
    slug: 'flash-sale',
    season: 9,
    title: 'Flash-sale inventory',
    path: 'flash-sale-inventory/system-design.md',
  },
  {
    slug: 'flash-sale-kit',
    season: 10,
    title: 'Flash-sale inventory, the design kit',
    path: 'flash-sale-inventory/README.md',
  },
];

export const docPath = (doc) => join(REPO_ROOT, doc.path);
