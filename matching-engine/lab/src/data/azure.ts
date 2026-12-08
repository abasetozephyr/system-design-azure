/**
 * The Azure mapping, one row per concern, and the failover runbooks that match
 * the written deployment design. A row is not "we use this service": it is the
 * concern, the service that takes it, why that one and what breaks when it does.
 */

export interface AzureRow {
  area: string;
  concern: string;
  service: string;
  tier: string;
  why: string;
  failure: string;
}

export const AZURE_AREAS = [
  'Entry',
  'Gateway',
  'Trading core',
  'Market data',
  'State & record',
  'Operations',
  'Geo-redundancy',
];

export const AZURE_ROWS: AzureRow[] = [
  {
    area: 'Entry',
    concern: 'Global anycast entry, TLS and routing to the nearest healthy region',
    service: 'Azure Front Door Premium',
    tier: 'Premium, all regions',
    why: 'One anycast name, TLS at the edge, health probes per region and a routing decision that does not need a human. It is the only component that sees every client.',
    failure: 'A point of presence is removed from anycast automatically; a region is removed by a probe. A bad routing rule is a global outage, so it changes by release, not by hand.',
  },
  {
    area: 'Entry',
    concern: 'Web application firewall and per-client request limits',
    service: 'Front Door WAF with managed rule sets',
    tier: 'Premium policy',
    why: 'The public surface is where volumetric and credential attacks land. WAF is the only layer that can drop them before a gateway pod spends a thread on them.',
    failure: 'A false positive blocks a firm, which is a support incident. Rules are staged in detection mode and promoted, never edited live.',
  },
  {
    area: 'Entry',
    concern: 'Region failover for non-HTTP traffic and colo circuits',
    service: 'Azure Traffic Manager + Azure DNS',
    tier: 'Performance and priority routing',
    why: 'FIX over a private circuit and binary sessions do not go through an HTTP front door. DNS plus health probes is the only region-level switch for them.',
    failure: 'DNS TTL is the user-visible outage, which is why the TTL is short for sessions and long for static names.',
  },
  {
    area: 'Entry',
    concern: 'A private, low-latency path for colocated clients',
    service: 'ExpressRoute Direct, private peering',
    tier: '10 Gbps or 100 Gbps circuits, two locations',
    why: 'A colocated client measures microseconds. The public edge and its WAF are the wrong path for it, so it gets its own circuit and its own gateway pool.',
    failure: 'Two diverse circuits, each with its own peering location; a single circuit failure is a route change, not a venue outage.',
  },
  {
    area: 'Gateway',
    concern: 'Stateless order entry that absorbs the user count',
    service: 'Azure Kubernetes Service, zone-redundant node pools',
    tier: 'System and user node pools, three zones',
    why: 'This tier scales with users, not with order rate. Keeping it stateless means a new replica is a new pod, and a lost zone is a session rebalance.',
    failure: 'A zone loss costs a reconnect for the sessions on it; a pod loss costs nothing because the session state is elsewhere.',
  },
  {
    area: 'Gateway',
    concern: 'Session state, entitlements and per-session throttles',
    service: 'Azure Managed Redis, zone-redundant, Enterprise tier',
    tier: 'Enterprise E10 with active geo-replication',
    why: 'Every request needs the same small decision: is this session allowed to trade this symbol, and how fast. A local cache with Redis as the shared truth is the cheapest correct answer.',
    failure: 'A Redis failover is a cache miss, not a logout: the gateway keeps serving from its cache while it reconnects.',
  },
  {
    area: 'Trading core',
    concern: 'Pre-trade risk: size, notional, price band, kill switch',
    service: 'In-process risk tier; limits replicated through Redis',
    tier: 'Inside the gateway process',
    why: 'A risk check that is a network hop is a latency budget nobody approves. It runs in the same process as the gateway and fails closed when it cannot read the limits.',
    failure: 'If the limit state is unreadable, every new order is rejected. A venue that guesses is a venue that lets a fat finger through.',
  },
  {
    area: 'Trading core',
    concern: 'One order for every command, and the journal that survives the host',
    service: 'Azure Dedicated Host with local NVMe; Event Hubs for shipping',
    tier: 'Dedicated Host, single tenant, proximity placement group',
    why: 'The sequencer is a single writer with a sequential append. It needs a physical core, no noisy neighbour and a disk that does not lie about fsync.',
    failure: 'The host is crash-stop. Recovery is a replay of the journal on another host, with the RPO equal to the last group commit.',
  },
  {
    area: 'Trading core',
    concern: 'The matching engine for a set of symbols',
    service: 'Azure Dedicated Host, one process per engine, pinned cores',
    tier: 'Fsv2 or HBv4 hosts, one zone',
    why: 'One thread, no GC, no sharing. This is the only component where the order of commands is the state, so it is the only one that cannot be scaled out within a symbol.',
    failure: 'Crash-stop plus a hot standby at the same sequence. Promotion is a flag swap; rebuild is a replay, and that is the difference between 60 ms and 10 minutes.',
  },
  {
    area: 'Trading core',
    concern: 'A standby that is already at the same sequence',
    service: 'A second Dedicated Host in another availability zone',
    tier: 'Same SKU, same image, same journal consumer',
    why: 'A warm standby that applies the same commands and suppresses output is the cheapest way to get RPO 0 inside a region. Its digest is the alarm.',
    failure: 'Its own failure is invisible: the primary keeps trading and the standby is rebuilt from the journal in the background.',
  },
  {
    area: 'Market data',
    concern: 'Snapshot plus delta per symbol, conflated per subscriber',
    service: 'Market data distributors on AKS, Event Hubs as the spine',
    tier: 'Compute-optimised nodes, one distributor per 2.5 Gbps',
    why: 'The fan-out, not the matching, sets the size of the system. Conflation turns "send every update" into "send the latest", which is what makes millions of sessions affordable.',
    failure: 'A dropped delta is a sequence hole that a consumer detects and fills. A silent hole in a price feed is worse than a visible delay.',
  },
  {
    area: 'Market data',
    concern: 'Holding millions of sockets without holding them in a gateway',
    service: 'Azure Web PubSub, premium tier',
    tier: 'Premium, multiple units per region',
    why: 'A gateway pod that holds 40k sockets is a gateway pod that dies with 40k clients. Web PubSub is the tier whose only job is the socket.',
    failure: 'A reconnect storm is the real risk: backoff, jitter and a snapshot on reconnect, never a replay of every missed delta.',
  },
  {
    area: 'State & record',
    concern: 'The durable, ordered command stream',
    service: 'Azure Event Hubs Premium with processing units',
    tier: 'Premium, zone-redundant, capture to storage',
    why: 'It is the same log the replicas read and the archive keeps. Ordering per partition plus retention is exactly the contract the engine needs.',
    failure: 'Throughput units saturate before storage does; the alarm is on ingress, not on disk. Capture lag is the archive RPO.',
  },
  {
    area: 'State & record',
    concern: 'The permanent record: every command, forever',
    service: 'Azure Data Lake Storage Gen2 with an immutability policy',
    tier: 'RA-GZRS, cool tier after 30 days',
    why: 'Replay, dispute and the regulator all need the same bytes. Immutability is the point: a record that can be edited is not evidence.',
    failure: 'A second region copy is the recovery path; a restore is a read, not a backup tape.',
  },
  {
    area: 'State & record',
    concern: 'Trades, positions and the clearing ledger',
    service: 'Azure SQL, Business Critical, zone-redundant, auto-failover group',
    tier: 'Business Critical, 2 regions',
    why: 'These are relational facts with a settlement lifecycle. ACID, a real schema and a failover group are worth the milliseconds because this path is off the hot path.',
    failure: 'A failover group moves writes to the secondary region; the application retries idempotently on trade id.',
  },
  {
    area: 'State & record',
    concern: 'Reference data: tick sizes, bands, halts, calendars',
    service: 'Azure SQL plus a versioned cache pushed to risk and engines',
    tier: 'Business Critical, small',
    why: 'It is tiny and it is dangerous: a wrong tick size changes every price in a symbol. Versioning makes a bad change a rollback instead of an incident review.',
    failure: 'A stale version is detected by the engine at start-up; a bad version is rolled back by number, not by hand.',
  },
  {
    area: 'Operations',
    concern: 'Per-symbol latency, ring depth and digest mismatches',
    service: 'Azure Monitor, Managed Prometheus, Grafana, Application Insights',
    tier: 'Workspace per region, dashboards per service',
    why: 'The three alarms that matter are per-symbol latency, sequencer ring depth and replica digest mismatch. Everything else is detail you read after those three are green.',
    failure: 'Telemetry is buffered locally and never blocks trading: a venue that stops because logging is down is a self-inflicted outage.',
  },
  {
    area: 'Operations',
    concern: 'Market abuse surveillance and the audit trail',
    service: 'Azure Data Explorer, Microsoft Sentinel for security events',
    tier: 'Two clusters, one per region',
    why: 'Spoofing and layering are queries over the record, not checks in the engine. Seconds behind is acceptable; missing data is not.',
    failure: 'Rebuilt from the archive; a surveillance outage is a regulatory finding, not a trading outage.',
  },
  {
    area: 'Operations',
    concern: 'Identities, certificates and the keys that sign them',
    service: 'Microsoft Entra ID, Key Vault Managed HSM, workload identity',
    tier: 'Managed HSM, FIPS 140-2 level 3',
    why: 'Firm sessions are mTLS with short-lived certificates. A secret in a config file is a secret in a git history, so the keys live in an HSM and the workloads get tokens.',
    failure: 'A certificate expiry is a venue outage with a 30-minute break-glass runbook, tested on a calendar, not discovered at 09:29.',
  },
  {
    area: 'Operations',
    concern: 'Deploying a stateful engine without stopping the market',
    service: 'Azure Container Registry, GitHub Actions with OIDC, Bicep',
    tier: 'Same image digest in every region',
    why: 'The engine is a stateful process, so the release is a drain, a replay into the new version and a symbol-by-symbol switch — not a rolling restart of a stateless fleet.',
    failure: 'A bad release rolls back by digest, symbol by symbol. The journal makes the rollback a replay, not a guess.',
  },
  {
    area: 'Geo-redundancy',
    concern: 'A second region that can take the flow',
    service: 'A paired Azure region, warm cluster, RA-GZRS storage',
    tier: 'Same footprint at reduced capacity',
    why: 'The standby region runs the same engines for its own symbols and consumes the journal of the active region. It is warm because a cold start for a matching engine is a replay of hours.',
    failure: 'Region loss is a Front Door and DNS change plus a replay of the shipping lag; the runbook is measured in minutes, and the RPO is in seconds.',
  },
  {
    area: 'Geo-redundancy',
    concern: 'Losing a whole availability zone without losing a command',
    service: 'Zone-redundant node pools, zone-redundant Event Hubs, standby in another zone',
    tier: 'Three zones per region',
    why: 'A zone failure is the most likely infrastructure failure that matters. Every stateful component has a copy in another zone, and the stateless tiers rebalance.',
    failure: 'Capacity after a zone loss is the design point: two thirds of the fleet must still carry the peak, or the third zone was decoration.',
  },
];

export interface FailoverStep {
  at: string;
  text: string;
}

export interface FailoverScenario {
  id: string;
  label: string;
  blurb: string;
  rto: string;
  rpo: string;
  steps: FailoverStep[];
}

export const FAILOVERS: FailoverScenario[] = [
  {
    id: 'engine-host',
    label: 'An engine host dies',
    blurb: 'The most common real failure: a host, not a region.',
    rto: '60–300 ms',
    rpo: 'zero',
    steps: [
      { at: 'T+0', text: 'The host stops answering. The supervisor detects a missed heartbeat within a few milliseconds.' },
      { at: 'T+20 ms', text: 'The standby in the other zone is promoted. Its book is at the same sequence because it applied the same commands.' },
      { at: 'T+60 ms', text: 'Sessions reconnect to the new primary and resume from their last sequence. No client order is lost; nothing is rebuilt.' },
      { at: 'T+1 min', text: 'A replacement host is built by replaying the journal, then catches up live. It is a follower until its digest matches.' },
      { at: 'T+15 min', text: 'The incident review reads the journal, not a memory dump: the exact command stream is the evidence.' },
    ],
  },
  {
    id: 'zone',
    label: 'An availability zone is lost',
    blurb: 'The failure mode the three-zone layout exists for.',
    rto: 'under 1 s',
    rpo: 'zero',
    steps: [
      { at: 'T+0', text: 'Every host in one zone stops. The other two zones see the heartbeats stop together, which is the signal that it is a zone and not a host.' },
      { at: 'T+200 ms', text: 'Every shard promotes its standby in a surviving zone. Market data distributors rebalance their subscribers.' },
      { at: 'T+800 ms', text: 'Gateways reschedule pods; sessions reconnect with jittered backoff so the reconnect storm does not finish the job.' },
      { at: 'T+5 min', text: 'The venue is running at two thirds of its fleet. The capacity plan requires that this is still above peak.' },
      { at: 'T+hours', text: 'The zone returns. Hosts rejoin as followers and are promoted back only when their digest matches, and only in a maintenance window.' },
    ],
  },
  {
    id: 'region',
    label: 'A region is lost',
    blurb: 'Geo-redundancy, and the only scenario where an order can be lost.',
    rto: '5–15 min',
    rpo: 'seconds',
    steps: [
      { at: 'T+0', text: 'Region A is unreachable. Front Door health probes and Traffic Manager agree, and new sessions are routed to region B.' },
      { at: 'T+30 s', text: 'Region B promotes its engines for region A’s symbols. The journal shipped asynchronously, so the lag is the RPO: orders in it are lost.' },
      { at: 'T+60 s', text: 'Clients are told which sequence numbers are gone and re-submit. Silently replaying them would risk a duplicate fill, which is worse than a rejection.' },
      { at: 'T+5 min', text: 'Trade capture and clearing reconcile the boundary: what each side has, what is missing, and what is therefore not a trade.' },
      { at: 'T+days', text: 'Region A returns as the standby. It does not take a single order until its digest matches region B.' },
    ],
  },
  {
    id: 'journal-lag',
    label: 'The journal link lags',
    blurb: 'The quiet failure that turns a good failover into a data loss.',
    rto: 'not applicable',
    rpo: 'grows by the second',
    steps: [
      { at: 'T+0', text: 'Ingress to Event Hubs saturates, or the cross-region link does. The primary notices nothing: it is writing locally.' },
      { at: 'T+30 s', text: 'The RPO alarm fires on shipping lag, not on error rate. Nothing has failed yet, which is why this alarm has to exist.' },
      { at: 'T+1 min', text: 'The gateway sheds and throttles the noisiest sessions, because a matching engine that cannot ship a journal is one that cannot be recovered.' },
      { at: 'T+5 min', text: 'The link recovers and the backlog ships. A failover during the lag would have lost those commands, an hour later.' },
      { at: 'T+30 min', text: 'The postmortem changes the trigger: shipping lag is a first-class SLO, not a background metric.' },
    ],
  },
  {
    id: 'release',
    label: 'A bad engine release',
    blurb: 'A stateful release is a drain, not a rolling restart.',
    rto: '2–5 min',
    rpo: 'zero',
    steps: [
      { at: 'T+0', text: 'The new build passes replay on yesterday’s journal and a shadow run on live commands. Digest equality is the gate.' },
      { at: 'T+1 min', text: 'One symbol is drained: the gateway stops sending it new orders, the engine finishes the book, the process restarts on the new digest.' },
      { at: 'T+2 min', text: 'The symbol rejoins. If its digest diverges from the standby, the release stops and that symbol replays on the old build.' },
      { at: 'T+hours', text: 'Symbols migrate in batches. A venue where one bad symbol rolls back is a venue that stays open.' },
      { at: 'T+1 day', text: 'The journal is replayed end to end against the new build: the final proof that it is behaviour-compatible, not just crash-free.' },
    ],
  },
];
