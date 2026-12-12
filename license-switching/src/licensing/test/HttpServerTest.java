package licensing.test;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.time.Duration;
import java.util.Random;
import licensing.FeatureNotLicensedException;
import licensing.GuardedClock;
import licensing.HttpLicenseClient;
import licensing.Lease;
import licensing.LeaseStore;
import licensing.LeaseVerifier;
import licensing.LicenseEngine;
import licensing.LicenseGate;
import licensing.LicenseRejectedException;
import licensing.LicenseScheduler;
import licensing.ManualClock;
import licensing.SigningKeys;
import licensing.Tier;
import licensing.demo.Documents;
import licensing.demo.InMemoryDocuments;
import licensing.demo.LicensedDocuments;
import licensing.server.DemoKeys;
import licensing.server.InMemoryLicenseRepository;
import licensing.server.LicenseIssuer;
import licensing.server.LicenseServer;

/**
 * The real transport: the JDK HTTP server on a loopback port, the real client,
 * and the real engine above it. This is the check that the wire form, the status
 * codes and the reason tokens agree with what the client expects, which the
 * in-process tests cannot prove.
 */
public final class HttpServerTest {
    private HttpServerTest() {
    }

    public static boolean run() {
        Suite suite = new Suite("http");

        suite.test("the service issues, renews and refuses over HTTP", () -> {
            try (Service service = new Service()) {
                Lease read = service.client.activate(DemoKeys.readKey());
                Check.isTrue(service.verifier.verify(read), "the lease verifies against the pinned key");
                Check.equal(Tier.READ, read.tier(), "the server decides the tier");
                Check.isFalse(read.revoked(), "a good key is not in the revocation set");

                Lease renewed = service.client.heartbeat(read.keyId());
                Check.isTrue(renewed.sequence() > read.sequence(), "a heartbeat renews the sequence");
                Check.equal(read.keyId(), renewed.keyId(), "the same key is renewed");

                service.client.deactivate(read.keyId());

                LicenseRejectedException unknown = Check.expectThrows(LicenseRejectedException.class,
                        () -> service.client.activate(DemoKeys.unknownKey()), "an unknown key is refused");
                Check.equal("UNKNOWN_KEY", unknown.reason(), "the reason is a stable token");

                LicenseRejectedException revoked = Check.expectThrows(LicenseRejectedException.class,
                        () -> service.client.activate(DemoKeys.revokedKey()), "a revoked key is refused");
                Check.equal("REVOKED", revoked.reason(), "the revocation is named");
                Check.isTrue(revoked.revoked(), "the client can tell a revocation from a bad key");

                LicenseRejectedException expired = Check.expectThrows(LicenseRejectedException.class,
                        () -> service.client.activate(DemoKeys.expiredKey()), "an expired key is refused");
                Check.equal("KEY_EXPIRED", expired.reason(), "the key's own expiry is named");

                LicenseVerifier stranger = new LeaseVerifier(SigningKeys.generate().getPublic());
                Check.isFalse(stranger.verify(read), "another pinned key cannot verify it");
            }
        });

        suite.test("the engine switches tiers over HTTP", () -> {
            try (Service service = new Service()) {
                Path stateFile = temporaryFile();
                LicenseEngine engine = service.engine(stateFile);
                LicenseGate gate = new LicenseGate(engine);
                Documents documents = new LicensedDocuments(new InMemoryDocuments(), gate);
                try {
                    engine.start();
                    Check.equal(Tier.FREE, engine.effectiveTier(), "the engine starts free");

                    engine.activate(DemoKeys.readKey());
                    Check.equal(Tier.READ, engine.effectiveTier(), "the read key arrived over HTTP");
                    Check.isTrue(documents.history().isEmpty(), "the read feature works");
                    Check.expectThrows(FeatureNotLicensedException.class,
                            () -> documents.save("d1", "x"), "the write is still refused");

                    engine.activate(DemoKeys.writeKey());
                    Check.equal(Tier.FULL, engine.effectiveTier(), "the write key arrived over HTTP");
                    documents.save("d1", "over the wire");
                    Check.equal(1, documents.history().size(), "the write happened");

                    engine.removeKey();
                    Check.equal(Tier.FREE, engine.effectiveTier(), "the removal is local and immediate");
                    Check.isFalse(Files.exists(stateFile), "the lease file was cleared");
                } finally {
                    engine.close();
                }
            }
        });

        return suite.report();
    }

    private static Path temporaryFile() {
        try {
            return Files.createTempDirectory("licence-http").resolve("licence.state");
        } catch (IOException e) {
            throw new IllegalStateException("could not create a temporary directory", e);
        }
    }

    /** One server, one client and the shared key material, for one test. */
    private static final class Service implements AutoCloseable {
        final LicenseVerifier verifier;
        final ManualClock wall;
        final GuardedClock clock;
        final LicenseIssuer issuer;
        final InMemoryLicenseRepository repository;
        final LicenseServer server;
        final HttpLicenseClient client;

        Service() {
            KeyPair keys = SigningKeys.generate();
            this.wall = new ManualClock(Fixture.START);
            this.clock = new GuardedClock(wall, Duration.ofMinutes(5));
            this.repository = new InMemoryLicenseRepository();
            DemoKeys.seed(repository);
            this.issuer = new LicenseIssuer(keys.getPrivate(), repository, clock,
                    DemoKeys.leaseDuration(), DemoKeys.graceDuration());
            this.verifier = new LeaseVerifier(keys.getPublic());
            this.server = startServer(issuer);
            URI base = URI.create("http://127.0.0.1:" + server.port() + "/");
            this.client = new HttpLicenseClient(base, Duration.ofSeconds(5));
        }

        LicenseEngine engine(Path stateFile) {
            return new LicenseEngine(client, verifier, new LeaseStore(stateFile, verifier),
                    clock, new LicenseScheduler(new Random(3)), DemoKeys.heartbeatEvery());
        }

        @Override
        public void close() {
            server.close();
        }

        private static LicenseServer startServer(LicenseIssuer issuer) {
            try {
                LicenseServer started = new LicenseServer(new InetSocketAddress("127.0.0.1", 0), issuer);
                started.start();
                return started;
            } catch (IOException e) {
                throw new IllegalStateException("could not start the licence server", e);
            }
        }
    }
}
