package licensing;

import java.time.Instant;

/**
 * A write that has already passed the entry check, held until its durable step.
 * Between the two checks the user can remove the key, a heartbeat can move the
 * lease into grace, or the key can be revoked, so {@link #commit(Runnable)}
 * reads the snapshot again and refuses when the authority it started under is
 * gone.
 *
 * <p>The ticket is also the audit answer: it names the key the write began
 * under, and a commit under a different key is refused rather than silently
 * attributed to the new licence.
 */
public final class WriteTicket {
    private final LicenseEngine engine;
    private final String keyId;
    private final long sequence;
    private boolean used;

    WriteTicket(LicenseEngine engine, String keyId, long sequence) {
        this.engine = engine;
        this.keyId = keyId;
        this.sequence = sequence;
    }

    /**
     * Runs the durable step, after re-checking. A refused commit throws before
     * anything is written, and the caller keeps the prepared draft.
     */
    public void commit(Runnable durableWrite) {
        if (used) {
            throw new IllegalStateException("this write ticket has already been used");
        }
        LicenseSnapshot snapshot = engine.snapshot();
        Instant now = engine.clock().now();
        if (engine.clock().tampered()) {
            throw new FeatureNotLicensedException(Capability.WRITE, snapshot, now,
                    "the system clock is behind against the last time seen");
        }
        if (keyId == null || !keyId.equals(snapshot.keyId())) {
            throw new FeatureNotLicensedException(Capability.WRITE, snapshot, now,
                    "the key changed while the write was being prepared");
        }
        if (!snapshot.allows(Capability.WRITE, now)) {
            throw new FeatureNotLicensedException(Capability.WRITE, snapshot, now,
                    "the licence no longer allows a write");
        }
        // Marked before the write, so a failed write is retried under a fresh
        // check rather than under this ticket's now-stale one.
        used = true;
        durableWrite.run();
    }

    public String keyId() {
        return keyId;
    }

    public long sequence() {
        return sequence;
    }
}
