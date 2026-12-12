package licensing;

import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;

/**
 * The licence state machine. Everything else in the software reads a snapshot and
 * never talks to a server, so the hot path is one atomic read.
 *
 * <p>Why there is no restart. The tier is not a field decoded at startup or a
 * branch compiled into the build: it is a value in an {@link AtomicReference}
 * that this engine replaces whole. Every gate reads the reference at the moment
 * of the decision, so the next call after a switch already sees the new tier.
 * Nothing is cached in a static, a singleton field or a constructor argument, so
 * there is nothing to reload and no process to restart.
 *
 * <p>Two rules keep that safe. Transitions are serialized by one lock, so two
 * activations cannot interleave, while reads take no lock at all. And every
 * lease is verified before it is adopted, so a network answer can never grant a
 * tier this copy was not given.
 */
public final class LicenseEngine implements AutoCloseable {
    private final LicenseClient client;
    private final LeaseVerifier verifier;
    private final LeaseStore store;
    private final Clock clock;
    private final LicenseScheduler scheduler;
    private final Duration heartbeatEvery;
    private final long heartbeatJitterMillis;

    private final AtomicReference<LicenseSnapshot> current;
    private final CopyOnWriteArrayList<TierListener> listeners = new CopyOnWriteArrayList<>();
    private final ConcurrentHashMap<String, Long> sequencesByKey = new ConcurrentHashMap<>();
    private final ReentrantLock transition = new ReentrantLock();
    private final ReentrantLock notification = new ReentrantLock();
    private final AtomicLong publications = new AtomicLong();
    private final ExecutorService worker;
    private long notifiedPublication;
    private int failures;

    public LicenseEngine(LicenseClient client, LeaseVerifier verifier, LeaseStore store, Clock clock,
                         LicenseScheduler scheduler, Duration heartbeatEvery) {
        if (heartbeatEvery == null || heartbeatEvery.isZero() || heartbeatEvery.isNegative()) {
            throw new IllegalArgumentException("a heartbeat interval is required");
        }
        this.client = client;
        this.verifier = verifier;
        this.store = store;
        this.clock = clock;
        this.scheduler = scheduler;
        this.heartbeatEvery = heartbeatEvery;
        this.heartbeatJitterMillis = Math.max(1, heartbeatEvery.toMillis() / 10);
        this.current = new AtomicReference<>(LicenseSnapshot.free(clock.now(), "created"));
        this.worker = Executors.newFixedThreadPool(2, runnable -> {
            Thread thread = new Thread(runnable, "licence-worker");
            thread.setDaemon(true);
            return thread;
        });
    }

    /**
     * Called once, at startup. It restores the last verified lease if there is
     * one, so an offline start keeps the features the user paid for, and it
     * otherwise publishes the free tier. This is the only place that reads the
     * licence from disk.
     */
    public LicenseSnapshot start() {
        return inTransition(() -> {
            if (clock.tampered()) {
                return dropToFree(LicenseState.UNLICENSED, "the system clock is behind against the last time seen");
            }
            Optional<Lease> stored = store.load();
            if (stored.isEmpty()) {
                return publish(LicenseSnapshot.free(clock.now(), "started with no key"));
            }
            Lease lease = stored.get();
            Instant now = clock.now();
            sequencesByKey.put(lease.keyId(), lease.sequence());
            LicenseSnapshot snapshot = snapshotFor(lease, now, "restored the last lease from disk");
            if (snapshot.publishedState() == LicenseState.EXPIRED) {
                // The key is real, the window is over: show when it ended, but
                // do not let the file bring it back on the next start.
                store.clear();
            }
            publish(snapshot);
            scheduleChecks(lease, now);
            return snapshot;
        });
    }

    /**
     * Adds or replaces the key while the software keeps running. The key is sent
     * to the licence server, the signed lease it returns is verified, and only
     * then is the tier published. A key the server refuses leaves the copy on
     * the free tier and throws, so the UI can say why; a key the server cannot
     * be reached for changes nothing at all.
     */
    public LicenseSnapshot activate(String rawKey) {
        KeyParser.ParsedKey parsed = KeyParser.parse(rawKey);
        return inTransition(() -> {
            if (clock.tampered()) {
                return dropToFree(LicenseState.UNLICENSED, "the system clock is behind against the last time seen");
            }
            Lease lease;
            try {
                lease = client.activate(rawKey);
            } catch (LicenseRejectedException e) {
                dropToFree(e.revoked() ? LicenseState.REVOKED : LicenseState.UNLICENSED,
                        "the licence server refused the key: " + e.reason());
                throw e;
            }
            if (!lease.keyId().equals(parsed.keyId())) {
                dropToFree(LicenseState.UNLICENSED, "the licence server answered for another key");
                throw new SignatureVerificationException("the lease does not belong to the key that was sent");
            }
            return adopt(lease, "activated " + parsed.masked());
        });
    }

    /**
     * Removes the key. The local tier changes first and the server is told
     * afterwards, in the background, because a user who clicks "remove licence"
     * should not watch a spinner because their network is down.
     */
    public LicenseSnapshot removeKey() {
        AtomicReference<String> removed = new AtomicReference<>();
        LicenseSnapshot result = inTransition(() -> {
            removed.set(current.get().keyId());
            store.clear();
            scheduler.cancelAll();
            failures = 0;
            publish(new LicenseSnapshot(Tier.FREE, LicenseState.UNLICENSED, null,
                    clock.now(), "the key was removed"));
            return current.get();
        });
        String keyId = removed.get();
        if (keyId != null) {
            worker.execute(() -> {
                try {
                    client.deactivate(keyId);
                } catch (RuntimeException e) {
                    System.err.println("licence: could not release the seat (" + e.getMessage() + ")");
                }
            });
        }
        return result;
    }

    /**
     * One renewal attempt, also callable by hand so a demo or a test never waits
     * for a timer. A refusal drops the tier; a network failure keeps the lease
     * and lets the clock move it into grace and then expiry.
     */
    public LicenseSnapshot heartbeatNow() {
        return inTransition(() -> {
            if (clock.tampered()) {
                return dropToFree(LicenseState.UNLICENSED, "the system clock is behind against the last time seen");
            }
            LicenseSnapshot snapshot = current.get();
            Lease lease = snapshot.lease();
            if (lease == null) {
                return snapshot;
            }
            try {
                return adopt(client.heartbeat(lease.keyId()), "heartbeat");
            } catch (LicenseRejectedException e) {
                return dropToFree(e.revoked() ? LicenseState.REVOKED : LicenseState.UNLICENSED,
                        "the licence server refused the key: " + e.reason());
            } catch (LicenseUnreachableException e) {
                failures++;
                LicenseSnapshot updated = refreshState("the licence server is unreachable");
                scheduleChecks(updated.lease(), clock.now());
                return updated;
            }
        });
    }

    /**
     * Recomputes the state from the clock, without asking the server, so the UI
     * shows grace and expiry at the moment they happen. The gate does not wait
     * for this: it derives the same state on every call.
     */
    public LicenseSnapshot checkExpiry() {
        return inTransition(() -> {
            if (clock.tampered()) {
                return dropToFree(LicenseState.UNLICENSED, "the system clock is behind against the last time seen");
            }
            LicenseSnapshot snapshot = current.get();
            if (snapshot.lease() == null) {
                return snapshot;
            }
            LicenseSnapshot updated = refreshState("the lease window moved");
            scheduleChecks(updated.lease(), clock.now());
            return updated;
        });
    }

    public LicenseSnapshot snapshot() {
        return current.get();
    }

    public Clock clock() {
        return clock;
    }

    public Tier effectiveTier() {
        return current.get().effectiveTier(clock.now());
    }

    public LicenseState state() {
        return current.get().stateAt(clock.now());
    }

    /** What the gate asks, once per operation. */
    public boolean allows(Capability capability) {
        Instant now = clock.now();
        return !clock.tampered() && current.get().allows(capability, now);
    }

    public void addListener(TierListener listener) {
        listeners.add(listener);
    }

    public void removeListener(TierListener listener) {
        listeners.remove(listener);
    }

    public CompletableFuture<LicenseSnapshot> activateAsync(String rawKey) {
        return CompletableFuture.supplyAsync(() -> activate(rawKey), worker);
    }

    public CompletableFuture<LicenseSnapshot> removeKeyAsync() {
        return CompletableFuture.supplyAsync(this::removeKey, worker);
    }

    @Override
    public void close() {
        scheduler.close();
        worker.shutdownNow();
    }

    // -- the transition section -------------------------------------------------

    /**
     * Runs one transition under the single writer lock and notifies listeners
     * after that lock is released. The notification carries the whole snapshot,
     * so a listener never has to read the engine to find out what changed.
     */
    private LicenseSnapshot inTransition(Supplier<LicenseSnapshot> body) {
        LicenseSnapshot result = null;
        try {
            transition.lock();
            try {
                // Read the clock once before the body, so the guard's tamper
                // flag is current when the body asks whether it is behind.
                clock.now();
                result = body.get();
            } finally {
                transition.unlock();
            }
        } catch (RuntimeException e) {
            notifyListeners();
            throw e;
        }
        notifyListeners();
        return result;
    }

    /**
     * Adopts a lease, which is the only way a tier can rise. Called under the
     * transition lock, and every rule that protects the tier is here: signature,
     * replay, revocation, then the store and the timers.
     */
    private LicenseSnapshot adopt(Lease lease, String reason) {
        if (!verifier.verify(lease)) {
            return dropToFree(LicenseState.UNLICENSED, "the lease does not verify against the pinned key");
        }
        Long known = sequencesByKey.get(lease.keyId());
        if (known != null && lease.sequence() < known) {
            // A replayed or reordered answer. The copy already in force is at
            // least as fresh, so it stands.
            return current.get();
        }
        sequencesByKey.merge(lease.keyId(), lease.sequence(), Math::max);
        if (lease.revoked()) {
            return dropToFree(LicenseState.REVOKED, "the licence server revoked this key");
        }
        Instant now = clock.now();
        LicenseSnapshot snapshot = snapshotFor(lease, now, reason);
        failures = 0;
        if (snapshot.stateAt(now) == LicenseState.EXPIRED) {
            // The key is valid but the window is not. Keep the lease so the UI
            // can say when it ended, and keep the heartbeat so a long outage
            // recovers on its own.
            store.clear();
            publish(snapshot);
            scheduleChecks(lease, now);
            return snapshot;
        }
        store.save(lease);
        publish(snapshot);
        scheduleChecks(lease, now);
        return snapshot;
    }

    /** The state the clock says the current lease is in, published if it moved. */
    private LicenseSnapshot refreshState(String reason) {
        LicenseSnapshot snapshot = current.get();
        if (snapshot.lease() == null) {
            return snapshot;
        }
        Instant now = clock.now();
        LicenseState state = snapshot.stateAt(now);
        if (state == snapshot.publishedState()) {
            return snapshot;
        }
        LicenseSnapshot updated = new LicenseSnapshot(snapshot.tier(), state, snapshot.lease(), now, reason);
        if (state == LicenseState.EXPIRED) {
            store.clear();
        }
        publish(updated);
        return updated;
    }

    /** The free tier, for every reason a licence can be lost. */
    private LicenseSnapshot dropToFree(LicenseState state, String reason) {
        store.clear();
        scheduler.cancelAll();
        failures = 0;
        LicenseSnapshot snapshot = new LicenseSnapshot(Tier.FREE, state, null, clock.now(), reason);
        return publish(snapshot);
    }

    private LicenseSnapshot snapshotFor(Lease lease, Instant now, String reason) {
        LicenseSnapshot candidate = new LicenseSnapshot(lease.tier(), LicenseState.ACTIVE, lease, now, reason);
        return new LicenseSnapshot(lease.tier(), candidate.stateAt(now), lease, now, reason);
    }

    private LicenseSnapshot publish(LicenseSnapshot snapshot) {
        current.set(snapshot);
        publications.incrementAndGet();
        return snapshot;
    }

    private void notifyListeners() {
        notification.lock();
        try {
            long latest = publications.get();
            if (latest == notifiedPublication) {
                return;
            }
            notifiedPublication = latest;
            LicenseSnapshot snapshot = current.get();
            for (TierListener listener : listeners) {
                try {
                    listener.onTierChanged(snapshot);
                } catch (RuntimeException e) {
                    // One broken observer must not stop the switch or the next
                    // observer, so it is logged and the loop continues.
                    System.err.println("licence: a tier listener threw (" + e + ")");
                }
            }
        } finally {
            notification.unlock();
        }
    }

    private void scheduleChecks(Lease lease, Instant now) {
        if (lease == null) {
            return;
        }
        scheduler.cancelAll();
        scheduler.schedule(this::heartbeatNow, heartbeatDelay(), heartbeatJitterMillis);
        if (lease.leaseUntil().isAfter(now)) {
            scheduler.schedule(this::checkExpiry, Duration.between(now, lease.leaseUntil()).plusMillis(1), 0);
        }
        if (lease.graceUntil().isAfter(now)) {
            scheduler.schedule(this::checkExpiry, Duration.between(now, lease.graceUntil()).plusMillis(1), 0);
        }
    }

    /** Full interval when the server answers, a bounded backoff when it does not. */
    private Duration heartbeatDelay() {
        if (failures <= 0) {
            return heartbeatEvery;
        }
        long seconds = 30L << Math.min(failures - 1, 10);
        long ceiling = Math.max(1, heartbeatEvery.getSeconds());
        return Duration.ofSeconds(Math.min(seconds, ceiling));
    }
}
