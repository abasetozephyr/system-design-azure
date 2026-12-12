package licensing;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.random.RandomGenerator;

/**
 * The one thread that owns every timer: the heartbeat, the moment the lease ends
 * and the moment grace ends. Keeping all licence timers on one thread means
 * there is no second writer to the engine and nothing to reason about beyond the
 * engine's own lock.
 *
 * <p>A task that throws is caught, because a scheduler thread dying would stop
 * every future renewal and quietly leave the copy on an old lease.
 */
public final class LicenseScheduler implements AutoCloseable {
    private final ScheduledExecutorService executor;
    private final RandomGenerator random;
    private final List<ScheduledFuture<?>> pending = new ArrayList<>();

    public LicenseScheduler(RandomGenerator random) {
        this.random = random;
        this.executor = Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "licence-scheduler");
            thread.setDaemon(true);
            return thread;
        });
    }

    /**
     * Runs the task after the delay plus a jitter drawn from {@code jitterMillis}.
     * Jitter is what stops ten million copies from renewing on the same second.
     */
    public synchronized ScheduledFuture<?> schedule(Runnable task, Duration delay, long jitterMillis) {
        long base = Math.max(0, delay.toMillis());
        long jitter = jitterMillis > 0 ? random.nextLong(jitterMillis + 1) : 0;
        ScheduledFuture<?> future = executor.schedule(guarded(task), base + jitter, TimeUnit.MILLISECONDS);
        pending.removeIf(ScheduledFuture::isDone);
        pending.add(future);
        return future;
    }

    public synchronized void cancelAll() {
        for (ScheduledFuture<?> future : pending) {
            future.cancel(false);
        }
        pending.clear();
    }

    @Override
    public void close() {
        cancelAll();
        executor.shutdownNow();
    }

    private Runnable guarded(Runnable task) {
        return () -> {
            try {
                task.run();
            } catch (RuntimeException e) {
                System.err.println("licence scheduler: a task failed (" + e + ")");
            }
        };
    }
}
