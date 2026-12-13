export interface ArchNode {
  id: string;
  title: string;
  sub: string;
  x: number;
  y: number;
  role: string;
  azure: string;
  failure: string;
}

export const ARCH_NODES: ArchNode[] = [
  { id: 'customers', title: 'Customer app', sub: 'browse · order · track', x: 90, y: 120,
    role: 'Browses cached menus, places orders with an idempotency key, and watches courier + order state live over WebSocket.',
    azure: 'Mobile/web clients behind Azure Front Door.', failure: 'Retries are safe: the same idempotency key returns the same order.', },
  { id: 'edge', title: 'Front Door + WAF', sub: 'global edge', x: 300, y: 120,
    role: 'Terminates TLS, geo-routes each user to their nearest healthy regional pod, applies bot/WAF rules.',
    azure: 'Azure Front Door Premium with WAF policy.', failure: 'Health probes shift traffic to the paired region within a minute.', },
  { id: 'gateway', title: 'API gateway', sub: 'auth · quota · idem', x: 510, y: 120,
    role: 'Validates JWT scope per actor (customer/restaurant/courier), rate-limits per user, stamps idempotency keys.',
    azure: 'API Management in front of AKS/Container Apps services.', failure: 'Sheds browse personalization first; order placement is shed last.', },
  { id: 'order', title: 'Order service', sub: 'ledger + outbox', x: 720, y: 120,
    role: 'Owns the order state machine. One transaction writes the order row and its outbox event — the acceptance boundary.',
    azure: 'PostgreSQL Flexible Server (zone HA) or Cosmos DB, sharded by city cell.', failure: 'Version CAS means exactly one racer wins; losers re-read and no-op.', },
  { id: 'redis', title: 'Redis live state', sub: 'menus · fixes · leases', x: 930, y: 120,
    role: 'Menu cache, latest courier fix per courier, dispatch leases, kitchen queues and idempotency keys with TTLs.',
    azure: 'Azure Cache for Redis (clustered) per pod.', failure: 'A lost cell rebuilds from courier re-registrations and the Event Hubs stream.', },
  { id: 'restaurant', title: 'Restaurant service', sub: 'accept · prep · ready', x: 720, y: 320,
    role: 'Accept/reject within a 90 s lease, kitchen queue and prep-time quotes that feed the ETA.',
    azure: 'AKS service; tablet/tablet-web clients via Front Door.', failure: 'No answer in 90 s → auto-cancel path releases the payment hold.', },
  { id: 'dispatch', title: 'Dispatch service', sub: 'batched rounds', x: 510, y: 320,
    role: 'Every 3–5 s: geo-grid candidates per ready order, one shared cost matrix, batched-greedy assignment as leases.',
    azure: 'AKS, sharded per city; Service Bus for offer commands.', failure: 'Courier no-show → lease expires → order re-enters the pool automatically.', },
  { id: 'geo', title: 'Geo + ETA', sub: 'grid · road graph', x: 300, y: 320,
    role: 'Uniform-grid courier index (O(1) upsert) and road-graph travel times by Dijkstra/A*.',
    azure: 'Redis GEO structures + Azure Maps for the long tail; self-hosted graph for hot cells.', failure: 'Traffic factors update edge weights; ETAs move before couriers are late.', },
  { id: 'tracking', title: 'Tracking gateway', sub: 'WebSocket fan-out', x: 510, y: 520,
    role: 'Fans out courier fixes and order-state changes to everyone watching that order, throttled per watcher.',
    azure: 'Web PubSub (or WS on AKS) fed by Redis pub/sub.', failure: 'Socket loss degrades to last-known position; the stream is never the source of truth.', },
  { id: 'payment', title: 'Payment service', sub: 'authorize · capture', x: 720, y: 520,
    role: 'Authorizes at placement, captures at delivery, voids on rejection. Idempotent provider webhooks by event ID.',
    azure: 'Isolated AKS namespace; provider tokenization keeps PCI scope small.', failure: 'Lost webhook → reconciler replays by ID; the ledger is the truth.', },
  { id: 'notify', title: 'Notifications', sub: 'push · SMS', x: 930, y: 320,
    role: 'One push per order transition, deduped by outbox event ID; batched and quota-aware per provider.',
    azure: 'Notification Hubs → FCM/APNs.', failure: 'Duplicate publish is harmless — consumers dedup on the stable event ID.', },
  { id: 'telemetry', title: 'Global telemetry', sub: 'one dashboard', x: 930, y: 520,
    role: 'Each region emits 1 s aggregates; the centre sums them exactly (no sampling) into one live operations view.',
    azure: 'Event Hubs → Stream Analytics → Cosmos counters → dashboard over Web PubSub.', failure: 'Region down still reports: zeroes plus a down badge, and survivors absorb its share.', },
  { id: 'region', title: 'Paired region', sub: 'promotion target', x: 300, y: 520,
    role: 'Hot standby pod: replicated ledger, rebuilt ephemeral state, tested promotion runbook.',
    azure: 'Paired Azure region (e.g. West Europe ↔ North Europe).', failure: 'Fence old writers first — no split-brain order ownership.', },
];

export const ARCH_PATHS: { title: string; summary: string; steps: { node: string; title: string; text: string }[] }[] = [
  { title: 'Place an order', summary: 'Idempotent placement, durable commit, async fan-out.', steps: [
    { node: 'customers', title: 'Customer taps Place order', text: 'The app sends the cart plus an idempotency key (new per checkout attempt). A double-tap or a retry reuses the key — it can never create a second order.' },
    { node: 'edge', title: 'Nearest healthy pod', text: 'Front Door routes to the closest region by latency and health. The user never picks a region; residency is enforced here.' },
    { node: 'gateway', title: 'Auth, quota, idempotency', text: 'The gateway validates the customer JWT, applies per-user rate limits, and checks the idempotency key in Redis.' },
    { node: 'order', title: 'One transaction commits', text: 'Order row (placed, v1) + payment intent + outbox event commit together. That commit — not the push, not the dispatch — is the moment the order exists.' },
    { node: 'restaurant', title: 'Kitchen gets the ticket', text: 'The outbox relay publishes; the restaurant tablet is pushed within ~2 s and the 90 s acceptance lease starts counting.' },
    { node: 'payment', title: 'Authorize, don\'t capture', text: 'The payment is held, not taken. Rejection or cancellation releases the hold — the customer is never charged for unaccepted food.' },
  ]},
  { title: 'Dinner rush dispatch', summary: 'Batched rounds beat nearest-courier at rush hour.', steps: [
    { node: 'restaurant', title: 'Food becomes ready', text: 'The kitchen marks the ticket ready. A dispatch round opens for this city cell.' },
    { node: 'geo', title: 'Candidates from the grid', text: 'The uniform grid returns the top-K couriers near the restaurant — O(1) upserts keep the index current at 88k fixes/s.' },
    { node: 'dispatch', title: 'One cost matrix, batched greedy', text: 'Every ready order × every candidate gets one cost. The globally cheapest pair is taken first, repeatedly — no order starves because it arrived tenth.' },
    { node: 'redis', title: 'Lease = one courier, one order', text: 'Assignment writes a 120 s lease with SET NX plus a DB unique constraint. No-show → lease expires → order re-enters the pool.' },
    { node: 'notify', title: 'Courier is offered the job', text: 'Push to the courier app with pickup ETA and payout. Declines go to the next round, not to an error page.' },
  ]},
  { title: 'Live tracking', summary: 'Latest fix in Redis, full history in the lake.', steps: [
    { node: 'geo', title: 'GPS every ~4 seconds', text: 'The courier app posts fixes while on-delivery; stationary couriers throttle to 60 s to save battery and write load.' },
    { node: 'redis', title: 'Latest fix wins', text: 'Ingest overwrites courier:{id}:fix (TTL 30 s) and appends the fix to the durable stream. The live map reads only the latest.' },
    { node: 'tracking', title: 'Fan-out to watchers', text: 'Customer and restaurant subscribe to the order topic; the gateway pushes fixes throttled to ~1 update per 2 s per watcher.' },
    { node: 'customers', title: 'ETA converges on screen', text: 'Prep remaining + routed travel recompute on every fix, so the door-time promise tightens instead of jumping.' },
  ]},
  { title: 'Region fails at 19:30', summary: 'Fence, shift, reconcile, replay — in that order.', steps: [
    { node: 'edge', title: 'Health probes fail', text: 'Synthetic orders and origin health checks agree the pod is down — not just one noisy signal.' },
    { node: 'region', title: 'Fence the old writers', text: 'The failed pod\'s ledger lease is revoked first, so no split-brain order ownership can form.' },
    { node: 'order', title: 'Ingress shifts to the pair', text: 'Front Door routes to the paired region once its API, queues and data replicas report healthy within the declared RPO.' },
    { node: 'telemetry', title: 'Dashboard tells the truth', text: 'The down region reads zero with a down badge; survivors absorb its share. In-flight orders resume from the replicated ledger.' },
  ]},
];
