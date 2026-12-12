package licensing;

/**
 * Where a copy of the software is in its licence life cycle. The tier says what
 * the key is worth; the state says whether that grant is still trustworthy right
 * now. The gate needs both, which is why a snapshot carries one of each.
 */
public enum LicenseState {
    /** No key, or a key that was never accepted. Free features only. */
    UNLICENSED,
    /** A verified lease whose window has not passed. */
    ACTIVE,
    /** The lease window passed but the grace window has not: reads only. */
    GRACE,
    /** The grace window passed. Free features only until a key is added again. */
    EXPIRED,
    /** The server says this key is revoked. Free features only, immediately. */
    REVOKED
}
