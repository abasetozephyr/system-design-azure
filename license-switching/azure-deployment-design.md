# Licence switching on Azure — deployment design

This deployment maps [`system-design.md`](system-design.md) §12 to Azure services for the ten-million-copy design point. It is a reference architecture, not an infrastructure template or a price quote. Confirm region availability, service limits, quotas, compliance and current pricing in the target subscription before implementation.

The one rule that shapes everything below: **the licence server is not on the product's hot path.** A gate is one atomic read in the client; the server is called at activation and on a heartbeat. An outage here must degrade a renewal, never a document.

## 1. Deployment objectives

- Answer an activation in under 300 ms p99, and a heartbeat in under 150 ms p99, from the nearest region.
- Keep two regions serving heartbeats at once, because every copy pins one public key and any region can sign with it.
- Survive the loss of a zone without a renewal failing, and the loss of a region without a copy losing features before its grace ends.
- Never lose a revocation: a revoked key must not be resurrected by a failover, a cache, or a replica that lagged.
- Keep the signing key out of the container image, the environment, the logs and the database.
- Stay under a bounded cost during a retry storm, by limiting at the edge rather than by scaling without limit.
- Make the failure visible in one dashboard: activation and heartbeat outcomes by reason token, tier distribution, lease age.

## 2. The traffic model these components are sized for

| Input | Value | Where it comes from |
| --- | --- | --- |
| Installed copies | 10,000,000 | design point |
| Copies online on a working day | 5,000,000 (50%) | design point |
| Heartbeat interval | 6 h, plus up to 10% jitter | `DemoKeys.heartbeatEvery()` |
| Heartbeats, average | 463/s | `10M ÷ 21,600 s` |
| Heartbeats, planning peak | 2,000/s | jitter, morning wave, reconnect after an outage |
| Heartbeats, unthrottled storm | 67,000/s | every copy retrying twice in five minutes |
| Activations, average | 1.2/s | 1% of the base re-entering a key per day |
| Key store | 10M rows × ~200 bytes ≈ 2 GB | `StoredKey` |
| Lease | 24 h, grace 72 h | the client's own windows |

The storm number is the one that decides the architecture. A fleet that scales linearly to 67k/s is a capacity plan for a bug; the design caps the storm at the edge and lets the client's backoff do the rest.

## 3. Reference topology

```text
                    copies (10M) · any region · any network
                                   │  HTTPS + pinned key
                    ┌──────────────▼───────────────────────────┐
                    │ Azure Front Door Premium + WAF            │
                    │ TLS 1.3 · anycast · per-key rate limit    │
                    │ caches GET /v1/revocations (CDN)          │
                    └───────┬──────────────────────────┬───────┘
                            │ health-based origin    │
        ┌───────────────────▼──────────┐   ┌───────────▼──────────────────┐
        │ Region A                     │   │ Region B                     │
        │  Container Apps (issuer)      │   │  Container Apps (issuer)      │
        │  3–40 replicas, 3 zones       │   │  the same footprint           │
        │    ├── Azure SQL (primary)     │   │    ├── Azure SQL (secondary)  │
        │    ├── Managed Redis (cache)   │   │    ├── Managed Redis          │
        │    └── Key Vault Managed HSM   │   │    └── Key Vault Managed HSM  │
        └───────────────────┬──────────┘   └───────────┬──────────────────┘
                            │ audit + telemetry        │
                    Event Hubs ──▶ Log Analytics / ADLS
                    Azure Monitor, App Insights, Workbooks, alerts
```

Three request classes, and they are not the same problem:

| Class | Volume | Path | What must hold |
| --- | --- | --- | --- |
| Activation | 1.2/s | Front Door → issuer → SQL → HSM (or fleet key) | The key is a credential: rate-limit by IP and key, audit every refusal |
| Heartbeat | 463/s average | Front Door → issuer → cache/SQL → signing | A refusal drops a tier, so it must be right, not just fast |
| Revocation list | edge-cached | Front Door → blob/CDN | A signed, versioned document; stale is allowed to be *old*, never *wrong* |

## 4. Service mapping

| Concern | Azure option | Why / implementation note | Failure boundary |
| --- | --- | --- | --- |
| Global edge, TLS, abuse | **Azure Front Door Premium + WAF** | Anycast, TLS termination near the copy, health-based origin routing, per-key rate limiting, and a CDN for the signed revocation list | An edge policy or route error can block every region; keep versioned policy and a tested rollback |
| Edge caching | Front Door cache rule on `GET /v1/revocations` | The list changes rarely and is signed; the edge can serve it with `stale-while-revalidate` so a region outage does not stop revocation reads | The client must verify the signature and the version, never trust the edge |
| Stateless issuer | **Azure Container Apps** (or AKS) | Scale to zero is useless here, but scale by HTTP concurrency is not: min 3 replicas across zones, max 40, KEDA on concurrent requests; no sticky sessions | Cold start is a latency problem, not a correctness one; set a minimum replica count |
| API policy layer | **API Management — only for the admin plane** | Product/portal features, keys and quotas are useful for the *admin* API that issues and revokes. Putting APIM in front of the heartbeat path adds a hop and a per-request price at 463/s–67k/s for little gain | Keep the customer data plane (activate, heartbeat) off APIM unless a product requirement justifies it |
| Key store | **Azure SQL Database** Business Critical, zone-redundant, or **Cosmos DB** | 2 GB of key rows, point lookups by fingerprint: SQL with an in-memory working set is simple and cheap; Cosmos when multi-region writes are mandatory | A store outage means no *new* activation or renewal; existing leases and grace keep the product working |
| Hot key cache | **Azure Managed Redis** (or Azure Cache for Redis Premium) | 2 GB working set, 463 reads/s, and a revocation-version cache; safe because key rows only ever gain a `revoked` flag | A cache outage falls back to SQL; never let the cache decide a revocation alone |
| Signing | **Key Vault Managed HSM**, with per-region fleet keys | The HSM holds the root key and signs a per-region *fleet* certificate; the issuer signs leases in-process with the fleet key; the client pins the root and checks the chain | HSM unavailable: the fleet key keeps signing until its certificate expires; plan the overlap, do not plan the outage |
| Audit and receipts | **Event Hubs → Log Analytics / ADLS Gen2** | Every activation, refusal and revocation is an event, not a log line; analytics and evidence are off the request path | Consumer lag never back-pressures the issuer |
| Observability | **Azure Monitor, Application Insights, Workbooks** | Activation and heartbeat by outcome, tier distribution, lease age, clock-tamper signals, per-key refusal rate | Sampling and cardinality are the cost control; never sample a refusal reason token per key id |
| Identity | **Managed identity**, workload identity federation | No connection string, no key in an image, no secret in a pipeline | A failed identity is a deployment failure, not a runtime surprise |
| Network | VNet integration, **private endpoints**, NSGs, private DNS | SQL, Redis, HSM and Event Hubs have no public endpoint | Private DNS is release-critical; test it in the failover runbook |
| DDoS | **Azure DDoS Protection** on the edge VNet | A licence endpoint is a cheap denial-of-service target | Combine with per-key and per-IP limits; the edge absorbs the rest |
| Infrastructure | **Bicep** (or Terraform) + GitHub Actions with OIDC | Every resource, role assignment and policy in review | Manual changes are drift; detect and revert |

### 4.1 The components to pick, if you are choosing today

1. **Front Door Premium + WAF** for the global edge, TLS and per-key rate limiting.
2. **Container Apps** for the issuer, minimum 3 replicas across zones.
3. **Azure SQL Database** (Business Critical, zone-redundant) for the key store, with a read replica in the paired region; **Cosmos DB** instead if you need multi-region writes for revocation.
4. **Azure Managed Redis** for the key cache and the revocation version.
5. **Key Vault Managed HSM** for the root key, plus per-region fleet signing keys.
6. **Event Hubs → Log Analytics** for audit, **Application Insights** for traces, **Workbooks** for the dashboard.
7. **Bicep + OIDC** for deployment, **managed identities** for every hop.

Everything else in this document is detail on why, and what breaks at scale.

## 5. The decision that actually matters: how to sign at 463/s

Ed25519 signing is tens of microseconds, so 463 leases a second is a few percent of one core. An HSM call is a different thing: it is a network hop, a per-operation price and a throughput ceiling. There are three ways to arrange it.

| Option | How | When it wins | Cost / risk |
| --- | --- | --- | --- |
| Sign in the HSM per lease | Issuer calls Key Vault Managed HSM `sign` on every heartbeat | Up to a few hundred leases a second, and only one region | Every renewal is an HSM operation; a storm multiplies it; HSM becomes a shared dependency |
| Sign in-process with a fleet key | The HSM signs a per-region key pair once a day; the issuer signs leases locally with it | The design point and above | A leaked fleet key signs valid leases for its region until it expires; the blast radius is bounded by the certificate's short life |
| Sign with one long-lived key in memory | Unwrap one key into the process | Never in production | One leak is permanent; the client's pin cannot be rotated without a software update |

The middle option is the design here.

- The HSM holds the **root** key. The client pins the root public key at build time, so a compromised region cannot mint leases the client would accept.
- Each region's issuer holds a **fleet key** and a short-lived certificate from the root, refreshed ahead of expiry. The lease wire form gains a `kid` (which fleet key) and the certificate chain, or the client fetches the fleet certificate by `kid` from the CDN.
- Rotation is a rolling deploy, not a flag: publish the new certificate, wait longer than a lease, then retire the old one. The client keeps the old certificate valid for the leases it already holds, which is exactly the 24-hour lease plus 72-hour grace window.
- The demo's wire form has no `kid`, and its pinned key is one key. That is the one change this design requires in `LeaseCodec` and `LeaseVerifier`, and it is why the demo says "rotation needs a software update".

## 6. Critical flows on Azure

### 6.1 Activation

1. Front Door applies WAF rules and a per-IP and per-key rate limit, then routes to the nearest healthy region.
2. The issuer parses the key locally — a malformed key is a `400` and never reaches SQL.
3. The key's fingerprint is a point read: Redis first, then SQL. A missing row is `403 UNKNOWN_KEY`.
4. A revoked or expired row is `403 REVOKED` / `403 KEY_EXPIRED`, with the reason token the client needs.
5. The issuer signs the lease with the region's fleet key, including the sequence and the revocation version.
6. An activation event goes to Event Hubs *after* the answer is sent; analytics never delays a customer.
7. The client verifies the signature against the pinned root, checks the chain, and publishes the tier.

### 6.2 Heartbeat

1. Front Door, as above. The path is the same; the request body carries the fingerprint, never the key.
2. The issuer reads the key row, compares the client's sequence with its own, and signs a fresh window.
3. A revoked key answers `403 REVOKED`; the client drops to the revoked state at once.
4. An HSM or SQL failure answers `503` with `Retry-After`, which the client treats as unreachable and backs off — it does not drop the tier.
5. The client keeps its lease, then grace for reads, then the free version. Nothing else has to be available.

### 6.3 Revocation

1. An operator revokes a key through the admin API: APIM policy, a privileged identity, an approval, and an audit event.
2. The row's `revoked` flag is set, the revocation version is bumped, and the cache entries for that key are invalidated.
3. The signed revocation list is regenerated and published to Blob Storage behind Front Door's CDN with a short TTL.
4. Every online copy learns on its next heartbeat; every copy that is offline learns when it comes back — or not at all before its lease and grace end. That is the bound the product accepts, and it is why the lease is short.

### 6.4 Region loss

1. Front Door's health probe removes the region; the other region already answers heartbeats, so most copies never notice.
2. Revocations: the remaining region must not lose a revoke that was acknowledged. Write revokes to the primary with synchronous replication, or use Cosmos DB multi-region writes with conflict resolution on the flag (`revoked` is monotonic: it only ever becomes true).
3. If the store fails over with lag, the safe direction is "too generous for a few seconds": a copy can hold a tier it should not have for one heartbeat. That is the trade-off the design already accepts, and it is bounded by the lease.
4. New activations answer `503` until the store is writable again. Existing copies keep working.

## 7. Capacity and SKU sizing

These are planning figures to validate by load test, not guarantees.

| Component | Planning figure | Derivation | Notes |
| --- | --- | --- | --- |
| Issuer replicas | 3 min, 6–8 at peak, max 40 | 300–500 rps per 1 vCPU replica at ~2 ms CPU per heartbeat; 463/s → 2; 2,000/s → 6 | Minimum 3 for zone spread; scale on concurrent requests, not CPU alone |
| Storm handling | Cap at ~5,000/s at the edge | 67k/s unthrottled; per-key and per-IP limits plus `Retry-After` spread the rest | Without the cap, the replica count is a function of a client bug |
| SQL | Business Critical 4–8 vCores, zone-redundant, 2 GB working set | 463 point reads/s on the heartbeat path; a write happens only when a key is revoked | Read replica in the paired region; point lookups only, no scans on the request path |
| Cosmos DB (alternative) | Autoscale 4,000 RU/s | A 1 KB point read is ~1 RU; 463 reads/s plus writes | Partition by fingerprint; a hot key is a hot partition, so cache it |
| Redis | 2 GB working set, zone-redundant | 10M rows × 200 bytes, plus the revocation version | Cache aside; a miss falls back to SQL; TTL shorter than the lease |
| HSM operations | 1 per region per day | Two fleet keys a day, not 463 leases a second | This is the design decision of §5 |
| Front Door | 67k/s peak absorbed | A storm the issuer never sees | Cache hit ratio on the revocation list above 99% |
| Event Hubs | 1.2 events/s average, 2,000/s peak | One event per activation, refusal, revocation and sampled heartbeat | Separate the evidence stream from the request path |
| Log ingestion | Sampled traces, full refusal counters | Cardinality, not volume, is the cost | Never per-key tags on a high-cardinality metric |

Zone redundancy is the default for SQL, Redis and Container Apps. A zone loss costs a failover of seconds to a minute, and a heartbeat retry; it must not cost a tier.

## 8. Failure mode analysis

| Failure mode | Likely signal | Safe action | Recovery proof |
| --- | --- | --- | --- |
| Issuer pod crash | 502 at the edge, replicas drop | Container Apps restarts it; the client backs off | Heartbeats resume within one backoff interval |
| Zone loss | One zone's replicas and DB replica unavailable | Front Door routes to the healthy zones; SQL fails over | A synthetic activation and heartbeat from each zone |
| Region loss | Health probe fails, latency rises | Front Door shifts origins; the other region already signs | Heartbeats succeed in the remaining region; revocation list still served |
| SQL unavailable | `503`, activation and renewal failures | Return `503` with `Retry-After`; the client keeps lease and grace | Same key yields the same tier, no duplicate activation |
| HSM unavailable | Fleet certificate refresh fails | Keep signing with the current fleet key until its overlap ends | A refreshed certificate is accepted by a client with the old pin |
| Redis unavailable | Cache misses, SQL load rises | Fall back to SQL; raise the pool if needed | p99 returns to target with the cache warm |
| Edge policy error | Sudden 401/403/429 across keys | Roll the Front Door policy back; keep auth requirements | A known key activates; an unknown one is refused |
| Retry storm | Requests per second above 5k, p99 rising | Per-key rate limits, `Retry-After`, backoff at the client | Request rate decays to the planning peak with no lost renewals |
| Signing key compromise | An unexpected fleet certificate, a spike in unknown keys | Revoke the fleet certificate, rotate, publish the new list; copies that are offline need the update | A client with the pinned root rejects the old certificate |
| Revocation lost on failover | The revoked key activates again | Fail closed: re-apply the revoke, treat the flag as monotonic | The revoked key is refused in both regions |
| Clock skew on a client | Gate refusals with a clock reason | Refuse the tier locally; support fixes the clock | Re-activation succeeds once the clock is right |
| Bad key batch | A spike of `UNKNOWN_KEY` or `REVOKED` | Revoke the batch; publish the reason; support scripted | Refusal rate returns to baseline |

## 9. Regional recovery and runbooks

RTO/RPO below are objectives to validate, not Azure guarantees.

| Runbook | First actions | Target | Data considerations |
| --- | --- | --- | --- |
| RB-01 Issuer hot path degraded | Check Front Door origin health, replica count, SQL latency, Redis hit ratio | 10 min | No tier change; copies keep leases |
| RB-02 SQL failover | Confirm the replica promotion, keep the issuer read-only or `503` during the switch | 15 min | Sequences must stay monotonic; revoke flags are monotonic |
| RB-03 HSM or signing failure | Keep the fleet key, extend the overlap, investigate the HSM | Before certificate expiry | No new pin until clients can update |
| RB-04 Revocation storm | Throttle the admin API, publish the list in batches, verify the version | 20 min | Never drop a revoke; the flag only goes one way |
| RB-05 Region evacuation | Freeze the old region's writes, shift the edge, confirm the store, publish the revocation list | RTO 30 min, RPO near zero for revokes | Reconcile acknowledged revokes before declaring recovery |
| RB-06 Retry storm | Tighten per-key limits, confirm `Retry-After`, watch backoff | 15 min | Renewals spread; no mass downgrade |
| RB-07 Signing key compromised | Revoke the fleet certificate, issue a new one, publish the new chain | Before the old certificate expires | Offline copies keep the tier until lease and grace end |

Region failover checklist:

1. Confirm scope with external synthetic activation and heartbeat, not only the control plane.
2. Fence the old region's writes so a revocation cannot be lost to split-brain.
3. Shift Front Door origins and confirm TLS, WAF and rate-limit policy travel with it.
4. Verify SQL/Redis/HSM/Event Hubs/private DNS in the new region.
5. Reconcile acknowledged revocations and the published list version.
6. Watch activation and heartbeat outcomes by reason token for a full backoff window.
7. Do not fail back until the original region is synchronized and fenced into a controlled plan.

## 10. Data boundaries and security

- **Public edge:** TLS 1.3, WAF, per-key and per-IP rate limits. No direct database, cache or HSM access.
- **Issuer zone:** managed identity, a private endpoint to SQL, Redis, Event Hubs and the HSM. The only secret it holds is the fleet key, in memory, with a short life.
- **Data zone:** private endpoints, private DNS, encryption at rest, audited administrative access. The key table holds fingerprints, never keys.
- **Admin zone:** a separate identity, just-in-time access, approval for a revoke, an audit event per action.
- **Operations zone:** read-only dashboards by default; write access is elevated and recorded.

Key handling on Azure:

- The raw key is never stored, logged or traced: only the SHA-256 fingerprint, and a mask in the UI.
- The signing root lives in Key Vault Managed HSM; the fleet key is issued by it and certified by the root.
- Every service authenticates with a managed identity; there is no connection string in an image or a pipeline.
- The revocation list is signed and versioned; a cache may serve it stale but may not alter it.
- Activation is unauthenticated by design — the key is the credential — so rate limiting, a WAF and an audit trail are the compensating controls.

## 11. Well-Architected review

**Reliability.** Two regions sign, zone-redundant SQL and Redis, a client that tolerates 96 hours of server failure before losing anything but the free version, and a revocation flag that only moves one way. Remaining risk: the fleet certificate rotation window, and a store failover that lags a revoke.

**Security.** A pinned root, short-lived fleet keys, private endpoints, managed identities, no raw keys at rest, a signed revocation list, and an audited admin plane. Remaining risk: a leaked fleet key within its certificate window; keep the window short and the revocation path rehearsed.

**Cost optimization.** The endpoint is small: a few issuer replicas, one small database and cache, a CDN for a list, and a handful of HSM operations a day. The cost risks are per-request APIM pricing on the hot path, HSM signing per heartbeat, per-key log cardinality and a retry storm that scales the fleet. Each is a design choice above, not an accident.

**Operational excellence.** Bicep and OIDC, versioned policies, canary revisions, burn-rate alerts, per-reason dashboards, and runbooks rehearsed in the paired region. Every service has an owner, an SLO, a runbook, a restore test and a quota watch.

**Performance efficiency.** A point read, a signature and a cache hit; no scan, no fan-out and no synchronous analytics. Cache the immutable parts (the revocation list, a key row) and keep the request envelope small. Load-test at 4× the planning peak, then at the capped storm, and measure the client's backoff response, not only the server's latency.

## 12. Indicative cost model

No dollar figure is asserted without region, SKU, reservations and current price sheets. Build the estimate as:

```text
monthly = Front Door (requests + data + WAF policy)
        + Container Apps (vCPU-s + requests, minimum replicas included)
        + SQL (vCores + storage + zone redundancy + replica + backup)
        + Redis (capacity + zone redundancy, if used)
        + Key Vault Managed HSM (instance + operations)
        + Event Hubs (throughput units or processing units + retention)
        + Log Analytics / App Insights (ingestion + retention)
        + egress (cross-region and CDN)
```

Measure these separately: heartbeat requests per second, activation requests per second, revocation list bytes and edge cache hit ratio, HSM operations per day, sampled trace volume, per-key log cardinality, and the reserved capacity of the *idle* minimum replicas. The last one is the trap: a 3-replica minimum in two regions is a fixed cost all month, and it is the right cost to pay for a licence service.

## 13. Delivery plan

1. Provision network, identities, Key Vault, telemetry and policy first, through reviewed Bicep.
2. Deploy SQL and Redis with private endpoints; verify backup, restore, zone failover and the point-read latency.
3. Deploy the issuer with the HSM root and one fleet key; test activation, heartbeat, refusal and the client's grace path.
4. Add the revocation list behind Front Door's CDN; verify signature, version and stale-while-revalidate.
5. Canary one region with 1% of copies; compare activation and heartbeat outcomes with the control group.
6. Add the second region; rehearse a zone loss and then a region loss.
7. Publish the per-reason dashboard and the runbooks; rehearse the retry storm at the capped rate.
8. Raise traffic in measured cohorts; keep the edge cap and the minimum replica count under review.

Each release has a backward-compatible lease schema, a certificate overlap window, a revision rollback target and a tested client pin. Never rotate the root, the fleet certificate or the lease format without an overlap longer than a lease plus grace.

## 14. Quota and design validation checklist

Before production, verify in the target subscription and region: Front Door request/rate-limit and WAF rules; Container Apps replica and ingress limits; SQL vCore, connection, IO and geo-replica limits; Redis capacity, connection and throughput limits; Managed HSM operation rate and key limits; Event Hubs throughput and retention; Log Analytics ingestion and daily cap; private endpoint and private DNS limits; DDoS Protection plan coverage; and the subscription-level quotas for each region.

Load-test with the intended lease size, TLS handshake, certificate chain, cache hit ratio, autoscale delay and a realistic key skew. Recompute the design whenever the install base, the heartbeat interval, the lease length or the signing arrangement changes: those four numbers are the design.
