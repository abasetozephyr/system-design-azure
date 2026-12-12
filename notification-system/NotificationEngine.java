import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.BitSet;
import java.util.EnumMap;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ThreadLocalRandom;

/**
 * Small, dependency-free Java 17 examples for the notification-system internals.
 * This is a local model, not a durable or thread-safe production service.
 */
public final class NotificationEngine {
    enum Priority { P0, P1, P2 }
    enum Channel { PUSH, INBOX, EMAIL, SMS, REALTIME }
    enum DeliveryState { QUEUED, SCHEDULED, HANDED_OFF, SUPPRESSED, DLQ }

    record DeliveryKey(String tenantId, String eventId, long recipientId, Channel channel) {}
    record FanoutPlan(boolean onRead, int eagerWrites, int outboxWrites) {}
    record PreferenceDecision(boolean allowed, Instant scheduledAt, String reason) {}
    record Scheduled(Instant at, long sequence, Delivery delivery) {}

    static final class Delivery {
        final DeliveryKey key;
        final Priority priority;
        DeliveryState state = DeliveryState.QUEUED;
        int attempts;

        Delivery(DeliveryKey key, Priority priority) {
            this.key = key;
            this.priority = priority;
        }

        @Override public String toString() {
            return key.eventId() + "/u" + key.recipientId() + "/" + key.channel();
        }
    }

    /** Exact local cache only; durable uniqueness belongs in the database. */
    static final class DedupWindow {
        private final int capacity;
        private final LinkedHashMap<String, Boolean> seen;

        DedupWindow(int capacity) {
            if (capacity < 1) throw new IllegalArgumentException("capacity must be positive");
            this.capacity = capacity;
            this.seen = new LinkedHashMap<>(capacity, 0.75f, true) {
                @Override protected boolean removeEldestEntry(Map.Entry<String, Boolean> eldest) {
                    return size() > DedupWindow.this.capacity;
                }
            };
        }

        /** True when new in this cache window; false when already present. */
        boolean claim(String key) {
            if (seen.get(key) != null) return false; // access-order get touches the key
            seen.put(key, Boolean.TRUE);
            return true;
        }

        List<String> oldestFirst() { return new ArrayList<>(seen.keySet()); }
    }

    /** A Bloom positive is only a hint; exact storage decides duplicates. */
    static final class BloomFilter {
        private final BitSet bits;
        private final int bitCount;
        private final int hashes;

        BloomFilter(int bitCount, int hashes) {
            if (bitCount < 1 || hashes < 1) throw new IllegalArgumentException();
            this.bitCount = bitCount;
            this.hashes = hashes;
            this.bits = new BitSet(bitCount);
        }

        void add(String key) {
            for (int bit : positions(key)) bits.set(bit);
        }

        boolean mightContain(String key) {
            for (int bit : positions(key)) if (!bits.get(bit)) return false;
            return true;
        }

        private int[] positions(String key) {
            long first = hash64(key);
            long second = hash64("#" + key) | 1L;
            int[] result = new int[hashes];
            for (int i = 0; i < hashes; i++) {
                result[i] = (int) Math.floorMod(first + i * second, (long) bitCount);
            }
            return result;
        }
    }

    /** TreeMap gives clockwise successor lookup with wraparound. */
    static final class ConsistentHashRing {
        private final int virtualNodes;
        private final TreeMap<Long, String> ring = new TreeMap<>();
        private final Map<String, List<Long>> positionsByNode = new HashMap<>();

        ConsistentHashRing(int virtualNodes) {
            if (virtualNodes < 1) throw new IllegalArgumentException();
            this.virtualNodes = virtualNodes;
        }

        void addNode(String node) {
            if (positionsByNode.containsKey(node)) return;
            List<Long> positions = new ArrayList<>(virtualNodes);
            for (int i = 0; i < virtualNodes; i++) {
                long position = hash64(node + "#" + i);
                // A rare collision is deterministically advanced rather than overwriting a point.
                while (ring.containsKey(position)) position++;
                ring.put(position, node);
                positions.add(position);
            }
            positionsByNode.put(node, positions);
        }

        void removeNode(String node) {
            List<Long> positions = positionsByNode.remove(node);
            if (positions != null) for (long position : positions) ring.remove(position);
        }

        String lookup(String key) {
            if (ring.isEmpty()) throw new IllegalStateException("ring is empty");
            long hash = hash64(key);
            Map.Entry<Long, String> entry = ring.ceilingEntry(hash);
            return (entry != null ? entry : ring.firstEntry()).getValue();
        }

        private static long hash64(String value) { return NotificationEngine.hash64(value); }
    }

    /** Three FIFO lanes plus a stable min-heap for not-before work. */
    static final class PriorityDelayQueue {
        private final EnumMap<Priority, ArrayDeque<Delivery>> lanes = new EnumMap<>(Priority.class);
        private final PriorityQueue<Scheduled> delayed = new PriorityQueue<>(
            (a, b) -> {
                int byTime = a.at().compareTo(b.at());
                return byTime != 0 ? byTime : Long.compare(a.sequence(), b.sequence());
            }
        );
        private long sequence;

        PriorityDelayQueue() {
            for (Priority p : Priority.values()) lanes.put(p, new ArrayDeque<>());
        }

        void enqueue(Delivery delivery) {
            delivery.state = DeliveryState.QUEUED;
            lanes.get(delivery.priority).addLast(delivery);
        }

        void schedule(Delivery delivery, Instant at) {
            delivery.state = DeliveryState.SCHEDULED;
            delayed.add(new Scheduled(at, ++sequence, delivery));
        }

        Delivery pollReady(Instant now) {
            while (!delayed.isEmpty() && !delayed.peek().at().isAfter(now)) {
                Delivery due = delayed.remove().delivery();
                due.state = DeliveryState.QUEUED;
                lanes.get(due.priority).addLast(due);
            }
            for (Priority p : Priority.values()) {
                Delivery next = lanes.get(p).pollFirst();
                if (next != null) return next;
            }
            return null;
        }

        Instant nextDue() { return delayed.isEmpty() ? null : delayed.peek().at(); }
        int readyCount() { return lanes.values().stream().mapToInt(ArrayDeque::size).sum(); }
        int scheduledCount() { return delayed.size(); }
    }

    /** Lazy refill; use monotonic time in a service, not wall-clock time. */
    static final class TokenBucket {
        private final double ratePerSecond;
        private final double burst;
        private double tokens;
        private long lastNanos;

        TokenBucket(double ratePerSecond, double burst, long nowNanos) {
            if (ratePerSecond <= 0 || burst < 1) throw new IllegalArgumentException();
            this.ratePerSecond = ratePerSecond;
            this.burst = burst;
            this.tokens = burst;
            this.lastNanos = nowNanos;
        }

        boolean tryTake(long nowNanos) {
            refill(nowNanos);
            if (tokens < 1) return false;
            tokens -= 1;
            return true;
        }

        double secondsUntilToken(long nowNanos) {
            refill(nowNanos);
            return tokens >= 1 ? 0 : (1 - tokens) / ratePerSecond;
        }

        private void refill(long nowNanos) {
            long elapsed = Math.max(0, nowNanos - lastNanos);
            tokens = Math.min(burst, tokens + elapsed / 1_000_000_000.0 * ratePerSecond);
            lastNanos = nowNanos;
        }
    }

    static FanoutPlan fanout(int followerCount, int celebrityThreshold) {
        if (followerCount < 0 || celebrityThreshold < 0) throw new IllegalArgumentException();
        boolean celebrity = followerCount > celebrityThreshold;
        return celebrity
            ? new FanoutPlan(true, 0, 1)
            : new FanoutPlan(false, followerCount, 0);
    }

    static PreferenceDecision evaluate(
        Set<Channel> optedOut,
        Channel channel,
        Priority priority,
        ZoneId zone,
        LocalTime quietStart,
        LocalTime quietEnd,
        int sentToday,
        int dailyCap,
        Instant now
    ) {
        if (optedOut.contains(channel)) return new PreferenceDecision(false, null, "channel opt-out");
        if (priority == Priority.P0) return new PreferenceDecision(true, null, "critical policy");

        ZonedDateTime localNow = now.atZone(zone);
        LocalTime time = localNow.toLocalTime();
        boolean wraps = quietStart.isAfter(quietEnd);
        boolean quiet = wraps
            ? !time.isBefore(quietStart) || time.isBefore(quietEnd)
            : time.compareTo(quietStart) >= 0 && time.isBefore(quietEnd);
        if (quiet && !quietStart.equals(quietEnd)) {
            LocalDate endDate = wraps && !time.isBefore(quietStart)
                ? localNow.toLocalDate().plusDays(1)
                : localNow.toLocalDate();
            ZonedDateTime end = ZonedDateTime.of(endDate, quietEnd, zone);
            if (!end.isAfter(localNow)) end = end.plusDays(1);
            return new PreferenceDecision(false, end.toInstant(), "quiet hours");
        }
        if (sentToday >= dailyCap) return new PreferenceDecision(false, null, "daily cap");
        return new PreferenceDecision(true, null, "eligible");
    }

    static Duration fullJitter(int attempt, Duration base, Duration cap) {
        if (attempt < 1 || base.isNegative() || base.isZero() || cap.isNegative() || cap.isZero()) {
            throw new IllegalArgumentException();
        }
        long ceiling = base.toMillis();
        for (int i = 1; i < attempt && ceiling < cap.toMillis(); i++) {
            ceiling = Math.min(cap.toMillis(), ceiling > cap.toMillis() / 2 ? cap.toMillis() : ceiling * 2);
        }
        ceiling = Math.min(ceiling, cap.toMillis());
        return Duration.ofMillis(ThreadLocalRandom.current().nextLong(ceiling + 1));
    }

    private static long hash64(String value) {
        long hash = 0xcbf29ce484222325L;
        for (byte b : value.getBytes(StandardCharsets.UTF_8)) {
            hash ^= (b & 0xffL);
            hash *= 0x100000001b3L;
        }
        return hash;
    }

    public static void main(String[] args) {
        DedupWindow dedup = new DedupWindow(3);
        System.out.println("first evt-42: " + dedup.claim("evt-42"));
        System.out.println("retry evt-42: " + dedup.claim("evt-42"));

        ConsistentHashRing ring = new ConsistentHashRing(64);
        ring.addNode("gateway-a");
        ring.addNode("gateway-b");
        ring.addNode("gateway-c");
        System.out.println("user-42 → " + ring.lookup("user-42"));

        PriorityDelayQueue queue = new PriorityDelayQueue();
        queue.enqueue(new Delivery(new DeliveryKey("t1", "campaign", 7, Channel.PUSH), Priority.P2));
        queue.enqueue(new Delivery(new DeliveryKey("t1", "security", 7, Channel.PUSH), Priority.P0));
        System.out.println("next ready → " + queue.pollReady(Instant.now()));

        FanoutPlan plan = fanout(12_000_000, 1_000);
        System.out.println("celebrity: outbox writes=" + plan.outboxWrites() + ", eager=" + plan.eagerWrites());

        TokenBucket bucket = new TokenBucket(10, 20, System.nanoTime());
        System.out.println("quota token available: " + bucket.tryTake(System.nanoTime()));
        System.out.println("retry ceiling uses full jitter, attempt 4: "
            + fullJitter(4, Duration.ofSeconds(1), Duration.ofSeconds(60)));
    }
}
