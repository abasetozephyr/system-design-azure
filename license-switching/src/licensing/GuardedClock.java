package licensing;

import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * A wall clock with a floor. Time is never allowed to move backwards: a small
 * correction, such as NTP stepping a few seconds, is absorbed by the tolerance,
 * while a larger rollback is reported through {@link #tampered()} and the clock's
 * reading stays at the floor.
 *
 * <p>This matters because a licence window is otherwise defeated by a clock: roll
 * the machine back a day and an expired lease looks active again. With the floor,
 * the worst a rollback can do is hold the licence where it was, and the tamper
 * flag tells the gate to fall back to free features until the clock is right.
 */
public final class GuardedClock implements Clock {
    private final Clock delegate;
    private final long toleranceMillis;
    private final AtomicLong floorMillis;
    private final AtomicBoolean tampered = new AtomicBoolean();

    public GuardedClock(Clock delegate, Duration tolerance) {
        if (tolerance == null || tolerance.isNegative()) {
            throw new IllegalArgumentException("the tolerance cannot be negative");
        }
        this.delegate = delegate;
        this.toleranceMillis = tolerance.toMillis();
        this.floorMillis = new AtomicLong(delegate.now().toEpochMilli());
    }

    @Override
    public Instant now() {
        long wall = delegate.now().toEpochMilli();
        long floor = floorMillis.get();
        boolean rolledBack = wall + toleranceMillis < floor;
        tampered.set(rolledBack);
        if (rolledBack) {
            return Instant.ofEpochMilli(floor);
        }
        floorMillis.compareAndSet(floor, Math.max(floor, wall));
        return Instant.ofEpochMilli(Math.max(floor, wall));
    }

    @Override
    public boolean tampered() {
        return tampered.get();
    }

    public Duration tolerance() {
        return Duration.ofMillis(toleranceMillis);
    }
}
