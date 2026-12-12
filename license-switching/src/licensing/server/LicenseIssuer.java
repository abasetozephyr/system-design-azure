package licensing.server;

import java.security.GeneralSecurityException;
import java.security.PrivateKey;
import java.security.Signature;
import java.time.Duration;
import java.time.Instant;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;
import licensing.Clock;
import licensing.KeyParser;
import licensing.Lease;
import licensing.LeaseCodec;
import licensing.LicenseRejectedException;
import licensing.Tier;

/**
 * The trusted half of the system. It is the only code that decides a tier: the
 * key's fingerprint is looked up, the key's own expiry and revocation are
 * checked, and the answer is signed. A client cannot promote itself because it
 * cannot produce this signature.
 *
 * <p>The lease it issues is deliberately short and renewable. Twenty-four hours
 * with a six-hour heartbeat means a revocation takes effect on the next beat,
 * while a copy that is offline keeps working for a day and then, for reads,
 * through the grace window.
 */
public final class LicenseIssuer {
    private final PrivateKey privateKey;
    private final LicenseRepository repository;
    private final Clock clock;
    private final Duration leaseDuration;
    private final Duration graceDuration;
    private final AtomicLong sequence = new AtomicLong(1_000);

    public LicenseIssuer(PrivateKey privateKey, LicenseRepository repository, Clock clock,
                         Duration leaseDuration, Duration graceDuration) {
        if (privateKey == null) {
            throw new IllegalArgumentException("the issuer needs its signing key");
        }
        if (leaseDuration.isZero() || leaseDuration.isNegative() || graceDuration.isNegative()) {
            throw new IllegalArgumentException("the lease windows must be positive");
        }
        this.privateKey = privateKey;
        this.repository = repository;
        this.clock = clock;
        this.leaseDuration = leaseDuration;
        this.graceDuration = graceDuration;
    }

    /** A key the customer typed, on its way in. */
    public Lease activate(String rawKey) {
        KeyParser.ParsedKey parsed = KeyParser.parse(rawKey);
        StoredKey stored = repository.byKeyId(parsed.keyId())
                .orElseThrow(() -> new LicenseRejectedException("UNKNOWN_KEY"));
        return issue(stored, parsed.keyId());
    }

    /** A lease already in force, renewing before it runs out. */
    public Lease heartbeat(String keyId) {
        if (keyId == null || keyId.isEmpty()) {
            throw new LicenseRejectedException("UNKNOWN_KEY");
        }
        StoredKey stored = repository.byKeyId(keyId)
                .orElseThrow(() -> new LicenseRejectedException("UNKNOWN_KEY"));
        return issue(stored, keyId);
    }

    /**
     * Revocation. It is not a push: every copy learns on its next heartbeat, and
     * every lease carries the whole revoked set, so a copy that has been offline
     * cannot come back with an old view of the world.
     */
    public void revoke(String keyId) {
        repository.revoke(keyId);
    }

    /**
     * A seat is released. Nothing to persist in the demo; a real deployment
     * decrements a seat counter so a key works on its allowed number of devices
     * and no more.
     */
    public void deactivate(String keyId) {
        // seat release only
    }

    /** The next sequence number, exposed for a test that wants to look ahead. */
    public long lastSequence() {
        return sequence.get();
    }

    public Duration leaseDuration() {
        return leaseDuration;
    }

    public Duration graceDuration() {
        return graceDuration;
    }

    private Lease issue(StoredKey stored, String keyId) {
        if (stored.revoked()) {
            throw new LicenseRejectedException("REVOKED");
        }
        Instant now = clock.now();
        if (stored.expiredAt(now)) {
            throw new LicenseRejectedException("KEY_EXPIRED");
        }
        Set<String> revoked = repository.revokedKeyIds();
        Instant until = now.plus(leaseDuration);
        Instant graceUntil = until.plus(graceDuration);
        // The revoked set only grows, so its size is a monotonic version: a
        // lease carrying an older count is visibly older than a newer one.
        Lease unsigned = new Lease(keyId, stored.tier(), now, until, graceUntil,
                sequence.incrementAndGet(), revoked.size(), revoked, new byte[0]);
        return unsigned.withSignature(sign(unsigned));
    }

    private byte[] sign(Lease lease) {
        try {
            Signature signer = Signature.getInstance("Ed25519");
            signer.initSign(privateKey);
            signer.update(LeaseCodec.canonicalBytes(lease));
            return signer.sign();
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("the licence server could not sign the lease", e);
        }
    }
}
