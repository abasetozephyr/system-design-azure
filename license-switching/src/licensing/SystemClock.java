package licensing;

import java.time.Instant;

/** The wall clock: one object shared by everything, so reads are cheap. */
public final class SystemClock implements Clock {
    public static final SystemClock INSTANCE = new SystemClock();

    private SystemClock() {
    }

    @Override
    public Instant now() {
        return Instant.now();
    }
}
