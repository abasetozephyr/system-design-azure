package licensing.test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.time.Duration;
import java.time.Instant;
import java.util.Random;
import licensing.GuardedClock;
import licensing.LeaseStore;
import licensing.LeaseVerifier;
import licensing.LicenseClient;
import licensing.LicenseEngine;
import licensing.LicenseGate;
import licensing.LicenseScheduler;
import licensing.ManualClock;
import licensing.SigningKeys;
import licensing.demo.Documents;
import licensing.demo.InMemoryDocuments;
import licensing.demo.LicensedDocuments;
import licensing.server.DemoKeys;
import licensing.server.InMemoryLicenseRepository;
import licensing.server.LicenseIssuer;
import licensing.server.LocalLicenseClient;

/**
 * A fully wired system for one test: the issuer, the in-process server, the
 * engine, the gate and the licensed product, all on a manual clock. This is the
 * same wiring the demo uses, so a test that passes here is a test of the real
 * thing rather than of a stand-in.
 */
public final class Fixture implements AutoCloseable {
    public static final Instant START = Instant.parse("2026-01-05T09:00:00Z");

    public final ManualClock wall;
    public final GuardedClock clock;
    public final KeyPair keys;
    public final InMemoryLicenseRepository repository;
    public final LicenseIssuer issuer;
    public final LicenseVerifier verifier;
    public final LicenseClient client;
    public final Path stateFile;
    public final LeaseStore store;
    public final LicenseEngine engine;
    public final LicenseGate gate;
    public final Documents documents;

    public Fixture() {
        this(null, SigningKeys.generate(), LocalLicenseClient::new);
    }

    public Fixture(ClientFactory factory) {
        this(null, SigningKeys.generate(), factory);
    }

    /** Reuses a lease file and its key pair, which is how a restart is tested. */
    public Fixture(Path stateFile, KeyPair keys) {
        this(stateFile, keys, LocalLicenseClient::new);
    }

    private Fixture(Path stateFile, KeyPair keys, ClientFactory factory) {
        this.wall = new ManualClock(START);
        this.clock = new GuardedClock(wall, Duration.ofMinutes(5));
        this.keys = keys;
        this.repository = new InMemoryLicenseRepository();
        DemoKeys.seed(repository);
        this.issuer = new LicenseIssuer(keys.getPrivate(), repository, clock,
                DemoKeys.leaseDuration(), DemoKeys.graceDuration());
        this.verifier = new LeaseVerifier(keys.getPublic());
        this.client = factory.create(issuer);
        this.stateFile = stateFile != null ? stateFile : temporaryFile();
        this.store = new LeaseStore(this.stateFile, verifier);
        this.engine = new LicenseEngine(client, verifier, store, clock,
                new LicenseScheduler(new Random(7)), DemoKeys.heartbeatEvery());
        this.gate = new LicenseGate(engine);
        this.documents = new LicensedDocuments(new InMemoryDocuments(), gate);
        engine.start();
    }

    /** The in-process client, when the default one was used. */
    public LocalLicenseClient local() {
        if (client instanceof LocalLicenseClient local) {
            return local;
        }
        throw new IllegalStateException("this fixture uses a different client");
    }

    @Override
    public void close() {
        engine.close();
    }

    private static Path temporaryFile() {
        try {
            return Files.createTempDirectory("licence-test").resolve("licence.state");
        } catch (IOException e) {
            throw new IllegalStateException("could not create a temporary licence file", e);
        }
    }

    /** Lets a test replace the transport, for example with a replaying client. */
    @FunctionalInterface
    public interface ClientFactory {
        LicenseClient create(LicenseIssuer issuer);
    }
}
