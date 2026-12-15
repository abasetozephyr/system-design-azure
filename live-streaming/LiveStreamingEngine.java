import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;

/** Java 17 reference. Sessions and coordinator each assume a single logical writer. */
public final class LiveStreamingEngine {
    static final int TTL = 30, CUT_SECONDS = 5, TOPOLOGY = 1, RANK_SHARDS = 8;
    enum Region { us, eu, au }
    record Stream(String account, Region origin) {}
    record Score(String id, long viewers) {}
    record Account(Score score, List<Score> streams) {}
    record Snapshot(long epoch, long asOfSeconds, long activeStreams, long viewers,
                    List<Score> streams, List<Account> accounts) {}
    record Report(Region region, int topology, long term, long epoch, long fromOffset, long throughOffset,
                  Map<String, Long> replacements, Map<String, Boolean> live) {
        Report { replacements = Map.copyOf(replacements); live = Map.copyOf(live); }
    }
    record Session(String stream, long sequence, long expiry) {}

    /** One timing-wheel registration per live session (refresh removes the old one). */
    static final class Sessions {
        private final Map<String, Session> index = new HashMap<>();
        private final Map<String, Long> counts = new HashMap<>();
        private final Set<String> dirty = new HashSet<>();
        private final List<Set<String>> wheel = new ArrayList<>();
        private long now;
        Sessions() { for (int i = 0; i <= TTL; i++) wheel.add(new HashSet<>()); }
        private Set<String> bucket(long expiry) { return wheel.get((int)(expiry % wheel.size())); }
        private void change(String stream, int delta) {
            long value = counts.getOrDefault(stream, 0L) + delta;
            if (value == 0) counts.remove(stream); else counts.put(stream, value);
            dirty.add(stream);
        }
        boolean open(String id, String stream) {
            // Caller mints fresh, single-use IDs; ingress must not replay open after expiry.
            if (index.containsKey(id)) return false;
            var session = new Session(stream, 0, now + TTL);
            index.put(id, session);
            bucket(session.expiry()).add(id);
            change(stream, 1);
            return true;
        }
        boolean heartbeat(String id, long sequence) {
            Session old = index.get(id);
            if (old == null || sequence <= old.sequence()) return false;
            bucket(old.expiry()).remove(id);
            var next = new Session(old.stream(), sequence, now + TTL);
            index.put(id, next);
            bucket(next.expiry()).add(id);
            return true;
        }
        void advance(long seconds) {
            if (seconds < now) throw new IllegalArgumentException("Clock cannot go backwards");
            while (now < seconds) {
                var iterator = bucket(++now).iterator();
                while (iterator.hasNext()) {
                    var id = iterator.next();
                    Session s = index.remove(id);
                    change(s.stream(), -1);
                    iterator.remove();
                }
            }
        }
        Map<String, Long> drainReplacements() {
            var out = new HashMap<String, Long>();
            for (String stream : dirty) out.put(stream, counts.getOrDefault(stream, 0L));
            dirty.clear();
            return Map.copyOf(out);
        }
    }

    static final Comparator<Score> ORDER = Comparator.comparingLong(Score::viewers).reversed().thenComparing(Score::id);
    static final class Index {
        private final List<TreeSet<Score>> trees = new ArrayList<>();
        private final Map<String, Score> byId = new HashMap<>();
        Index() { for (int i = 0; i < RANK_SHARDS; i++) trees.add(new TreeSet<>(ORDER)); }
        private TreeSet<Score> shard(String id) { return trees.get(Integer.remainderUnsigned(id.hashCode(), trees.size())); }
        void set(String id, Long viewers) {
            var tree = shard(id);
            var before = byId.remove(id);
            if (before != null) tree.remove(before);
            if (viewers != null) {
                var after = new Score(id, viewers);
                byId.put(id, after);
                tree.add(after);
            }
        }
        record Cursor(Score row, Iterator<Score> iterator) {}
        List<Score> top(int k) {
            var queue = new PriorityQueue<Cursor>(Comparator.comparing(Cursor::row, ORDER));
            for (var tree : trees) {
                var it = tree.iterator();
                if (it.hasNext()) queue.add(new Cursor(it.next(), it));
            }
            var out = new ArrayList<Score>();
            while (!queue.isEmpty() && out.size() < k) {
                var cursor = queue.remove();
                out.add(cursor.row());
                if (cursor.iterator().hasNext()) queue.add(new Cursor(cursor.iterator().next(), cursor.iterator()));
            }
            return List.copyOf(out);
        }
    }

    static final class Coordinator {
        private final Map<String, Stream> catalog;
        private final Map<Long, EnumMap<Region, Report>> pending = new HashMap<>();
        private final EnumMap<Region, Long> offsets = new EnumMap<>(Region.class);
        private final EnumMap<Region, Long> terms = new EnumMap<>(Region.class);
        private final EnumMap<Region, Map<String, Long>> counts = new EnumMap<>(Region.class);
        private final Set<String> live = new HashSet<>();
        private final Map<String, Long> streamTotals = new HashMap<>();
        private final Map<String, Long> accountTotals = new HashMap<>();
        private final Map<String, NavigableSet<Score>> accountStreams = new HashMap<>();
        private final Index streamRank = new Index(), accountRank = new Index();
        private long allViewers;
        private volatile Snapshot latest = new Snapshot(0, 0, 0, 0, List.of(), List.of());
        Coordinator(Map<String, Stream> catalog) {
            this.catalog = Map.copyOf(catalog);
            for (var r : Region.values()) {
                offsets.put(r, 0L);
                terms.put(r, 1L);
                counts.put(r, new HashMap<>());
            }
        }
        Snapshot latest() { return latest; }
        void fence(Region r, long term) {
            if (term <= terms.get(r)) throw new IllegalArgumentException("Term must advance");
            terms.put(r, term);
            pending.values().forEach(cut -> cut.remove(r));
        }
        boolean offer(Report report) {
            if (report.topology() != TOPOLOGY || report.term() != terms.get(report.region()) ||
                report.epoch() <= latest.epoch() || report.fromOffset() < 0 || report.throughOffset() < report.fromOffset() ||
                report.replacements().entrySet().stream().anyMatch(e -> !catalog.containsKey(e.getKey()) || e.getValue() < 0) ||
                report.live().keySet().stream().anyMatch(id -> !catalog.containsKey(id) || catalog.get(id).origin() != report.region())) return false;
            var cut = pending.computeIfAbsent(report.epoch(), ignored -> new EnumMap<>(Region.class));
            if (cut.putIfAbsent(report.region(), report) != null) return false;
            for (long epoch = latest.epoch() + 1; ; epoch++) {
                var next = pending.get(epoch);
                if (next == null || next.size() != Region.values().length) break;
                next.values().removeIf(batch -> batch.fromOffset() != offsets.get(batch.region()));
                if (next.size() != Region.values().length) break;
                apply(epoch, next.values());
                pending.remove(epoch);
            }
            return true;
        }
        private void apply(long epoch, Collection<Report> batches) {
            var touched = new HashSet<String>();
            for (Report batch : batches) {
                offsets.put(batch.region(), batch.throughOffset());
                var regional = counts.get(batch.region());
                batch.replacements().forEach((id, value) -> {
                    touched.add(id);
                    if (value == 0) regional.remove(id); else regional.put(id, value);
                });
                batch.live().forEach((id, flag) -> {
                    touched.add(id);
                    if (flag) live.add(id); else live.remove(id);
                });
            }
            for (String id : touched) update(id);
            var accounts = accountRank.top(20).stream()
                .map(score -> new Account(score, List.copyOf(accountStreams.get(score.id())))).toList();
            latest = new Snapshot(epoch, epoch * CUT_SECONDS, live.size(), allViewers, streamRank.top(50), accounts);
        }
        private void update(String id) {
            String owner = catalog.get(id).account();
            Long oldScore = streamTotals.remove(id);
            long before = oldScore == null ? 0L : oldScore;
            Long after = null;
            if (live.contains(id)) {
                long sum = 0;
                for (Map<String, Long> regional : counts.values()) sum += regional.getOrDefault(id, 0L);
                after = sum;
                streamTotals.put(id, after);
            }
            long delta = (after == null ? 0L : after) - before;
            allViewers += delta;
            streamRank.set(id, after);
            var member = accountStreams.computeIfAbsent(owner, ignored -> new TreeSet<>(ORDER));
            if (oldScore != null) member.remove(new Score(id, oldScore));
            if (after != null) member.add(new Score(id, after));
            if (member.isEmpty()) {
                accountStreams.remove(owner);
                accountTotals.remove(owner);
                accountRank.set(owner, null);
            } else {
                long total = accountTotals.merge(owner, delta, Long::sum);
                accountRank.set(owner, total);
            }
        }
    }

    private static Report report(Region r, long term, long epoch, long from, long through,
                                 Map<String, Long> counts, Map<String, Boolean> live) {
        return new Report(r, TOPOLOGY, term, epoch, from, through, counts, live);
    }
    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
    public static void main(String[] args) throws Exception {
        var sessions = new Sessions();
        check(sessions.open("S", "cross-0") && !sessions.open("S", "cross-0"), "one session");
        check(sessions.drainReplacements().equals(Map.of("cross-0", 1L)), "initial replacement");
        sessions.advance(10);
        check(sessions.heartbeat("S", 3) && !sessions.heartbeat("S", 3) && !sessions.heartbeat("S", 2), "sequence fence");
        sessions.advance(30);
        check(sessions.drainReplacements().isEmpty(), "still alive at original expiry");
        sessions.advance(40);
        check(!sessions.heartbeat("S", 4) && sessions.drainReplacements().equals(Map.of("cross-0", 0L)), "expired exactly once");

        var catalog = new HashMap<String, Stream>();
        var demand = new EnumMap<Region, Map<String, Long>>(Region.class);
        for (var region : Region.values()) demand.put(region, new HashMap<>());
        Path fixture = Path.of(args.length == 0 ? "live-streaming/fixtures/cross-region.csv" : args[0]);
        for (String line : Files.readAllLines(fixture)) {
            if (line.startsWith("#") || line.isBlank()) continue;
            String[] row = line.split(",");
            Region r = Region.valueOf(row[0]);
            for (int i = 0; i < Integer.parseInt(row[3]); i++) {
                catalog.put(row[1] + i, new Stream(row[2] + i, row[1].startsWith("local") ? r : Region.eu));
                demand.get(r).put(row[1] + i, Long.parseLong(row[4]));
            }
        }
        var c = new Coordinator(catalog);
        for (var r : Region.values()) {
            var live = new HashMap<String, Boolean>();
            catalog.forEach((id, stream) -> { if (stream.origin() == r) live.put(id, true); });
            var batch = report(r, 1, 1, 0, 1, demand.get(r), live);
            check(c.offer(batch) && !c.offer(batch), "report duplicate");
        }
        Snapshot first = c.latest();
        check(first.activeStreams() == 182 && first.viewers() == 2026, "global sums");
        check(first.streams().size() == 50 && first.streams().get(0).equals(new Score("cross-0", 30)), "cross-region winner");
        check(first.accounts().size() == 20 && first.accounts().get(0).score().equals(new Score("shared-0", 46)), "account rollup");
        check(first.accounts().get(0).streams().size() == 2 && first.streams().get(2).id().equals("local-au-0"), "breakdown and ties");
        c.offer(report(Region.eu, 1, 3, 2, 3, Map.of(), Map.of()));
        c.offer(report(Region.us, 1, 2, 1, 2, Map.of(), Map.of()));
        c.offer(report(Region.au, 1, 2, 1, 2, Map.of(), Map.of()));
        check(c.latest() == first, "missing cut preserves same snapshot");
        c.fence(Region.eu, 2);
        check(!c.offer(report(Region.eu, 1, 2, 1, 2, Map.of(), Map.of())), "reject old term");
        c.offer(report(Region.eu, 2, 2, 0, 2, Map.of(), Map.of()));
        check(c.latest() == first, "reject incorrect input range");
        c.offer(report(Region.eu, 2, 2, 1, 2, Map.of("cross-0", 0L), Map.of("second-0", false)));
        check(c.latest().epoch() == 2 && c.latest().viewers() == 2000 && c.latest().activeStreams() == 181, "apply zero tombstone and end once");
        for (var r : Region.values()) c.offer(report(r, r == Region.eu ? 2 : 1, 3, 2, 3, Map.of(), Map.of()));
        check(c.latest().epoch() == 3, "ordered recovery");
        System.out.println("LiveStreamingEngine: all checks passed");
    }
}
