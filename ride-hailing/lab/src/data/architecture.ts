/**
 * The platform map for the Architecture chapter: the same nodes and paths the
 * written design draws, at coordinates a phone can pinch.
 */

export type Kind = 'client' | 'edge' | 'gw' | 'compute' | 'data' | 'async' | 'ops';

export interface Node {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: Kind;
  title: string;
  sub: string;
  role: string[];
  scale: string;
  fail: string;
  doc: string;
}

export interface Edge {
  id: string;
  a: string;
  b: string;
  kind: 'main' | 'data' | 'async' | 'side';
  label?: string;
}

export interface Step {
  title: string;
  text: string;
  nodes: string[];
  edges: string[];
  latency: string;
  state: string;
  risk: string;
}

export interface Scenario {
  name: string;
  summary: string;
  steps: Step[];
}

export const NODES: Node[] = [
  {
    id: 'rider', x: 30, y: 120, w: 200, h: 110, kind: 'client',
    title: 'Rider app', sub: 'tap · quote · live map',
    role: ['Sends one request per tap, with an idempotency key', 'Holds the quote it was shown; the server validates it', 'Reconnects, then resyncs the trip by sequence number'],
    scale: '6M concurrent sessions at the peak; a session is minutes long, so churn is the load.',
    fail: 'A phone with no signal queues the tap; the key makes the replay safe.',
    doc: '§6, §15',
  },
  {
    id: 'driver', x: 30, y: 300, w: 200, h: 110, kind: 'client',
    title: 'Driver app', sub: '2.5M writes/s · offers',
    role: ['Reports a position every 4 s, batched on radio wake', 'Accepts or declines an offer with a 12 s TTL', 'Queues accepts offline and replays them with the offer id'],
    scale: '8M online drivers sending 2M positions a second; the largest write path in the design.',
    fail: 'A phone that dies mid-trip does not lose the ride: the trip and its breadcrumbs are durable.',
    doc: '§7, §9.5',
  },
  {
    id: 'fd', x: 290, y: 190, w: 230, h: 130, kind: 'edge',
    title: 'Azure Front Door', sub: 'WAF · anycast · city routing',
    role: ['Terminates TLS at the nearest POP', 'Routes by city to a geo-pod and region', 'Applies WAF and per-device rate limits, then fails over in 60 s'],
    scale: 'Every request and every position passes here; the POPs absorb the internet.',
    fail: 'A POP loss is an anycast shift, not an outage; clients see one slower request.',
    doc: '§5.1, §17.4',
  },
  {
    id: 'gw', x: 580, y: 60, w: 210, h: 120, kind: 'gw',
    title: 'Realtime gateway', sub: 'WebSocket · sticky · 6M',
    role: ['Holds one socket per rider session', 'Subscribes to the trips a session watches', 'Resyncs from HTTP when a sequence number is missed'],
    scale: '6M sessions on 200 pods; a tunnel loss drops a pod, and the apps reconnect.',
    fail: 'Sessions are cheap: a gateway death is a reconnect, never a lost trip.',
    doc: '§15.1',
  },
  {
    id: 'api', x: 580, y: 300, w: 210, h: 120, kind: 'gw',
    title: 'Ride API', sub: 'auth · quota · estimate',
    role: ['Validates the JWT and the per-rider quota', 'Validates the quote: exists, unexpired, price within tolerance', 'Creates the trip before any offer is sent'],
    scale: '3,000 requests/s across regions, stateless, three zones.',
    fail: 'A pod death costs nothing; a retry carries the same idempotency key.',
    doc: '§6.2, §24',
  },
  {
    id: 'trip', x: 860, y: 300, w: 220, h: 130, kind: 'compute',
    title: 'Trip service', sub: 'one actor per trip',
    role: ['Owns the trip state machine and its version', 'Writes the trip durably before the first offer', 'Emits one ordered history per trip'],
    scale: '25M trips a day; 400k open at peak; a mailbox per trip.',
    fail: 'A lost actor is replayed from its log; the trip survives every restart.',
    doc: '§12, §13',
  },
  {
    id: 'dis', x: 860, y: 60, w: 220, h: 130, kind: 'compute',
    title: 'Dispatch shard', sub: '300 cells · lease · offers',
    role: ['Ring-searches the cell index for candidates', 'One ETA search from the pickup, then the top five routed', 'Takes the driver lease with a compare-and-set'],
    scale: '40 shards per metro; a 2 s round; the optimum on a batch of tens.',
    fail: 'A wedged shard loses one offer TTL; a warm standby takes its cells in 30 s.',
    doc: '§9, §13.2',
  },
  {
    id: 'ing', x: 860, y: 520, w: 220, h: 140, kind: 'compute',
    title: 'Location ingest', sub: '2.5M writes/s · coalesced',
    role: ['Validates accuracy, speed sanity and spoof score', 'Buffers 100 ms per cell, then replaces the latest position', 'Writes samples to the stream, never to the dispatch path'],
    scale: '100 pods at 25k writes a second each, batch writes 25k/s to the cache.',
    fail: 'Ingest lag degrades the ETA, not the ride: dispatch reads the last known position.',
    doc: '§7.2, §7.3',
  },
  {
    id: 'route', x: 1160, y: 760, w: 220, h: 120, kind: 'compute',
    title: 'Routing and ETA', sub: '15k queries/s',
    role: ['Answers one-to-many costs from a pickup', 'Adds traffic, turn costs and a correction model', 'Falls back to a geometric ETA when degraded'],
    scale: 'A cache of a nightly graph: 2M edges per city, 4 replicas per region.',
    fail: 'A routing outage is a worse ETA, flagged, never a blocked ride.',
    doc: '§10',
  },
  {
    id: 'pricing', x: 860, y: 760, w: 220, h: 120, kind: 'compute',
    title: 'Pricing', sub: 'surge per hexagon',
    role: ['Clears a cell: demand at a price against supply at a price', 'Applies hysteresis, smoothing and a cap', 'Publishes a version with every quote'],
    scale: '400k active cells; a minute cadence; a multiplier is cheap.',
    fail: 'A pricing outage keeps the last multiplier with a decay; rides still work.',
    doc: '§11',
  },
  {
    id: 'redis', x: 1160, y: 60, w: 220, h: 130, kind: 'data',
    title: 'Azure Managed Redis', sub: 'driver state · leases',
    role: ['Latest position per driver, one map write', 'Cell membership and idle supply per cell', 'Leases with a compare-and-set and a TTL'],
    scale: '~1 GB for the global fleet, zone redundant, one ring per city.',
    fail: 'A lost shard is rebuilt from the last 5 minutes of the stream.',
    doc: '§7, §13.5',
  },
  {
    id: 'cos', x: 1160, y: 300, w: 220, h: 140, kind: 'data',
    title: 'Cosmos DB', sub: 'trips · partition by city',
    role: ['One row per trip, versioned, point-read by id', 'Partitioned by city, then by time bucket', 'Multi-region writes inside the region quorum'],
    scale: '62 GB a day, 68 TB over three years, 25M point writes a day.',
    fail: 'A region write failure fails over in 30 s with RPO 0 inside the region.',
    doc: '§14.2, §10.2',
  },
  {
    id: 'sql', x: 1160, y: 520, w: 220, h: 120, kind: 'data',
    title: 'Azure SQL', sub: 'ledger · money',
    role: ['One ledger row per capture, idempotent by trip and version', 'The statement, payout and tax record', 'Reconciled daily against the provider file'],
    scale: '25M captures a day; a small database with a large guarantee.',
    fail: 'A failover group holds money writes for a minute, and the ride still ends.',
    doc: '§14.1, §7.3',
  },
  {
    id: 'eh', x: 1470, y: 60, w: 230, h: 130, kind: 'async',
    title: 'Event Hubs', sub: 'trip events · city partition',
    role: ['One ordered event stream per trip', 'Partitioned by city for locality and residency', 'The replay source for a shard rebuild'],
    scale: '1B events a day, 46k/s peak, 32 throughput units, 7-day retention.',
    fail: 'A stream lag delays analytics and ops maps, never a ride.',
    doc: '§14.3, §7.4',
  },
  {
    id: 'adx', x: 1470, y: 300, w: 230, h: 120, kind: 'ops',
    title: 'Data Explorer', sub: 'live ops · ETA curves',
    role: ['Cell supply and demand, minute by minute', 'ETA error against reality', 'The post-incident timeline for one trip'],
    scale: '30 days hot; hundreds of GB, not terabytes.',
    fail: 'An analytics outage costs the post-mortem, never the marketplace.',
    doc: '§19.2',
  },
  {
    id: 'blob', x: 1470, y: 520, w: 230, h: 120, kind: 'async',
    title: 'Blob and Fabric', sub: 'breadcrumbs · lake',
    role: ['Parquet breadcrumbs, sampled at 1/15 s', 'Trip and fare history for analysts', 'Deletion jobs that must provably finish'],
    scale: '48 GB a day, 52 TB over three years, lifecycle-tiered.',
    fail: 'A cold-store outage delays a dispute, never a payment.',
    doc: '§14.4, §14.6',
  },
  {
    id: 'pay', x: 580, y: 520, w: 210, h: 120, kind: 'compute',
    title: 'Payment service', sub: 'authorise · capture',
    role: ['Authorises the quoted amount at the request', 'Captures the final fare once, by key', 'Queues captures when the provider is slow'],
    scale: '25M captures a day, provider-bound at 1–5 s.',
    fail: 'A provider outage queues the money; the ride still completes.',
    doc: '§7.3, §16.1',
  },
  {
    id: 'psp', x: 290, y: 520, w: 230, h: 110, kind: 'client',
    title: 'Payment provider', sub: 'card · tokens · webhooks',
    role: ['Holds the card; the platform holds a token', 'Authorises and captures with idempotency keys', 'Calls back with signed events, twice if it likes'],
    scale: 'A few thousand authorisations a second at peak.',
    fail: 'A decline is a customer problem with a policy, not a stock problem.',
    doc: '§18.3',
  },
  {
    id: 'push', x: 580, y: 760, w: 210, h: 120, kind: 'async',
    title: 'Notification Hubs', sub: 'offers · 14M devices',
    role: ['Wakes a driver for an offer', 'Delivers a backgrounded rider an arrival', 'Sharded per geo-pod by device range'],
    scale: '14M devices registered; the registry, not the send, is the limit.',
    fail: 'A push outage falls back to polling, then to SMS for safety.',
    doc: '§15.4, §16.1',
  },
  {
    id: 'ops', x: 30, y: 520, w: 200, h: 110, kind: 'ops',
    title: 'Ops console', sub: 'city state live',
    role: ['Supply, demand, ETA and surge per hexagon', 'Kill switches per feature and per city', 'Break-glass to one trip, with an audit record'],
    scale: 'One city is the unit of operations, not the planet.',
    fail: 'The console being down is not the platform being down.',
    doc: '§5.1, §19',
  },
  {
    id: 'rec', x: 290, y: 760, w: 230, h: 120, kind: 'ops',
    title: 'Trip reconciler', sub: 'orphans · settle · audit',
    role: ['Finds searching trips older than their budget', 'Completes or releases orphaned leases', 'Settles completed trips with no fare'],
    scale: 'Runs every 30 s per partition over the open set.',
    fail: 'The reconciler is why the design needs no distributed transaction.',
    doc: '§16.2',
  },
  {
    id: 'ci', x: 30, y: 760, w: 200, h: 110, kind: 'ops',
    title: 'GitHub Actions', sub: 'OIDC · canary city',
    role: ['Builds, scans, deploys with a federated credential', 'Promotes a dispatch of the new version', 'Canaries one city before the rest'],
    scale: 'A release train per day; the stateful train is a promotion, not a restart.',
    fail: 'A bad release is a flag per city and a rollback, not an outage.',
    doc: '§13',
  },
];

export const EDGES: Edge[] = [
  { id: 'e-rider-fd', a: 'rider', b: 'fd', kind: 'main', label: 'request' },
  { id: 'e-driver-fd', a: 'driver', b: 'fd', kind: 'main', label: 'position' },
  { id: 'e-fd-gw', a: 'fd', b: 'gw', kind: 'main' },
  { id: 'e-fd-api', a: 'fd', b: 'api', kind: 'main' },
  { id: 'e-api-trip', a: 'api', b: 'trip', kind: 'main' },
  { id: 'e-trip-dis', a: 'trip', b: 'dis', kind: 'main', label: 'dispatch' },
  { id: 'e-dis-redis', a: 'dis', b: 'redis', kind: 'data', label: 'lease' },
  { id: 'e-dis-route', a: 'dis', b: 'route', kind: 'data', label: 'ETA' },
  { id: 'e-dis-push', a: 'dis', b: 'push', kind: 'async', label: 'offer' },
  { id: 'e-push-driver', a: 'push', b: 'driver', kind: 'side' },
  { id: 'e-fd-ing', a: 'fd', b: 'ing', kind: 'main' },
  { id: 'e-ing-redis', a: 'ing', b: 'redis', kind: 'data', label: 'latest' },
  { id: 'e-ing-eh', a: 'ing', b: 'eh', kind: 'async', label: 'sampled' },
  { id: 'e-trip-cos', a: 'trip', b: 'cos', kind: 'data', label: 'trip row' },
  { id: 'e-trip-eh', a: 'trip', b: 'eh', kind: 'async', label: 'events' },
  { id: 'e-trip-pay', a: 'trip', b: 'pay', kind: 'data', label: 'settle' },
  { id: 'e-pay-psp', a: 'pay', b: 'psp', kind: 'side' },
  { id: 'e-pay-sql', a: 'pay', b: 'sql', kind: 'data', label: 'ledger' },
  { id: 'e-pricing-dis', a: 'pricing', b: 'dis', kind: 'data', label: 'multiplier' },
  { id: 'e-eh-adx', a: 'eh', b: 'adx', kind: 'side' },
  { id: 'e-eh-blob', a: 'eh', b: 'blob', kind: 'side' },
  { id: 'e-adx-ops', a: 'adx', b: 'ops', kind: 'side' },
  { id: 'e-ops-dis', a: 'ops', b: 'dis', kind: 'side', label: 'kill switch' },
  { id: 'e-rec-trip', a: 'rec', b: 'trip', kind: 'side', label: 'repair' },
  { id: 'e-rec-cos', a: 'rec', b: 'cos', kind: 'side' },
  { id: 'e-ci-dis', a: 'ci', b: 'dis', kind: 'side', label: 'promote' },
  { id: 'e-trip-gw', a: 'trip', b: 'gw', kind: 'side', label: 'push' },
];

export const SCENARIOS: Scenario[] = [
  {
    name: 'A ride, end to end',
    summary: 'A tap becomes a trip, a driver, a fare — in that order.',
    steps: [
      {
        title: 'The tap is one request with a key',
        text: 'The app sends the request with an idempotency key and the quote it was shown. Front Door terminates TLS at the nearest POP and routes by city; the API validates the quote and the quota before anything is written.',
        nodes: ['rider', 'fd', 'api'],
        edges: ['e-rider-fd', 'e-fd-api'],
        latency: '30 ms',
        state: 'no trip yet',
        risk: 'A request without a key becomes two trips on a retried tap',
      },
      {
        title: 'The trip is durable before the first offer',
        text: 'The trip actor writes state `requested` with a quorum in-region, then the API returns 201. This ordering is the design: if the offer went first, a crash could leave a car driving to a rider the system does not know.',
        nodes: ['api', 'trip', 'cos'],
        edges: ['e-api-trip', 'e-trip-cos'],
        latency: '12 ms',
        state: 'requested, v1',
        risk: 'An offer before a durable trip is a ghost ride',
      },
      {
        title: 'Dispatch runs in the cell',
        text: 'The dispatch shard ring-searches its cell index for idle cars, runs one ETA search from the pickup, routes the top five, and builds a cost matrix. Two seconds of demand is the batch: the whole neighbourhood is assigned together.',
        nodes: ['trip', 'dis', 'redis', 'route'],
        edges: ['e-trip-dis', 'e-dis-redis', 'e-dis-route'],
        latency: '16 ms',
        state: 'searching',
        risk: 'Routing every candidate instead of the top five is 50× the work for the same driver',
      },
      {
        title: 'The driver takes the lease',
        text: 'The offer goes out over the driver push channel with a 12 s TTL. On accept, the shard compares and sets the driver state with a fencing token: the second accept, from any shard, sees a moved version and is told `taken`.',
        nodes: ['dis', 'push', 'driver', 'redis'],
        edges: ['e-dis-push', 'e-push-driver', 'e-dis-redis'],
        latency: '9 s (a human)',
        state: 'accepted, lease 7f2a',
        risk: 'Two dispatch shards both winning one driver is two riders, one car',
      },
      {
        title: 'The rider sees one driver',
        text: 'The trip actor moves to `accepted` and pushes to the rider gateway. The rider and the driver now watch the same events at 1 Hz, each with a sequence number; a missed sequence is a resync, not a reconnect.',
        nodes: ['trip', 'gw', 'rider'],
        edges: ['e-trip-gw', 'e-fd-gw'],
        latency: '20 ms',
        state: 'accepted → arrived',
        risk: 'Events out of order show a car arriving before it was assigned',
      },
      {
        title: 'The trip ends, and the money moves once',
        text: 'On completion the fare is computed from the trip’s own route and rule-set version. The payment service writes the ledger row first, then captures with a key of trip id and version: a retried capture is the same charge.',
        nodes: ['trip', 'pay', 'sql', 'psp'],
        edges: ['e-trip-pay', 'e-pay-sql', 'e-pay-psp'],
        latency: '1.2 s',
        state: 'settled',
        risk: 'A capture without a key is a double charge and a refund',
      },
    ],
  },
  {
    name: 'The position firehose',
    summary: 'Two million writes a second that must never reach a disk.',
    steps: [
      {
        title: 'Every driver reports every four seconds',
        text: '8M online drivers at one sample each four seconds is 2M writes a second. The app batches on radio wake; the path is HTTPS, idempotent and order-free, because only the latest position matters.',
        nodes: ['driver', 'fd'],
        edges: ['e-driver-fd'],
        latency: '2M writes/s',
        state: '—',
        risk: 'A position queue replayed in order is a very expensive way to learn where a car is',
      },
      {
        title: 'Validation is a product feature',
        text: 'Ingest rejects a speed above 200 km/h, flags an accuracy beyond 100 m, and reviews a 2 km jump in four seconds. A spoofed position is a car that teleports and an ETA that lies.',
        nodes: ['fd', 'ing'],
        edges: ['e-fd-ing'],
        latency: '40 ms p99',
        state: 'validated',
        risk: 'Indexing a bad position poisons every dispatch in that cell',
      },
      {
        title: 'The cache is the state; the stream is the record',
        text: 'The cell buffer replaces the latest position per driver and updates the cell membership. Dispatch reads that memory; the stream is sampled and written for analytics and for a shard rebuild.',
        nodes: ['ing', 'redis', 'eh'],
        edges: ['e-ing-redis', 'e-ing-eh'],
        latency: '25k batch writes/s',
        state: 'cell 500 m',
        risk: 'Dispatch consuming the stream makes the ride path depend on analytics',
      },
      {
        title: 'A restart is a replay',
        text: 'A shard that loses its memory replays five minutes of its city’s partition into the cache, then takes its cells. Drivers re-register on their next position, which is at most four seconds away.',
        nodes: ['eh', 'redis', 'dis'],
        edges: ['e-ing-eh', 'e-dis-redis'],
        latency: '< 5 min',
        state: 'rebuilt',
        risk: 'A rebuild with no bound is a shard that never comes back',
      },
    ],
  },
  {
    name: 'A concert ends',
    summary: '18,000 people, 300 cars, and a price that has to clear.',
    steps: [
      {
        title: 'Demand is not the problem; supply per hexagon is',
        text: '6,300 requests in twelve minutes in one district is 8.75/s — a rounding error globally and 7× the local supply. The platform does not fall over; it becomes slow and expensive, honestly.',
        nodes: ['pricing', 'ops'],
        edges: ['e-adx-ops'],
        latency: 'minutes',
        state: 'demand:supply 4.7:1',
        risk: 'Scaling the API does nothing at all for this incident',
      },
      {
        title: 'The multiplier is a market, not a knob',
        text: 'Pricing solves demand at a price against supply at a price. Above the cap it clamps and says so; hysteresis keeps a cell from flickering and smoothing keeps two neighbours from being a cliff.',
        nodes: ['pricing', 'dis', 'rider'],
        edges: ['e-pricing-dis'],
        latency: 'per minute',
        state: '2.2×',
        risk: 'A per-request multiplier with no hold flickers while the rider reads it',
      },
      {
        title: 'The forecast moves supply before the demand',
        text: 'A fixture list is public. The forecast knows the district at 21:45, so incentives pay drivers to move there at 21:15 and the dispatcher prefers assignments that end inside it.',
        nodes: ['ops', 'pricing', 'driver'],
        edges: ['e-ops-dis', 'e-dis-push'],
        latency: '15-minute horizon',
        state: 'pre-positioned',
        risk: 'A platform that reacts to a concert ending is already too late',
      },
      {
        title: 'What the rider is told is the design',
        text: 'When the escalation ladder runs out, the answer is a scheduled pickup, a different product, or an honest "no cars nearby" with a retry time — never a spinner that never resolves.',
        nodes: ['rider', 'gw', 'api'],
        edges: ['e-fd-gw', 'e-fd-api'],
        latency: '—',
        state: 'no_driver',
        risk: 'A spinner that never resolves is the bug; an honest no is the feature',
      },
    ],
  },
  {
    name: 'A dispatch shard dies',
    summary: 'Wedged between a lease and a trip: who owns the car?',
    steps: [
      {
        title: 'The rounds stop',
        text: 'A dispatch shard stops emitting rounds. Its lease on the cells expires after 15 s, which is the only signal the platform needs: the standby knows it is allowed to take over.',
        nodes: ['dis', 'redis'],
        edges: ['e-dis-redis'],
        latency: '15 s detection',
        state: 'lease expired',
        risk: 'Two leaders with valid leases is two dispatchers for one driver',
      },
      {
        title: 'The standby takes the cells and replays',
        text: 'The warm standby rebuilds the cell index from the last minutes of the stream, then re-issues offers for the open trips. Offer ids make a replayed offer a duplicate, not a second ride.',
        nodes: ['dis', 'eh', 'redis'],
        edges: ['e-ing-eh', 'e-dis-redis'],
        latency: '30 s RTO',
        state: 'cells moved',
        risk: 'A replay without offer ids sends every offer twice',
      },
      {
        title: 'Travelling trips are unaffected',
        text: 'A trip in progress does not need the dispatcher. It needs the trip actor, the driver app and the log — all of which are somewhere else, and all of which are still up.',
        nodes: ['trip', 'cos', 'driver'],
        edges: ['e-trip-cos', 'e-dis-push'],
        latency: '0',
        state: 'in_progress',
        risk: 'A ride that depends on dispatch after it starts is a ride that stops in traffic',
      },
      {
        title: 'The reconciler closes the loop',
        text: 'The reconciler finds a searching trip with no lease, or a lease with no trip, and repairs it: complete the transition or release the lease, and re-dispatch. Idempotent, repeated, and not a transaction.',
        nodes: ['rec', 'trip', 'cos'],
        edges: ['e-rec-trip', 'e-rec-cos'],
        latency: '≤ 30 s',
        state: 'repaired',
        risk: 'No reconciler means every partial failure becomes a manual page',
      },
    ],
  },
  {
    name: 'A region fails',
    summary: 'The city moves regions; the trip in progress does not move at all.',
    steps: [
      {
        title: 'Health probes fail and the router answers',
        text: 'Front Door sees the region unhealthy for 60 s and sends its cities to the paired region. The router is a read-only map of city to region, versioned in Git — it has no dependencies to fail.',
        nodes: ['fd', 'gw', 'api'],
        edges: ['e-fd-api', 'e-fd-gw'],
        latency: '60 s',
        state: 'routing changed',
        risk: 'A writable global router is one write away from a global outage',
      },
      {
        title: 'Trips and ledger fail over with their RPO',
        text: 'Cosmos DB promotes its replica with RPO 0 inside the region quorum; the SQL failover group moves money in about a minute. The measured cross-region RPO is five minutes of events, and it is measured, not asserted.',
        nodes: ['cos', 'sql', 'trip'],
        edges: ['e-trip-cos', 'e-pay-sql'],
        latency: '30 s writes, 60 s money',
        state: 'promoted',
        risk: 'A failover that has never been drilled is not an RTO',
      },
      {
        title: 'Dispatch is rebuilt, not restored',
        text: 'The new region has no live state. It rebuilds the cell index from the stream, drivers re-register within four seconds, and offers restart after 90 s. New matching costs 15 minutes of a city, not an hour.',
        nodes: ['dis', 'ing', 'redis'],
        edges: ['e-ing-redis', 'e-dis-redis'],
        latency: '15 min RTO',
        state: 'rebuilt',
        risk: 'Restoring an in-memory index from a backup is the wrong recovery',
      },
      {
        title: 'A trip in progress keeps driving',
        text: 'The driver’s app holds the trip; the rider’s app holds the last state; the fare is computed when the trip ends wherever it ends. A platform failover is not a reason to stop a car mid-journey.',
        nodes: ['driver', 'rider', 'trip'],
        edges: ['e-push-driver', 'e-fd-gw'],
        latency: '—',
        state: 'completed',
        risk: 'A trip that fails over is a passenger in a stopped car',
      },
    ],
  },
];

export function nodeById(id: string): Node | undefined {
  return NODES.find((node) => node.id === id);
}
