package licensing;

/**
 * What a licence grants. The constants are ordered from least to most privilege,
 * so one ordinal comparison decides whether a tier satisfies a capability. No
 * call site ever enumerates the tiers, which is what keeps a new tier a change
 * in one file.
 */
public enum Tier {
    FREE,
    READ,
    FULL;

    /** True when this tier is enough for the capability's minimum tier. */
    public boolean satisfies(Capability capability) {
        return ordinal() >= capability.minimumTier().ordinal();
    }

    public boolean isAtLeast(Tier other) {
        return ordinal() >= other.ordinal();
    }
}
