# Real-time gaming leaderboard — system design and Azure deployment

A worked design for a global, seasonal, near-real-time leaderboard serving 5M daily players, deployed end to end on Azure. The running example is a leaderboard, but §1–§14 are the general system-design discipline: requirements, estimation, contracts, data, partitioning, consistency, failure. §16 maps it to concrete Azure services.

Companion: [`azure-request-flow.html`](azure-request-flow.html) animates every path described here.

---

## Contents

1. [Problem and scope](#1-problem-and-scope)
2. [Requirements](#2-requirements)
3. [Estimation](#3-estimation-back-of-the-envelope)
4. [High-level architecture](#4-high-level-architecture)
5. [Request paths](#5-request-paths)
6. [API design](#6-api-design)
7. [Data model](#7-data-model)
8. [Redis layer](#8-redis-layer)
9. [Partitioning and sharding](#9-partitioning-and-sharding)
10. [Consistency and idempotency](#10-consistency-and-idempotency)
11. [Code for the critical paths](#11-code-for-the-critical-paths)
12. [Handling huge traffic](#12-handling-huge-traffic)
13. [Reliability and degradation](#13-reliability-and-degradation)
14. [Security and anti-cheat](#14-security-and-anti-cheat)
15. [Observability](#15-observability)
16. [Azure mapping and deployment](#16-azure-mapping-and-deployment)
17. [Failure modes and bottlenecks](#17-failure-modes-and-bottlenecks)
18. [The same architecture for other systems](#18-the-same-architecture-for-other-systems)
19. [Decisions log and open questions](#19-decisions-log-and-open-questions)

---

## 1. Problem and scope

### 1.1 What we are building

A competitive multiplayer game wants leaderboards that feel live: a player submits a score and sees their new rank within a second; everyone else's board updates within a few seconds; boards reset every season without anyone noticing.

Players reach it from a web portal, a mobile app and the game client itself, so the API is HTTP/JSON with a WebSocket channel for live deltas.

### 1.2 In scope

- Submit a score for a board (idempotent).
- Read a board: global, regional, or friends.
- Read "around me": the player's rank and their neighbours.
- Seasonal lifecycle and reset.
- Near-real-time updates for viewers of a board.
- Score plausibility checks before a score is accepted.
- Operational story: deploy, observe, fail over, replay.

### 1.3 Out of scope

Matchmaking, game economy, the authoritative game servers (they own the score), the analytics warehouse, ML-based anti-cheat, moderation tooling.

### 1.4 Assumptions (change these first)

| # | Assumption | Value | If it is wrong |
| --- | --- | --- | --- |
| A1 | Daily active players | 5,000,000 | Scales §3 linearly |
| A2 | Peak concurrency | 20% of DAU (1M) | Drives WebSocket and connection sizing |
| A3 | Leaderboard reads per DAU per day | 120 | Drives edge caching and Redis ops |
| A4 | Score submissions per DAU per day | 20 | Drives write path and Postgres IOPS |
| A5 | Read : write at the client | 6 : 1 | After edge caching it becomes ~1 : 1 at the origin |
| A6 | Boards live at once | 12 (1 global, 8 regional, 3 friend-scoped scopes) | Drives Redis memory |
| A7 | Ranked players per active board | 2,000,000 | Drives sorted-set size |
| A8 | Season length | 1 week, reset Monday 00:00 UTC | Drives reset runbook |
| A9 | Freshness tolerance | 0 s for own rank, ≤ 5 s for a board page | Sets cache TTLs |
| A10 | Regions | EU, NA, APAC + a global board | Data residency and geo-replication |

---

## 2. Requirements

### 2.1 Functional requirements

| ID | Requirement | Acceptance |
| --- | --- | --- |
| FR1 | Submit score | `POST /v1/scores` returns 202 with `accepted: true/false`; the score becomes visible in the player's rank within 1 s (p95) |
| FR2 | Read a board | `GET /v1/leaderboards/{board}` returns the top N with rank, player, score; p95 ≤ 80 ms at the edge |
| FR3 | Read around-me | `GET /v1/leaderboards/{board}/around-me` returns rank ± 2 and is always consistent with the player's own accepted score within 1 s |
| FR4 | Friends board | `GET /v1/leaderboards/friends-{season}` ranks only the caller and up to 500 accepted friends |
| FR5 | Live updates | `GET /v1/leaderboards/{board}/stream` (WebSocket) emits deltas for the subscribed board, resumed from a cursor after reconnect |
| FR6 | Season lifecycle | At reset the new board is empty within 60 s; the previous season stays readable read-only for 90 days |
| FR7 | Plausibility rejection | A score that fails validation is rejected with a reason code and never enters a board |
| FR8 | Ops | Every accepted score is traceable end to end: request id → outbox row → event → Redis update |

### 2.2 Non-functional requirements

| ID | Requirement | Target | How it is met / measured |
| --- | --- | --- | --- |
| NF1 | Read latency | p95 80 ms, p99 150 ms at the edge | Front Door edge cache (85% hit), Redis p99 ≤ 3 ms, no origin on hit |
| NF2 | Write latency | 202 within 200 ms p95 | One Postgres transaction, no synchronous Redis write |
| NF3 | Availability | 99.95% monthly (≤ 21.6 min) for reads, 99.9% for writes | Zone-redundant tiers + the degradation ladder (§13.4) |
| NF4 | Durability | RPO 0 for accepted scores, RTO ≤ 15 min | Synchronous commit, zone-redundant HA, PITR |
| NF5 | Freshness | ≤ 1 s own rank, ≤ 5 s board page | Async pipeline p99 + TTLs (A9) |
| NF6 | Elasticity | Survive 3× peak for 15 min | KEDA rules (§12.2), pre-scaled floor |
| NF7 | Security | No public data-plane endpoints except the edge; zero secrets in code | Private endpoints, managed identity, Key Vault |
| NF8 | Data residency | EU players' scores stored and served from EU | Board key space includes region; geo-pinned read paths |
| NF9 | Cost | ≤ ~$25k/month at A1–A4 | §16.6 |
| NF10 | Observability | Every requirement above is a live SLO with an alert | §15 |

---

## 3. Estimation (back of the envelope)

Every number here is used later. Redo the block if you change an assumption in §1.4.

### 3.1 Formulas

```
reads/day   = DAU × reads_per_dau        writes/day = DAU × writes_per_dau
peak        = avg × 3                    (game traffic is spiky around events and resets)
avg/s       = per_day / 86,400
origin/peak = peak_reads × (1 − edge_hit_rate)
```

### 3.2 Results

| Quantity | Working | Result |
| --- | --- | --- |
| Board reads/day | 5M × 120 | 600M |
| Reads/s average | 600M / 86,400 | 6,944 |
| Reads/s peak | 6,944 × 3 | **20,833** |
| Score writes/day | 5M × 20 | 100M |
| Writes/s average | 100M / 86,400 | 1,157 |
| Writes/s peak | 1,157 × 3 | **3,472** |
| Reads reaching the origin (edge hit 85%) | 20,833 × 0.15 | **3,125/s** |
| Redis ops/s peak (reads × up to 2 commands + writes) | 6,250 + 3,472 | **≈ 9,700/s**, size for 3× → 30k |
| Redis memory | 12 boards × 2M entries × ~100 B (skiplist + SDS overhead) | **≈ 2.4 GB**, plus replicas |
| Response payload | 50 entries × ~45 B | ≈ 2.3 KB |
| Edge egress at peak | 20,833 × 2.3 KB | 41 MB/s ≈ **325 Mbps** |
| Origin egress at peak | 3,125 × 2.3 KB | 7.2 MB/s ≈ 57 Mbps |
| Postgres rows (best score per player per board) | 5M × 12 | 60M rows ≈ 7 GB data + ~15 GB indexes |
| Event rows/day | 100M × ~130 B | 13 GB/day, 26 GB at 2-day retention |
| Live connections | 1M concurrent | see §12.4 — the dominant cost driver |

### 3.3 What the numbers decide

- **325 Mbps of egress at 20.8k rps** cannot come from a database round trip. The board page must be cacheable at the edge with a short TTL, so the edge absorbs 85% of reads. That single decision turns a 6:1 read-heavy problem into a ~1:1 problem at the origin (3,125 reads/s vs 3,472 writes/s) and is why the origin can be modest.
- **3,472 writes/s** is comfortable for one well-indexed Postgres primary but not for arbitrary synchronous fan-out. Hence: one transaction, an outbox row, and a 202. Redis is updated asynchronously.
- **≈ 9,700 Redis ops/s** fits a single clustered Redis with two shards and headroom for a 3× spike. Sizing is throughput-bound, not memory-bound (2.4 GB is small).
- **60M score rows / 13 GB per day of events** means retention is a first-class design element, not an afterthought: partition by day, drop partitions, archive to blob.
- **1M WebSocket connections** at 1 message/s each is 200 MB/s of egress. Live push must be gated: subscribe only to the board you are viewing, throttle to 1 message/s, and send deltas only when your visible window or rank changes.

---

## 4. High-level architecture

### 4.1 Components and why each exists

| # | Component | Exists to | Without it |
| --- | --- | --- | --- |
| C1 | Edge (Front Door + WAF + CDN cache) | Terminate TLS at anycast POPs, stop attacks, absorb 85% of reads | Every read hits an origin; DDoS becomes an outage |
| C2 | API gateway (API Management) | Auth, quotas, rate limits, routing, request shaping, WS passthrough | Auth and quota logic duplicated in every service |
| C3 | Identity (Entra External ID) | Issue short-lived player tokens with scopes | No trusted player id |
| C4 | Read API (stateless containers) | Cache-aside reads, single-flight, degradation | Redis/Postgres exposed to the internet |
| C5 | Write API (stateless containers) | Validate, idempotency, one transaction, 202 | Duplicate scores, slow acks |
| C6 | Leaderboard cache (Azure Managed Redis) | Sorted sets give O(log N) rank and O(log N + K) ranges | Postgres `ORDER BY score DESC` at 3k rps |
| C7 | System of record (PostgreSQL Flexible Server) | Durable accepted scores, rebuild source, audit | Cache loss = leaderboard loss |
| C8 | Event stream (Event Hubs) | Decouple accepting a score from ranking it; ordered per player | Write API must write Redis synchronously |
| C9 | Rank updater (workers) | Batch and coalesce rank updates; retry | Thundering writes to Redis |
| C10 | Retry/DLQ (Service Bus) | Absorb poison messages, enable replay | One bad event stalls a partition |
| C11 | Live API + Web PubSub | Fan-out deltas to subscribed players | 1M connections on application servers |
| C12 | Season reset job | DDL, partition swap, board rebuild, cache purge | Manual, error-prone midnight |
| C13 | Key Vault + ACR + Storage | Secrets and config, images, snapshots and archives | Secrets in code; no rollback path |
| C14 | Monitoring (Log Analytics + Application Insights + alert rules) | SLOs, KQL, paging | You find out from players |

### 4.2 Diagram

```mermaid
flowchart LR
  P["Players<br/>web · mobile · in-game"] --> FD["Azure Front Door Premium<br/>WAF · DDoS · edge cache"]
  FD --> APIM["API Management<br/>REST + WebSocket · auth · quotas"]
  ENTRA["Entra External ID"] -.validate JWT.-> APIM
  APIM --> R["Read API<br/>Container Apps"]
  APIM --> W["Write API<br/>Container Apps"]
  R -->|"cache-aside"| RD[("Azure Managed Redis<br/>sorted sets")]
  R -->|"miss or rebuild"| PG[("PostgreSQL Flexible Server<br/>system of record")]
  W -->|"txn + outbox"| PG
  W -->|"outbox relay"| EH["Event Hubs<br/>score events"]
  EH --> K["Rank updater<br/>Container Apps workers"]
  K -->|"batched Lua"| RD
  K -->|"retry"| SB["Service Bus<br/>retry + DLQ"]
  RD --> L["Live API<br/>+ Azure Web PubSub"]
  L -.deltas.-> P
  KV["Key Vault"] -.secrets.-> APIM
  ALL["All tiers"] -.telemetry.-> OBS["App Insights<br/>+ Log Analytics"]
```

### 4.3 Alternatives considered

| Decision | Chosen | Rejected because |
| --- | --- | --- |
| Where the ranking lives | Redis sorted set, Postgres as truth | Postgres-only: rank query at 3k rps + 60M rows needs a 500 GB+ server and still no sub-ms rank. Cosmos DB: workable, but sorted-set semantics with O(log N) rank and cheap cross-partition top-N are exactly what Redis gives |
| How a score reaches Redis | Async via outbox + Event Hubs | Synchronous write: Redis latency becomes write latency; Redis failure becomes write failure |
| Read shape | Fixed-size pages, cached at the edge | Cursor over a live sorted set breaks under concurrent writes; fixed top-N with ETag is cacheable |
| Live updates | Web PubSub, opt-in subscription | Long-polling: 20k rps of polls; raw WebSockets in the API: connection count is a scaling problem of its own |
| Multi-region | Active-passive per region, global board single-writer | Active-active writes: last-writer-wins on a score is acceptable only if it is *max-wins*, which is what §10.4 implements — kept active-active for reads only |

---

## 5. Request paths

### 5.1 Read path (cold cache)

1. Player opens the leaderboard. DNS resolves to the nearest Front Door POP.
2. Front Door terminates TLS, runs WAF managed + custom rules, checks the edge cache for the cache key `GET:/v1/leaderboards/global-week-42?v=top50` under the caller's authorization scope (public board, so a shared key is fine).
3. Cold: origin request to API Management over Private Link, with an origin token so only Front Door can call it.
4. APIM validates the JWT (issuer, audience, `exp`, scope `leaderboard.read`), applies the per-player rate limit, adds correlation ids, routes to the Read API revision.
5. Read API calls Redis: `ZREVRANGE lb:v1:{global-week-42}:top 0 49 WITHSCORES`.
6. Miss (season just started, or TTL expired): Read API coalesces the miss (§11.4), rebuilds the sorted set from Postgres (`select ... order by score desc limit`), writes it back with a Lua script, and returns.
7. The response carries `Cache-Control: public, max-age=5, stale-while-revalidate=30` plus an `ETag`. Front Door stores it and serves the next 17k rps from the POP.

Total p95 in the interactive diagram: ~81 ms cold, ~20 ms warm.

### 5.2 Write path

1. `POST /v1/scores` with `Idempotency-Key` and a JWT for `leaderboard.write`.
2. Front Door does not cache writes; it forwards immediately, with WAF rate rules in front.
3. APIM: JWT, quota, a per-player limit of 30 writes/min, body size limit, then routes to the Write API.
4. Write API runs cheap plausibility checks (§14.5), then a single Postgres transaction: insert the idempotency key, upsert the best score, insert an outbox row.
5. Returns `202 Accepted` with `{ accepted, bestScore, rank: null, rankPending: true }` and `Retry-After`-free polling guidance (`GET .../around-me` or the stream).
6. Outbox relay publishes to Event Hubs (`boardId` partition key), marks `published_at`.
7. Rank updater consumes, batches, applies the max-wins Lua script to Redis, and publishes the delta to Web PubSub subscribers.

End-to-end: ~58 ms on the traced path, with the p95 ack budget set at 200 ms; the rank is visible in ≤ 1 s p95 and the board page in ≤ 5 s.

### 5.3 Sequence: submit → rank visible

```mermaid
sequenceDiagram
  autonumber
  participant P as Player client
  participant FD as Front Door
  participant A as API Management
  participant W as Write API
  participant PG as PostgreSQL
  participant EH as Event Hubs
  participant K as Rank updater
  participant RD as Redis
  participant L as Live API + Web PubSub
  P->>FD: POST /v1/scores (Idempotency-Key, JWT)
  FD->>A: forward (no cache)
  A->>A: validate JWT, scopes, quota
  A->>W: POST /scores
  W->>W: plausibility checks
  W->>PG: BEGIN / idem key / upsert best / outbox / COMMIT
  PG-->>W: accepted, bestScore, version
  W-->>P: 202 { accepted: true, rankPending: true }
  Note over W,PG: outbox relay (1 s poll or LISTEN/NOTIFY)
  W->>EH: publish ScoreAccepted (partition key boardId)
  EH->>K: batch of up to 200 events
  K->>RD: EVALSHA lb_update (max-wins) pipeline
  RD-->>K: ranks
  K->>L: publish delta to board group
  L-->>P: ws delta { player, rank, score }
```

### 5.4 Cold-start rebuild

When Redis loses a board (failover, flush, new season), the first reader triggers a rebuild: `select board_id, player_id, score from scores where board_id = $1 order by score desc limit 5000`, then a single pipelined `ZADD` under a rebuild lock (`SET NX`). Only the top 5,000 are materialised — deeper ranks are served from Postgres with a `rankSource: "db"` marker and a higher latency budget. This bounds rebuild cost to ~5k entries regardless of board size.

---

## 6. API design

### 6.1 Conventions

| Topic | Convention |
| --- | --- |
| Versioning | Path segment `/v1`. Breaking changes → `/v2` with 6 months of dual serving |
| Base URL | `https://lb.game.example.com` (Front Door), origin `https://lb-origin.example.com` (private, Front Door only) |
| Auth | `Authorization: Bearer <JWT>` from Entra External ID. Scopes: `leaderboard.read`, `leaderboard.write`, `leaderboard.stream` |
| IDs | `playerId` and `boardId` are opaque strings, ≤ 64 chars, `[a-z0-9-]`, case-sensitive. Clients must not parse them |
| Content type | `application/json; charset=utf-8`. Errors: `application/problem+json` |
| Tracing | Client may send `X-Request-Id` (UUID); server echoes it and returns `traceparent` |
| Idempotency | `Idempotency-Key` header, required on POST, ≤ 128 chars, valid 24 h, scoped per player |
| Rate limits | Response headers `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; 429 carries `Retry-After` |
| Caching | Read responses: `ETag` + `Cache-Control: public, max-age=5, stale-while-revalidate=30`; honour `If-None-Match` → 304 |
| Pagination | `limit` (default 50, max 200) and `cursor` (opaque, base64 of `{board, season, offset, asOf}`) |

### 6.2 Endpoints

| Method | Path | Scope | Purpose |
| --- | --- | --- | --- |
| POST | `/v1/scores` | `leaderboard.write` | Submit a score |
| GET | `/v1/leaderboards/{boardId}` | `leaderboard.read` | Top N of a board |
| GET | `/v1/leaderboards/{boardId}/around-me` | `leaderboard.read` | Caller's rank ± window |
| GET | `/v1/leaderboards/{boardId}/stream` | `leaderboard.stream` | WebSocket deltas (upgrade) |
| GET | `/v1/players/{playerId}/ranks` | `leaderboard.read` | All boards and best scores for a player |
| GET | `/v1/leaderboards` | `leaderboard.read` | Board catalogue, seasons, sizes |
| POST | `/v1/admin/leaderboards/{boardId}/seasons` | `leaderboard.admin` | Start/close a season (ops only) |

### 6.3 Contracts

**POST /v1/scores**

```http
POST /v1/scores HTTP/1.1
Authorization: Bearer eyJhbGciOi...
Idempotency-Key: 6f2c1c8a-0f31-4a8e-9f0f-2b7c1f9a11d3
Content-Type: application/json

{
  "boardId": "global-week-42",
  "score": 18420,
  "submittedAt": "2026-02-09T18:03:11.512Z",
  "clientSeed": "match-77f1c2"     // opaque, for anti-cheat correlation
}
```

```http
HTTP/1.1 202 Accepted
Content-Type: application/json
Idempotency-Key: 6f2c1c8a-0f31-4a8e-9f0f-2b7c1f9a11d3
RateLimit-Limit: 30
RateLimit-Remaining: 27
RateLimit-Reset: 41

{
  "requestId": "6f2c1c8a-0f31-4a8e-9f0f-2b7c1f9a11d3",
  "accepted": true,
  "reason": null,
  "boardId": "global-week-42",
  "playerId": "p-88213",
  "bestScore": 18420,
  "previousBest": 17990,
  "rank": null,
  "rankPending": true,
  "stream": "/v1/leaderboards/global-week-42/stream"
}
```

`accepted: false` (HTTP 202 as well) means the score was understood but did not improve the player's best: `"reason": "not_best_score"`. HTTP 4xx is reserved for requests that will never be accepted (bad token, bad body, implausible score, duplicate idempotency key with a different body).

**GET /v1/leaderboards/{boardId}**

```json
{
  "boardId": "global-week-42",
  "season": { "id": "week-42", "startsAt": "2026-02-09T00:00:00Z", "endsAt": "2026-02-16T00:00:00Z", "state": "open" },
  "asOf": "2026-02-09T18:03:12.004Z",
  "rankSource": "cache",
  "degraded": false,
  "entries": [
    { "rank": 1, "playerId": "p-10421", "displayName": "Nyx", "score": 21980, "updatedAt": "2026-02-09T17:58:01Z" },
    { "rank": 2, "playerId": "p-55012", "displayName": "Aav", "score": 21750, "updatedAt": "2026-02-09T18:00:44Z" }
  ],
  "nextCursor": "eyJib2FyZCI6Imdsb2JhbC13ZWVrLTQyIiwib2Zmc2V0Ijo1MH0",
  "totalRanked": 1_842_330
}
```

**GET /v1/leaderboards/{boardId}/around-me?window=2**

```json
{
  "boardId": "global-week-42",
  "playerId": "p-88213",
  "rank": 41208,
  "score": 18420,
  "percentile": 97.8,
  "window": [
    { "rank": 41206, "playerId": "p-33110", "score": 18425 },
    { "rank": 41207, "playerId": "p-91820", "score": 18422 },
    { "rank": 41208, "playerId": "p-88213", "score": 18420, "me": true },
    { "rank": 41209, "playerId": "p-77120", "score": 18419 }
  ]
}
```

**GET /v1/leaderboards/{boardId}/stream**

```http
GET /v1/leaderboards/global-week-42/stream?resume=eyJzZXEiOjE4NDJ9 HTTP/1.1
Upgrade: websocket
```

```json
{ "type": "hello",  "seq": 1843, "boardId": "global-week-42", "tickMs": 1000 }
{ "type": "delta",  "seq": 1844, "ops": [ { "op": "set", "rank": 3, "playerId": "p-88213", "score": 18420 } ] }
{ "type": "rank",   "seq": 1845, "playerId": "p-88213", "rank": 41208 }
{ "type": "degraded", "seq": 1846, "reason": "cache_failover", "retryAfterMs": 2000 }
{ "type": "ping",   "seq": 1846 }
```

### 6.4 Error model (RFC 9457)

```json
{
  "type": "https://lb.game.example.com/problems/score-too-large",
  "title": "Score outside the plausible range for this board",
  "status": 422,
  "detail": "Score 999999 exceeds the board maximum of 250000 for season week-42.",
  "instance": "/v1/scores",
  "requestId": "6f2c...",
  "retryable": false,
  "errors": [ { "field": "score", "code": "out_of_range", "max": 250000 } ]
}
```

| Code | HTTP | Retryable | Meaning |
| --- | --- | --- | --- |
| `invalid_token` | 401 | no | Front Door/APIM rejected the JWT |
| `insufficient_scope` | 403 | no | Token lacks `leaderboard.write` |
| `board_not_found` | 404 | no | Unknown or expired board |
| `board_closed` | 409 | no | Season closed; read-only |
| `idempotency_conflict` | 422 | no | Same key, different body hash |
| `out_of_range` | 422 | no | Score outside board limits |
| `not_best_score` | 202 (`accepted:false`) | — | Valid but did not improve |
| `rate_limited` | 429 | yes | Honour `Retry-After` |
| `dependency_degraded` | 503 | yes | Returned only when no cached value exists |

### 6.5 Idempotency contract

- The key is required. On replay with the **same** body hash within 24 h, the server returns the stored response with the original status and `Idempotent-Replayed: true`.
- Same key + **different** body hash → `422 idempotency_conflict`, so a client bug cannot silently corrupt a best score.
- Keys are stored per `(playerId, key)`; a key reused by another player is independent.
- The key insert, the score upsert and the outbox row share one transaction, so there is no window where the score is written but the key is not.

### 6.6 Streaming contract

- Auth at upgrade time; the JWT's `sub` becomes the connection's player.
- One board subscription per connection (this is a deliberate cost control — see §12.4). Re-subscribe by reconnecting with `?boardId=`.
- Server-side seq numbers; the client resumes with `?resume=<lastSeq>`. Gaps over 30 s old are answered with a fresh `snapshot` frame instead of a delta replay.
- Server throttles to `tickMs = 1000`; ops in a tick are coalesced per player.

---

## 7. Data model

### 7.1 DDL (PostgreSQL 16, Flexible Server)

```sql
create extension if not exists pgcrypto;

create table players (
  player_id    text primary key,
  region       text not null check (region in ('eu','na','apac')),
  display_name text not null,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table boards (
  board_id    text primary key,              -- e.g. global-week-42
  kind        text not null check (kind in ('global','region','friends')),
  region      text,                          -- null for global/friends
  season_id   text not null,
  max_score   bigint not null,               -- plausibility ceiling
  min_score   bigint not null default 0,
  state       text not null check (state in ('open','read_only','archived')),
  starts_at   timestamptz not null,
  ends_at     timestamptz not null,
  unique (season_id, kind, region)
);
create index boards_open_idx on boards (state, ends_at) where state = 'open';

-- The best score per player per board. This is the rebuild source of truth.
create table scores (
  board_id   text not null references boards(board_id),
  player_id  text not null references players(player_id),
  score      bigint not null,
  updated_at timestamptz not null,
  version    bigint not null default 1,      -- optimistic concurrency for admin fixes
  primary key (board_id, player_id)
);

-- Serves the ranked read and the rebuild: covering, descending, stable.
create index scores_rank_idx on scores (board_id, score desc, player_id asc) include (updated_at);

-- Idempotency, per player, TTL-swept.
create table idempotency_keys (
  player_id     text not null,
  key           text not null,
  request_hash  bytea not null,
  status_code   smallint not null,
  response_body jsonb not null,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  primary key (player_id, key)
);
create index idempotency_keys_expiry_idx on idempotency_keys (expires_at);

-- Transactional outbox. Partitioned by day, dropped after 2 days.
create table score_events (
  id           bigint generated always as identity,
  board_id     text not null,
  player_id    text not null,
  score        bigint not null,
  accepted_at  timestamptz not null,
  published_at timestamptz,
  attempts     smallint not null default 0,
  primary key (id, accepted_at)
) partition by range (accepted_at);

create index score_events_unpublished_idx on score_events (accepted_at) where published_at is null;

-- Static fallback payload served when both Redis and Postgres are unavailable.
create table leaderboard_snapshots (
  board_id    text not null,
  taken_at    timestamptz not null,
  top_entries jsonb not null,      -- top 200, {rank,playerId,displayName,score}
  primary key (board_id, taken_at)
);
```

Notes that matter in review:

- `scores` has no `id` column on purpose: the natural key is the best score, and an upsert against the PK is a single index operation.
- `score_events` cannot carry a global unique constraint on a partitioned table (a unique index must include the partition key). Idempotency therefore lives in `idempotency_keys`, not in the event table — a common schema trap.
- `scores_rank_idx` includes `updated_at` so the ranked rebuild never touches the heap.
- `leaderboard_snapshots` is deliberately denormalised: it must be readable with zero joins while the rest of the system is on fire.

### 7.2 Partitioning and retention

| Table | Strategy | Retention | Archive |
| --- | --- | --- | --- |
| `scores` | Not partitioned (60M rows fits) | Season + 90 days read-only | Detach per board after archive closes → Parquet in Blob |
| `score_events` | Daily range partitions, pre-created 3 days ahead | 2 days | `pg_dump`-free: partition → Parquet → drop |
| `idempotency_keys` | Not partitioned | 24 h (`expires_at`), swept hourly | none |
| `leaderboard_snapshots` | Pruned by `taken_at` | Latest + hourly for 7 days | none |

```sql
-- nightly, or in the reset job
select create_partition_for('score_events', now() + interval '3 days');
alter table score_events
  detach partition score_events_p20260207;
-- then: COPY to Blob as Parquet, drop the detached table, vacuum
```

### 7.3 Migrations

Expand/contract only: add nullable columns, backfill in batches, switch reads, then drop. The reset job never runs DDL on a live table except partition detach/attach, which is `ACCESS EXCLUSIVE` but on a detached child, not the parent.

---

## 8. Redis layer

### 8.1 Key space

All keys of one board share a hash tag so they land on one cluster shard and Lua can be single-slot:

```
lb:v1:{global-week-42}:top        ZSET    member = playerId, score = bestScore
lb:v1:{global-week-42}:meta       HASH    season, builtAt, rebuiltBy, entries, schema
lb:v1:{global-week-42}:snapshot   STRING  msgpack top 500 (edge prime + instant fallback)
lb:v1:{global-week-42}:lastSeq    STRING  stream sequence counter
lb:v1:player:{p-88213}:boards     HASH    boardId -> bestScore  (the "my boards" view)
lb:v1:player:{p-88213}:friends    STRING  cached, compact friend set, TTL 60 s
```

Rules: version prefix (`v1`) so a schema change is a rolling swap; one `{hashTag}` per board; never `KEYS`, only `SCAN` in the admin path.

### 8.2 Encoding and tie-breaks

- Member is the bare `playerId`. Equal scores therefore order lexicographically by `playerId` — deterministic, stable across shards, and free.
- If the product wants "first to reach the score wins", the member must encode time: `member = <zero-padded epoch ms>:<playerId>`. That requires a parallel `HASH playerId -> member` to update or remove an entry (`ZREM` old + `ZADD` new), turning one write into three. Documented, but not the default.
- Scores are integers; the game never needs decimals. If it did, encode as fixed-point integers to keep `ZADD` exact.

### 8.3 Commands used

| Operation | Call | Complexity |
| --- | --- | --- |
| Top N | `ZREVRANGE key 0 49 WITHSCORES` | O(log N + K) |
| Rank | `ZREVRANK key member` | O(log N) |
| Around-me | `ZREVRANK` + `ZREVRANGE rank-2 rank+2` or one Lua (atomic) | O(log N + K) |
| Best-score update | `EVALSHA` of the script below | O(log N) |
| Rebuild | pipelined `ZADD` in 1,000-member chunks | O(N) once |
| Existence/size | `ZCARD`, `EXISTS meta` | O(1) |

### 8.4 Lua: max-wins update

```lua
-- lb_update.lua   KEYS[1] = lb:v1:{<board>}:top
-- ARGV[1] = playerId, ARGV[2] = score (integer as string)
local cur = redis.call('ZSCORE', KEYS[1], ARGV[1])
local new = tonumber(ARGV[2])
if not cur then
  redis.call('ZADD', KEYS[1], new, ARGV[1])
  return 1                                  -- inserted
end
if new > tonumber(cur) then
  redis.call('ZADD', KEYS[1], new, ARGV[1])
  return 1                                  -- improved
end
return 0                                    -- stale; ignore
```

Properties: idempotent (replaying a batch changes nothing), order-insensitive (max is commutative), and safe to retry. That is what makes at-least-once delivery acceptable (§10.3).

### 8.5 TTLs, rebuild, warm-up

| Key | TTL | Why |
| --- | --- | --- |
| `top` | Season end + 90 days (no early expiry) | The board is the product; expiry only at season close |
| `meta` | season end + 90 days | rebuild bookkeeping |
| `snapshot` | 60 s | Fallback freshness, cheap to rebuild |
| `player:boards` | 10 min | Convenience view |
| `player:friends` | 60 s | Expensive to recompute, tolerant of staleness |

Warm-up: after a failover or a new season, the reset job and the first reader both write `top`; the edge is primed by requesting the top 50 through Front Door once per POP (`x-prerender: 1` bypasses the client cache rule).

### 8.6 Sizing

From §3.2: ~9.7k ops/s peak, 30k target with 3× headroom, 2.4 GB of data plus replicas. That is a small cluster: two shards, zone-redundant, memory-optimised family, sized on throughput rather than memory. Verify the tier's documented ops/s on the service sizing page — never size from a blog post.

---

## 9. Partitioning and sharding

### 9.1 Key space

Two independent dimensions:

- **Board dimension** (natural, free): `global-week-42`, `eu-week-42`, `friends-week-42`. Each board is its own key, so the global firehose never slows a regional board.
- **Player dimension** (only when one board exceeds a shard): `{<board>:shard-3}` where shard = `hash(playerId) % K`.

Start with K = 1. Only increase K when a single board's ops/s exceed ~70% of the shard's documented throughput. Sharding a board is the expensive path; board-level partitioning gives you most of the scaling for free.

### 9.2 Shard map and resize

- K is stored in the board's `meta.locally`: `meta.shards = 4`; the shard for a player is `crc32(playerId) % shards`.
- Resize is a dark launch, not a migration day: raise `shards` to 8, dual-write to `{board}:shard-N(with new K)` while reads still come from old keys, run a background copier, flip reads, then delete.
- Because the Lua update is max-wins and idempotent, dual-write during resize cannot corrupt ranks.

### 9.3 Cross-shard top-N and around-me

| Query | K = 1 | K > 1 |
| --- | --- | --- |
| Top 50 | one `ZREVRANGE` | `ZREVRANGE 0 49` on each shard, k-way merge, dedupe by player, re-rank from 1 |
| Rank | `ZREVRANK` | rank = local rank + sum of shard sizes with `score > mine` (one `ZCOUNT` per shard, or `ZCOUNT (score, +inf)`) |
| Around-me | 2 calls | rank as above, then `ZREVRANGE` on the owning shard; neighbours from the same shard only (ties across the cut are approximations, documented) |
| Total ranked | `ZCARD` | sum of `ZCARD` |

Cost of cross-shard queries: O(K log N). At K = 8 with 2M members that is still sub-millisecond per shard, but it multiplies the ops/s budget — a second reason to prefer board-level partitioning.

### 9.4 Friends boards

Friends boards are not stored as sorted sets: a player has up to 500 friends, and a per-player set would be 60M keys. Instead: read the caller's friend set (cached 60 s), read the best scores from the `player:{id}:boards` hashes (or one `HMGET` batch against Postgres), sort in memory, return. Cost is O(500) on the API tier, cached at the edge for 30 s per caller.

---

## 10. Consistency and idempotency

### 10.1 What a client is allowed to assume

1. An `accepted: true` response is durable: the score is committed to Postgres and can be rebuilt even if every cache is lost.
2. Rank is eventually consistent: it becomes visible within 1 s p95, 5 s p99. A client that needs immediacy polls `around-me` after 300 ms.
3. Ranks are monotonic for a player within a season: an accepted score never lowers a rank without cause (ties by `playerId`).
4. Replaying a POST with the same `Idempotency-Key` and body is always safe.
5. Delivery is at-least-once internally; duplicates are invisible because of max-wins.

### 10.2 Outbox pattern

```
BEGIN
  insert idempotency_keys (...)
  upsert scores (...)            -- best score wins, in a where clause
  if improved: insert score_events (...)   -- same transaction
COMMIT
-- separate loop, separate process:
select ... from score_events where published_at is null
  order by accepted_at for update skip locked limit 500
-> Event Hubs send batch
-> update published_at
```

Why: writing Redis inside the request makes Redis availability part of write availability and adds a network hop to the 200 ms budget. Why not a broker in the transaction: no distributed transaction, so the outbox is the only honest option.

### 10.3 Duplicates, ordering, at-least-once

- Duplicates are expected: the relay may publish and fail to mark, the consumer may commit after the offset. The Lua max-wins update makes a duplicate a no-op.
- Ordering is per player only, and it does not matter — max is order-insensitive. Partition Event Hubs by `boardId`, not by `playerId`, so a board's updates arrive in one stream while a player's events can still be batched.
- Poison messages: after 5 attempts, move to the Service Bus DLQ with the payload and the failure reason, alert, and replay from the DLQ after a fix. Never drop a score silently.

### 10.4 Season boundary

- At reset, the old board becomes `read_only`, the new board is created empty; both keys can coexist for the 90-day read-only window.
- A score submitted against a closed board returns `409 board_closed` — the game server, not the leaderboard, decides which season a match belongs to.
- The reset job takes `pg_advisory_lock(hash('season-reset'))` so two timers cannot both rebuild.

---

## 11. Code for the critical paths

Illustrative TypeScript, Node 20, Fastify, `pg`, `ioredis`, `@azure/event-hubs`, `@azure/web-pubsub`. Abstractions (`plausibility`, `idempotency`, `problem`) are small helpers elided here.

### 11.1 Submit handler (write path)

```ts
// src/api/submitScore.ts
import { createHash } from 'node:crypto';
import { pool } from '../db.js';
import { plausibility } from '../domain/plausibility.js';
import { problem } from '../http/problem.js';

type Body = { boardId: string; score: number; submittedAt: string; clientSeed?: string };

export async function submitScore(req: any, reply: any) {
  const playerId: string = req.player.sub;                 // set by APIM/JWT validation
  const idemKey: string | undefined = req.headers['idempotency-key'];
  if (!idemKey || idemKey.length > 128) {
    return reply.code(400).send(problem('missing_idempotency_key'));
  }

  const body = req.body as Body;
  const bodyHash = createHash('sha256').update(JSON.stringify(body)).digest();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Claim the idempotency key. If another request already owns it, read the winner.
    const claim = await client.query(
      `insert into idempotency_keys (player_id, key, request_hash, status_code, response_body, expires_at)
       values ($1, $2, $3, 0, '{}'::jsonb, now() + interval '24 hours')
       on conflict (player_id, key) do nothing
       returning key`,
      [playerId, idemKey, bodyHash],
    );

    if (claim.rowCount === 0) {
      const existing = await client.query(
        `select request_hash, status_code, response_body from idempotency_keys
          where player_id = $1 and key = $2`,
        [playerId, idemKey],
      );
      const row = existing.rows[0];
      await client.query('COMMIT');
      if (!row.request_hash.equals(bodyHash)) return reply.code(422).send(problem('idempotency_conflict'));
      return reply.code(row.status_code).header('Idempotent-Replayed', 'true').send(row.response_body);
    }

    // 2. Cheap plausibility checks before touching the board.
    const board = await client.query('select max_score, min_score, state from boards where board_id = $1', [body.boardId]);
    if (board.rowCount === 0) { await client.query('ROLLBACK'); return reply.code(404).send(problem('board_not_found')); }
    const b = board.rows[0];
    if (b.state !== 'open') { await client.query('ROLLBACK'); return reply.code(409).send(problem('board_closed')); }
    const verdict = plausibility.check({ playerId, score: body.score, min: b.min_score, max: b.max_score, submittedAt: body.submittedAt });
    if (!verdict.ok) { await client.query('ROLLBACK'); return reply.code(422).send(problem(verdict.code, verdict.detail)); }

    // 3. Best-score upsert: the where clause makes "only if better" atomic.
    const upsert = await client.query(
      `insert into scores (board_id, player_id, score, updated_at, version)
       values ($1, $2, $3, now(), 1)
       on conflict (board_id, player_id) do update
         set score = excluded.score, updated_at = excluded.updated_at, version = scores.version + 1
         where excluded.score > scores.score
       returning score`,
      [body.boardId, playerId, body.score],
    );
    const accepted = upsert.rowCount === 1;
    const bestScore = accepted ? upsert.rows[0].score : (await currentBest(client, body.boardId, playerId));

    // 4. Outbox row, same transaction. Only accepted improvements need ranking.
    if (accepted) {
      await client.query(
        `insert into score_events (board_id, player_id, score, accepted_at) values ($1, $2, $3, now())`,
        [body.boardId, playerId, body.score],
      );
    }

    const payload = {
      requestId: idemKey, accepted, reason: accepted ? null : 'not_best_score',
      boardId: body.boardId, playerId, bestScore, rank: null, rankPending: accepted,
      stream: `/v1/leaderboards/${body.boardId}/stream`,
    };

    await client.query(
      `update idempotency_keys set status_code = 202, response_body = $3 where player_id = $1 and key = $2`,
      [playerId, idemKey, payload],
    );
    await client.query('COMMIT');
    return reply.code(202).send(payload);
  } catch (err) {
    await client.query('ROLLBACK');
    req.log.error({ err }, 'submit failed');
    return reply.code(503).send(problem('dependency_degraded'));
  } finally {
    client.release();
  }
}

async function currentBest(client: any, boardId: string, playerId: string) {
  const r = await client.query('select score from scores where board_id = $1 and player_id = $2', [boardId, playerId]);
  return r.rows[0]?.score ?? null;
}
```

### 11.2 Outbox relay

```ts
// src/workers/outboxRelay.ts
import { EventHubProducerClient } from '@azure/event-hubs';
import { pool } from '../db.js';

const producer = new EventHubProducerClient(process.env.EH_CONN!, process.env.EH_HUB!);

setInterval(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rows = await client.query(
      `select id, board_id, player_id, score, accepted_at
         from score_events
        where published_at is null
        order by accepted_at
        for update skip locked
        limit 500`,
    );
    if (rows.rowCount === 0) { await client.query('COMMIT'); return; }

    const batch = await producer.createBatch({ partitionKey: rows.rows[0].board_id });
    const sent: number[] = [];
    for (const r of rows.rows) {
      const body = { boardId: r.board_id, playerId: r.player_id, score: Number(r.score), acceptedAt: r.accepted_at };
      if (!batch.tryAdd({ body })) break;         // batch full: the rest goes next tick
      sent.push(r.id);
    }
    await producer.sendBatch(batch);
    await client.query(`update score_events set published_at = now() where id = any($1::bigint[])`, [sent]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');               // rows stay unpublished; retried next tick
  } finally {
    client.release();
  }
}, 1000);
```

### 11.3 Rank updater (Event Hubs consumer → Redis)

```ts
// src/workers/rankUpdater.ts
import { EventHubConsumerClient } from '@azure/event-hubs';
import { Redis } from 'ioredis';
import { readFileSync } from 'node:fs';

const redis = new Redis(process.env.REDIS_URL!, { enableAutoPipelining: true });
const lua = readFileSync('./redis/lb_update.lua', 'utf8');
const sha = await redis.script('LOAD', lua);

const consumer = new EventHubConsumerClient('$Default', process.env.EH_CONN!, process.env.EH_HUB!);

consumer.subscribe({
  maxBatchSize: 200,
  maxWaitTimeInMs: 1000,
  processEvents: async (events, ctx) => {
    // coalesce to the best score per (board, player) within the batch
    const best = new Map<string, { boardId: string; playerId: string; score: number }>();
    for (const e of events) {
      const { boardId, playerId, score } = e.body as any;
      const k = `${boardId}|${playerId}`;
      const prev = best.get(k);
      if (!prev || score > prev.score) best.set(k, { boardId, playerId, score });
    }

    const pipeline = redis.pipeline();
    const changed: { boardId: string; playerId: string; score: number }[] = [];
    for (const v of best.values()) {
      const key = `lb:v1:{${v.boardId}}:top`;
      pipeline.evalsha(sha, 1, key, v.playerId, String(v.score));
      changed.push(v);
    }
    const results = await pipeline.exec();       // [ [err, 0|1], ... ]

    // Only publish deltas for values that actually changed rank-relevant state.
    const deltas = changed.filter((_, i) => results?.[i]?.[1] === 1);
    if (deltas.length) await publishDeltas(deltas);

    await ctx.updateCheckpoint({ partitionId: ctx.partitionId, sequenceNumber: events.at(-1)!.sequenceNumber });
  },
  processError: async (err) => {
    // back off and let Event Hubs redeliver; after N attempts the DLQ path in §13.3 takes over
    console.error('rank updater error', err);
    await new Promise((r) => setTimeout(r, 1000 + Math.random() * 4000));
  },
});
```

### 11.4 Read path: cache-aside, single-flight, stale-while-revalidate

```ts
// src/api/readBoard.ts
const STALE = new Map<string, { at: number; entries: Entry[] }>();   // process-local SWR buffer
const INFLIGHT = new Map<string, Promise<Entry[]>>();                // single-flight per pod

export async function readBoard(boardId: string, limit = 50): Promise<ReadResult> {
  const key = `lb:v1:{${boardId}}:top`;
  const started = performance.now();

  // 1. Fast path: fresh cache.
  const fresh = await redis.zrevrange(key, 0, limit - 1, 'WITHSCORES');
  if (fresh.length > 0) {
    const entries = toEntries(fresh);
    STALE.set(boardId, { at: Date.now(), entries });
    return { entries, source: 'cache', degraded: false };
  }

  // 2. Coalesce: at most one rebuild per board per pod, everyone else waits on it.
  let flight = INFLIGHT.get(boardId);
  if (!flight) {
    flight = rebuildFromDb(boardId).finally(() => INFLIGHT.delete(boardId));
    INFLIGHT.set(boardId, flight);
  }

  try {
    const entries = await withTimeout(flight, 400);
    return { entries, source: 'db', degraded: false };
  } catch {
    // 3. Stale-while-revalidate: serve the last known good payload rather than fail.
    const stale = STALE.get(boardId);
    if (stale) return { entries: stale.entries, source: 'stale', degraded: true, ageMs: Date.now() - stale.at };
    // 4. Last resort: the hourly snapshot in Blob Storage (§7.1 leaderboard_snapshots).
    const snap = await loadSnapshot(boardId);
    if (snap) return { entries: snap, source: 'snapshot', degraded: true };
    throw new DependencyError('no_leaderboard_source');
  }
}

async function rebuildFromDb(boardId: string): Promise<Entry[]> {
  const lock = `lb:v1:{${boardId}}:rebuild`;
  const gotIt = await redis.set(lock, '1', 'EX', 10, 'NX');
  if (!gotIt) {
    // another pod is rebuilding: wait briefly, then read whatever landed
    await sleep(40);
    return toEntries(await redis.zrevrange(`lb:v1:{${boardId}}:top`, 0, 49, 'WITHSCORES'));
  }
  const rows = await pool.query(
    `select player_id, score, updated_at from scores
      where board_id = $1 order by score desc, player_id asc limit 5000`,
    [boardId],
  );
  const pipeline = redis.pipeline();
  for (let i = 0; i < rows.rowCount; i += 1000) {
    const chunk = rows.rows.slice(i, i + 1000);
    pipeline.zadd(`lb:v1:{${boardId}}:top`, ...chunk.flatMap((r) => [r.score, r.player_id] as [number, string]));
  }
  await pipeline.exec();
  return rows.rows.slice(0, 50).map((r, i) => ({ rank: i + 1, ...r }));
}
```

The point of the diagram's "thundering herd" scenario: without single-flight, the TTL expiring at 20k rps means 20k simultaneous rebuilds and Postgres at 100% CPU. With it, one rebuild per pod and everyone else waits 40 ms.

### 11.5 Live delta publisher

```ts
// src/live/publish.ts
import { WebPubSubServiceClient } from '@azure/web-pubsub';

const wps = new WebPubSubServiceClient(process.env.WPS_CONN!, 'leaderboard');

export async function publishDeltas(changed: { boardId: string; playerId: string; score: number }[]) {
  const byBoard = groupBy(changed, (c) => c.boardId);
  for (const [boardId, items] of byBoard) {
    // Cost control: only the top window is broadcast to the board group.
    // Everyone else gets a personal "rank" message on their own connection.
    const top = await redis.zrevrange(`lb:v1:{${boardId}}:top`, 0, 99, 'WITHSCORES');
    const topSet = new Map(toEntries(top).map((e) => [e.playerId, e.rank]));
    const ops = items
      .filter((i) => topSet.has(i.playerId))
      .map((i) => ({ op: 'set', rank: topSet.get(i.playerId)!, playerId: i.playerId, score: i.score }));
    if (ops.length) {
      await wps.sendToGroup(`board:${boardId}`, {
        type: 'delta', seq: await nextSeq(boardId), ops,
      });
    }
  }
}
```

### 11.6 Season reset job

```ts
// src/jobs/seasonReset.ts   (Container Apps Job, cron "0 0 * * 1")
import { pool } from '../db.js';

const SEASON_MS = 7 * 24 * 3600 * 1000;

export async function run() {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', ['season-reset']);

    // 1. close the season that just ended: no new writes, still readable
    const closing = await client.query(
      `update boards set state = 'read_only'
        where state = 'open' and ends_at <= now()
        returning board_id, kind, region, season_id`,
    );

    // 2. open the next season, one row per board kind/region
    for (const b of closing.rows) {
      const nextId = nextSeasonId(b.season_id);
      await client.query(
        `insert into boards (board_id, kind, region, season_id, max_score, state, starts_at, ends_at)
         values ($1, $2, $3, $4, $5, 'open', now(), now() + $6::interval)
         on conflict (board_id) do nothing`,
        [boardIdFor(b.kind, b.region, nextId), b.kind, b.region, nextId, 250_000, '7 days'],
      );
    }

    // 3. prime the empty boards so the first reader never rebuilds
    for (const b of closing.rows) {
      const next = boardIdFor(b.kind, b.region, nextSeasonId(b.season_id));
      await redis.del(`lb:v1:{${next}}:top`);       // idempotent
      await redis.hset(`lb:v1:{${next}}:meta`, { season: nextSeasonId(b.season_id), builtAt: Date.now() });
    }

    // 4. take a static snapshot of each closing board for the degraded path
    for (const b of closing.rows) {
      const top = await redis.zrevrange(`lb:v1:{${b.board_id}}:top`, 0, 199, 'WITHSCORES');
      await client.query(
        `insert into leaderboard_snapshots (board_id, taken_at, top_entries) values ($1, now(), $2)`,
        [b.board_id, JSON.stringify(toEntries(top))],
      );
    }

    // 5. purge the edge for the boards that changed identity
    await frontDoor.purgePaths(closing.rows.map((b) => `/v1/leaderboards/${b.board_id}*`));
  } finally {
    await client.query('select pg_advisory_unlock(hashtext($1))', ['season-reset']);
    client.release();
  }
}
```

---

## 12. Handling huge traffic

### 12.1 The three levers, in order of cost-effectiveness

| Lever | Effect at our numbers | Cost |
| --- | --- | --- |
| Edge caching with short TTL + SWR | 20,833 → 3,125 rps at the origin (85% absorbed) | Nearly free; requires cacheable read shapes |
| Coalescing (single-flight, batch) | Duplicate work per pod collapses to 1 | ~40 lines of code |
| Horizontal scale | Linear, most expensive | Real money |

Only after the first two do you add replicas.

### 12.2 Autoscaling (Container Apps, KEDA)

| Component | Scale rule | Floor | Ceiling | Notes |
| --- | --- | --- | --- | --- |
| Read API | `http` concurrent requests > 40 per replica | 6 | 80 | Scale-out in < 30 s; kept warm by the floor |
| Write API | `http` concurrent requests > 25 per replica | 4 | 40 | Lower floor: writes are bursty, not constant |
| Rank updater | Event Hubs lag > 2,000 events | 4 | 40 | Lag-based, not CPU-based |
| Outbox relay | CPU > 60% | 2 | 6 | |
| Live API | `http` concurrent requests + Web PubSub connection count | 6 | 60 | See §12.4 |

Rules of thumb: scale on the signal closest to user-visible latency (concurrent requests, queue lag), never on CPU alone. Keep a floor of 4–6 always-warm replicas so the 3× spike is absorbed before the scaler reacts.

### 12.3 Backpressure and load shedding

- **Admission**: APIM rejects above quota (per player) and above global capacity (`429` + `Retry-After`), so downstream services never see unbounded concurrency.
- **Bounded queues**: the outbox relay takes 500 rows per tick, no more. Event Hubs buffering is the shock absorber; Postgres never blocks on the relay.
- **Timeouts everywhere** (§13.1). A request that cannot be served in 400 ms serves stale or fails fast — it never holds a connection open.
- **Shedding order**: friends board → deep pagination → around-me for non-subscribers → board pages → writes. The core "my rank" read is last to be shed.

### 12.4 The live-update problem (the real cost driver)

1M concurrent connections is a scaling problem of its own: at 200 B × 1 msg/s each, that is 200 MB/s of egress and hundreds of MB of per-connection state.

Design rules:

- Web PubSub owns the connections (standard tier, units sized by concurrent connections × 1,000 per unit, verify the current limit). Application containers never hold a socket.
- **One board subscription per connection.** Subscribing to many boards multiplies message volume with no product value.
- **Top-window deltas only** to the group; personal rank changes are individual messages, sent at most once per second.
- Clients that hide the live board (backgrounded app, scrolled away) are unsubscribed by a heartbeat rule; reconnects resume from `seq`.
- Offer plain polling with `ETag` as the cheap default and make the stream opt-in.

### 12.5 Rate limits

| Limit | Where | Value | Purpose |
| --- | --- | --- | --- |
| Per player writes | APIM | 30/min, burst 10 | Stops a client loop flooding the write path |
| Per player reads | APIM | 300/min | Some clients poll aggressively |
| Per IP | Front Door WAF | 1,000 req/5 min, block 15 min | Blunt abuse |
| Global admission | APIM | 40k rps | Protects the origin during spikes |
| Body size | APIM | 4 KB | Bodies are tiny; big bodies are an attack |

---

## 13. Reliability and degradation

### 13.1 Timeouts, retries, budgets per hop

| Hop | Timeout | Retry | Notes |
| --- | --- | --- | --- |
| Client → Front Door | 5 s | client's | connection reuse expected |
| Front Door → APIM | 10 s | 1 on connect failure | second origin in the group |
| APIM → Read/Write API | 2 s | 0 | the API itself retries its dependencies |
| Read API → Redis | 50 ms | 0 then circuit | fast fail to Postgres or stale |
| Read API → Postgres | 400 ms | 1 (idempotent select) | |
| Write API → Postgres | 1 s | 0 (the client/APIM retries with the same idempotency key) | |
| Outbox relay → Event Hubs | 5 s | exponential, 5 attempts | then back off a full tick |
| Rank updater → Redis | 100 ms | 3, exponential + jitter, then DLQ | |
| Live API → Web PubSub | 500 ms | 2 | deltas are best-effort |

Retries must be jittered (`base × 2^n × random()`) or a Redis blip becomes a synchronised stampede on recovery.

### 13.2 Circuit breakers

Per dependency, per pod: open after 5 consecutive failures or > 50% errors in a 10 s window; half-open after 5 s with one trial call. Open Redis → serve stale/snapshot; open Postgres on the write path → 503 `dependency_degraded` with `Retry-After: 1`.

### 13.3 DLQ and replay

```
Event Hubs consumer fails 5× on one event
  -> publish to Service Bus queue 'leaderboard-rank-dlq' with headers:
     { boardId, playerId, score, acceptedAt, failureReason, attempts }
  -> alert 'dlq-depth > 0'
  -> operator fixes the cause, runs the replay job:
     drains the DLQ, applies the same max-wins Lua path, marks replayed
```

Scores are never lost between Postgres and Redis: Redis is derived state, so the ultimate replay is "rebuild the board from `scores`" (§5.4), which takes seconds.

### 13.4 Degradation ladder

| Level | Trigger | Behaviour | Client sees |
| --- | --- | --- | --- |
| L0 fresh | normal | cache hit, ≤ 5 s old | `200`, `x-degraded: false` |
| L1 stale | Redis slow/empty | last good payload, up to 30 s old | `200`, `x-degraded: true`, `age` header |
| L2 snapshot | Redis down, Postgres slow | hourly snapshot (top 200) | `200`, `rankSource: "snapshot"` |
| L3 read-only board | write path down | reads served, writes rejected | `503` on POST only |
| L4 static page | whole backend unusable | cached page from Front Door (up to 5 min) | `200` with a stale banner |

Each level has a named alert and a documented owner. Degrading is a designed state, not an incident improvisation.

### 13.5 Zone redundancy, backup, multi-region

- Redis: zone-redundant deployment (a zone loss is a failover, seconds), geo-replication to the read-only secondary for a region loss.
- Postgres: zone-redundant HA (synchronous standby, RPO 0), 35-day PITR, read replica for EU/APAC data residency reads.
- Multi-region: active-active reads (region-pinned), single writer per board. A region loss flips Front Door origin groups (priority/failover) and promotes the Postgres replica; RTO ≤ 15 min, RPO 0 for committed scores.
- Composite availability math: Front Door 99.99 × APIM 99.95 × Container Apps 99.95 × Redis (zone-redundant) ≈ 99.89% — which is why 99.95% for reads is only reachable *with* the degradation ladder (L1–L4 cover the gaps).

---

## 14. Security and anti-cheat

### 14.1 Tokens

- Entra External ID issues short-lived (15 min) access tokens with `sub = playerId`, `aud = lb-api`, scopes `leaderboard.read`, `leaderboard.write`.
- APIM validates signature, issuer, audience, expiry and scope; it also rejects tokens whose `sub` does not match the path `playerId` on `/v1/players/{playerId}/...`.
- The game server that owns the match signs the score payload (`clientSeed`) so the leaderboard can reject scores that never came from a real match (see §14.5).

### 14.2 Managed identities (zero secrets in code)

| Resource | Needs | RBAC role |
| --- | --- | --- |
| Read API | Redis, Key Vault | `Redis Data Access Contributor`, secret read |
| Write API | Postgres, Key Vault | DB login via Entra, secret read |
| Rank updater | Event Hubs, Redis | Kafka/data receiver + Redis data access |
| Reset job | Postgres, Redis, Blob, Front Door purge | scoped per resource |
| GitHub Actions | ACR push, resource deploy | OIDC federated credential, `Contributor` on the resource group only |

### 14.3 Network

- Only Front Door is public. Origins use Private Link / private endpoints; APIM sits in a delegated subnet (Premium/Standard v2 internal mode).
- Postgres, Redis, Key Vault, Storage, Event Hubs: public network access disabled, private endpoints only, no `0.0.0.0/0` firewall rules.
- Egress from Container Apps via a NAT gateway so the IPs are denylist-able and observable.

### 14.4 WAF and DDoS

| Rule | Action |
| --- | --- |
| DDoS Network Protection on the VNet | always on |
| Front Door built-in DDoS + WAF managed rules (OWASP 3.2 core, bot protection) | block on Microsoft severity high |
| Per-IP rate limit 1,000 req/5 min | block 15 min |
| Geo filter: block regions with no players | block |
| Request body > 4 KB, wrong content type, missing JWT on POST | block |
| Unknown paths (bots scanning) | block at the edge, never reaching APIM |

A well-tuned WAF drops ~95–99% of an HTTP flood before it becomes a billable request.

### 14.5 Anti-cheat: plausibility before acceptance

Cheap, synchronous, never blocking the write path:

- `min_score <= score <= max_score` from the board row.
- `submittedAt` within ±5 minutes of server time.
- Score rate: a player cannot improve more than N times per minute.
- Monotonic sanity: a score that jumps from 1,300 to 250,000 in one submit is quarantined (`accepted: false` + `reason: "implausible_jump"`, a review row for the anti-cheat pipeline).
- `clientSeed` must resolve to a finished match signed by the game server (cached match attestations in Redis, 10 min TTL).

Expensive/ML detection runs offline on the event stream and can later revoke or recompute a board (`delete from scores`, rebuild) without touching the online path.

### 14.6 Secrets and rotation

Key Vault holds connection strings for services without managed-identity support, plus the Front Door origin header. Rotation is a two-key pattern: write the new secret, publications pick it up within 60 s, revoke the old one after 24 h. Nothing long-lived lives in the image or in `appsettings`.

---

## 15. Observability

### 15.1 Pipeline

Application Insights (workspace-based) for request/dependency/exception telemetry, plus custom metrics (`leaderboard.cache`, `rank.lag_ms`, `board.rebuilds`, `dlq.depth`) into the same workspace. Front Door and APIM feed logs to Log Analytics. OpenTelemetry traces carry one trace id from the POP through APIM, the API, the postgres statement, the Event Hubs send, the worker and the Redis script.

### 15.2 SLIs and SLOs

| SLI | Definition | SLO (30 days) | Error budget |
| --- | --- | --- | --- |
| Read availability | `200/304` on board GETs | 99.95% | 21.6 min |
| Read latency | p95 at the edge ≤ 80 ms | 99% of 5-min windows | — |
| Write availability | `202` on POST | 99.9% | 43.2 min |
| Write latency | p95 ≤ 200 ms | 99% of windows | — |
| Rank freshness | accepted → visible in Redis ≤ 1 s | 99.9% of events | 0.1% |
| Stream continuity | connections kept > 60 s | 99.9% | — |
| Queue health | outbox unpublished age < 5 s | 99.9% | — |

### 15.3 KQL

```kusto
// p50/p95/p99 read latency by hop, last 30 minutes
AppRequests
| where TimeGenerated > ago(30m)
| where Name in ("GET /v1/leaderboards/{boardId}", "POST /v1/scores")
| summarize p50 = percentile(DurationMs, 50), p95 = percentile(DurationMs, 95),
            p99 = percentile(DurationMs, 99), rps = count() / 1800.0
          by Name, bin(TimeGenerated, 1m)
| render timechart
```

```kusto
// cache hit rate and rebuild storms
AppMetrics
| where TimeGenerated > ago(1h)
| where Name in ("leaderboard.cache.hit_rate", "leaderboard.rebuilds")
| summarize avg(value) by Name, bin(TimeGenerated, 1m)
| render timechart
```

```kusto
// rank freshness: time from acceptance to Redis visibility
AppMetrics
| where Name == "rank.lag_ms" and TimeGenerated > ago(1h)
| summarize p95 = percentile(value, 95), p99 = percentile(value, 99), max = max(value)
          by bin(TimeGenerated, 5m)
| render timechart
```

```kusto
// degraded responses by level, to prove the ladder works
AppTraces
| where TimeGenerated > ago(1h)
| where Message has "serving_stale" or Message has "serving_snapshot"
| extend board = tostring(customDimensions.boardId), level = tostring(customDimensions.level)
| summarize count() by level, binary = bin(TimeGenerated, 1m)
| render columnchart
```

### 15.4 Alerts

| Alert | Condition | Action group | Severity |
| --- | --- | --- | --- |
| Read SLO burn | p95 > 80 ms for 10 min **or** 5xx > 0.1% | on-call (phone) | Sev2 |
| Write failures | 5xx > 0.5% for 5 min | on-call | Sev1 |
| Rank freshness | `rank.lag_ms` p95 > 2 s for 5 min | on-call | Sev2 |
| Redis failover | `MISCONF`/connection errors > 5/min | on-call | Sev1 |
| Outbox backlog | unpublished > 1,000 or age > 30 s | engineer + on-call | Sev2 |
| DLQ depth | > 0 | engineer (ticket) | Sev3 |
| Rebuild storm | rebuilds > 5/min for 10 min | on-call | Sev2 |
| WAF block spike | > 10% of requests blocked for 5 min | security | Sev3 |
| Cost anomaly | daily spend > 150% of the trailing median | platform | Sev3 |

### 15.5 Load test plan

Three scenarios run against staging weekly: (1) steady 40k rps at 1:6 read/write with 85% edge hit, (2) 3× spike for 15 min to prove autoscale, (3) chaos: kill a Redis shard, kill the Postgres primary, block the Event Hubs endpoint — assert the ladder levels and the SLO burn, not just "it came back".

---

## 16. Azure mapping and deployment

### 16.1 Services and tiers

| Role | Azure service | Suggested tier | Why |
| --- | --- | --- | --- |
| Edge, TLS, WAF, cache | Azure Front Door **Premium** | Premium | WAF managed rules, Private Link origins, origin groups with failover |
| Gateway, auth, quotas, WS passthrough | **API Management** | Standard v2 (internal) | `validate-jwt`, `rate-limit-by-key`, revisions, WebSocket APIs |
| Player identity | **Microsoft Entra External ID** | pay-as-you-go | OIDC tokens with scopes, no shared secrets with the game |
| Read / Write / Live APIs | **Container Apps** | Consumption or Dedicated plan | KEDA rules, revisions with traffic split, no cluster to run |
| Leaderboard cache | **Azure Managed Redis** | Balanced (memory-optimised family), zone-redundant | Sorted sets, clustering, Entra ID data-plane auth |
| System of record | **Azure Database for PostgreSQL — Flexible Server** | General Purpose (8 vCores), zone-redundant HA | PITR 35 d, built-in PgBouncer, read replicas for residency |
| Event stream | **Event Hubs** | Standard (32 partitions) or Premium | Partition key per board, Kafka endpoint, capture to Blob |
| Retry / DLQ | **Service Bus** | Standard | Native DLQ + scheduled replay |
| Season reset | **Container Apps Job** | Consumption | Cron, same image, same identity |
| Live connections | **Azure Web PubSub** | Standard, units by connections | Managed WebSocket fan-out, groups, per-connection auth |
| Secrets | **Key Vault** | Standard | Private endpoint, RBAC |
| Images | **Azure Container Registry** | Standard | Private endpoint, image scanning |
| Snapshots / archives | **Storage (Blob)** | Standard GPv2, RA-GRS | Lifecycle to cool/archive |
| Monitoring | **Application Insights + Log Analytics + Azure Monitor** | workspace-based, 90 d | SLO queries, alert rules |

### 16.2 Topology

```mermaid
flowchart TB
  subgraph edge["Global edge"]
    FD["Front Door Premium + WAF"]
  end
  subgraph vnet["VNet (per region)"]
    subgraph aks["Container Apps environment"]
      R["Read API"]
      W["Write API"]
      L["Live API"]
      K["Rank updater"]
    end
    PE["Private endpoints"]
  end
  subgraph data["Data plane"]
    RD[("Azure Managed Redis")]
    PG[("PostgreSQL Flexible")]
    EH["Event Hubs"]
    SB["Service Bus"]
    ST["Blob Storage"]
  end
  FD -->|Private Link| APIM["API Management (internal)"]
  APIM --> R
  APIM --> W
  APIM --> L
  R --> PE --> RD
  W --> PE --> PG
  K --> EH
  RD --> L
  W --> EH
  EH --> K
  K --> SB
  ST --> R
```

### 16.3 Deployment specifics that are easy to get wrong

- **APIM internal mode needs a delegated subnet** (`/27` minimum) and its own DNS; Front Door must use a custom domain with a validated certificate for the origin.
- **Container Apps ingress** is internal (`external: false`); only APIM reaches it.
- **Postgres**: `pgBouncer` in transaction mode, `max_connections` conservative, `synchronous_commit = on` for RPO 0, `statement_timeout = 1s`.
- **Redis**: maxmemory policy `noeviction` for the leaderboard keyspace (evicting sorted-set members would silently corrupt a board); TLS only.
- **Event Hubs**: 32 partitions gives headroom over the 3,472 writes/s peak with per-partition ordering; enable capture for replay.
- **Health probes**: readiness = "can read Redis OR Postgres"; liveness = "process responds". Never tie liveness to a dependency or a blip restarts every pod.
- **Graceful shutdown**: drain WebSocket connections (SIGTERM → stop accepting, send `{type:"closing"}`, 20 s grace), finish in-flight writes.

### 16.4 CI/CD (GitHub Actions, OIDC, no stored secrets)

| Stage | What happens | Gate |
| --- | --- | --- |
| build | test, typecheck, build image, `docker buildx` cache | unit + contract tests |
| scan | Trivy image scan, dependency audit | no critical CVE |
| push | `az acr login` via OIDC, push immutable tag (`sha-<short>`) | |
| infra | `bicep build` + what-if, deploy `infra/` | what-if diff reviewed |
| migrate | run migrations as a Container Apps Job, expand-only | migration job success |
| deploy | new Container Apps revision, 10% traffic | smoke tests on the canary |
| verify | hit `/healthz`, `/v1/leaderboards/global-week-42`, check error rate 5 min | error rate < 0.1% |
| shift | 10% → 50% → 100%, keep the previous revision for rollback | |
| rollback | flip traffic to the previous revision, run the down migration if safe | one command |

### 16.5 Environments

| Env | Scale | Data | Purpose |
| --- | --- | --- | --- |
| dev | 1 replica per service, Basic Redis | synthetic | feature work |
| staging | prod-like tiers, 10% data volume | anonymised copy | load + chaos tests |
| prod | per §12.2 floors | live | |

### 16.6 Indicative monthly cost (A1–A4 scale)

| Item | Assumption | Indicative $/mo |
| --- | --- | --- |
| Front Door Premium + egress | ~200 TB/month, WAF, Private Link | 2,000–4,000 |
| API Management Standard v2 | 1 unit, internal | ~700 |
| Container Apps | read 6–80, write 4–40, workers 4–40, mixed idle | 2,000–4,000 |
| Azure Managed Redis | 2 shards, zone-redundant, memory-optimised | 3,000–5,000 |
| PostgreSQL Flexible | 8 vCores GP, zone-redundant HA, 1 TB, PITR | 2,500–4,000 |
| Event Hubs | Standard, 32 partitions, ~13 GB/day ingress | 800–1,500 |
| Service Bus | Standard | ~50 |
| Web PubSub | units for peak connections | 1,500–4,000 |
| Blob + Log Analytics + App Insights | 200 GB logs, 90 d, archive | 1,000–2,000 |
| Key Vault, ACR, misc | | ~200 |
| **Total** | | **~$14k–25k/mo** |

Sanity check: at 600M reads/day and ~$20k, that is roughly $0.001 per 1,000 reads — the same order as the edge egress, which is why caching decisions are cost decisions. Verify every line on the Azure pricing calculator; SKUs and prices move.

### 16.7 Verification checklist before going live

- [ ] Load test at 3× peak with edge cache disabled, then enabled: origin rps must drop by ~85%.
- [ ] Kill a Redis shard during a read test: assert L1 stale serving and no 5xx.
- [ ] Kill the Postgres primary during a write test: assert 503 with `Retry-After` and no partial writes (checkout idempotency rows).
- [ ] Stop the rank updater for 5 min: assert outbox backpressure, no data loss, fast recovery with no rank regressions.
- [ ] Replay 10k DLQ messages: assert idempotency (ranks unchanged after replay).
- [ ] Run the season reset in staging twice: assert the second run is a no-op.
- [ ] Soak 24 h at 2× peak and watch Log Analytics ingestion cost and Redis memory.
- [ ] Confirm only Front Door has a public endpoint (`az network ... --query publicNetworkAccess`).

---

## 17. Failure modes and bottlenecks

### 17.1 Failure modes

| Failure | Blast radius | Detection | Handled by | Residual risk |
| --- | --- | --- | --- | --- |
| POP/edge incident | one region of players | Front Door health, client errors | origin group failover, DNS reroute | latency, not availability |
| WAF false positive | blocked legitimate players | block-rate alert + sampled requests | tune rule, shuttle to manual allow | minutes of blocked reads |
| APIM unit failure | all traffic in a region | APIM 5xx + Front Door origin health | second origin in the group | seconds |
| Read API crash-loop | reads | readiness failures, 5xx | other replicas + revision rollback | none if canary caught it |
| Redis shard loss | reads on one board set | Redis errors, cache hit 0 | zone failover + L1/L2 ladder | stale up to 30 s |
| Redis silent data loss (`noeviction` misconfigured) | wrong ranks | rebuild count, rank mismatches vs Postgres | rebuild from `scores` | brief wrong ranking, corrected |
| Postgres primary loss | writes; misses stop rebuilding | connection errors | zone-redundant HA failover (~60 s) | writes 503 for ~1 min |
| Postgres slow (index bloat) | rebuild latency | p95 on `SCORES`, autovacuum metrics | `REINDEX CONCURRENTLY`, raise timeouts | degraded reads |
| Event Hubs throttling | rank freshness | lag metric, 429s from EH | SDK backoff, throughput units | rank lags minutes, scores safe |
| Consumer poison event | one partition stalls | DLQ depth | DLQ + replay | freshness only |
| idempotency table bloat | write latency | table size, sweep lag | hourly sweep, partition if needed | slow writes |
| Hot board (celebrity event) | one board's ops/s | per-board Redis ops | shard that board (§9.2), raise edge TTL | other boards unaffected |
| Clock skew in `submittedAt` | false plausibility rejects | rejection rate alert | allow ±5 min window | small friction |

### 17.2 Bottlenecks in order they will bite

1. **Live updates egress** — the first thing to cost real money and the first to be gated.
2. **Postgres write IOPS when caches are cold** (rebuilds + writes at the same time) — mitigate with rebuild limits and `rankSource: db` for deep pages.
3. **Redis ops/s on a single board** — shard the board, not the system.
4. **Edge cache hit rate drift** — a cache key that includes a variant (e.g. `?limit=50` vs `?limit=49`) fragments the cache and silently doubles origin load. Alert on origin rps, not just latency.
5. **`idempotency_keys` sweep** — a missed sweep turns a small table into a large one and slows every write.

---

## 18. The same architecture for other systems

The skeleton — edge → gateway → stateless API → cache → system of record → event stream → workers → push channel, with idempotency and an outbox — is the same. What changes is the shape of the data and the fan-out.

### 18.1 Chat

- **Changes**: ordering and delivery guarantees become per-conversation, not max-wins. Messages are append-only and immutable; the system of record is a partitioned store keyed by conversation (Cosmos DB with `/conversationId` or Postgres with a `messages` table partitioned by conversation).
- **Push**: Web PubSub/SignalR is not optional — it is the product. Presence, typing indicators and read receipts are high-frequency ephemeral data that must live in Redis with TTLs, never in the database.
- **New components**: fan-out service for group chats (per-conversation groups in Web PubSub), receipt aggregation, media upload via SAS to Blob + Front Door CDN.
- **Trade**: read amplification drops, write amplification rises. Ordering must be enforced (sequence per conversation), so the "duplicates are free" trick of max-wins is unavailable — you need an idempotency key on each message and a per-conversation monotonic sequence.

### 18.2 Feeds (social/timeline)

- **Changes**: fan-out on write vs fan-out on read becomes the central decision. Celebrity accounts (millions of followers) must be fan-out-on-read; normal accounts fan-out-on-write into per-user timeline caches.
- **Storage**: Redis for recent timeline pages (a list per user, capped at 800 entries), a partitioned store for the durable timeline, Blob + search index for history.
- **Ranking**: the feed is ranked, not "top N by one number", so the cache stores an ordered id list and hydration happens in batch (`MGET`/`SELECT ... where id = any(...)`).
- **Cost driver**: fan-out write volume, not live connections. Backfill jobs and ranking recomputations are the big batch workloads.

### 18.3 Video streaming

- **Changes**: the request path is short and almost entirely cached — Front Door + CDN serves manifests and segments; the origin is Blob Storage, not an API. The heavy work moves off the request path into an encoding pipeline.
- **Pipeline**: upload via SAS URL → Blob → queue → encoding job (Container Apps Job or Azure Media Services / third-party encoder) → segmented renditions (HLS/DASH) → manifest → CDN. Status is polled or pushed via the same outbox/Web PubSub pattern.
- **New concerns**: DRM/tokenized playback URLs, geo-restrictions, per-title bitrate ladders, cache-hit ratio per segment (the closest analogue to our leaderboard cache hit rate), and storage cost/lifecycle rather than database IOPS.
- **Trade**: availability is dominated by the CDN; the API tier is small and stateless; the "system of record" is object storage with an immutable naming scheme (content-addressed or `assetId/version/rendition`).

---

## 19. Decisions log and open questions

### 19.1 Decisions

| # | Decision | Alternative | Why |
| --- | --- | --- | --- |
| D1 | Redis sorted sets for ranking | SQL `ORDER BY`, Cosmos DB | O(log N) rank and range with sub-ms p99 at our ops/s |
| D2 | Async ranking via outbox + Event Hubs | synchronous Redis write | write latency and Redis availability decoupled from writes |
| D3 | Fixed top-N pages cached at the edge | cursor pagination straight from Redis | cacheable, ETag-able, and the edge absorbs 85% |
| D4 | 202 Accepted with `rankPending` | wait for the final rank in the POST | keeps the write path to one transaction |
| D5 | `playerId` as the sorted-set member, ties by `playerId` | timestamp-encoded member | one write per update instead of three; ties are deterministic |
| D6 | Board-level partitioning first, shards only when forced | shard every board from day one | avoids cross-shard top-N complexity until it is needed |
| D7 | Opt-in live stream, one board per connection | push everything to everyone | 200 MB/s of egress is not a feature |
| D8 | Degradation ladder as a designed state | "handle failures ad hoc" | the only way the 99.95% read SLO is reachable |
| D9 | Entra External ID for player tokens | bespoke auth service | scopes, rotation and validation are solved problems |
| D10 | Front Door Premium + Private Link origins | Application Gateway + public origin | WAF, anycast POPs and private origins in one service |

### 19.2 Open questions to settle before build

1. **Season semantics across timezones** — is a week a UTC week, or a player-local week? The former is trivially correct and unfair to APAC evenings; the latter breaks one-board-per-season. Recommend UTC, documented in-game.
2. **Friends definition** — is the friend graph owned by the game backend (recommended) or the leaderboard? If the leaderboard owns it, it needs a graph store and a fan-out story, and §9.4 changes.
3. **Score tamper resistance** — is a server-signed attestation available for every accepted match? Without it, §14.5 can only do statistical checks.
4. **Deep ranks** — is rank 4,000,000 ever shown? If yes, the `rankSource: db` path needs its own SLO and an approximate-rank structure (e.g. bucketed counts) instead of a Postgres scan.
5. **Data residency granularity** — region-pinned boards only, or region-pinned storage plus a global aggregate? The second needs a cross-region merge of top-1,000 lists.
