# Global live streaming: from camera to screen

## 1. Requirements and guarantees

A creator goes live in Europe. Viewers in the US and Australia play the same broadcast from nearby delivery edges, not from the creator’s upload socket. An operations dashboard shows active streams, concurrent playback sessions, the top 50 streams, and the top 20 accounts by their combined live audience. The system provides a consistent **published cut**, not a claim about what every human is doing at the same instant. Video must continue when analytics is unavailable. Chat, advertising, recommendation ranking and WebRTC group calling are outside the main design.

| Surface | Initial engineering objective (not measured) |
| --- | --- |
| LL-HLS playback | 2–5 s glass-to-glass on supported device/network routes; measure p50/p95 by route and device, track p95 startup ≤2.5 s and rebuffer ratio <1% separately |
| Playback availability | 99.95% successful eligible playback starts per month; stratify by market and exclude only documented client-side cases |
| Global dashboard | Produce cuts every 5 s; healthy freshness p95 ≤15 s; publish no partial cut |
| Region recovery | Reconnect or promote using a higher fencing term; affected broadcasters can see a gap; regional dashboard catch-up is independent of media recovery |

Glass-to-glass is capture through display, not click-to-first-frame. Light propagation, encoding, packet loss, queues and player buffering make zero delay impossible. The tradeoff is live-edge distance versus stalls: the closer a player gets to the newest part, the less room it has when a network spike occurs.

## 2. The three planes

```mermaid
flowchart LR
  B[European camera or OBS] --> I[EU ingest and session affinity]
  I --> E[Native transcode and CMAF packaging]
  E --> O[Live origin / warm backup relay]
  O --> S[Origin shields]
  S --> U[US CDN and player]
  S --> A[Australian CDN and player]
  C[Java control API] -. authorize and place .-> I
  C -. playback token .-> U
  C -. playback token .-> A
  U -. telemetry .-> R[Regional logs and keyed state]
  A -. telemetry .-> R
  I -. lifecycle and quality .-> R
  R --> G[Complete-cut aggregator and leaderboard]
  G --> D[Versioned dashboard]
```

**Control plane.** Edge routing sends HTTPS API traffic to a healthy, low-latency cell. Java services handle identities, publish leases, session tokens, stream discovery, abuse controls and routing decisions. Cache read-mostly stream metadata, but conditionally update ownership and moderation decisions against their authority. Account creation and billing data are not part of per-part delivery.

**Media plane.** OBS encodes and pushes RTMPS (TCP) or SRT (UDP). Browser publishing uses [WHIP](https://www.rfc-editor.org/rfc/rfc9725) for HTTP signaling, then WebRTC for secured media; provision TURN for restrictive networks and budget relay traffic. A regional L4 balancer distributes connections to ingest, with health and admission checks before allocating an encoder. Long-lived sessions are sticky; failed sockets reconnect with jitter and get a new assignment. A native engine handles codec, RTP and packaging work rather than moving frames through Java services. Use H.264/AAC as the broad-compatibility HLS baseline; transcode incompatible input and use pass-through only when codec, keyframe spacing, timestamps and rate are suitable. Segregate experimental codecs into additional renditions.

**Analytics plane.** Send small lifecycle, heartbeat and quality events to regional Kafka logs and Flink consumer jobs; never send frames through Kafka. Dashboard writes are not peer-to-peer counter increments. They are sealed regional input, ranked under a consistent cut, then published once. Backpressure on telemetry must not hold open a playlist or encoder request.

## 3. Media flow and traffic distribution

1. The creator calls the API and receives a stream ID, a short-lived publish credential, a region endpoint and an owner epoch. Pick the best healthy region with capacity and legal eligibility, then choose a cell using weighted rendezvous hashing: compute `-log(U(streamId,cellId))/capacityWeight` for each eligible cell and choose the minimum. A placement lease wins over recalculating the hash on an active connection. Route new connections away from saturated cells using load signals and circuit breakers; DNS alone has cached answers and does not rebalance existing sockets.
2. A bounded packet reorder/jitter buffer feeds native decode and encode. Transcoding produces a small ladder of aligned renditions; e.g. 360p/0.7 Mb/s, 720p/2.5 Mb/s and 1080p/5 Mb/s, measured and tuned per content. Align independently decodable segment starts/keyframes so players can switch without requesting unrelated timestamps. A sample LL-HLS profile uses 2 s segments split into 500 ms CMAF parts. Do not count requests for both complete segments and parts as if every player fetches both; model them by device behavior.
3. The packager emits immutable parts and a mutable media playlist. Name media `/streamId/ownerEpoch/rendition/sequence/part` and use a stream-specific manifest pointer fenced at the origin. Publish a part before a playlist lists it; a preload hint can refer to a not-yet-published part if the serving stack handles the blocked fetch. Retain recent parts in a bounded ring buffer and/or hot disks; clean up by time and sequence, not a synchronous global delete.
4. Playback authorization gives a short-lived token and a stable master playlist URL. The US and AU players reach nearby CDN edges. A shield collapses concurrent cache misses by normalized immutable key and fetches from the selected origin; a warm backup can serve mirrored bytes without waiting for async object replication. Canonicalize only after authorization: do not put per-viewer query tokens in the shared media key or accidentally allow private playback from shared cache. Manifests use very short freshness or revalidation; LL-HLS blocking reload and partial delivery are tested separately from immutable segment caching. If edge or origin cannot meet deadlines, steer to a healthy CDN/origin and fall back to standard HLS where compatible. For actual media-owner failover, emit a discontinuity with new epoch paths; the player may need to rebuild its buffer or reconnect.
5. The player measures recent download rates (e.g. exponentially weighted moving averages with conservative headroom) and buffer depth. Drop a quality tier quickly when buffer drops, raise it slowly when stable, and seek toward the live edge after extended stalls. Use WebRTC/SFU for small interactive audiences that justify lower latency and per-receiver delivery state. Do not size the one-billion audience around one WebRTC connection per viewer to origin.

Illustrative 3.5 s glass-to-glass budget: 0.10 s capture, 0.45 s uplink and reorder, 0.65 s encode/package, 0.55 s relay/shield/edge, 1.60 s player holdback/buffer, 0.15 s decode/render. Re-measure with source timecode, not by adding unrelated p95s. Expect long-tail RTT, mobile stalls or CDN fallback to exceed this budget. Publish dashboards for startup, playback errors, live-edge distance and rebuffering independently.

## 4. Sizing the two billion-scale workloads

Both are **one-hour peak envelopes**, decimal units and payload only. The second case assumes 100M illustrative viewers, independent of the number publishing. Use measured peak geography and a distinct flash-crowd scenario; do not divide perfectly evenly across regions. Budget operating nodes at no more than 65% of measured sustainable load before failure capacity, and reserve for the largest intended failure domain.

| Item | 1B viewers / 1M publishers | 1B publishers / 100M viewers |
| --- | ---: | ---: |
| CDN egress at 3 Mb/s/viewer | 3 Pb/s, 1.35 EB/hour | 300 Tb/s, 135 PB/hour |
| Source ingest at 4 Mb/s/publisher | 4 Tb/s | 4 Pb/s |
| Player part GETs at 500 ms, one muxed track | 2B/s | 200M/s |
| Blocking playlist reloads at one per part | 2B/s | 200M/s |
| Player heartbeats at 10 s | 100M/s | 10M/s |
| Source lease refreshes at 10 s, if sent individually | 100k/s | 100M/s |
| 12 s of every source at 4 Mb/s | 6 TB | 6 PB |
| Original source recording, 10% / 100% respectively | 180 TB/hour | 1.8 EB/hour |

- **Origin traffic:** at 99% *byte* hit rate, viewer-case downstream misses are still 30 Tb/s before shield reuse; publish cache results per rendition and use a separate request hit rate. Viral content yields tremendous reuse; long-tail single-viewer traffic might not hit cache at all. First requests cross continents at least to a shield/origin. Warm only streams with demand. Measure blocking playlist QPS and open requests separately from cached part delivery.
- **Compute:** schedule by measured real-time inputs per worker for a given content, codec, resolutions, frame rate and encoder. A measured 40 ladders/node would imply `ceil(1M/(40×0.65)) = 38,462` nodes for full ladders in the viewer case, before regional failover. At 10% full ladders that is 3,847 nodes, plus baseline pass-through/ingest fleets. In the broadcaster case even 0.1% using full ladders gives 1M encodes. Prioritize pass-through for compatible streams, then on-demand ladder upgrades; if a lower baseline is unavailable reject new streams rather than silently building an unbounded queue.
- **RAM, disks and network:** budget active source buffers separately from encoded ladder buffers (`sum of rendition bitrates × window / 8`), OS/socket buffers, indexes, and retransmissions. A 100 Gb/s measured application bottleneck at 65% would imply at least ~61,539 ingest-facing node equivalents for 4 Pb/s, before redundancy or distribution skew. Local CPU, queue delay, packet rate, TURN and NIC duplex can dominate first. JVM object overhead is not the packed record size; benchmark state with heap profiles and off-heap/RocksDB settings.
- **Event footprint:** 100M accepted heartbeats/s × 64 payload bytes = 6.4 GB/s, or ~23 TB/hour of raw event payload; 3 replicas before compression would be ~69 TB/hour. Size parallelism by both events/s and bytes/s, and budget recovery replay. In steady state, unchanged counts produce no replacement rows; changed-stream cardinality, not viewers, drives WAN aggregation volume. Recording at 4 Mb/s is 1.8 GB/hour per recorded source, so limit recording by product tier and opt-in. Trade alternate bitrates, recording fraction and peak hours independently.

## 5. APIs, state and durability

| API | Contract and authority |
| --- | --- |
| `POST /v1/streams` | Authenticated creator, `Idempotency-Key`; commit stream metadata and lifecycle outbox in one home partition; return stream ID, publish endpoint, token and owner epoch. Metadata is `CREATED`, not yet counted live. |
| `POST /v1/streams/{id}/stop` | Owner or moderator; conditional on owner epoch and state version; terminal `ENDED` for this stream ID. A fresh broadcast has a fresh ID. |
| `POST /v1/playback-sessions` | Check policy and playing stream, mint one unique session per playback instance; return signed CDN grant, session token, and stable accounting route. Retries with same idempotency key reuse the original session. |
| `POST /v1/playback-sessions/{id}/heartbeat` | Authenticate session token bound to ID/stream and route; accept increasing sequence associated with actual playback; idempotent retry. Missing events are handled by expiry. The CDN does not call this API per chunk. |
| `GET /v1/dashboard/latest` | No shared cache. Strong point read of committed snapshot ID, cut time, freshness and published manifest reference. If no cut has committed, show unavailable, not 0. |
| `GET /v1/dashboard/snapshots/{id}` | Immutable manifest and top lists; account details paged under the same ID. The same ID returns identical data. Authorize access before shared caching or use an approved public representation. |

Metadata includes `streamId`, `accountId`, `home`, `ownerEpoch`, `version`, `state`, `leaseUntil`, `renditionProfile`, and origin assignment. `LIVE` requires a playable manifest and a valid ingest lease; `ENDED` is terminal. Keep one authoritative lease per stream, ordered lifecycle outbox, backed-up catalog, and a cache for discovery. Store and route viewer identity as an opaque session ID rather than user identity in rollups. Store publisher and viewer dedup watermarks, active counts and timer checkpoints in sharded keyed state; replay their ordered logs after restarts. Store clips and consented recordings separately in object storage with lifecycle policies. Example starting retention: hot media 12–30 s (DVR is a different tier), raw telemetry 24 h, aggregate snapshots 7 days, consented VOD 30 days unless policy requires otherwise. Set minimum sufficient retention for recovery and enforce privacy/deletion policies at origin, cache, logs and VOD.

## 6. Consistent global view and degraded behavior

Account for playback at one logical shard per session ID, regardless of physical CDN, ingress collector or current viewer location. Session count is defined as open plus unexpired **at the committed cut**, not unique humans. A playback session expires after 30 s without an accepted heartbeat. Match all viewer counts with the same epoch’s authoritative lifecycle set so ended streams are not ranked. Only the stream’s lifecycle owner can keep it live; one stream carries one lifecycle entry. Moderation/entitlement enforcement on media is independent of dashboard freshness, so a stale count does not authorize playback.

At each 5 s cut, wait for sealed coverage of the expected logical shards, exact global stream and account totals, and a fenced publication. Read both dashboards against the same `snapshotId`. Simultaneous requests straddling a commit may naturally receive adjacent versions; explicitly pin a version when two users need the exact same view. If telemetry stops, keep the last complete version and label it stale after the cut deadline. If the authority is unreachable, show the local last verified copy as stale or unavailable if none exists; disconnected viewers may retain different historical snapshots. No regional estimate is published as the global answer. The [Java companion](internals.md) specifies the replay protocol and ranking algorithm.

| Failure | Live response | Data correctness |
| --- | --- | --- |
| Ingest worker/region lost | Client reconnects; warm source relay for premium events; use a new owner epoch and media discontinuity | Old token/encoder cannot promote manifests; sessions expire or are replayed |
| Encoder backlog | Bound enqueue time; drop optional renditions, prefer accepted sessions, reject new ones when necessary | Do not mark a stream live until its manifest is playable |
| CDN overload/origin miss storm | Content steering, second CDN, shields and prewarm only hot keys | Immutable cache keys and independently authorized requests |
| Source reporting partition | Media runs normally if its path is healthy | Keep the last complete dashboard; replay retained offsets after recovery |
| Reporting data irrecoverably lost | Playback remains independent | Do not close a missing cut; rebuild from newly fenced absolute checkpoints and publish a strictly newer complete cut only when identity/state coverage is verified |

Use signed publish/view grants, abuse rate limits, key rotation, device QoE collection with consent, prompt takedown and piracy controls where required, region-specific handling for restricted content and data residency, and a high-cardinality strategy (sample per-stream QoE; do not label every metrics series with a session ID). See [Azure rollout](azure-deployment-design.md) and Apple’s [HLS overview](https://developer.apple.com/streaming/).
