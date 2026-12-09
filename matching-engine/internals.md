# Matching engine internals in Java — data structures, storage and the match

[`system-design.md`](system-design.md) says what the engine must do. This
document says **which Java data structures hold the book, where a buy and a sell
are stored, and how one is matched against the other** — as code you can compile
and run, not as another table.

It is one file, `MatchingEngine.java`, written top to bottom in the order below:
`Order`, `PriceLevel`, the two price ladders, the order index, the match loop,
`submit`, `cancel`, `amend`, and a `main` that prints a worked trace.

```bash
javac MatchingEngine.java
java MatchingEngine
```

Everything is integer: prices are `long` ticks, quantities are `long` lots, and no
decision in the file is made in floating point. The engine is single-writer: one
thread calls `submit`, `cancel` and `amend`, and nothing is `synchronized`.

---

## 1. The five objects

| Object | Java type | One per | The operation it makes O(1) |
| --- | --- | --- | --- |
| The order | `final class Order` | live order | **Cancel**: the index finds it, the level unlinks it |
| The price level | `final class PriceLevel` | occupied price on one side | **Match**: the taker walks makers from `head` |
| The book | two `TreeMap<Long, PriceLevel>` | symbol | **Best price**: `firstEntry()` on asks, `lastEntry()` on bids |
| The index | `HashMap<Long, Order>` | live order | **Cancel**: `id → Order` without a scan |
| The fill | `record Fill` | trade | The tape that capture and clearing read |

That is the whole design. Everything else is bookkeeping around these five.

---

## 2. The order

One object per live order. Prices and sizes are `long`; the two links `prev` and
`next` are what make a cancel O(1) without a separate node allocation.

```java
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

public final class MatchingEngine {

    public enum Side { BUY, SELL }

    public enum Tif { GTC, IOC, FOK }

    public static final class Order {
        final long id;              // client order id: the index key and the dedup key
        final String client;         // firm, for self-trade prevention
        final Side side;
        final boolean market;        // a market order has no price of its own
        final long price;            // integer ticks; ignored when market
        final Tif tif;
        long qty;                    // size of this version, reduced by an amend
        long remaining;              // what is still to fill
        long seq;                    // arrival sequence: the time-priority key
        PriceLevel level;            // null while not resting
        Order prev, next;            // intrusive FIFO links inside the level

        Order(long id, String client, Side side, long price, long qty, Tif tif, boolean market) {
            this.id = id;
            this.client = client;
            this.side = side;
            this.price = price;
            this.qty = qty;
            this.remaining = qty;
            this.tif = tif;
            this.market = market;
        }

        @Override
        public String toString() {
            return "#" + id + " " + side + " " + (market ? "MKT" : Long.toString(price)) + " x" + remaining;
        }
    }

    public record Fill(long takerId, long makerId, long price, long qty, Side aggressor) {}

    public record Level(long price, long qty, int orders) {}
```

Two of these fields decide the matching rule:

- **`seq`** is set by the engine when the command arrives, and it is the only
  tie-break inside a price. Two orders at the same price are filled in `seq`
  order, and nothing about the client, the size or the price can overtake it.
- **`remaining`** is mutated by every fill. The level's total is kept in step with
  it (§3), which is why finding the best price never has to sum anything.

---

## 3. The price level: the FIFO queue at one price

A level is one price on one side, with the orders resting there in arrival order.
It is a **doubly linked list threaded through the orders themselves** — no node
object, no `java.util.LinkedList`, no array to shift.

```java
    static final class PriceLevel {
        final long price;
        Order head;                  // the order that fills first at this price
        Order tail;                  // the order that arrived last
        long qty;                    // sum of every remaining at this price
        int count;                    // orders resting here

        PriceLevel(long price) {
            this.price = price;
        }

        /** Rest at the back: fairness is the order the book became visible. */
        void append(Order o) {
            o.level = this;
            o.prev = tail;
            o.next = null;
            if (tail == null) {
                head = o;
            } else {
                tail.next = o;
            }
            tail = o;
            qty += o.remaining;
            count++;
        }

        /** Cancel or fully fill: two pointer writes, whatever the queue length. */
        void unlink(Order o) {
            if (o.prev == null) {
                head = o.next;
            } else {
                o.prev.next = o.next;
            }
            if (o.next == null) {
                tail = o.prev;
            } else {
                o.next.prev = o.prev;
            }
            o.prev = null;
            o.next = null;
            o.level = null;
            qty -= o.remaining;
            count--;
        }
    }
```

| Operation | Work | Why it is not the obvious Java collection |
| --- | --- | --- |
| Rest at the back | `tail.next = o; tail = o` | `ArrayDeque` would be equal here |
| Take the front | `head` | Equal |
| **Cancel in the middle** | two pointer writes | `ArrayDeque.remove(o)` scans the whole level, so a cancel is O(orders at the price) |
| Fill part of an order | `remaining -= f; level.qty -= f` | The level never scans to total itself |

`java.util.LinkedHashSet<Order>` is the honest Java-collections alternative: it
gives O(1) removal and FIFO iteration order. It allocates one node per order and
chases three pointers per step, which is why the production answer is the
intrusive list above rather than a collection node.

---

## 4. Where a buy and a sell are stored: two ladders

The book is **not** one list with a side field. It is two ladders, one per side,
each a `TreeMap` keyed by price and each holding levels that hold orders:

```
asks — TreeMap<Long, PriceLevel>, ascending, so the BEST ASK IS FIRST
  101 ─► PriceLevel(101) ─► S3 (500)
  102 ─► PriceLevel(102) ─► S7 (200) ─► S8 (50)

bids — TreeMap<Long, PriceLevel>, ascending, so the BEST BID IS LAST
   98 ─► PriceLevel(98) ─► B9 (400)
   99 ─► PriceLevel(99) ─► B1 (700) ─► B7 (1000)      ← best bid
```

```java
    private final TreeMap<Long, PriceLevel> bids = new TreeMap<>();   // ascending, best = lastEntry
    private final TreeMap<Long, PriceLevel> asks = new TreeMap<>();   // ascending, best = firstEntry

    private TreeMap<Long, PriceLevel> ladder(Side side) {
        return side == Side.BUY ? bids : asks;
    }

    /** Best bid: the highest price with a resting buy. 0 when there is none. */
    public long bestBid() {
        return bids.isEmpty() ? 0 : bids.lastKey();
    }

    /** Best ask: the lowest price with a resting sell. MAX_VALUE when there is none. */
    public long bestAsk() {
        return asks.isEmpty() ? Long.MAX_VALUE : asks.firstKey();
    }
```

Why this shape:

- **A buy rests in `bids`, a sell rests in `asks`** — one map per side, never a
  filtered view of one map. A market data snapshot, a depth query and the match
  loop all read a side in price order, and a `TreeMap` iterates in key order.
- **Bids are ascending and the best bid is `lastEntry()`**, so there is no
  reversed comparator to get wrong. The alternative, a `Comparator.reverseOrder()`
  on the bid map, reads better in a `toString` and is the same cost; the
  ascend-and-take-the-last trick has one fewer thing to test.
- **The level is created on the first order at a price and removed when its last
  order leaves** (`count == 0`), so a level in the map is never empty and the best
  price never needs a validity check.
- **Insert and remove are O(log levels)**. With a few hundred occupied prices on
  a liquid name that is ~8 comparisons, which is the whole reason a `TreeMap` is
  enough here.

| Alternative | Best price | Insert / remove | Why it loses here |
| --- | --- | --- | --- |
| `TreeMap<Long, PriceLevel>` (this) | `firstEntry`/`lastEntry`, O(log n) | O(log n) | Nothing at hundreds of levels; the choice for a first correct engine |
| Tick array + occupancy bitmap | O(1) with `Long.numberOfTrailingZeros` | O(1) | Production's answer: a preallocated band of ticks and a `long[]` of bits per side — no allocation, no comparison |
| `PriorityQueue<PriceLevel>` | `peek` O(1) | Remove of an arbitrary level O(n), and iteration is unordered | A cancelled-out level must be lazily skipped, and a sweep needs price order |
| One `HashMap<Long, PriceLevel>` | O(prices) scan | O(1) | The match loop would scan the whole book per fill |
| `ConcurrentSkipListMap` | O(log n) | O(log n) with CAS | The engine is single-writer; the CAS is a tail with no reader to pay for it |

The bitmap version, for the reader who wants the production shape, is the same
class with two fields replaced:

```java
    // production: a band around the last price, one bit per tick per side
    private final long[] bidBits;      // 64 ticks per word
    private final PriceLevel[] bidByTick;
    // best bid: 63 - Long.numberOfLeadingZeros(bidBits[word]) over the top word
```

---

## 5. The index: cancel is O(1) because of this map

`order id → Order`, so a cancel never searches a level.

```java
    private final HashMap<Long, Order> index = new HashMap<>();

    public int restingCount() {
        return index.size();
    }

    public long levelQty(Side side, long price) {
        PriceLevel level = ladder(side).get(price);
        return level == null ? 0 : level.qty;
    }
```

| Concern | This file | Production |
| --- | --- | --- |
| Key type | `Long`, boxed by `HashMap` | A primitive `long` key: Agrona `Long2ObjectHashMap` or an open-addressing `long[]` + `int[]` |
| Capacity | Grows by rehashing | Power of two, sized at start-up to 2× the deepest book, so it never rehashes under load |
| Collisions | `HashMap`'s buckets and treeified bins | Linear probing with tombstones, load kept under 0.5 |
| Cost per cancel | One hash and one bucket: O(1) expected | One cache miss |

The key is the **client's order id**, not an internal counter, because it is also
the deduplication key: a retried `submit` with the same id must not fill twice.

---

## 6. How a buy is matched against a sell

The rule in one sentence: **an incoming order crosses the opposite ladder from
the best price outward, taking the oldest order at each price, until it is filled
or the next price no longer crosses.**

The trade price is always the **maker's** price. The taker's limit only decides
whether to keep going, which is why a buy at 105 that meets an ask at 100 trades
at 100.

```java
    private void match(Order taker, List<Fill> fills) {
        TreeMap<Long, PriceLevel> opposite = ladder(taker.side == Side.BUY ? Side.SELL : Side.BUY);

        while (taker.remaining > 0) {
            Map.Entry<Long, PriceLevel> best = taker.side == Side.BUY
                    ? opposite.firstEntry()          // best ask
                    : opposite.lastEntry();           // best bid
            if (best == null) {
                return;                              // the other side is empty
            }

            long bestPrice = best.getKey();
            boolean crosses = taker.market
                    || (taker.side == Side.BUY ? taker.price >= bestPrice : taker.price <= bestPrice);
            if (!crosses) {
                return;                              // the limit does not reach this price
            }

            PriceLevel level = best.getValue();
            sweep(taker, level, fills);
            if (level.count == 0) {
                opposite.remove(level.price);
            }
        }
    }
```

Five steps, and each one is a line above:

1. **Read the opposite best price** — `firstEntry()` on asks for a buy, `lastEntry()`
   on bids for a sell.
2. **Test the cross** — `taker.price >= bestAsk` for a buy, `<= bestBid` for a
   sell; a market order crosses anything.
3. **Take the front of that level** — the oldest order, which is the maker.
4. **Fill `min(taker.remaining, maker.remaining)`** at the maker's price.
5. **Drop the maker when it is done, drop the level when it is empty, and stop
   when the taker is done or the next price no longer crosses.**

```java
    private void sweep(Order taker, PriceLevel level, List<Fill> fills) {
        while (taker.remaining > 0 && level.head != null) {
            Order maker = level.head;
            long fill = Math.min(taker.remaining, maker.remaining);

            maker.remaining -= fill;
            taker.remaining -= fill;
            level.qty -= fill;
            fills.add(new Fill(taker.id, maker.id, maker.price, fill, taker.side));

            if (maker.remaining == 0) {
                level.unlink(maker);      // count--, qty -= 0, so nothing is counted twice
                index.remove(maker.id);
            }
        }
    }
```

Note the order of the three subtractions: `level.qty` is reduced by the fill
**before** a fully filled maker is unlinked, and `unlink` then subtracts its
`remaining`, which is zero. That is what keeps the level total equal to the sum of
its orders at every step, which the test in §12 asserts.

---

## 7. submit, cancel, amend

`submit` is the only entry point for a new order. It assigns the sequence (the
time-priority key), runs the FOK pre-check, matches, and rests the remainder.

```java
    private long commandSeq;

    public List<Fill> submit(Order o) {
        if (index.containsKey(o.id)) {
            throw new IllegalArgumentException("duplicate order id " + o.id);   // dedup
        }
        o.seq = ++commandSeq;
        List<Fill> fills = new ArrayList<>(4);

        if (o.tif == Tif.FOK && fillable(o) < o.remaining) {
            return fills;                     // rejected, and the book is untouched
        }

        match(o, fills);

        if (o.remaining > 0 && o.tif == Tif.GTC && !o.market) {
            rest(o);
        }
        return fills;                          // an IOC or a market remainder is dropped
    }

    private void rest(Order o) {
        PriceLevel level = ladder(o.side).get(o.price);
        if (level == null) {
            level = new PriceLevel(o.price);
            ladder(o.side).put(o.price, level);
        }
        level.append(o);                       // back of the queue
        index.put(o.id, o);
    }

    /** Read-only walk of the opposite ladder, for the FOK pre-check. */
    private long fillable(Order o) {
        long total = 0;
        if (o.side == Side.BUY) {
            for (PriceLevel level : asks.values()) {
                if (!o.market && level.price > o.price) {
                    break;
                }
                total += level.qty;
                if (total >= o.remaining) {
                    return total;
                }
            }
        } else {
            for (PriceLevel level : bids.descendingMap().values()) {
                if (!o.market && level.price < o.price) {
                    break;
                }
                total += level.qty;
                if (total >= o.remaining) {
                    return total;
                }
            }
        }
        return total;
    }
```

`cancel` is two lookups and two pointer writes:

```java
    public boolean cancel(long orderId) {
        Order o = index.remove(orderId);
        if (o == null) {
            return false;                      // unknown, or already filled
        }
        PriceLevel level = o.level;
        level.unlink(o);
        if (level.count == 0) {
            ladder(o.side).remove(level.price);
        }
        return true;
    }
```

`amend` has one rule that matters: **down in size keeps priority, up in size or a
new price loses it.**

```java
    public List<Fill> amend(long orderId, long newQty, Long newPrice) {
        Order o = index.get(orderId);
        if (o == null) {
            throw new IllegalArgumentException("unknown order " + orderId);
        }

        boolean keepsPriority = (newPrice == null || newPrice == o.price) && newQty <= o.remaining;
        if (keepsPriority) {
            long delta = newQty - o.remaining;   // negative: a reduction
            o.remaining = newQty;
            o.qty = newQty;
            o.level.qty += delta;
            return List.of();                   // no trade: the price did not change
        }

        cancel(orderId);                        // loses priority, and then it is a new order
        Order replacement = new Order(orderId, o.client, o.side,
                newPrice == null ? o.price : newPrice, newQty, o.tif, o.market);
        return submit(replacement);
    }
```

---

## 8. A market order is not a special case

A market order is a limit order with `market = true`: the price test in `match`
is skipped, so it crosses every level it meets. There is no second loop, and no
"walk the book until empty" code path.

- A **buy** market order sweeps `asks` upward from the best ask.
- A **sell** market order sweeps `bids` downward from the best bid.
- The remainder is **never rested**: a market order that cannot fill is cancelled,
  which is the behaviour `submit` gives an `IOC` order. Slippage protection is the
  gateway's job: it converts a market order into an aggressive limit at a cap, so
  the engine sees a price it can honour (§8.3 of the design).

---

## 9. The worked trace

The program in §10 of this document runs this sequence of commands and prints the
result. The book starts empty.

| # | Command | Fills | Asks after | Bids after |
| --- | --- | --- | --- | --- |
| 1 | SELL #1 A 600 @ 100 GTC | — | 100: 600 (1) | — |
| 2 | SELL #2 B 300 @ 100 GTC | — | 100: 900 (2) | — |
| 3 | SELL #3 C 500 @ 101 GTC | — | 100: 900 (2), 101: 500 (1) | — |
| 4 | BUY #4 D 700 @ 99 GTC | — | unchanged | 99: 700 (1) |
| 5 | BUY #5 E 500 @ 101 GTC | #1 500 @ 100 | 100: 400 (2), 101: 500 (1) | 99: 700 (1) |
| 6 | BUY #6 F 800 @ 101 GTC | #1 100 @ 100, #2 300 @ 100, #3 400 @ 101 | 101: 100 (1) | 99: 700 (1) |
| 7 | BUY #7 G 1000 @ 99 GTC | — (rests behind #4) | 101: 100 (1) | 99: 1700 (2) |
| 8 | CANCEL #7 | — | unchanged | 99: 700 (1) |
| 9 | BUY #8 H 500 @ 100 IOC | — (no cross, not rested) | unchanged | unchanged |
| 10 | BUY #9 I 600 @ 101 FOK | — (fillable is 100, so rejected) | unchanged | unchanged |
| 11 | BUY #10 J 150 MKT IOC | #3 100 @ 101, remainder dropped | empty | 99: 700 (1) |

The three interesting rows:

- **#5 and #6** show partial fills and a level that empties: #1 keeps 100 of its
  600 and stays at the front of price 100, and #6 walks through level 100 and
  into 101 at the maker's prices, not at its own limit of 101.
- **#7** shows why storage is per side: a buy at 99 joins the existing level at
  99, behind #4, and the level total becomes 1700 with two orders — FIFO order,
  not a queue per order.
- **#10** shows the FOK pre-check: `fillable` reads 100 and returns it, no trade
  happens, and `asks` is byte-for-byte unchanged.

Printed by the program:

```text
after 4 orders
  asks [Level[price=100, qty=900, orders=2], Level[price=101, qty=500, orders=1]]
  bids [Level[price=99, qty=700, orders=1]]
5: [Fill[takerId=5, makerId=1, price=100, qty=500, aggressor=BUY]]
after 5
  asks [Level[price=100, qty=400, orders=2], Level[price=101, qty=500, orders=1]]
  bids [Level[price=99, qty=700, orders=1]]
6: [Fill[takerId=6, makerId=1, price=100, qty=100, aggressor=BUY], Fill[takerId=6, makerId=2, price=100, qty=300, aggressor=BUY], Fill[takerId=6, makerId=3, price=101, qty=400, aggressor=BUY]]
after 6
  asks [Level[price=101, qty=100, orders=1]]
  bids [Level[price=99, qty=700, orders=1]]
7 rests, no fill: []
after 7
  asks [Level[price=101, qty=100, orders=1]]
  bids [Level[price=99, qty=1700, orders=2]]
cancel 7: true
after cancel
  asks [Level[price=101, qty=100, orders=1]]
  bids [Level[price=99, qty=700, orders=1]]
8 IOC, no cross: []
9 FOK, unfillable: []
10 market: [Fill[takerId=10, makerId=3, price=101, qty=100, aggressor=BUY]]
after 10
  asks []
  bids [Level[price=99, qty=700, orders=1]]
```

---

## 10. The `main` that produces it

Add this inside `MatchingEngine`, and add `depth` next to the accessors of §4.

```java
    /** Market data: the top n levels of one side, best first. */
    public List<Level> depth(Side side, int n) {
        List<Level> out = new ArrayList<>(n);
        if (side == Side.BUY) {
            for (PriceLevel level : bids.descendingMap().values()) {
                out.add(new Level(level.price, level.qty, level.count));
                if (out.size() == n) {
                    break;
                }
            }
        } else {
            for (PriceLevel level : asks.values()) {
                out.add(new Level(level.price, level.qty, level.count));
                if (out.size() == n) {
                    break;
                }
            }
        }
        return out;
    }

    public static void main(String[] args) {
        MatchingEngine book = new MatchingEngine();

        book.submit(new Order(1, "A", Side.SELL, 100, 600, Tif.GTC, false));
        book.submit(new Order(2, "B", Side.SELL, 100, 300, Tif.GTC, false));
        book.submit(new Order(3, "C", Side.SELL, 101, 500, Tif.GTC, false));
        book.submit(new Order(4, "D", Side.BUY, 99, 700, Tif.GTC, false));
        show("after 4 orders", book);

        System.out.println("5: " + book.submit(new Order(5, "E", Side.BUY, 101, 500, Tif.GTC, false)));
        show("after 5", book);

        System.out.println("6: " + book.submit(new Order(6, "F", Side.BUY, 101, 800, Tif.GTC, false)));
        show("after 6", book);

        List<Fill> rest = book.submit(new Order(7, "G", Side.BUY, 99, 1000, Tif.GTC, false));
        System.out.println("7 rests, no fill: " + rest);
        show("after 7", book);

        System.out.println("cancel 7: " + book.cancel(7));
        show("after cancel", book);

        System.out.println("8 IOC, no cross: " + book.submit(new Order(8, "H", Side.BUY, 100, 500, Tif.IOC, false)));
        System.out.println("9 FOK, unfillable: " + book.submit(new Order(9, "I", Side.BUY, 101, 600, Tif.FOK, false)));
        System.out.println("10 market: " + book.submit(new Order(10, "J", Side.BUY, 0, 150, Tif.IOC, true)));
        show("after 10", book);
    }

    private static void show(String label, MatchingEngine book) {
        System.out.println(label);
        System.out.println("  asks " + book.depth(Side.SELL, 3));
        System.out.println("  bids " + book.depth(Side.BUY, 3));
    }
}
```

That is the whole file: `Side`, `Tif`, `Order`, `Fill`, `Level`, `PriceLevel`,
the two ladders, the index, `match`, `sweep`, `submit`, `rest`, `fillable`,
`cancel`, `amend`, `bestBid`, `bestAsk`, `restingCount`, `levelQty`, `depth` and
`main`.

---

## 11. The four things in Java that decide the tail

The algorithm above is O(1) per cancel and O(fills) per match in any language. In
Java the numbers also depend on four things the language does by default, and each
one has a fix:

| Risk | What Java does by default | The fix in this engine |
| --- | --- | --- |
| Allocation in the match | `new ArrayList<>(4)` per `submit`, and `new Fill` per fill | Preallocate: `int submit(Order o, Fill[] out)` with an engine-owned array and a count (§11.1) |
| Boxing | `TreeMap<Long, …>` and `HashMap<Long, …>` box every key; `Long.valueOf` allocates above 127 | A primitive map: Agrona `Long2ObjectHashMap`, or an open-addressing `long[] keys` + `int[] values` (§11.2) |
| GC pause | A young collection in the middle of the open | `-XX:+AlwaysPreTouch`, a heap that never fills, and `-XX:+UseEpsilonGC` on a dedicated host — or ZGC if a collection must be allowed |
| JIT warm-up | The first thousands of commands are interpreted | Replay yesterday's journal at start-up, so the open runs compiled code (§11.3) |

### 11.1 No allocation per command

```java
    private final Fill[] fills = new Fill[64];   // one per engine, reused
    private int fillCount;

    /** The same logic, with no allocation on the match path. */
    public int submit(Order o, Fill[] out) {
        fillCount = 0;
        o.seq = ++commandSeq;
        if (o.tif == Tif.FOK && fillable(o) < o.remaining) {
            return 0;
        }
        match(o, out);
        if (o.remaining > 0 && o.tif == Tif.GTC && !o.market) {
            rest(o);
        }
        return fillCount;
    }
```

The `Fill` objects in `out` are preallocated too, and in this variant `match` and
`sweep` take the `Fill[]` and write `out[fillCount++]` instead of `fills.add(...)`.
A command becomes zero new objects, which is what makes a 200k-commands/s engine a
heap that does not move.

### 11.2 No boxing

`index.get(o.id)` where `o.id` is a `long` allocates a `Long` above 127 on every
lookup, and a `HashMap` node is ~32 bytes. At 40,000 live orders the map is
~2 MB, which is affordable, but the allocation per cancel is not. The production
answer is a primitive map with the same interface:

```java
    // Agrona: long keys, no boxing, open addressing, sized at start-up
    private final Long2ObjectHashMap<Order> index = new Long2ObjectHashMap<>(1 << 17, 0.5f);
```

The same argument applies to the ladders: a `TreeMap` key boxes one `Long` per
level, which is a few hundred objects per symbol — nothing — but the primitive
alternative is a tick array with an occupancy bitmap per side (§4).

### 11.3 The ring, the journal and the settings

| Need | The Java answer | Where it sits |
| --- | --- | --- |
| Hand a command from a gateway thread to the engine thread | LMAX Disruptor, or Agrona `ManyToOneConcurrentArrayQueue` | Between the gateway and the engine: one producer entry, one consumer |
| Spin instead of park | `while (queue.isEmpty()) { Thread.onSpinWait(); }` | The engine thread; a park costs 5–50 µs |
| Journal every command | Chronicle Queue, Aeron Archive, or a `FileChannel` with a batched `force(false)` | The engine thread writes the command before it applies it |
| Pin the core | `taskset -c 2 java …` — the JVM has no affinity API | Start-up, in the systemd unit |
| Isolate the heap | `-XX:+UseEpsilonGC -Xmx4g -Xms4g -XX:+AlwaysPreTouch` | Start-up |
| Hugepages | `-XX:+UseLargePages` | Start-up |
| NUMA | `numactl --cpunodebind=0 --membind=0` and `-XX:+UseNUMA` | Start-up |
| See the tail | HdrHistogram, not an average | Every command, off the hot path |

---

## 12. Complexity, and the test that keeps it honest

| Operation | This file | Production | Note |
| --- | --- | --- | --- |
| Best bid or ask | O(log levels) | O(1) | Bitmap scan in the tick array |
| Rest an order | O(log levels) | O(1) | `computeIfAbsent` plus an append |
| Cancel | O(1) expected | O(1) | Index plus two pointer writes |
| Amend down in size | O(1) | O(1) | One field and the level total |
| Amend price or up in size | O(1) plus a re-insert | O(1) | Priority is lost by design |
| Match a taker | O(fills) | O(fills) | The only loop a client can lengthen |
| FOK pre-check | O(levels crossed) | O(levels crossed) | Read-only, no state change |
| Deposit snapshot | O(orders) | O(orders) | Off the engine thread |

The invariants the design asks for (§12 of `system-design.md`) are four
assertions on exactly these structures:

```java
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class MatchingEngineTest {

    @Test
    void keepsAnUncrossedBookAndHonestTotals() {
        MatchingEngine book = new MatchingEngine();
        book.submit(new MatchingEngine.Order(1, "A", MatchingEngine.Side.SELL, 100, 500, MatchingEngine.Tif.GTC, false));
        book.submit(new MatchingEngine.Order(2, "B", MatchingEngine.Side.BUY, 100, 200, MatchingEngine.Tif.GTC, false));

        // I1: the side that matches leaves the book uncrossed
        assertTrue(book.bestBid() < book.bestAsk());
        // I2: a level's total is the sum of its orders
        assertEquals(300, book.levelQty(MatchingEngine.Side.SELL, 100));
        // I3: the index holds exactly the resting orders
        assertEquals(1, book.restingCount());
        // I4: a cancelled or filled order cannot be cancelled again
        assertFalse(book.cancel(2));
    }
}
```

Add a fuzz test of the same kind as the lab's: submit random orders, cancels and
amends, and assert the four invariants after every command. The lab's
`engine.test.ts` is exactly that test in TypeScript, and it is the cheapest way
to find a bookkeeping bug in the Java above.

---

## 13. The same code in the lab, by name

| This document | The lab (`lab/src/engine/orderBook.ts`) |
| --- | --- |
| `Order` | `Slot` |
| `PriceLevel` | `Level { head, tail, qty, count }` |
| `bids` / `asks` | `bidLevels` / `askLevels` plus the sorted `bidPrices` / `askPrices` |
| `index` | `index: Map<number, number>` (id → slot index) |
| `submit` | `submit` |
| `match` | `match` |
| `sweep` | `sweepFifo` |
| `fillable` | `fillable` |
| `rest` | `restSlot`, `insertPrice` |
| `cancel` | `cancel`, `detach`, `release` |
| `amend` | `amend` |
| `Fill` | `Trade` |
| `depth` | `snapshot`, `queueAt` |

The difference is only the container: the lab holds orders in an array of slots and
points at them by index, which is the shape a Java engine takes when it moves off
heap. The matching rule, the price levels and the FIFO order are the same.

---

## 14. What this document deliberately leaves out

Each of these is in `system-design.md` and the lab, and none of them changes the
five objects above:

- **Pro-rata allocation** — `sweep` divides the taker across the level instead of
  taking the front (§9).
- **Icebergs** — a filled slice is unlinked and appended to the back of the same
  level (§8.7).
- **Auctions** — a separate uncross over the collected orders, with its own
  candidate table (§10).
- **Stops** — armed orders held outside the book in a per-side structure keyed by
  trigger price, re-submitted when the last trade price reaches it (§8.6).
- **Self-trade prevention** — one `client` comparison per maker, with the resting
  order cancelled (§8.8).
- **Sequencing, journal and replay** — the command record and the deterministic
  replay, which is what makes this engine reproducible (§11).

Those are the next four pages of code. The book above is the first one, and it is
the one every other feature is written against.
