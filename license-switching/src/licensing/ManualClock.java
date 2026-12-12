package licensing;

import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.atomic.AtomicReference;

/**
 * A clock for the demo and the tests: time moves only when someone says so, so
 * a seventy-two-hour grace window is one line rather than three days of waiting.
 */
public final class ManualClock implements Clock {
    private final AtomicReference<Instant> now;

    public ManualClock(Instant start) {
        this.now = new AtomicReference<>(start);
    }

    @Override
    public Instant now() {
        return now.get();
    }

    public void advance(Duration by) {
        if (by.isNegative()) {
            throw new IllegalArgumentException("advance cannot move backwards");
        }
        now.updateAndGet(current -> current.plus(by));
    }

    public void set(Instant at) {
        now.set(at);
    }
}
