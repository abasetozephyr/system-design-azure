package licensing;

import java.time.Instant;

/**
 * Every time read in the licence engine goes through here. That one seam is what
 * lets the tests move a lease to its boundary, into grace and past it, and lets
 * the demo show seventy-two hours of grace in a millisecond.
 */
public interface Clock {
    Instant now();

    /**
     * True when the wall clock is behind the last time this process saw, by more
     * than the tolerance. A rolled-back clock would otherwise resurrect an
     * expired lease, so the gate treats it as a reason to refuse.
     */
    default boolean tampered() {
        return false;
    }

    static Clock system() {
        return SystemClock.INSTANCE;
    }
}
