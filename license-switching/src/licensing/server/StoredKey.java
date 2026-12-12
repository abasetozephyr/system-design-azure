package licensing.server;

import java.time.Instant;
import licensing.Tier;

/**
 * One key as the server knows it: its fingerprint, the tier it was sold as, when
 * the key itself expires, and whether it has been revoked. The raw key is not
 * here on purpose — a database of keys is a database of passwords otherwise.
 */
public record StoredKey(
        String keyId,
        Tier tier,
        Instant expiresAt,
        boolean revoked,
        String label) {

    public StoredKey {
        if (keyId == null || keyId.isEmpty()) {
            throw new IllegalArgumentException("a stored key needs its fingerprint");
        }
        if (tier == null) {
            throw new IllegalArgumentException("a stored key needs a tier");
        }
    }

    public boolean expiredAt(Instant now) {
        return expiresAt != null && !now.isBefore(expiresAt);
    }

    public StoredKey revokedNow() {
        return new StoredKey(keyId, tier, expiresAt, true, label);
    }
}
