package licensing.test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicBoolean;
import licensing.FeatureNotLicensedException;
import licensing.KeyFormatException;
import licensing.KeyParser;
import licensing.Lease;
import licensing.LicenseClient;
import licensing.LicenseRejectedException;
import licensing.LicenseState;
import licensing.LeaseVerifier;
import licensing.SigningKeys;
import licensing.Tier;
import licensing.WriteTicket;
import licensing.server.DemoKeys;
import licensing.server.LicenseIssuer;

/** Every transition, every way a licence is gained and lost, and the corner cases. */
public final class EngineTest {
    private EngineTest() {
    }

    public static boolean run() {
        Suite suite = new Suite("engine");

        suite.test("a fresh install is free and reads only its basics", () -> {
            try (Fixture fixture = new Fixture()) {
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "the tier is free");
                Check.equal(LicenseState.UNLICENSED, fixture.engine.state(), "no key is in force");
                Check.isTrue(fixture.documents.summary().contains("documents"), "the free summary works");
                Check.expectThrows(FeatureNotLicensedException.class, fixture.documents::history,
                        "history needs a read key");
                Check.expectThrows(FeatureNotLicensedException.class,
                        () -> fixture.documents.save("d1", "x"), "saving needs a write key");
            }
        });

        suite.test("a read key unlocks the extended reads and nothing else", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.readKey());
                Check.equal(Tier.READ, fixture.engine.effectiveTier(), "the read key grants READ");
                Check.equal(LicenseState.ACTIVE, fixture.engine.state(), "the lease is active");
                Check.isTrue(fixture.documents.history().isEmpty(), "history works on a fresh workspace");
                Check.isTrue(fixture.documents.export().startsWith("id,body"), "export works");
                Check.expectThrows(FeatureNotLicensedException.class,
                        () -> fixture.documents.save("d1", "x"), "a read key cannot write");
            }
        });

        suite.test("a write key grants the writes", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                Check.equal(Tier.FULL, fixture.engine.effectiveTier(), "the write key grants FULL");
                fixture.documents.save("d1", "quarterly plan");
                Check.equal(1, fixture.documents.history().size(), "the write happened");
                fixture.documents.delete("d1");
                Check.isTrue(fixture.documents.history().isEmpty(), "the delete happened");
            }
        });

        suite.test("removing the key drops everything at once", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                fixture.documents.save("d1", "kept locally");
                fixture.engine.removeKey();
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "the tier is free again");
                Check.equal(LicenseState.UNLICENSED, fixture.engine.state(), "no key is in force");
                Check.isFalse(Files.exists(fixture.stateFile), "the stored lease is gone");
                Check.expectThrows(FeatureNotLicensedException.class, fixture.documents::history,
                        "history is refused again");
                fixture.engine.activate(DemoKeys.writeKey());
                Check.isTrue(fixture.documents.history().contains("d1"),
                        "the application's data was never deleted by the downgrade");
            }
        });

        suite.test("the same key twice is idempotent", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.readKey());
                String keyId = fixture.engine.snapshot().keyId();
                long sequence = fixture.engine.snapshot().sequence();
                fixture.engine.activate(DemoKeys.readKey());
                Check.equal(keyId, fixture.engine.snapshot().keyId(), "the same key is in force");
                Check.isTrue(fixture.engine.snapshot().sequence() >= sequence,
                        "the sequence only moves forward");
                Check.equal(Tier.READ, fixture.engine.effectiveTier(), "the tier is unchanged");
            }
        });

        suite.test("the server refuses an unknown key and leaves the copy free", () -> {
            try (Fixture fixture = new Fixture()) {
                Check.expectThrows(LicenseRejectedException.class,
                        () -> fixture.engine.activate(DemoKeys.unknownKey()), "the key is refused");
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "the copy stays free");
                Check.equal(LicenseState.UNLICENSED, fixture.engine.state(), "no key is in force");
            }
        });

        suite.test("a revoked key never activates", () -> {
            try (Fixture fixture = new Fixture()) {
                licenseRejected(fixture, DemoKeys.revokedKey(), "REVOKED");
                Check.equal(LicenseState.REVOKED, fixture.engine.state(), "the state says revoked");
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "a revoked key buys nothing");
            }
        });

        suite.test("an expired key never activates", () -> {
            try (Fixture fixture = new Fixture()) {
                licenseRejected(fixture, DemoKeys.expiredKey(), "KEY_EXPIRED");
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "an expired key buys nothing");
            }
        });

        suite.test("a malformed key is refused before any network call", () -> {
            try (Fixture fixture = new Fixture()) {
                int before = fixture.local().calls();
                Check.expectThrows(KeyFormatException.class,
                        () -> fixture.engine.activate("not-a-key"), "the key does not parse");
                Check.equal(before, fixture.local().calls(), "the server was never called");
            }
        });

        suite.test("the lease, grace and expiry follow the clock", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                fixture.wall.advance(Duration.ofHours(24).plusSeconds(1));
                fixture.engine.checkExpiry();
                Check.equal(LicenseState.GRACE, fixture.engine.state(), "the window has moved to grace");
                Check.equal(Tier.READ, fixture.engine.effectiveTier(), "grace is read only");
                Check.isTrue(fixture.documents.history().isEmpty(), "the reads still work");
                Check.expectThrows(FeatureNotLicensedException.class,
                        () -> fixture.documents.save("d1", "x"), "the writes have stopped");

                fixture.wall.advance(Duration.ofHours(72).plusSeconds(1));
                fixture.engine.checkExpiry();
                Check.equal(LicenseState.EXPIRED, fixture.engine.state(), "the grace is over");
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "the copy is free again");
                Check.expectThrows(FeatureNotLicensedException.class, fixture.documents::history,
                        "the extended reads are gone");
                Check.isFalse(Files.exists(fixture.stateFile), "the expired lease is not kept");
            }
        });

        suite.test("a network outage keeps the tier, then lets the clock expire it", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                fixture.local().setOffline(true);

                fixture.wall.advance(Duration.ofHours(1));
                fixture.engine.heartbeatNow();
                Check.equal(Tier.FULL, fixture.engine.effectiveTier(),
                        "one failed heartbeat does not drop the tier");
                Check.equal(LicenseState.ACTIVE, fixture.engine.state(), "the lease is still valid");

                fixture.wall.advance(Duration.ofHours(24));
                fixture.engine.heartbeatNow();
                Check.equal(LicenseState.GRACE, fixture.engine.state(), "grace after the lease");
                Check.equal(Tier.READ, fixture.engine.effectiveTier(), "grace is read only");

                fixture.wall.advance(Duration.ofHours(72));
                fixture.engine.heartbeatNow();
                Check.equal(LicenseState.EXPIRED, fixture.engine.state(), "expiry after grace");
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "the copy is free again");

                fixture.local().setOffline(false);
                fixture.engine.heartbeatNow();
                Check.equal(Tier.FULL, fixture.engine.effectiveTier(),
                        "one heartbeat after the outage brings the tier back");
            }
        });

        suite.test("a revocation arrives on a heartbeat", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                fixture.issuer.revoke(fixture.engine.snapshot().keyId());
                fixture.engine.heartbeatNow();
                Check.equal(LicenseState.REVOKED, fixture.engine.state(), "the server revoked the key");
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "the tier is free");
                Check.isFalse(Files.exists(fixture.stateFile), "the revoked lease is not kept");
            }
        });

        suite.test("a restart restores the lease", () -> {
            Path stateFile = temporaryFile();
            KeyPair keys = SigningKeys.generate();
            String keyId;
            try (Fixture first = new Fixture(stateFile, keys)) {
                first.engine.activate(DemoKeys.writeKey());
                first.documents.save("d1", "before the restart");
                keyId = first.engine.snapshot().keyId();
            }
            try (Fixture second = new Fixture(stateFile, keys)) {
                Check.equal(Tier.FULL, second.engine.effectiveTier(), "the tier came back");
                Check.equal(LicenseState.ACTIVE, second.engine.state(), "the lease is inside its window");
                Check.equal(keyId, second.engine.snapshot().keyId(), "the same key came back");
                Check.isTrue(second.documents.history().isEmpty(),
                        "the documents themselves are the application's, not the licence's");
            }
        });

        suite.test("a lease file that does not verify is ignored", () -> {
            Path stateFile = temporaryFile();
            KeyPair keys = SigningKeys.generate();
            try (Fixture first = new Fixture(stateFile, keys)) {
                first.engine.activate(DemoKeys.writeKey());
            }
            try {
                String lease = Files.readString(stateFile, StandardCharsets.UTF_8);
                Files.writeString(stateFile, lease.replace("tier=FULL", "tier=READ"),
                        StandardCharsets.UTF_8);
            } catch (IOException e) {
                throw new AssertionError("could not tamper with the lease file", e);
            }
            try (Fixture second = new Fixture(stateFile, keys)) {
                Check.equal(Tier.FREE, second.engine.effectiveTier(),
                        "a changed field is a broken signature, so the copy is free");
            }
        });

        suite.test("a rolled-back clock drops to free", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                fixture.wall.set(Fixture.START.minus(Duration.ofMinutes(10)));
                fixture.clock.now();
                Check.isTrue(fixture.clock.tampered(), "the clock is behind the last time seen");
                fixture.engine.heartbeatNow();
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "the copy is free under a rolled-back clock");
                Check.expectThrows(FeatureNotLicensedException.class,
                        () -> fixture.documents.save("d1", "x"), "the gate refuses while the clock is wrong");

                fixture.wall.set(Fixture.START.plus(Duration.ofMinutes(1)));
                fixture.clock.now();
                Check.isFalse(fixture.clock.tampered(), "a fixed clock clears the flag");
                fixture.engine.activate(DemoKeys.writeKey());
                Check.equal(Tier.FULL, fixture.engine.effectiveTier(), "a key brings the tier back");
            }
        });

        suite.test("a listener that throws does not stop the switch", () -> {
            try (Fixture fixture = new Fixture()) {
                AtomicBoolean reached = new AtomicBoolean();
                fixture.engine.addListener(snapshot -> {
                    throw new IllegalStateException("this observer is broken");
                });
                fixture.engine.addListener(snapshot -> reached.set(true));
                fixture.engine.activate(DemoKeys.writeKey());
                Check.equal(Tier.FULL, fixture.engine.effectiveTier(), "the tier still changed");
                Check.isTrue(reached.get(), "the second listener still ran");
            }
        });

        suite.test("a revoked key blocks the write that was in flight", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                WriteTicket ticket = fixture.gate.beginWrite();
                fixture.issuer.revoke(fixture.engine.snapshot().keyId());
                fixture.engine.heartbeatNow();

                AtomicBoolean wrote = new AtomicBoolean();
                Check.expectThrows(FeatureNotLicensedException.class,
                        () -> ticket.commit(() -> wrote.set(true)), "the commit is refused");
                Check.isFalse(wrote.get(), "nothing was written");
            }
        });

        suite.test("a key swap blocks the write that was in flight", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                WriteTicket ticket = fixture.gate.beginWrite();
                fixture.engine.activate(DemoKeys.secondWriteKey());
                AtomicBoolean wrote = new AtomicBoolean();
                Check.expectThrows(FeatureNotLicensedException.class,
                        () -> ticket.commit(() -> wrote.set(true)),
                        "a write never crosses from one key to another");
                Check.isFalse(wrote.get(), "nothing was written");
            }
        });

        suite.test("a heartbeat renewal does not break the write in flight", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                WriteTicket ticket = fixture.gate.beginWrite();
                fixture.engine.heartbeatNow();
                AtomicBoolean wrote = new AtomicBoolean();
                ticket.commit(() -> wrote.set(true));
                Check.isTrue(wrote.get(), "the same key renewing keeps the ticket valid");
                Check.expectThrows(IllegalStateException.class,
                        () -> ticket.commit(() -> { }), "a ticket is used once");
            }
        });

        suite.test("a replayed lease never replaces a newer one", () -> {
            try (Fixture fixture = new Fixture(issuer -> new ReplayClient(issuer))) {
                fixture.engine.activate(DemoKeys.writeKey());
                long applied = fixture.engine.snapshot().sequence();
                fixture.engine.heartbeatNow();
                Check.equal(applied, fixture.engine.snapshot().sequence(),
                        "the older lease was ignored");
                Check.equal(Tier.FULL, fixture.engine.effectiveTier(), "the tier is unchanged");
            }
        });

        suite.test("async activation completes without blocking the caller", () -> {
            try (Fixture fixture = new Fixture()) {
                Check.equal(Tier.READ,
                        fixture.engine.activateAsync(DemoKeys.readKey()).join().tier(),
                        "the future carries the snapshot");
                fixture.engine.removeKeyAsync().join();
                Check.equal(Tier.FREE, fixture.engine.effectiveTier(), "the removal also ran");
            }
        });

        return suite.report();
    }

    private static void licenseRejected(Fixture fixture, String key, String reason) {
        LicenseRejectedException refused = Check.expectThrows(LicenseRejectedException.class,
                () -> fixture.engine.activate(key), "the key must be refused");
        Check.equal(reason, refused.reason(), "the server names the reason");
    }

    private static Path temporaryFile() {
        try {
            return Files.createTempDirectory("licence-engine-test").resolve("licence.state");
        } catch (IOException e) {
            throw new AssertionError("could not create a temporary directory", e);
        }
    }

    /** A transport that answers a heartbeat with an older, still-signed lease. */
    private static final class ReplayClient implements LicenseClient {
        private final LicenseIssuer issuer;
        private Lease older;

        ReplayClient(LicenseIssuer issuer) {
            this.issuer = issuer;
        }

        @Override
        public Lease activate(String rawKey) {
            older = issuer.activate(rawKey);
            return issuer.heartbeat(older.keyId());
        }

        @Override
        public Lease heartbeat(String keyId) {
            return older;
        }

        @Override
        public void deactivate(String keyId) {
        }
    }
}
