package licensing.demo;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.PublicKey;
import java.time.Duration;
import java.util.Locale;
import java.util.function.Supplier;
import java.util.random.RandomGenerator;
import licensing.Capability;
import licensing.Clock;
import licensing.FeatureNotLicensedException;
import licensing.GuardedClock;
import licensing.HttpLicenseClient;
import licensing.LeaseStore;
import licensing.LeaseVerifier;
import licensing.LicenseClient;
import licensing.LicenseEngine;
import licensing.LicenseGate;
import licensing.LicenseScheduler;
import licensing.LicenseSnapshot;
import licensing.SigningKeys;
import licensing.Tier;

/**
 * The demo software as a console: it really talks to the licence server over
 * HTTP, keeps its lease on disk so a restart is offline-tolerant, and switches
 * tier between commands. Nothing is restarted to change the tier; the process
 * starts, prints its tier and keeps running while keys come and go.
 *
 * <pre>
 *   java licensing.server.LicenseServer 8080          # in one terminal
 *   java licensing.demo.LicenseConsole                # in another
 * </pre>
 */
public final class LicenseConsole {
    public static void main(String[] args) throws IOException {
        URI server = URI.create(System.getenv().getOrDefault("LICENSE_SERVER", "http://127.0.0.1:8080/"));
        Path publicKeyFile = Path.of(System.getenv().getOrDefault("LICENSE_PUBLIC_KEY_FILE",
                "keys/dev-public.key"));
        Path stateFile = Path.of(System.getenv().getOrDefault("LICENSE_STATE", "licence.state"));

        PublicKey pinned = SigningKeys.readPublic(publicKeyFile);
        LicenseVerifier verifier = new LeaseVerifier(pinned);
        LicenseClient client = new HttpLicenseClient(server, Duration.ofSeconds(5));
        GuardedClock clock = new GuardedClock(Clock.system(), Duration.ofMinutes(5));
        LeaseStore store = new LeaseStore(stateFile, verifier);
        LicenseScheduler scheduler = new LicenseScheduler(RandomGenerator.getDefault());
        LicenseEngine engine = new LicenseEngine(client, verifier, store, clock, scheduler,
                Duration.ofHours(6));
        LicenseGate gate = new LicenseGate(engine);
        Documents documents = new LicensedDocuments(new InMemoryDocuments(), gate);

        engine.addListener(snapshot -> System.out.println("    tier is now " + describe(snapshot, clock)));
        engine.start();

        System.out.println("licence server: " + server);
        System.out.println("pinned key:     " + SigningKeys.fingerprint(pinned));
        System.out.println("lease file:     " + stateFile.toAbsolutePath());
        System.out.println("documents live in memory, so they start empty on every run");
        printHelp();

        BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = input.readLine()) != null) {
            String command = line.trim();
            if (command.isEmpty()) {
                continue;
            }
            String[] parts = command.split("\\s+", 3);
            String verb = parts[0].toLowerCase(Locale.ROOT);
            if (verb.equals("quit") || verb.equals("exit")) {
                break;
            }
            try {
                run(verb, parts, engine, clock, documents);
            } catch (FeatureNotLicensedException e) {
                System.out.println("    refused: " + e.getMessage());
            } catch (RuntimeException e) {
                System.out.println("    failed: " + e.getMessage());
            }
        }
        engine.close();
    }

    private static void run(String verb, String[] parts, LicenseEngine engine,
                            GuardedClock clock, Documents documents) {
        switch (verb) {
            case "add" -> engine.activate(argument(parts, 2, "add <key>"));
            case "remove" -> engine.removeKey();
            case "beat" -> engine.heartbeatNow();
            case "state" -> System.out.println("    " + describe(engine.snapshot(), clock));
            case "policy" -> printPolicy(engine);
            case "summary" -> print(documents::summary);
            case "history" -> print(() -> String.join(", ", documents.history()));
            case "export" -> print(documents::export);
            case "save" -> {
                String id = argument(parts, 2, "save <id> <text>");
                String body = parts.length > 2 ? parts[2] : "(empty)";
                documents.save(id, body);
                System.out.println("    saved " + id);
            }
            case "delete" -> {
                String id = argument(parts, 2, "delete <id>");
                documents.delete(id);
                System.out.println("    deleted " + id);
            }
            default -> printHelp();
        }
    }

    private static void printPolicy(LicenseEngine engine) {
        for (Capability capability : Capability.values()) {
            boolean allowed = engine.allows(capability);
            System.out.printf("    %-14s needs %-5s -> %s%n", capability,
                    capability.minimumTier(), allowed ? "allowed" : "refused");
        }
    }

    private static void print(Supplier<String> call) {
        System.out.println("    " + call.get().replace("\n", " | ").trim());
    }

    private static String describe(LicenseSnapshot snapshot, Clock clock) {
        Tier tier = snapshot.effectiveTier(clock.now());
        String key = snapshot.lease() == null ? "no key" : "key " + snapshot.lease().shortKeyId();
        return String.format("%-5s %-11s %-16s %s", tier, snapshot.stateAt(clock.now()), key, snapshot.reason());
    }

    private static String argument(String[] parts, int index, String usage) {
        if (parts.length <= index - 1 || parts[index - 1].isEmpty()) {
            throw new IllegalArgumentException("usage: " + usage);
        }
        return parts[index - 1];
    }

    private static void printHelp() {
        System.out.println();
        System.out.println("commands:");
        System.out.println("  add <key>       activate a read or write key, without a restart");
        System.out.println("  remove          drop back to the free version immediately");
        System.out.println("  beat            ask the server to renew the lease now");
        System.out.println("  state           show the tier, the state, the key and why");
        System.out.println("  policy          show every capability and whether it is allowed");
        System.out.println("  summary         a read the free version allows");
        System.out.println("  history         a read only a read key allows");
        System.out.println("  export          a read only a read key allows");
        System.out.println("  save <id> <text>  a write only a write key allows");
        System.out.println("  delete <id>     a write only a write key allows");
        System.out.println("  quit            leave");
        System.out.println();
    }
}
