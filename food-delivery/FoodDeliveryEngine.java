/**
 * FoodDeliveryEngine — the hot-path structures from system-design.md /
 * internals.md, as one dependency-free Java 17 file.
 *
 *   javac FoodDeliveryEngine.java && java FoodDeliveryEngine
 *
 * Runs a self-test (state machine legality, grid ring search, batched greedy
 * vs Hungarian totals, idempotent placement, kitchen ETA) and prints PASS.
 * This is a reference model for learning, not a production service: the
 * production versions of these structures live in Redis/PostgreSQL (see
 * internals.md §11), with the same algorithms and costs.
 */
import java.util.*;

public final class FoodDeliveryEngine {

    // ---------- geometry ----------
    record Pt(double x, double y) {}
    static double dist(Pt a, Pt b) { return Math.hypot(a.x() - b.x(), a.y() - b.y()); }

    // ---------- 1. Grid index (internals.md §2) ----------
    static final class GridIndex {
        final double cell;
        private final Map<Long, long[]> where = new HashMap<>();       // id -> {cx, cy}
        private final Map<String, Set<Long>> cells = new HashMap<>();  // "cx:cy" -> ids
        private final Map<Long, Pt> pos = new HashMap<>();

        GridIndex(double cellSize) { this.cell = cellSize; }

        private long[] keyOf(Pt p) {
            return new long[] { (long) Math.floor(p.x() / cell), (long) Math.floor(p.y() / cell) };
        }
        private static String key(long[] k) { return k[0] + ":" + k[1]; }

        void upsert(long id, Pt p) {                       // O(1) average
            long[] k = keyOf(p);
            long[] old = where.get(id);
            if (old != null && !Arrays.equals(old, k)) {
                var s = cells.get(key(old));
                if (s != null) s.remove(id);
            }
            if (old == null || !Arrays.equals(old, k)) {
                cells.computeIfAbsent(key(k), x -> new HashSet<>()).add(id);
                where.put(id, k);
            }
            pos.put(id, p);
        }

        void remove(long id) {                             // O(1)
            long[] k = where.remove(id);
            if (k != null) { var s = cells.get(key(k)); if (s != null) s.remove(id); }
            pos.remove(id);
        }

        List<Long> within(Pt c, double radius) {
            List<Long> out = new ArrayList<>();
            long minCx = (long) Math.floor((c.x() - radius) / cell);
            long maxCx = (long) Math.floor((c.x() + radius) / cell);
            long minCy = (long) Math.floor((c.y() - radius) / cell);
            long maxCy = (long) Math.floor((c.y() + radius) / cell);
            for (long cx = minCx; cx <= maxCx; cx++)
                for (long cy = minCy; cy <= maxCy; cy++) {
                    var s = cells.get(cx + ":" + cy);
                    if (s == null) continue;
                    for (long id : s) if (dist(pos.get(id), c) <= radius) out.add(id);
                }
            return out;
        }

        /** Ring expansion until k candidates — the dispatch query. */
        List<Long> nearest(Pt c, int k, double maxRadius) {
            List<Long> last = List.of();
            for (double r = cell; r <= maxRadius; r += cell) {
                last = within(c, r);
                if (last.size() >= k) break;
            }
            return last;
        }
        int size() { return pos.size(); }
        Pt at(long id) { return pos.get(id); }
    }

    // ---------- 2. Order state machine (internals.md §3) ----------
    enum State { PLACED, ACCEPTED, PREPARING, READY, PICKED_UP, DELIVERED, REJECTED, CANCELLED }
    static final Map<State, Set<State>> LEGAL = new EnumMap<>(State.class);
    static {
        LEGAL.put(State.PLACED,    EnumSet.of(State.ACCEPTED, State.REJECTED, State.CANCELLED));
        LEGAL.put(State.ACCEPTED,  EnumSet.of(State.PREPARING, State.CANCELLED));
        LEGAL.put(State.PREPARING, EnumSet.of(State.READY, State.CANCELLED));
        LEGAL.put(State.READY,     EnumSet.of(State.PICKED_UP));
        LEGAL.put(State.PICKED_UP, EnumSet.of(State.DELIVERED));
        LEGAL.put(State.DELIVERED, EnumSet.noneOf(State.class));
        LEGAL.put(State.REJECTED,  EnumSet.noneOf(State.class));
        LEGAL.put(State.CANCELLED, EnumSet.noneOf(State.class));
    }

    static final class Order {
        final long id; State state = State.PLACED; long version = 1;
        Order(long id) { this.id = id; }
        /** CAS transition + outbox emit, as one step (internals.md §3). */
        synchronized boolean transition(long expectVersion, State next, List<String> outbox) {
            if (expectVersion != version) return false;               // lost the race
            if (!LEGAL.get(state).contains(next))
                throw new IllegalStateException("illegal " + state + " -> " + next);
            state = next; version++;
            outbox.add(id + ":" + state + ":v" + version);
            return true;
        }
    }

    // ---------- 3. Idempotent placement (internals.md §7) ----------
    static final class IdempotencyStore {
        private final Map<String, Long> byKey = new HashMap<>();      // key -> orderId
        private long nextOrder = 1;
        /** Same key => same order, forever (within TTL in production). */
        synchronized long placeOrder(String idempotencyKey) {
            return byKey.computeIfAbsent(idempotencyKey, k -> nextOrder++);
        }
    }

    // ---------- 4. Kitchen queue ETA (internals.md §4) ----------
    static final class KitchenQueue {
        private final ArrayDeque<Long> queue = new ArrayDeque<>();
        private double ewmaSecPerTicket = 240;                        // 4 min prior
        void accept(long orderId) { queue.addLast(orderId); }
        void ready(long orderId) {
            int posIdx = indexOf(orderId);
            queue.remove(orderId);
            long observed = 300;                                      // in prod: real prep seconds
            ewmaSecPerTicket = 0.8 * ewmaSecPerTicket + 0.2 * observed;
            if (posIdx < 0) return;
        }
        private int indexOf(long id) { int i = 0; for (long q : queue) { if (q == id) return i; i++; } return -1; }
        double etaSecFor(long orderId) {                              // O(n) scan; prod: position tracked O(1)
            int p = indexOf(orderId);
            return p < 0 ? 0 : p * ewmaSecPerTicket;
        }
        int size() { return queue.size(); }
    }

    // ---------- 5. Dispatch (internals.md §5) ----------
    record Pair(long orderId, long courierId, double cost) {}
    record Assignment(long orderId, long courierId, double cost) {}

    /** Batched greedy: globally cheapest feasible pair first. O(P log P). */
    static List<Assignment> batchedGreedy(List<Pair> pairs) {
        var sorted = new ArrayList<>(pairs);
        sorted.sort(Comparator.comparingDouble(Pair::cost));
        Set<Long> usedOrders = new HashSet<>(), usedCouriers = new HashSet<>();
        List<Assignment> out = new ArrayList<>();
        for (var p : sorted) {
            if (usedOrders.contains(p.orderId()) || usedCouriers.contains(p.courierId())) continue;
            usedOrders.add(p.orderId()); usedCouriers.add(p.courierId());
            out.add(new Assignment(p.orderId(), p.courierId(), p.cost()));
        }
        return out;
    }

    /** Kuhn-Munkres (e-maxx potentials form). Returns row -> column. */
    static int[] hungarian(double[][] cost) {
        int n = cost.length; if (n == 0) return new int[0];
        int m = cost[0].length;
        double[] u = new double[n + 1], v = new double[m + 1];
        int[] p = new int[m + 1], way = new int[m + 1];
        for (int i = 1; i <= n; i++) {
            p[0] = i; int j0 = 0;
            double[] minv = new double[m + 1]; Arrays.fill(minv, Double.POSITIVE_INFINITY);
            boolean[] used = new boolean[m + 1];
            do {
                used[j0] = true; int i0 = p[j0]; double delta = Double.POSITIVE_INFINITY; int j1 = 0;
                for (int j = 1; j <= m; j++) if (!used[j]) {
                    double cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
                    if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
                    if (minv[j] < delta) { delta = minv[j]; j1 = j; }
                }
                for (int j = 0; j <= m; j++) {
                    if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
                    else minv[j] -= delta;
                }
                j0 = j1;
            } while (p[j0] != 0);
            do { int j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0 != 0);
        }
        int[] ans = new int[n]; Arrays.fill(ans, -1);
        for (int j = 1; j <= m; j++) if (p[j] > 0) ans[p[j] - 1] = j - 1;
        return ans;
    }

    // ---------- self-test ----------
    static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
        System.out.println("  ok  " + msg);
    }

    public static void main(String[] args) {
        System.out.println("FoodDeliveryEngine self-test");

        // Grid: moves leave no ghosts; ring search finds k.
        GridIndex g = new GridIndex(250);
        g.upsert(1, new Pt(100, 100)); g.upsert(2, new Pt(300, 100)); g.upsert(3, new Pt(5000, 5000));
        check(g.nearest(new Pt(120, 110), 2, 2000).size() >= 2, "ring search finds 2 couriers");
        g.upsert(1, new Pt(4900, 4900));
        check(!g.within(new Pt(100, 100), 300).contains(1L), "moved courier leaves old cell");
        check(g.within(new Pt(4900, 4900), 300).contains(1L), "moved courier appears in new cell");
        g.remove(2);
        check(g.size() == 2, "removeshrinks index");

        // State machine: legal path, CAS loser, illegal jump.
        Order o = new Order(42); List<String> outbox = new ArrayList<>();
        check(o.transition(1, State.ACCEPTED, outbox), "placed -> accepted at v1");
        check(!o.transition(1, State.PREPARING, outbox), "stale version loses CAS");
        check(o.transition(2, State.PREPARING, outbox), "accepted -> preparing at v2");
        boolean threw = false;
        try { o.transition(3, State.DELIVERED, outbox); } catch (IllegalStateException e) { threw = true; }
        check(threw, "preparing -> delivered is illegal");
        check(outbox.size() == 2, "outbox has exactly the 2 committed events");

        // Idempotency: double-tap returns same order.
        IdempotencyStore ids = new IdempotencyStore();
        long a = ids.placeOrder("checkout-abc");
        check(ids.placeOrder("checkout-abc") == a, "retry with same key returns same order");
        check(ids.placeOrder("checkout-def") != a, "new key is a new order");

        // Kitchen ETA grows with queue position.
        KitchenQueue k = new KitchenQueue();
        k.accept(1); k.accept(2); k.accept(3);
        check(k.etaSecFor(3) > k.etaSecFor(1), "third ticket waits longer than first");
        k.ready(1);
        check(k.size() == 2, "ready ticket leaves the queue");

        // Dispatch: optimal never worse than batched greedy on total cost.
        double[][] cost = { {4, 1, 3}, {2, 0, 5}, {3, 2, 2} };
        int[] col = hungarian(cost);
        double opt = 0; for (int i = 0; i < 3; i++) opt += cost[i][col[i]];
        List<Pair> pairs = new ArrayList<>();
        for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) pairs.add(new Pair(i, j, cost[i][j]));
        var greedy = batchedGreedy(pairs);
        double greedyTotal = greedy.stream().mapToDouble(Assignment::cost).sum();
        check(opt <= greedyTotal + 1e-9, "hungarian total (" + opt + ") <= greedy total (" + greedyTotal + ")");
        check(new HashSet<>(greedy.stream().map(Assignment::courierId).toList()).size() == greedy.size(),
              "no courier assigned twice");

        System.out.println("PASS — all invariants hold");
    }
}
