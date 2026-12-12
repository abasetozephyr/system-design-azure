package licensing;

import java.time.Instant;
import java.util.function.Supplier;

/**
 * The per-operation gate. One rule, applied at the moment of the decision: read
 * the snapshot the engine holds, ask the clock what that lease says now, and
 * compare against the capability's minimum tier.
 *
 * <p>A read checks once. A write checks twice, at entry and at commit, because
 * a key can be removed while the write is in flight; the second check is what
 * makes "switches at runtime" safe rather than merely quick.
 */
public final class LicenseGate {
    private final LicenseEngine engine;

    public LicenseGate(LicenseEngine engine) {
        this.engine = engine;
    }

    public void require(Capability capability) {
        LicenseSnapshot snapshot = engine.snapshot();
        Instant now = engine.clock().now();
        if (engine.clock().tampered()) {
            throw new FeatureNotLicensedException(capability, snapshot, now,
                    "the system clock is behind against the last time seen");
        }
        if (!snapshot.allows(capability, now)) {
            throw new FeatureNotLicensedException(capability, snapshot, now);
        }
    }

    /** A read: the check and the work are one call, so no caller forgets one. */
    public <T> T read(Capability capability, Supplier<T> operation) {
        require(capability);
        return operation.get();
    }

    /** A write: the check happens now, and again when the ticket is used. */
    public WriteTicket beginWrite() {
        require(Capability.WRITE);
        LicenseSnapshot snapshot = engine.snapshot();
        return new WriteTicket(engine, snapshot.keyId(), snapshot.sequence());
    }

    public boolean allows(Capability capability) {
        return engine.allows(capability);
    }
}
