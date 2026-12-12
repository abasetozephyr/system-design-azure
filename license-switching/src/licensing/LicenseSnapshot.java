package licensing;

import java.time.Instant;

/**
 * Everything a decision needs, as one immutable value: the granted tier, the
 * lease, when it was published and why. Readers take one reference to this and
 * never see a tier from one moment beside a lease from another, which is the
 * whole trick behind switching without a restart.
 *
 * <p>The state is derived from the lease and the clock rather than stored as a
 * field that has to be updated by a timer: a lease becomes grace or expired by
 * time passing, so the only honest way to read it is to ask, at the moment of
 * the decision, what the window says.
 */
public record LicenseSnapshot(
        Tier tier,
        LicenseState publishedState,
        Lease lease,
        Instant publishedAt,
        String reason) {

    public LicenseSnapshot {
        // Without a lease there is nothing to grant, and a snapshot that broke
        // this rule would hand out a tier that no signature covers.
        if (lease == null && tier != Tier.FREE) {
            throw new IllegalArgumentException("a snapshot without a lease is the free tier");
        }
    }

    public static LicenseSnapshot free(Instant at, String reason) {
        return new LicenseSnapshot(Tier.FREE, LicenseState.UNLICENSED, null, at, reason);
    }

    /** What the lease says right now: ACTIVE, GRACE, EXPIRED, REVOKED or UNLICENSED. */
    public LicenseState stateAt(Instant now) {
        if (lease == null) {
            return publishedState;
        }
        if (lease.revoked()) {
            return LicenseState.REVOKED;
        }
        if (!now.isAfter(lease.leaseUntil())) {
            return LicenseState.ACTIVE;
        }
        if (!now.isAfter(lease.graceUntil())) {
            return LicenseState.GRACE;
        }
        return LicenseState.EXPIRED;
    }

    /**
     * The tier a decision may use. Grace keeps read access at the leased tier but
     * not writes: a seat that cannot be confirmed must not keep writing, while
     * locking a user out of their own documents over a network outage would be
     * worse than the risk.
     */
    public Tier effectiveTier(Instant now) {
        return switch (stateAt(now)) {
            case ACTIVE -> tier;
            case GRACE -> tier == Tier.FULL ? Tier.READ : tier;
            default -> Tier.FREE;
        };
    }

    public boolean allows(Capability capability, Instant now) {
        return effectiveTier(now).satisfies(capability);
    }

    /** The identity of the key in force, or null when no key was ever accepted. */
    public String keyId() {
        return lease == null ? null : lease.keyId();
    }

    public long sequence() {
        return lease == null ? -1L : lease.sequence();
    }
}
