package licensing;

/**
 * One gated operation, carrying the tier it needs. Adding a feature is one
 * constant here: every gate reads the table, so no privilege rule is written
 * twice and none can drift from another.
 */
public enum Capability {
    /** Anything the free version already does. */
    READ_BASIC(Tier.FREE),
    /** The extra reading a read key unlocks. */
    READ_EXTENDED(Tier.READ),
    /** Every write, which only a write key grants. */
    WRITE(Tier.FULL);

    private final Tier minimumTier;

    Capability(Tier minimumTier) {
        this.minimumTier = minimumTier;
    }

    public Tier minimumTier() {
        return minimumTier;
    }
}
