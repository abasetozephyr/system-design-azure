export type Layer =
  | 'edge'
  | 'compute'
  | 'log'
  | 'stream'
  | 'store'
  | 'archive'
  | 'analytics'
  | 'control'
  | 'delivery'
  | 'product'
  | 'ops'
  | 'platform';

export type NodeKind =
  | 'clients'
  | 'frontdoor'
  | 'app'
  | 'eh'
  | 'agg'
  | 'redis'
  | 'blob'
  | 'adx'
  | 'recon'
  | 'pubsub'
  | 'dashboard'
  | 'monitor'
  | 'grafana'
  | 'platform';

export interface NodeInfo {
  kicker: string;
  title: string;
  layer: Layer;
  what: string;
  why: string;
  knob: string;
  failure: string;
  limit?: string;
}

export const NODE_INFO: Record<NodeKind, NodeInfo> = {
  clients: {
    kicker: 'TRAFFIC',
    title: 'Global users',
    layer: 'product',
    what: 'Browsers and mobile clients on every continent. Each active user makes roughly one API request every ten seconds and may hold a dashboard socket open.',
    why: 'This is the demand model: 100k concurrent users x 0.1 req/s = 10k RPS average, x3 burst = 30k RPS peak. The dashboard socket is not an API request and is not counted.',
    knob: 'Nothing here is yours to scale; the edge and regions absorb the spread.',
    failure: 'Users do not fail together, which is the point: traffic is uncorrelated across continents, so no single region sees the whole peak.',
  },
  frontdoor: {
    kicker: 'EDGE',
    title: 'Front Door + WAF',
    layer: 'edge',
    what: 'Azure Front Door Premium: global anycast entry, TLS termination, WAF, and health-probed routing to the nearest healthy regional origin. Its per-minute RequestCount metric is an independent edge tally.',
    why: 'One hostname for users in 100+ countries, with the first hop kept short. Origin failover removes a dead region from rotation in seconds, without DNS TTL games.',
    knob: 'Origin groups with priority and health probes; caching rules (never cache responses you count). At the 50k-RPS tier, the edge tally also drives 1:10 sampling for dimension breakdowns.',
    failure: 'The global edge is the most available layer you own. If a region dies, traffic shifts. If batches are lost downstream, RequestCount is the third opinion that exposes the gap.',
    limit: 'Front Door classic retires 31 Mar 2027. Use Standard or Premium.',
  },
  app: {
    kicker: 'COMPUTE',
    title: 'Web app + collector',
    layer: 'compute',
    what: 'Your API plus an in-process collector: a small array of sharded counters, one cell per worker, incremented with a single atomic add. No network call is made on the request path.',
    why: 'Counting must never add latency or a failure dependency to a user request. A local add is nanoseconds. A background flusher turns the accumulated delta into one batch message per second.',
    knob: 'HTTP-concurrency KEDA rule, min 3 replicas per region, zone-redundant environment, and a per-pod budget of ~200 RPS. 30k peak RPS becomes 150 pods across three regions.',
    failure: 'Another replica takes the traffic. Buffered counts since the last flush (at most 1 s) are lost, and the gap is detected by the next heartbeat sequence number.',
  },
  eh: {
    kicker: 'LOG',
    title: 'Event Hubs',
    layer: 'log',
    what: 'A regional append-only log. Each collector publishes one message per second: batchId, window, count delta, and a bounded dimension map. Partitions are keyed by producer, so per-producer order is preserved.',
    why: 'This is the single durable write. Counters, dashboards and corrections are all derived from it, so a bad derived value is recomputed rather than guessed at.',
    knob: 'Throughput units (1 MB/s or 1,000 events/s each) and partitions (consumer parallelism). At the baseline, 150 batches/s peak fits in 2 TUs and 32 partitions.',
    failure: 'Collectors buffer up to 60 s in memory and the dashboard shows last-known + stale. On recovery the backlog applies. A dead pod loses only its pre-durable seconds, and that loss is visible.',
  },
  agg: {
    kicker: 'STREAM',
    title: 'Stream aggregator',
    layer: 'stream',
    what: 'One consumer per partition. It checks the batchId has not already been applied, atomically increments the regional counter keys, and publishes the delta to Web PubSub.',
    why: 'Idempotent apply is what turns at-least-once delivery into an exact count. The delta push is what makes 100k dashboards feel live without 100k polls per second.',
    knob: 'Scale on consumer lag; partitions cap parallelism. Each consumer handles one partition, so a slow region does not stall the others.',
    failure: 'Event Hubs holds the offset. A replacement consumer resumes where the old one stopped, and re-processing is safe because the dedupe check and increment are one atomic script.',
  },
  redis: {
    kicker: 'STORE',
    title: 'Managed Redis',
    layer: 'store',
    what: 'Azure Managed Redis holding sharded counter keys for the regional total and minute buckets, plus a short-lived applied:batchId key for deduplication. Zone-redundant by default.',
    why: 'Sub-millisecond INCRBY, and active geo-replication merges concurrent increments from every member region using CRDT semantics. Each region writes locally; no cross-region write on the hot path.',
    knob: 'Shard count (key-level parallelism), memory tier, and a geo-replication group of up to five regions (Redis 7.4). The write load is 1/s per pod, not 1 per request.',
    failure: 'The zone-redundant replica takes over within the region. If a whole region is lost, the surviving members keep serving and converge when it returns. Replication has no sync-time SLA.',
    limit: 'Active geo-replication and persistence cannot both be enabled. Geo-replication needs identical cache configuration in every member.',
  },
  blob: {
    kicker: 'ARCHIVE',
    title: 'Blob Capture',
    layer: 'archive',
    what: 'Event Hubs Capture writes every batch to an immutable, cheap, geo-redundant archive, partitioned by namespace and date.',
    why: 'Replay and audit. If a deployment corrupts a derived counter, you rebuild from the archive instead of explaining a missing number.',
    knob: 'Retention and lifecycle tiering to cool or archive storage. At this volume the archive is cents per month, not a cost driver.',
    failure: 'Capture lags, but the live path is unaffected. ADX backfill catches up from the same store.',
  },
  adx: {
    kicker: 'ANALYTICS',
    title: 'Data Explorer',
    layer: 'analytics',
    what: 'Azure Data Explorer ingests the captured batches and runs KQL over the log: exact totals, per-minute materialized views, per-region and per-route breakdowns.',
    why: 'A second, independent materialization of the same immutable input. This is the authoritative number; it is slower than Redis and that is fine.',
    knob: 'Cluster size and streaming versus queued ingestion; materialized views per minute, region and hour. 150 batches/s is a very small ADX workload.',
    failure: 'The fast path keeps displaying the Redis view. Reconciliation pauses and an alert fires; the number stays monotonic and visibly stale.',
  },
  recon: {
    kicker: 'CONTROL',
    title: 'Reconciler',
    layer: 'control',
    what: 'A Container Apps Job that every 60 s compares the ADX truth with the Redis view, computes drift, and publishes a correction latch.',
    why: 'Gives the displayed total an accuracy floor without putting the log on the dashboard critical path. The correction is additive and latched, so the display never moves backwards.',
    knob: 'Schedule and lookback window. A blob lease plus a fencing token ensures only one instance can write a correction.',
    failure: 'The fast view keeps running. A drift alert fires if no reconciliation has completed in five minutes.',
  },
  pubsub: {
    kicker: 'DELIVERY',
    title: 'Web PubSub',
    layer: 'delivery',
    what: 'Pushes 1 s counter deltas to every connected dashboard over WebSocket, with groups per region and reconnect handling.',
    why: 'Removes 100k viewers x 1 req/s from your API and your request count. Polling would become the largest source of traffic you are trying to measure.',
    knob: 'Units and groups; scale before a known event. A dashboard socket is not an API request and does not inflate the counter.',
    failure: 'Dashboards fall back to polling every 5 s with a degraded badge. The counting path does not notice.',
  },
  dashboard: {
    kicker: 'PRODUCT',
    title: 'Live dashboard',
    layer: 'product',
    what: 'Loads a snapshot, then applies monotonic deltas. Always shows the total together with its freshness and the current drift.',
    why: 'A stale counter is still useful; a silently stale one is a lie. Showing as-of and drift is what makes the number trustworthy.',
    knob: 'Static assets behind the same edge. Rendering cost scales with viewers, not with requests counted.',
    failure: 'Nothing in the counting path cares. The dashboard reconnects and catches up from the next snapshot.',
  },
  monitor: {
    kicker: 'OPS',
    title: 'Azure Monitor',
    layer: 'ops',
    what: 'Metrics, alerts, distributed traces and Front Door access logs. Tracks emitted versus applied versus authoritative counts, consumer lag, heartbeat gaps and drift.',
    why: 'The counter must monitor itself. A number nobody can audit is a number nobody should trust.',
    knob: 'Retention, alert rules, and a synthetic probe for the alerting pipeline itself.',
    failure: 'You are blind. Alert on the absence of reconciliation, not only on its output.',
  },
  grafana: {
    kicker: 'OPS',
    title: 'Managed Grafana',
    layer: 'ops',
    what: 'Ops dashboards over Azure Monitor and ADX: RPS by region, p95 freshness, consumer lag, per-region gaps, drift over time.',
    why: 'Separate the operator view from the product dashboard. Different audience, different retention, no risk of leaking an ops query into the customer UI.',
    knob: 'Dashboards as code; one folder per environment.',
    failure: 'The product dashboard is unaffected.',
  },
  platform: {
    kicker: 'PLATFORM',
    title: 'Identity + images',
    layer: 'platform',
    what: 'Key Vault, managed identities and a geo-replicated container registry. No connection strings in code, no shared keys on the data path.',
    why: 'Least privilege and no secret rotation on the request path. A leaked repo should not become a counter-write primitive.',
    knob: 'Managed identity per service; private endpoints for Redis, Event Hubs and ADX.',
    failure: 'Cached tokens keep running services alive; deployments pause.',
  },
};
