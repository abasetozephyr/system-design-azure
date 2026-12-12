# Runtime licence switching: free, read and full tiers

A software product that ships one binary. It starts in the free version. A key is entered and the running process gains features; the key is removed, expires or is revoked, and the process loses them again. No restart, no second download, no build variant.

This document is the design. [`internals.md`](internals.md) is the Java: the data structures, the costs and the patterns. [`README.md`](README.md) says how to run it.

---

## 1. The problem

A licence check that runs at startup is easy and wrong. The value the user paid for arrives with a restart, so a key entered after the application is open does nothing until it is closed, and a key that is revoked keeps working for as long as the process lives — days, on a desktop. A licence check on every operation is correct and expensive: it puts a network round trip, or a database read, or a signature verification on the hot path of every button.

The design here separates the two:

- **Authority** moves slowly, on a lease: once at activation and then once per heartbeat, measured in hours.
- **Decisions** happen on every call, locally, in tens of nanoseconds, against a value that is already in memory.

Nothing is restarted because the tier is not a startup argument and not a compiled branch: it is a value in an atomic reference that every gate reads at the moment of the decision.

### What the obvious designs get wrong

| Design | Why it fails |
| --- | --- |
| A flag in a settings file, re-read at startup | Nothing changes while the software runs, and the flag is editable by hand. |
| A `boolean fullVersion` field set at construct time | The same as above, plus every feature has to be re-wired to a restart. |
| Two builds, free and full | Two artifacts to sign, ship, patch and support; an upgrade is a reinstall. |
| A compile-time flag | The customer cannot change it at all. |
| A licence check on every feature call | A network round trip per call; the product stops working when the licence server is slow. |
| A signed licence file checked at startup | Good authenticity, no revocation: a refunded key works until the file is deleted. |
| A signed licence file checked on every call | Correct but wasteful; verification belongs once per adoption, not once per button. |
| A push-only revocation channel | A copy that is offline never receives it, so it must expire on its own anyway. |
| Deleting the user's data on downgrade | Destroys trust and is never acceptable. Data belongs to the user; only capabilities are licensed. |

The design below is a signed, time-bounded lease that the client verifies, plus a per-call gate over an immutable snapshot, plus a heartbeat that renews, revokes and eventually expires.

---

## 2. Requirements

### Functional

1. The software starts in `FREE` with no key and no network.
2. A key entered while the software runs activates a higher tier immediately: the next gated call uses it.
3. Three kinds of key: no key (`FREE`), a read key (`READ`), a write key (`FULL`).
4. Removing the key drops the software to `FREE` immediately, and the next gated call refuses.
5. A key that expires, or that is revoked by the server, drops the software to `FREE` without a restart.
6. Adding a different key replaces the previous one, at runtime.
7. Data the user created is never deleted by a downgrade: only capabilities are blocked.
8. A refusal is a typed, catchable failure that says what was needed and what was in force.

### Non-functional

- **A gate costs tens of nanoseconds.** One atomic read and a few comparisons, with no lock on the read path.
- **A switch is atomic for readers.** A reader sees one whole snapshot, never a tier from one key with the identity of another.
- **The licence server is not on the hot path.** It is called at activation and on a heartbeat, never per operation.
- **An offline copy keeps working, then degrades in steps.** Lease, then grace with reads, then free.
- **The stored lease is not authority.** It is verified on every read, so editing it buys nothing.
- **The server is stateless.** Any instance can answer any heartbeat; state lives in the key store.

### Out of scope

Per-seat floating licences, per-feature atomic counters, trial keys with usage metering, invoicing, and the storefront that sells the key. §13 says where each would go.

---

## 3. The tier model

A capability is one gated operation, and it carries the tier it needs. There are three tiers and one ordered table, and that table is the entire privilege model.

| Capability | Minimum tier | What it gates | Free | Read | Full |
| --- | --- | --- | --- | --- | --- |
| `READ_BASIC` | `FREE` | The features the free version has | ✅ | ✅ | ✅ |
| `READ_EXTENDED` | `READ` | History, export, cross-document search | ❌ | ✅ | ✅ |
| `WRITE` | `FULL` | Save, delete, rename, bulk import | ❌ | ❌ | ✅ |

`Tier.satisfies(capability)` is one ordinal comparison against `capability.minimumTier()`. Adding a feature is one constant in one enum; no call site enumerates the tiers, so no two rules can drift apart.

### Why the key's prefix is only a hint

A key like `WR-7H2D-5NQP-8Z3F` starts with `WR-` and a read key starts with `RD-`. That prefix is a hint for the UI: it can fail fast on an obviously wrong paste and it can word the error correctly. It is **not** the tier. The tier comes from the licence server in a signed lease, because a string the user can edit must never decide a privilege. A `WR-` key whose record on the server says `READ` grants `READ`; that is what makes a downgrade in the field possible without reissuing the key.

The two kinds of key are therefore one mechanism with different rows in the table, not two code paths. That matters: a second code path would need its own tests, its own bugs and its own idea of what "read-only" means.

---

## 4. The runtime model

```
         activation / heartbeat (rare, network)          every gated call (millions, local)
                    │                                              │
   ┌────────────────▼────────────────┐              ┌──────────────▼───────────────┐
   │ LicenseEngine                   │              │ LicenseGate                  │
   │ · single writer lock            │   publish    │ · reads the snapshot         │
   │ · verifies every lease          │─────────────▶│ · asks the clock             │
   │ · replaces one AtomicReference  │              │ · compares against the table  │
   │ · schedules the next check      │              └──────────────┬───────────────┘
   └────────────────┬────────────────┘                             │
                    │                                              │
   ┌────────────────▼────────────────┐              ┌──────────────▼───────────────┐
   │ LeaseStore (disk, verified)      │              │ Product features             │
   │ Scheduler (one thread)           │              │ gated decorator around them  │
   └─────────────────────────────────┘              └──────────────────────────────┘
```

Four decisions carry the design.

**One immutable snapshot.** `LicenseSnapshot` holds the granted tier, the lease, when it was published and why. The engine replaces the reference; readers take one reference. There is no field that is updated in place, so there is no window in which a reader sees half a change.

**The state is derived, not stored.** A lease does not "become" grace in a database row; it becomes grace when the clock passes `leaseUntil`. `stateAt(now)` computes it on every read, so a late or missing timer cannot leave the software in a state it no longer deserves. The scheduler only exists to *notify* the UI; correctness never depends on it.

**One writer, many readers.** Activations, removals and heartbeats take a single lock, so two of them cannot interleave and the last applied change wins by sequence. Gates take no lock.

**Trust comes from a signature, not from the file or the transport.** The client pins the server's public key. Every lease is verified against it before it is adopted, so a modified file, a proxy that rewrites the answer, or a second licence server that swaps its own keys buys nothing.

---

## 5. The state machine

| State | Meaning | Effective tier | Can a gate pass |
| --- | --- | --- | --- |
| `UNLICENSED` | No key, or none ever accepted | `FREE` | `READ_BASIC` only |
| `ACTIVE` | A verified lease inside its window | The leased tier | Up to the leased tier |
| `GRACE` | Window passed, grace not | `READ` if the tier was `FULL`, else the leased tier | Reads only |
| `EXPIRED` | Grace passed | `FREE` | `READ_BASIC` only |
| `REVOKED` | The server says the key is revoked | `FREE` | `READ_BASIC` only |

Transitions, and what causes each one:

| From | To | Cause | Effect |
| --- | --- | --- | --- |
| any | `UNLICENSED` | The server refuses a key (`UNKNOWN_KEY`, `KEY_EXPIRED`) | Free, lease dropped, store cleared |
| any | `ACTIVE` | A verified lease is adopted | The leased tier, `READ`/`FULL` |
| any | `REVOKED` | The server refuses with `REVOKED`, or the lease's revocation set names this key | Free, lease dropped, store cleared |
| `ACTIVE` | `ACTIVE` | A heartbeat renews, or another key is activated | New sequence, possibly a new tier |
| `ACTIVE` | `GRACE` | The clock passes `leaseUntil` | Reads only |
| `ACTIVE` | `UNLICENSED` | The key is removed locally | Free at once; the server is told in the background |
| `ACTIVE` | `UNLICENSED` | The clock is behind by more than the tolerance | Free; a key must be entered again |
| `GRACE` | `EXPIRED` | The clock passes `graceUntil` | Free; the store is cleared, the lease is kept for display |
| `GRACE` | `ACTIVE` | A heartbeat answers while the copy is still inside grace | The leased tier is restored |
| `EXPIRED` | `ACTIVE` | A heartbeat answers later | The leased tier is restored |
| `REVOKED` | `ACTIVE` | A heartbeat answers with a new, valid lease (a reissued key) | A new key, a new identity |

Two properties are worth naming.

- **Nothing goes up without a signed lease.** `adopt` is the only place a tier can rise, and it verifies first.
- **Everything can go down without the server.** Removal, expiry, grace and a clock rollback are decided locally, because a copy that cannot reach the server must still obey a window it can compute itself.

---

## 6. A key is added, with no restart

```
User            Engine                 Server                 Store        Scheduler
 │  add WR-…      │                       │                      │             │
 ├───────────────▶│                       │                      │             │
 │                │ parse: fingerprint,   │                      │             │
 │                │ hint only             │                      │             │
 │                │ lock the transition   │                      │             │
 │                ├───── POST /activate ──▶│                      │             │
 │                │                       │ look up the hash     │             │
 │                │                       │ check revoked/expiry │             │
 │                │                       │ sign(tier, window,   │             │
 │                │                       │      sequence, set)  │             │
 │                │◀──── signed lease ────┤                      │             │
 │                │ verify the signature  │                      │             │
 │                │ reject a replay by    │                      │             │
 │                │   the per-key sequence│                      │             │
 │                │ publish(ACTIVE, tier) │                      │             │
 │                │─────────────────────────────────────────────▶│ save (fsync)│
 │                │                       │                      │             │
 │                │ schedule heartbeat ─────────────────────────────────────────▶│
 │                │ unlock                │                      │             │
 │  history()     │                       │                      │             │
 ├───────────────▶│ read the snapshot, ask the clock, compare ─────┐             │
 │◀── allowed ────┤                       │                      │             │
```

The sequence matters:

1. **The key is parsed locally.** A malformed key never reaches the network, so a typo costs no round trip and no rate-limit budget.
2. **The transition lock is taken.** Two activations cannot interleave; an activation racing a heartbeat is serialized.
3. **The server decides.** The client sends the key and nothing else. It cannot ask for a tier, and it would not be believed if it did.
4. **The lease is verified** against the pinned public key, and the lease's `keyId` must equal the key that was sent — a compromised or confused server cannot hand over a lease for another key.
5. **A per-key sequence guard rejects replays.** A recorded answer is a real, signed lease, so only freshness separates it from a live one.
6. **The snapshot is published** with one `AtomicReference.set`. That single write is the switch. Every gate that runs after it sees the new tier.
7. **The lease is persisted** with write-to-temp, `force(true)` and an atomic rename, so a crash leaves the old lease or the new one.
8. **The timers are re-armed**: the next heartbeat with jitter, and a check exactly at `leaseUntil` and at `graceUntil`.
9. **The lock is released and listeners are notified** with the whole snapshot, so the UI updates without polling.

Nothing in that list restarts, reloads a module, swaps a class loader or re-creates a service. The gate already reads the same reference it always read.

---

## 7. Heartbeat, lease and the numbers

| Input | Value | Why |
| --- | --- | --- |
| Lease length | 24 hours | The longest a revocation can be ignored by a copy that is offline. |
| Heartbeat | 6 hours, plus up to 10% jitter | Four renewal chances inside a lease, so one lost beat is not a problem. |
| Grace | 72 hours after the lease | A weekend, three time zones and a flight with no network. |
| Clock tolerance | 5 minutes | Absorbs NTP corrections; a larger rollback is treated as tampering. |
| Backoff after a failure | 30 s doubling to the heartbeat interval | The server is not hammered while it is down, and a recovery is noticed within a minute. |

A heartbeat is a *renewal*, not a re-activation: the client sends its key fingerprint (never the key), and the server answers with a fresh window, the current revocation set and a new sequence. Because the lease window restarts from the server's clock, the client cannot extend its own lease by editing a file: the signature covers `leaseUntil`.

Jitter is not cosmetic. Ten million copies with a six-hour interval produce `10,000,000 / 21,600 ≈ 463` heartbeats a second on average; without jitter, a fleet that was activated in one marketing wave would renew in one wave too.

---

## 8. Key removed, revoked, expired

### Removed by the user

```
removeKey()
  ├─ lock
  ├─ publish(FREE, UNLICENSED)          ← the switch, immediate and local
  ├─ store.clear()
  ├─ cancel the timers
  └─ unlock, then release the seat in the background
```

The local tier changes first because a user who clicks "remove licence" should not watch a spinner. If the network is down, the seat is released later by the server's own expiry; the copy is already free.

### Revoked by the server

A heartbeat answers `403 REVOKED`, or a fresh lease arrives whose revocation set names this key. Either way the engine publishes `REVOKED`, clears the store and cancels the timers. The bound on this is the heartbeat interval: a copy that is online loses the tier within six hours, and a copy that is offline keeps it until its lease and grace run out.

"Immediate revocation" is a promise about the next server contact, not about the next nanosecond. A push channel can shorten the online case; nothing can shorten the offline one, and the lease length is what bounds it.

### Expired

Two expiries exist and they are different.

- **The key expires** (`StoredKey.expiresAt`): the server refuses it, and the copy goes free at the next activation or heartbeat.
- **The lease expires**: the copy goes to grace by itself, because the clock is enough to know. This is what protects the customer during a server outage.

### Why grace is read-only

Grace exists for a network outage, and a network outage is not proof that the customer stopped paying. Blocking writes is the conservative compromise:

- A read still works, so a document, a project or a report is never locked away from its owner by a bad hotel Wi-Fi.
- A write stops, because a write is the operation that changes state the vendor is responsible for, and it is the operation a refunded or revoked licence most needs to stop.
- The downgrade spoils nothing: the user's data stays, and the next heartbeat restores the tier without a restart.

---

## 9. The failure model

| Failure | What the client sees | What it does | What the user sees |
| --- | --- | --- | --- |
| Server unreachable | `LicenseUnreachableException` during activation | Keeps the current state; during a heartbeat it backs off | "Could not reach the licence server; try again" |
| Server 5xx | `LicenseUnreachableException` | The same as unreachable | The same |
| Unknown key | `403 UNKNOWN_KEY` | Publishes `FREE`, throws to the caller | "That key was not recognised" |
| Revoked key | `403 REVOKED` | Publishes `REVOKED`, clears the store | "This key has been revoked" |
| Key past its own expiry | `403 KEY_EXPIRED` | Publishes `FREE` | "This key has expired" |
| Malformed key | `KeyFormatException` locally | Nothing else | "That does not look like a key" |
| A replayed answer | A signed lease with an older sequence | Ignores it, keeps the newer state | Nothing |
| A lease that does not verify | A signature mismatch | Publishes `FREE`, never adopts it | "The licence could not be verified" |
| A tampered lease file | A signature mismatch at startup | Discards it, starts `FREE` | "Your licence needs to be activated again" |
| A rolled-back clock | `Clock.tampered()` | Publishes `FREE`; the gate refuses | "The system clock is wrong" |
| A listener that throws | An exception inside the observer | Logs it, notifies the next one, keeps the switch | Nothing |
| Two activations racing | Two transitions | Serialized by the lock; the last applied wins | One of the two keys, whole |
| A key removed mid-write | The ticket's re-check fails | Refuses the commit, keeps the draft | "The licence changed; your draft is safe" |
| An expired lease at startup | A lease outside its window | Publishes `EXPIRED`/`FREE`, keeps the tile for display | "Your licence expired on …" |

The last two rows are the ones a naive design misses. A write is not a point in time: it reads, prepares, and then commits. Between the two, the user can remove a key, a heartbeat can revoke it, or another key can replace it. The **write ticket** is the answer: the entry check binds the write to a key, and the commit re-checks that the same key is still in force and still allows a write.

---

## 10. Data structures and algorithms

The full discussion is in [`internals.md`](internals.md); this is the shape.

| Structure | Type | Why | Cost |
| --- | --- | --- | --- |
| Current licence | `AtomicReference<LicenseSnapshot>` | One reference swap is the switch; readers take no lock | `get` ≈ 1 ns |
| Privilege table | `EnumMap`-like switch on the enum | One comparison per capability; no map lookup on the hot path | ≈ 1 ns |
| Sequence guard | `ConcurrentHashMap<String, Long>` | Per-key freshness, so a replay cannot rewind a key | `get`/`merge` on adoption only |
| Transition lock | `ReentrantLock` | One writer: activations, removals and heartbeats cannot interleave | Activation only |
| Listeners | `CopyOnWriteArrayList` | Notified after the switch, never on the hot path | Copy on add/remove only |
| Lease store | A file and an atomic rename | Survives a crash entirely or not at all | Once per adoption |
| Scheduler | One `ScheduledExecutorService` | Every timer on one thread; no second writer | Two or three tasks |
| Revocation set | `TreeSet` in the demo lease | Sorted, so the canonical bytes are identical on both sides | `O(k log k)` on adoption |

The gate's cost is the point of the design: an atomic read, one `Instant` comparison per boundary, one ordinal comparison. It is tens of nanoseconds, and it is the same whether the copy is free or full.

---

## 11. Security

| Risk | Control |
| --- | --- |
| The user edits the licence file | The signature is over the canonical bytes; an edited field fails verification. |
| A proxy rewrites the answer | The lease is signed; the client verifies against its pinned key. |
| The licence server is compromised | A copy only trusts its *pinned* key, so a new signing key does not reach existing copies. Rotating the pin needs a software update. |
| A leaked key | Revocation on the next heartbeat; the key is stored as a hash, so a leaked database does not yield keys. |
| A copied key used on many machines | A seat counter on activation, released on removal and expired by the server; the heartbeat enforces the cap. Production item. |
| The key appears in a log or a crash dump | Only the fingerprint and a mask (`WR-****-8Z3F`) are ever formatted. |
| A rolled-back clock extends a lease | The guarded clock's floor, and the checkout is refused while it is behind. |
| An activation endpoint is used as an oracle | Rate limits per IP and per key, response shaping, and no difference between "unknown" and "revoked" beyond the reason token the client needs. |

The signing key is the crown jewel: in production it lives in Azure Key Vault or a managed HSM, the service authenticates with a managed identity, and the private key never enters a container image.

---

## 12. Scaling to millions of copies

Ten million installed copies, half of them online on a working day. The server is stateless; every number below is about the *rate*, not about sticky sessions.

### Heartbeat load

- 10M copies, one heartbeat every 6 hours: `10,000,000 / 21,600 s ≈ 463/s` on average.
- A 10% jitter window keeps a Monday-morning wave from becoming a spike; with jitter the peak stays within roughly twice the average.
- A retry storm after an outage is bounded by the client's backoff (30 s doubling to 6 h) and by a per-key rate limit at the edge. A worst case of every copy retrying twice in five minutes is `10M × 2 / 300 ≈ 67k/s`; that is why the backoff is jittered and why the edge enforces a per-key budget.
- At 2 ms of server CPU per heartbeat, 463/s needs about one core; 67k/s needs about 134 cores, which is four to eight pods at peak, autoscaled.

### The write path

- Activations are rare: a key is entered once per install plus a few reinstalls. A 1% daily re-activation rate is `100,000 / 86,400 ≈ 1.2/s`.
- The signature is the expensive part: Ed25519 signing is tens of microseconds, so 463 leases a second is a few percent of one core — but an HSM call is not. Two ways to keep it: ask the HSM once per heartbeat (thousands of operations a second, fine at 463/s, tight at a storm) or sign on the fleet with short-lived signing keys issued by the HSM, and keep the *verification* pins in the client. The second is the usual answer at this size, and it is a trade-off between HSM load and the blast radius of a leaked fleet key.

### The key store

- 10M key rows at roughly 200 bytes is 2 GB, which is one small relational database, not a big one.
- The lookup is by primary key on the fingerprint, so it is a point read: Azure SQL with a read replica, or Cosmos DB partitioned by fingerprint, with a read-through cache for the hot set.
- The cache is safe because a key row changes in one direction: revocation only adds. A cached row that is a few seconds stale can only be too generous for a few seconds, and the heartbeat's own revocation set is signed and versioned.

### What is deliberately not on the wire at scale

The demo lease carries the whole revocation set, which is fine for six demo keys and impossible for a million. At scale the lease carries `revocationVersion` and a digest, and the client fetches the signed delta list from a CDN when the version moves — or, more simply, it does not need the set at all: a client only needs to know about *its own* key, which the heartbeat already decides with `403 REVOKED`. The demo keeps the set so the corner case is visible and testable; the scale answer is to drop it.

### Geography and availability

- **Any region answers any heartbeat.** The lease is signed by a key the client already pins, so a copy can renew in the nearest region and keep working everywhere. The key store is the replicated authority; the signing keys are the same or are cross-signed.
- **The edge** (Front Door or Cloudflare) terminates TLS, absorbs abuse, and rate-limits per key, so a broken client cannot take the issuer down.
- **The service** is a stateless container behind a load balancer, with a read replica of the key store and a circuit breaker on the database. Losing a region costs renewals for a while, never features: every copy keeps its lease, then its grace, then falls back to free.
- **The failure budget** follows from the windows: a renewal can fail for 24 hours and still leave reads, and for 96 hours and still leave the free version. That is a very generous budget compared with the five-nines target (26 seconds of unavailability a month), and it is the reason the design tolerates a licence server outage.

### Cost shape

The licence service is a rounding error next to the product it licenses: a few pods, one small database and a CDN for the revocation list. The expensive line is the HSM's operations per second if every heartbeat signs inside it, which is exactly why the fleet-signing option exists.

The Azure component mapping, the sizing, the failure modes, the runbooks and the cost model are in [`azure-deployment-design.md`](azure-deployment-design.md).

---

## 13. Operations

| Signal | Why it matters |
| --- | --- |
| `licence_activation_total{outcome}` | Activation success and every refusal reason, so a bad batch of keys is visible in minutes. |
| `licence_heartbeat_total{outcome}` | Renewals, refusals and unreachable attempts. |
| `licence_tier{state}` per copy, sampled | How many copies are free, active, in grace and revoked. |
| `licence_lease_age_seconds` | A copy that has not renewed in more than a lease should be rare. |
| `licence_clock_jumps_total` | Tamper signals; a spike is a bad release or a bad time source, not fraud. |
| `licence_gate_refusals_total{capability}` | Which features people ask for and are refused — the best input for pricing and packaging. |

Runbooks:

- **A bad batch of keys.** Revoke the batch; every online copy loses the tier at its next heartbeat, and the store's reason token tells support what happened.
- **The issuer is down.** Nothing to do: copies renew later, grace covers reads, and the free version always works. Watch the heartbeat backlog, not the error rate.
- **A signing key is leaked.** Revoke the key store's trust by shipping a new pin; a firmware-style update is the only way to reach copies that are offline. This is why the pin is a long-lived decision.
- **Too many copies in grace.** Usually a client bug or a broken proxy; the heartbeat's outcome labels separate the two.
- **Clock tampering.** Treat it as a support case, not as fraud: a dead CMOS battery looks exactly like a rollback.

---

## 14. Trade-offs

| Decision | Gain | Cost |
| --- | --- | --- |
| A 24-hour lease | Revocation within a day; four renewal chances | A refunded key works for up to a day offline |
| 72-hour grace, read-only | A customer is never locked out of their own data | A refunded key can still read for four days |
| A signed lease instead of a licence file | Revocation, seat limits, a single binary | A network call at activation; a pinned key to rotate |
| An atomic snapshot instead of a lock per call | Nanoseconds per gate, no contention | Every publication allocates a small object |
| A derived state instead of a stored one | No timer can leave the copy in the wrong state | Every decision reads the clock |
| A per-key sequence guard | Replays are cheap to reject | The server must keep its sequence monotonic |
| Read-only in grace | A safe default during an outage | A user with a legitimate write is blocked until the next beat |

The two that will be argued about are the lease length and the grace policy. Both are product decisions with a number attached, and both are one constant in the code: `DemoKeys.leaseDuration()`, `DemoKeys.graceDuration()` and `LicenseSnapshot.effectiveTier`.

---

## 15. What is not here

The Java in this folder is complete and runs, but it is a reference implementation, not a shipped binary.

- The key repository is a `ConcurrentHashMap`, not Azure SQL or Cosmos DB.
- The signing key is generated at startup and the public key is written to a file, not held in Key Vault or an HSM.
- Activation is unauthenticated beyond the key itself: no account, no device binding, no seat counter.
- The transport is plain HTTP on loopback: no TLS, no pinning, no certificate rotation.
- There is no admin tool for issuing, revoking or expiring keys; the demo keys are seeded in code.
- There is no push channel for revocation, so "immediate" means the next heartbeat.
- The explainer page is an explanation and a simulation; it does not talk to the Java service.
