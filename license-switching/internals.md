# Internals: the Java that switches the tier without a restart

This is the code walkthrough: the data structures, their costs, the object-oriented principles and the design patterns, class by class. The design itself is in [`system-design.md`](system-design.md); the commands are in [`README.md`](README.md).

```bash
cd license-switching
javac --release 17 -d out $(find src -name '*.java')
java -cp out licensing.demo.RuntimeSwitchDemo     # the whole life cycle
java -cp out licensing.test.LicenseTestMain       # the checks
```

Everything is plain Java 17 with no dependency: no Spring, no Jackson, no JUnit, no build tool. What is left is the mechanism, which is what this folder is about.

---

## 1. The package map

| Package | Files | Role |
| --- | --- | --- |
| `licensing` | `Tier`, `Capability`, `LicenseState` | The privilege model and the life-cycle states. |
| | `Lease`, `LeaseCodec`, `LeaseVerifier`, `SigningKeys` | The signed grant and everything needed to trust it. |
| | `LicenseSnapshot` | The immutable value every reader sees. |
| | `LicenseEngine`, `LicenseGate`, `WriteTicket` | The state machine and the two gates. |
| | `Clock`, `SystemClock`, `ManualClock`, `GuardedClock` | Time, made injectable and made monotonic. |
| | `LeaseStore`, `LicenseScheduler` | Durability and the timers. |
| | `LicenseClient`, `HttpLicenseClient` | The server as the client sees it, and the real transport. |
| | `KeyParser`, the exceptions | Input hygiene and typed failures. |
| `licensing.server` | `StoredKey`, `LicenseRepository`, `InMemoryLicenseRepository` | The trusted key store. |
| | `LicenseIssuer` | The only code that decides a tier and signs it. |
| | `LicenseServer`, `DemoKeys`, `LocalLicenseClient` | The HTTP service, the demo keys and the in-process server. |
| `licensing.demo` | `Documents`, `InMemoryDocuments`, `LicensedDocuments` | The product and its licensed decorator. |
| | `RuntimeSwitchDemo`, `LicenseConsole` | The scripted life cycle and the interactive one. |
| `licensing.test` | `Check`, `Suite`, `Fixture` | A tiny runner and one wiring for the whole system. |
| | `ModelTest`, `EngineTest`, `ConcurrencyTest`, `HttpServerTest` | The checks, grouped by what they pin. |

The dependency direction is deliberate: `licensing` knows nothing about `licensing.demo`, the demo knows nothing about the transport, and only the demo's wiring names `LocalLicenseClient` or `HttpLicenseClient`.

---

## 2. The value objects

### `Tier` and `Capability`

```java
public enum Tier { FREE, READ, FULL;
    public boolean satisfies(Capability capability) {
        return ordinal() >= capability.minimumTier().ordinal();
    }
}

public enum Capability {
    READ_BASIC(Tier.FREE), READ_EXTENDED(Tier.READ), WRITE(Tier.FULL);
}
```

Two enums and one comparison. The alternatives are worth naming, because they are what most code does: a boolean per feature, a set of enabled features rebuilt on every switch, or a chain of `if (tier == Tier.READ || tier == Tier.FULL)`. Each of those puts the privilege rule in more than one place, so a new tier or a changed rule has to be found and edited everywhere. Here the rule is one method and the data is one constructor argument.

`Capability` carries its minimum tier rather than a method deciding it, so the table is readable in one screen and a new capability cannot be added without saying what it needs.

### `Lease`

A record of ten fields with a compact constructor that validates, plus three small habits:

- `Set.copyOf(revokedKeyIds)` in the constructor and `signature.clone()` in the accessor: a record is not automatically immutable when it holds a mutable object, and a byte array that can be changed after verification would make the signature a lie.
- `canonicalBytes` lives in `LeaseCodec`, not here, so the class that signs and the class that verifies cannot disagree about the bytes.
- `withSignature` returns a new lease rather than setting a field: the unsigned lease and the signed lease are two values, and the signature is not a property that comes and goes.

### `LicenseSnapshot`

The value that makes the switch atomic:

```java
public record LicenseSnapshot(Tier tier, LicenseState publishedState, Lease lease,
                             Instant publishedAt, String reason) {
    public LicenseState stateAt(Instant now) { ... }   // derived
    public Tier effectiveTier(Instant now) { ... }    // grace drops FULL to READ
    public boolean allows(Capability capability, Instant now) { ... }
}
```

`tier` is what the key *bought*; `effectiveTier(now)` is what it is *worth right now*. Keeping both is what lets the UI say "Full, in grace until Friday" while the gate already refuses writes. `publishedState` is only the state at the moment of publication, used by listeners and by the snapshot with no lease; every decision uses `stateAt(now)`.

There is a deliberate cost here: the record is a small allocation, one per transition, and a transition happens every six hours. Allocating a value in exchange for lock-free reads is the best trade in this design.

---

## 3. The engine

`LicenseEngine` is the state machine. Its fields are the whole design.

| Field | Type | Why |
| --- | --- | --- |
| `current` | `AtomicReference<LicenseSnapshot>` | The switch: one `set`, read by every gate. |
| `transition` | `ReentrantLock` | One writer, so two transitions cannot interleave. |
| `notification` | `ReentrantLock` | Preserves the order listeners are told in, after the transition lock is released. |
| `publications` | `AtomicLong` | Counts publications so a listener can be told once about the latest one. |
| `sequencesByKey` | `ConcurrentHashMap<String, Long>` | The per-key freshness guard against a replayed lease. |
| `listeners` | `CopyOnWriteArrayList<TierListener>` | Many reads, rare writes, no locking. |
| `failures` | `int`, guarded by `transition` | Drives the heartbeat backoff. |
| `worker` | `ExecutorService` | `activateAsync`, `removeKeyAsync` and the background seat release. |

### The transition section

Every public mutator has the same shape, through one helper:

```java
private LicenseSnapshot inTransition(Supplier<LicenseSnapshot> body) {
    try {
        transition.lock();
        try { result = body.get(); } finally { transition.unlock(); }
    } catch (RuntimeException e) {
        notifyListeners();   // the state may have changed before the throw
        throw e;
    }
    notifyListeners();
    return result;
}
```

Two details matter. The lock is released before listeners run, so a listener that reads the engine, formats a menu bar or writes a log cannot hold up the next transition. And the notification happens even when the body throws, because an activation the server refuses has already published `FREE` and the UI needs to hear about it.

`notifyListeners` takes the publication counter and the newest snapshot under its own lock, which collapses two fast transitions into one notification in the right order instead of two in the wrong one.

### `adopt`: the only way up

```java
private LicenseSnapshot adopt(Lease lease, String reason) {
    if (!verifier.verify(lease))                  return dropToFree(UNLICENSED, "does not verify");
    Long known = sequencesByKey.get(lease.keyId());
    if (known != null && lease.sequence() < known) return current.get();     // a replay
    sequencesByKey.merge(lease.keyId(), lease.sequence(), Math::max);
    if (lease.revoked())                          return dropToFree(REVOKED, "revoked");
    ... save, publish, schedule
}
```

The order is the security argument. A signature first, because nothing else about an unverified lease matters. Then freshness, because a replayed lease is otherwise perfectly valid. Then revocation, which the signature has just proved genuine. Only then is the tier allowed to rise, and only then is the lease written to disk.

`sequencesByKey` is keyed by the key's fingerprint rather than kept as one global counter. One counter would reject a legitimate new key issued after a server restart rewound its sequence; a per-key map is the smaller, safer guard. The map is bounded by the number of keys a single copy has ever used, which is one in normal life and a handful in a support case.

### `dropToFree`: one exit for six reasons

Removal, refusal, revocation, expiry, a bad signature and a clock rollback all end the same way — clear the store, cancel the timers, reset the backoff, publish a snapshot with no lease. Keeping one exit means the next reason someone invents cannot forget one of the five steps.

### `heartbeatNow` and `checkExpiry`

`heartbeatNow` is the network path: it asks, adopts, or reacts to a refusal, and on an outage it refreshes the state from the clock and backs off.

`checkExpiry` is the local path: no network, just "what does the clock say now". It exists so the UI can show grace and expiry at the moment they happen. It is not what makes the gate correct — the gate derives the same state on every call — and that separation is deliberate: correctness does not depend on a timer firing.

### The scheduler

One `ScheduledExecutorService` thread owns every timer. `scheduleChecks(lease, now)` cancels the pending ones and arms three: the heartbeat, a check at `leaseUntil + 1 ms`, and a check at `graceUntil + 1 ms`. Each task is wrapped so a `RuntimeException` is logged instead of killing the scheduler; a dead timer thread would silently stop renewals, which is the worst failure mode in the design.

The heartbeat delay is the interval when the last call worked, and `30 s << failures` capped at the interval when it did not. Jitter is `nextLong(interval / 10)` and is drawn from an injected `RandomGenerator`, so a test can make it deterministic.

---

## 4. The gate and the write ticket

```java
public void require(Capability capability) {
    LicenseSnapshot snapshot = engine.snapshot();
    Instant now = engine.clock().now();
    if (engine.clock().tampered())       throw new FeatureNotLicensedException(...);
    if (!snapshot.allows(capability, now)) throw new FeatureNotLicensedException(...);
}
```

Three reads on the fast path: one atomic reference, one clock, one comparison. No lock, no map, no allocation on the happy path.

`LicenseGate.read(capability, supplier)` exists so the check and the work are one call. A caller cannot check and then forget to call, or call and forget to check.

`beginWrite()` is the two-phase version. It checks `WRITE`, then returns a `WriteTicket` carrying the key and the sequence that were in force:

```java
WriteTicket ticket = gate.beginWrite();
Document draft = prepare();          // slow: parsing, validation, a file read
ticket.commit(() -> repository.save(draft));
```

`commit` re-reads the snapshot and refuses when the key changed, when the tier no longer allows a write, or when the clock is tampered. It marks itself used *before* running the durable step, so a failed write cannot be retried under a now-stale check; the caller begins a new ticket, which checks again.

The ticket also carries the key id, so a write that began under one key can never commit under another. That is an audit property as much as a security one: the record of the write names the licence that authorised it.

---

## 5. The lease path

### `KeyParser`

A shape check, a SHA-256 over the whole key cut to 128 bits, and a mask. The raw key exists only in the method argument and in the one call to the server. Everything that is logged, stored, compared or printed downstream sees the fingerprint and the mask.

The prefix is read into `ParsedKey.hint` and used for nothing but wording a message. That is the point at which a naive implementation would decide the tier; here it cannot, because `ParsedKey` has no tier field.

### `LeaseCodec`

The canonical bytes are a newline-joined sequence: version, key id, tier, three millisecond timestamps, sequence, revocation version, and the revocation set sorted and joined. The set is sorted because a `HashSet` iterates in an order that can differ between the server's JVM and the client's, which would make two correctly signed leases verify on one machine and fail on another.

`encode` and `decode` use the same fields, so a field added to the wire form is one line away from the signed form. That adjacency is the cheapest defence against the classic bug: a field that is transported but not signed.

### `LeaseVerifier`

`Signature.getInstance("Ed25519")`, `initVerify(pinned)`, `update(canonicalBytes)`, `verify(signature)`. Every failure, including a `RuntimeException` from the provider, returns `false` rather than throwing: an unverifiable signature is a normal answer, not an exceptional one.

Ed25519 over RSA because the signatures are 64 bytes, verification is fast, and the JDK has carried it since Java 15.

### `LeaseStore`

Write to `licence.state.tmp`, `channel.force(true)`, then `Files.move` with `ATOMIC_MOVE` and a `REPLACE_EXISTING` fallback for a filesystem that cannot do an atomic replace. A crash leaves either the old file or the new one; the half-written case does not exist.

`load()` decodes and verifies. A file that does not parse or does not verify is ignored, logged once, and treated as no lease at all. A failure to save is logged and swallowed: a licence is not worth crashing the application over, and the next heartbeat writes again.

### `SigningKeys`

`KeyPairGenerator.getInstance("Ed25519")`, Base64 for the PKCS#8 and X.509 forms, and a short SHA-256 fingerprint for the pin. The server writes its public key to `keys/dev-public.key` and the client reads it. In production the private half is a Key Vault or HSM operation and the public half is compiled into the client.

---

## 6. The clock

| Class | What it does | Why it exists |
| --- | --- | --- |
| `Clock` | `now()` and `tampered()` | The one seam for time. |
| `SystemClock` | `Instant.now()` | The real one, one shared instance. |
| `ManualClock` | Time moves when a test says so | Seventy-two hours of grace in a millisecond. |
| `GuardedClock` | A monotonic floor and a tolerance | A rolled-back clock cannot resurrect an expired lease. |

`GuardedClock.now()` reads the wall clock, compares it with the floor, and:

- if the wall is more than the tolerance behind the floor, reports `tampered()` and returns the floor, so time does not go backwards;
- otherwise advances the floor and returns the wall clock.

The flag is not sticky: once the wall clock is right again, the next read is not behind, and the flag clears. That is what lets the demo show a recovery without a restart, and it is what happens on a machine whose CMOS battery was replaced.

The gate and the engine both consult `tampered()`. The gate is the important one: a clock that is wrong makes every time-derived decision suspect, so the safe answer is the free version until the clock is right.

---

## 7. The server

### `LicenseIssuer`

The only class that maps a key to a tier. `activate` parses, looks up the fingerprint, refuses if the key is revoked or past its own expiry, and signs. `heartbeat` does the same from a fingerprint. `issue` is the shared body.

The sequence is an `AtomicLong` incremented per lease. It is not persisted in the demo, which is why the client's freshness guard is per key: a server restart rewinds the counter, and a per-key guard means a reissued lease for the same key cannot be mistaken for a replay unless it is genuinely older. Production persists the sequence, or stamps the issuer's epoch into the lease; §12 of the design says so.

The revocation version is the size of the revoked set. That is sound because revocation only adds: the set grows, so its size is monotonic, and a lease signed with an older count is visibly older.

### `LicenseServer`

`com.sun.net.httpserver.HttpServer`, three contexts, a four-thread executor. Status codes carry the meaning: `200` with a lease, `403` with a `reason=` token, `400` for a malformed body, `405` for a method, `500` when the issuer itself fails, `204` for a seat release.

The distinction between `403` and `500` is the difference between "your key is gone" and "try again later", and the client treats them differently: the first drops the tier, the second keeps it.

`main` generates a key pair, writes the public key, seeds the demo keys and prints them. Everything the demo needs is printed by the process that owns it.

### The clients

`LocalLicenseClient` is the server in the same process, with an `offline` switch. `HttpLicenseClient` is the same interface over HTTP. The engine cannot tell them apart, which is what makes the demo fast and the tests honest: the tests that matter run without a socket, and one test runs with one.

---

## 8. Data structures and costs

| Operation | Structure | Cost | Frequency |
| --- | --- | --- | --- |
| Read the current snapshot | `AtomicReference.get` | ~1 ns, no lock | Every gated call |
| Decide a capability | ordinal comparison | ~1 ns | Every gated call |
| Derive the state | two `Instant` comparisons | ~2 ns | Every gated call |
| Check a ticket at commit | one more read and compare | ~5 ns | Every write |
| Publish a transition | allocate a record and `set` | ~20 ns | Once per switch |
| Verify a lease | Ed25519 over ~200 bytes | tens of microseconds | Once per adoption |
| Sign a lease | Ed25519 | tens of microseconds | Once per heartbeat |
| Sequence guard | `ConcurrentHashMap` get/merge | ~30 ns | Once per adoption |
| Save a lease | write, fsync, rename | ~1 ms | Once per adoption |
| Notify listeners | iterate a `CopyOnWriteArrayList` | ~10 ns per listener | Once per switch |
| Schedule a check | one task on one thread | ~1 µs | Once per adoption |

The shape of the table is the design: everything on the hot path is nanoseconds and lock-free, and everything expensive happens on the rare path.

Memory: one snapshot per transition (subsequently garbage), one lease per copy (a few hundred bytes), one map entry per key ever used, one listener per UI. Under a kilobyte per copy, and that is before the application itself.

---

## 9. Concurrency

Four rules, and one test for each.

1. **Writers are serialized.** Every transition is inside `transition.lock()`. Two activations cannot interleave; the second sees the first's snapshot and applies on top of it.
2. **Readers take no lock.** A reader takes one reference. The record it points at never changes, so the tier, the key and the window it reads always belong to the same moment.
3. **Publication happens before notification.** The reference is set first, so a listener that reads the engine sees what it is being told about.
4. **Listeners cannot break the switch.** A listener that throws is logged and the loop continues; the transition has already happened.

`ConcurrencyTest` runs four reader threads against three hundred key swaps and counts every read where the tier did not match the key. It must be zero. It also races two writers and asserts that the final snapshot is one of the two whole states, never a mixture.

The gate is a read of that same reference, so the gate's correctness under a swap is the same argument: it reads a whole snapshot, and the state is derived from that snapshot's own clock and window.

---

## 10. The object-oriented principles

The letters are a checklist, not a goal; each line points at a file where the principle is doing real work.

| Principle | Where it is visible |
| --- | --- |
| **Single responsibility** | `LicenseIssuer` decides and signs; `LicenseGate` decides nothing but the per-call check; `LeaseStore` only persists; `KeyParser` only parses. No class both decides a tier and moves bytes. |
| **Open/closed** | A new capability is one enum constant; a new tier is one constant plus a table row. `LicenseEngine` and `LicenseGate` do not change. |
| **Liskov substitution** | `LocalLicenseClient` and `HttpLicenseClient` are interchangeable, and `InMemoryDocuments` and `LicensedDocuments` share one interface; the demo and the tests swap them freely. |
| **Interface segregation** | `LicenseClient` has three methods, not fifteen. `Documents` has five, one per capability. |
| **Dependency inversion** | The engine depends on `LicenseClient`, `Clock` and `LeaseStore` as types it owns, not on `HttpClient` or `System.currentTimeMillis`. The wiring is in `main`. |

Two habits are worth calling out because they are what makes the code testable:

- **No static mutable state.** The engine, the clock, the store and the scheduler are objects. `SystemClock.INSTANCE` is the only static, and it is immutable.
- **Time is a dependency.** Nothing calls `Instant.now()` outside `SystemClock`, which is why `ManualClock` can move the whole life cycle in a test without a `Thread.sleep`.

---

## 11. The design patterns

| Pattern | Classes | What it solves here |
| --- | --- | --- |
| **State** | `LicenseEngine` with `LicenseState` | The life cycle: unlicensed, active, grace, expired, revoked, and the transitions between them. |
| **Strategy** | `LicenseClient`, `Clock`, `LicenseRepository` | The transport, the time source and the key store are interchangeable behind an interface. `LocalLicenseClient` and `HttpLicenseClient` are two strategies for one seam. |
| **Decorator** | `LicensedDocuments` | The product's features are unchanged; one wrapper adds the gate to every call so no caller can reach the core without it. |
| **Proxy** | `HttpLicenseClient` | A local stand-in for a remote service, with the same interface and its failures translated to the engine's exceptions. |
| **Observer** | `TierListener` and `CopyOnWriteArrayList` | The UI, the menu bar and telemetry hear about a switch without polling. |
| **Factory** | `KeyParser` (a factory of `ParsedKey`) and `LicenseSnapshot.free` | Turns raw input into a validated value, and the standard free state into one call. |
| **Value object** | `Lease`, `LicenseSnapshot`, `ParsedKey`, `StoredKey` | Immutable, validated on construction, safe to share between threads. |
| **Command** | `WriteTicket` | A prepared write that carries its own authority and is executed later, with the check re-run at execution. |
| **Dependency injection** | The wiring in `RuntimeSwitchDemo.main` and `Fixture` | Every collaborator is passed in, so a test is the same system with a different clock and client. |
| **Guarded suspension, sort of** | `LicenseScheduler` | A timer that resumes the state machine later without blocking the caller. |

`WriteTicket` is the one worth studying. It is a Command with a policy attached: it captures the authority at the moment the user asked, and it re-validates at the moment the command runs. Most code checks once and hopes; the ticket is what makes an in-flight write safe across a revocation.

---

## 12. The tests

| Group | What it pins |
| --- | --- |
| `ModelTest` | The tier table; the exact millisecond a lease becomes grace and grace becomes expired; that grace never lifts a tier; the parser's shape, fingerprint and mask; the codec round trip; that a changed tier or a different pinned key fails verification. |
| `EngineTest` | Every transition: free, read, write, removal, duplicate activation, unknown, revoked and expired keys, a malformed key that never reaches the network, grace and expiry by the clock, an outage, a revocation on a heartbeat, a restart, a tampered file, a rolled-back clock, a listener that throws, a write revoked mid-flight, a write across a key swap, a write across a renewal, a replayed lease, and the async paths. |
| `ConcurrencyTest` | Three hundred swaps under four readers with zero torn reads; two racing writers ending in one whole state. |
| `HttpServerTest` | The real wire: status codes, reason tokens, the pinned key, and the engine switching tiers over loopback. |

The two tests that are worth writing first in any implementation of this idea are "write revoked mid-flight" and "restart from a tampered file", because they are the two where a design that looks correct is quietly wrong.

---

## 13. What is simplified, and what production changes

| Here | Production |
| --- | --- |
| `InMemoryLicenseRepository` | Azure SQL or Cosmos DB, partitioned by fingerprint, with a read-through cache. |
| A key pair generated at startup | Key Vault or a managed HSM, with the private key never in the container. |
| Plain HTTP on loopback | TLS with pinning, mutual TLS between the service and the vault, a WAF in front. |
| An unauthenticated activate | An account, a device fingerprint, a seat counter, rate limits per IP and per key. |
| Demo keys in code | A billing system that issues a key once and stores its fingerprint. |
| A revocation set in every lease | A version plus a signed delta on a CDN, or no set at all. |
| No admin tool | Issue, revoke, extend, and an audit trail per key. |
| A console and a scripted demo | The same engine behind the product's own UI, with `TierListener` driving the menus. |

The mechanism does not change across that table: a signed lease, a verified adoption, one atomic publication, and a gate that reads it on every call.
