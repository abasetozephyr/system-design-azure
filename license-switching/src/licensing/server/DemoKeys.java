package licensing.server;

import java.time.Duration;
import java.time.Instant;
import licensing.KeyParser;
import licensing.Tier;

/**
 * The keys the demo ships with, printed by the server at startup so the whole
 * scenario can be walked through without an admin tool. A real deployment issues
 * keys from a billing system, stores only the fingerprint, and shows the key once.
 */
public final class DemoKeys {
    private static final String READ = "RD-4Q7M-9XKT-2V8B";
    private static final String WRITE = "WR-7H2D-5NQP-8Z3F";
    private static final String WRITE_TWO = "WR-2R6V-8KQN-4L7P";
    private static final String REVOKED = "WR-9J4T-2MWX-6R5C";
    private static final String EXPIRED = "RD-3B8N-1KQZ-7T6M";

    private DemoKeys() {
    }

    public static String readKey() {
        return READ;
    }

    public static String writeKey() {
        return WRITE;
    }

    public static String secondWriteKey() {
        return WRITE_TWO;
    }

    public static String revokedKey() {
        return REVOKED;
    }

    public static String expiredKey() {
        return EXPIRED;
    }

    public static void seed(LicenseRepository repository) {
        requireTierIsRead(repository, READ, "read key (demo)");
        repository.save(new StoredKey(KeyParser.fingerprint(WRITE), Tier.FULL, null, false, "write key (demo)"));
        repository.save(new StoredKey(KeyParser.fingerprint(WRITE_TWO), Tier.FULL, null, false, "second write key (demo)"));
        repository.save(new StoredKey(KeyParser.fingerprint(REVOKED), Tier.FULL, null, true, "revoked write key (demo)"));
        repository.save(new StoredKey(KeyParser.fingerprint(EXPIRED), Tier.READ,
                Instant.parse("2025-01-01T00:00:00Z"), false, "expired read key (demo)"));
    }

    private static void requireTierIsRead(LicenseRepository repository, String key, String label) {
        repository.save(new StoredKey(KeyParser.fingerprint(key), Tier.READ, null, false, label));
    }

    /** A key that parses but was never issued, for the "unknown key" path. */
    public static String unknownKey() {
        return "WR-5C9K-3VQN-7M2T";
    }

    public static Duration leaseDuration() {
        return Duration.ofHours(24);
    }

    public static Duration graceDuration() {
        return Duration.ofHours(72);
    }

    public static Duration heartbeatEvery() {
        return Duration.ofHours(6);
    }
}
