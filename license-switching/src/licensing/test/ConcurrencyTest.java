package licensing.test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import licensing.KeyParser;
import licensing.LicenseSnapshot;
import licensing.LicenseState;
import licensing.Tier;
import licensing.server.DemoKeys;

/**
 * What makes the swap safe under load: a reader takes one snapshot, so it can
 * never see the tier of one key beside the identity of another. These tests run
 * real threads against the real engine and count every read that was torn.
 */
public final class ConcurrencyTest {
    private ConcurrencyTest() {
    }

    public static boolean run() {
        Suite suite = new Suite("concurrency");

        suite.test("readers never see a tier from another key", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                String readId = KeyParser.fingerprint(DemoKeys.readKey());
                String writeId = KeyParser.fingerprint(DemoKeys.writeKey());

                AtomicBoolean stop = new AtomicBoolean();
                AtomicInteger torn = new AtomicInteger();
                AtomicInteger reads = new AtomicInteger();
                List<Thread> readers = new ArrayList<>();
                for (int i = 0; i < 4; i++) {
                    Thread reader = new Thread(() -> {
                        while (!stop.get()) {
                            LicenseSnapshot snapshot = fixture.engine.snapshot();
                            String key = snapshot.keyId();
                            Tier tier = snapshot.tier();
                            if (key == null && tier != Tier.FREE) {
                                torn.incrementAndGet();
                            }
                            if (readId.equals(key) && tier != Tier.READ) {
                                torn.incrementAndGet();
                            }
                            if (writeId.equals(key) && tier != Tier.FULL) {
                                torn.incrementAndGet();
                            }
                            reads.incrementAndGet();
                        }
                    }, "licence-reader-" + i);
                    reader.setDaemon(true);
                    readers.add(reader);
                    reader.start();
                }

                try {
                    for (int i = 0; i < 300; i++) {
                        fixture.engine.activate(i % 2 == 0 ? DemoKeys.readKey() : DemoKeys.writeKey());
                    }
                } finally {
                    stop.set(true);
                    readers.forEach(ConcurrencyTest::join);
                }

                Check.equal(0, torn.get(), "every read saw one whole snapshot");
                Check.isTrue(reads.get() > 0, "the readers actually ran");
            }
        });

        suite.test("two racing activations end in one of the two states", () -> {
            try (Fixture fixture = new Fixture()) {
                fixture.engine.activate(DemoKeys.writeKey());
                String readId = KeyParser.fingerprint(DemoKeys.readKey());

                Thread reads = new Thread(() -> {
                    for (int i = 0; i < 100; i++) {
                        fixture.engine.activate(DemoKeys.readKey());
                    }
                }, "licence-writer-read");
                Thread writes = new Thread(() -> {
                    for (int i = 0; i < 100; i++) {
                        fixture.engine.activate(DemoKeys.writeKey());
                    }
                }, "licence-writer-full");
                reads.start();
                writes.start();
                join(reads);
                join(writes);

                LicenseSnapshot snapshot = fixture.engine.snapshot();
                Check.isTrue(snapshot.keyId() != null, "a key is in force at the end");
                Tier expected = readId.equals(snapshot.keyId()) ? Tier.READ : Tier.FULL;
                Check.equal(expected, snapshot.tier(), "the tier belongs to the key that won");
                Check.equal(LicenseState.ACTIVE, snapshot.stateAt(Fixture.START),
                        "one of the activations is in force");
            }
        });

        return suite.report();
    }

    private static void join(Thread thread) {
        try {
            thread.join(10_000);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
