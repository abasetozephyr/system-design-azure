package licensing.demo;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.random.RandomGenerator;
import java.util.function.Supplier;
import licensing.Clock;
import licensing.FeatureNotLicensedException;
import licensing.GuardedClock;
import licensing.LeaseStore;
import licensing.LeaseVerifier;
import licensing.LicenseEngine;
import licensing.LicenseGate;
import licensing.LicenseScheduler;
import licensing.LicenseSnapshot;
import licensing.ManualClock;
import licensing.SigningKeys;
import licensing.Tier;
import licensing.WriteTicket;
import licensing.server.DemoKeys;
import licensing.server.InMemoryLicenseRepository;
import licensing.server.LicenseIssuer;
import licensing.server.LocalLicenseClient;

/**
 * The whole life cycle in one run: free, a read key, a write key swapped in
 * while the software runs, removal, grace, expiry, a revoked key in the middle
 * of a write, and a clock that is rolled back. Nothing here starts a process
 * again — that is the point, and the printed tier changes are the evidence.
 *
 * <p>Run it with {@code java licensing.demo.RuntimeSwitchDemo} after compiling.
 * The clock is a {@link ManualClock}, so seventy-two hours of grace pass in a
 * millisecond.
 */
public final class RuntimeSwitchDemo {
    private static Clock clock;

    public static void main(String[] args) throws IOException {
        KeyPair keys = SigningKeys.generate();
        InMemoryLicenseRepository repository = new InMemoryLicenseRepository();
        DemoKeys.seed(repository);

        ManualClock wall = new ManualClock(Instant.parse("2026-01-05T09:00:00Z"));
        GuardedClock guarded = new GuardedClock(wall, Duration.ofMinutes(5));
        LicenseIssuer issuer = new LicenseIssuer(keys.getPrivate(), repository, guarded,
                DemoKeys.leaseDuration(), DemoKeys.graceDuration());
        LocalLicenseClient client = new LocalLicenseClient(issuer);
        LicenseVerifier verifier = new LeaseVerifier(keys.getPublic());

        Path stateDirectory = Files.createTempDirectory("licence-demo");
        LeaseStore store = new LeaseStore(stateDirectory.resolve("licence.state"), verifier);
        LicenseScheduler scheduler = new LicenseScheduler(RandomGenerator.getDefault());
        LicenseEngine engine = new LicenseEngine(client, verifier, store, guarded, scheduler,
                DemoKeys.heartbeatEvery());
        LicenseGate gate = new LicenseGate(engine);
        Documents documents = new LicensedDocuments(new InMemoryDocuments(), gate);
        clock = guarded;

        engine.addListener(snapshot -> System.out.println("    * " + describe(snapshot)));
        engine.start();

        section("1. A fresh install");
        System.out.println("  no key was ever entered, so the software is in the free version");
        tryAll(documents);

        section("2. A read key is entered, while the software is running");
        engine.activate(DemoKeys.readKey());
        tryAll(documents);

        section("3. A write key replaces it, with no restart");
        engine.activate(DemoKeys.writeKey());
        tryAll(documents);

        section("4. The key is removed");
        engine.removeKey();
        tryAll(documents);

        section("5. The network goes away, and the lease runs out");
        engine.activate(DemoKeys.writeKey());
        client.setOffline(true);
        wall.advance(Duration.ofHours(25));
        engine.heartbeatNow();
        System.out.println("  a day later, offline: reads still work, writes do not");
        attempt("history", () -> String.join(", ", documents.history()));
        attempt("save doc-2", () -> {
            documents.save("doc-2", "offline draft");
            return "saved";
        });
        wall.advance(Duration.ofHours(72));
        engine.heartbeatNow();
        System.out.println("  three more days offline: grace is over");
        attempt("history", () -> String.join(", ", documents.history()));
        System.out.println("  the server comes back");
        client.setOffline(false);
        engine.heartbeatNow();
        attempt("save doc-2", () -> {
            documents.save("doc-2", "recovered");
            return "saved";
        });

        section("6. The key is revoked while a write is in flight");
        WriteTicket ticket = gate.beginWrite();
        String draft = "quarterly plan";
        System.out.println("  the write passed its first check and prepared: " + draft);
        issuer.revoke(engine.snapshot().keyId());
        engine.heartbeatNow();
        try {
            ticket.commit(() -> System.out.println("  this line must never print"));
            System.out.println("  BAD: the commit went through");
        } catch (FeatureNotLicensedException e) {
            System.out.println("  commit refused: " + e.getMessage());
            System.out.println("  the draft is kept, and the user can retry after adding a key");
        }

        section("7. A clock that is rolled back");
        engine.activate(DemoKeys.secondWriteKey());
        wall.set(wall.now().minus(Duration.ofMinutes(10)));
        engine.heartbeatNow();
        attempt("summary", documents::summary);
        System.out.println("  the clock is fixed; a key is entered again");
        wall.set(wall.now().plus(Duration.ofMinutes(10)));
        engine.activate(DemoKeys.secondWriteKey());
        attempt("summary", documents::summary);

        System.out.println();
        System.out.println("The process never restarted: every tier above was published by");
        System.out.println("one AtomicReference swap, and every gate read it at call time.");

        engine.close();
    }

    private static void tryAll(Documents documents) {
        attempt("summary", documents::summary);
        attempt("history", () -> String.join(", ", documents.history()));
        attempt("save doc-1", () -> {
            documents.save("doc-1", "first note");
            return "saved";
        });
    }

    private static void attempt(String label, Supplier<String> call) {
        try {
            String result = call.get();
            System.out.println("  " + label + " -> " + result.replace("\n", " | ").trim());
        } catch (FeatureNotLicensedException e) {
            System.out.println("  " + label + " -> refused (" + e.required()
                    + " needs " + e.required().minimumTier() + ")");
        }
    }

    private static String describe(LicenseSnapshot snapshot) {
        Tier tier = snapshot.effectiveTier(clock.now());
        String key = snapshot.keyId() == null ? "no key" : "key " + snapshot.lease().shortKeyId();
        return String.format("%-5s %-12s %-18s %s", tier, snapshot.stateAt(clock.now()), key, snapshot.reason());
    }

    private static void section(String title) {
        System.out.println();
        System.out.println(title);
        System.out.println("-".repeat(title.length()));
    }
}
