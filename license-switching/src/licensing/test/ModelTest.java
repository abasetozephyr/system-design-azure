package licensing.test;

import java.time.Duration;
import java.time.Instant;
import java.util.Set;
import licensing.Capability;
import licensing.Lease;
import licensing.LeaseCodec;
import licensing.LeaseVerifier;
import licensing.LicenseSnapshot;
import licensing.LicenseState;
import licensing.SigningKeys;
import licensing.Tier;
import licensing.KeyFormatException;
import licensing.KeyParser;
import licensing.server.DemoKeys;

/** The value objects: the tier table, the windows, the parser and the codec. */
public final class ModelTest {
    private ModelTest() {
    }

    public static boolean run() {
        Suite suite = new Suite("model");

        suite.test("one tier table decides every capability", () -> {
            Check.isTrue(Tier.FREE.satisfies(Capability.READ_BASIC), "free reads the basics");
            Check.isFalse(Tier.FREE.satisfies(Capability.READ_EXTENDED), "free has no extended read");
            Check.isFalse(Tier.FREE.satisfies(Capability.WRITE), "free cannot write");

            Check.isTrue(Tier.READ.satisfies(Capability.READ_BASIC), "read keeps the basics");
            Check.isTrue(Tier.READ.satisfies(Capability.READ_EXTENDED), "read has the extended reads");
            Check.isFalse(Tier.READ.satisfies(Capability.WRITE), "a read key cannot write");

            Check.isTrue(Tier.FULL.satisfies(Capability.WRITE), "a write key writes");
            Check.isTrue(Tier.FULL.satisfies(Capability.READ_EXTENDED), "a write key reads too");
        });

        suite.test("the lease window, grace and expiry land on the right millisecond", () -> {
            Instant start = Instant.parse("2026-01-05T09:00:00Z");
            LicenseSnapshot snapshot = new LicenseSnapshot(Tier.FULL, LicenseState.ACTIVE,
                    unsigned(Tier.FULL, start), start, "test");

            Check.equal(LicenseState.ACTIVE, snapshot.stateAt(start.plus(Duration.ofHours(24))),
                    "the last millisecond of the lease is still active");
            Check.equal(LicenseState.GRACE,
                    snapshot.stateAt(start.plus(Duration.ofHours(24)).plusMillis(1)),
                    "one millisecond later is grace");
            Check.equal(Tier.READ, snapshot.effectiveTier(start.plus(Duration.ofHours(25))),
                    "grace drops a write tier to read");
            Check.isTrue(snapshot.allows(Capability.READ_EXTENDED, start.plus(Duration.ofHours(25))),
                    "grace keeps the extended reads");
            Check.isFalse(snapshot.allows(Capability.WRITE, start.plus(Duration.ofHours(25))),
                    "grace refuses writes");
            Check.equal(LicenseState.GRACE, snapshot.stateAt(start.plus(Duration.ofHours(96))),
                    "the last millisecond of grace is still grace");
            Check.equal(LicenseState.EXPIRED,
                    snapshot.stateAt(start.plus(Duration.ofHours(96)).plusMillis(1)),
                    "after grace the lease is expired");
            Check.equal(Tier.FREE,
                    snapshot.effectiveTier(start.plus(Duration.ofHours(96)).plusMillis(1)),
                    "expiry falls back to the free tier");
            Check.isFalse(snapshot.allows(Capability.READ_EXTENDED,
                    start.plus(Duration.ofHours(96)).plusMillis(1)), "expiry refuses the extended reads");
        });

        suite.test("grace never lifts a tier above what the key bought", () -> {
            Instant start = Instant.parse("2026-01-05T09:00:00Z");
            LicenseSnapshot read = new LicenseSnapshot(Tier.READ, LicenseState.ACTIVE,
                    unsigned(Tier.READ, start), start, "test");
            Check.equal(Tier.READ, read.effectiveTier(start.plus(Duration.ofHours(30))),
                    "a read key in grace is still read");
            Check.isFalse(read.allows(Capability.WRITE, start.plus(Duration.ofHours(30))),
                    "a read key never gains a write in grace");
        });

        suite.test("a snapshot without a lease is free", () -> {
            Instant start = Instant.parse("2026-01-05T09:00:00Z");
            LicenseSnapshot free = LicenseSnapshot.free(start, "test");
            Check.equal(Tier.FREE, free.effectiveTier(start.plus(Duration.ofDays(3650))),
                    "free does not expire");
            Check.isTrue(free.allows(Capability.READ_BASIC, start), "free keeps the basics");
            Check.isFalse(free.allows(Capability.READ_EXTENDED, start), "free has no extended read");
        });

        suite.test("the parser fingerprints without keeping the key", () -> {
            KeyParser.ParsedKey read = KeyParser.parse(DemoKeys.readKey());
            Check.equal(Tier.READ, read.hint(), "the prefix hints a read key");
            Check.equal(32, read.keyId().length(), "the fingerprint is 128 bits of hex");
            Check.equal(KeyParser.parse(DemoKeys.readKey().toLowerCase(java.util.Locale.ROOT)).keyId(),
                    read.keyId(), "case does not change the identity");
            Check.isFalse(read.masked().contains(DemoKeys.readKey()), "the mask is not the key");
            Check.equal(Tier.FULL, KeyParser.parse(DemoKeys.writeKey()).hint(),
                    "the prefix hints a write key");
            Check.equal(read.keyId(), KeyParser.fingerprint(DemoKeys.readKey()),
                    "the fingerprint is stable");
        });

        suite.test("malformed keys never reach the network", () -> {
            Check.expectThrows(KeyFormatException.class, () -> KeyParser.parse(null), "no key");
            Check.expectThrows(KeyFormatException.class, () -> KeyParser.parse("   "), "blank key");
            Check.expectThrows(KeyFormatException.class, () -> KeyParser.parse("hello"), "a word is not a key");
            Check.expectThrows(KeyFormatException.class, () -> KeyParser.parse("RD-1234"), "too few groups");
            Check.expectThrows(KeyFormatException.class, () -> KeyParser.parse("RD-1234-5678-90!0"),
                    "a character outside the alphabet");
            Check.expectThrows(KeyFormatException.class,
                    () -> KeyParser.parse("WR-" + "A".repeat(80)), "a key that is too long");
        });

        suite.test("a lease survives the wire and a tampered field does not", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.readKey());
                Lease lease = fixture.engine.snapshot().lease();
                Lease decoded = LeaseCodec.decode(LeaseCodec.encode(lease));

                Check.equal(lease.keyId(), decoded.keyId(), "the key id survives");
                Check.equal(lease.tier(), decoded.tier(), "the tier survives");
                Check.equal(lease.sequence(), decoded.sequence(), "the sequence survives");
                Check.equal(lease.graceUntil(), decoded.graceUntil(), "the grace window survives");
                Check.isTrue(fixture.verifier.verify(decoded), "the decoded lease verifies");

                Lease promoted = new Lease(decoded.keyId(), Tier.FULL, decoded.issuedAt(),
                        decoded.leaseUntil(), decoded.graceUntil(), decoded.sequence(),
                        decoded.revocationVersion(), decoded.revokedKeyIds(), decoded.signature());
                Check.isFalse(fixture.verifier.verify(promoted),
                        "changing the tier breaks the signature");

                LeaseVerifier stranger = new LeaseVerifier(SigningKeys.generate().getPublic());
                Check.isFalse(stranger.verify(decoded), "another pinned key cannot verify it");
                Check.isFalse(fixture.verifier.verify(decoded.withSignature(new byte[0])),
                        "a lease without a signature is never trusted");
            }
        });

        return suite.report();
    }

    private static Lease unsigned(Tier tier, Instant start) {
        return new Lease("0123456789abcdef0123456789abcdef", tier, start,
                start.plus(Duration.ofHours(24)), start.plus(Duration.ofHours(96)),
                1, 0, Set.of(), new byte[0]);
    }
}
