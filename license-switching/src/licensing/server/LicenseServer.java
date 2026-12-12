package licensing.server;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.time.Duration;
import java.util.concurrent.Executors;
import licensing.Clock;
import licensing.GuardedClock;
import licensing.KeyFormatException;
import licensing.Lease;
import licensing.LeaseCodec;
import licensing.LicenseRejectedException;
import licensing.SigningKeys;

/**
 * The licence service: three endpoints on the JDK's own HTTP server, so the
 * demo runs with nothing but a JDK installed.
 *
 * <ul>
 *   <li>{@code POST /v1/activate} with {@code key=} — a key the user typed.</li>
 *   <li>{@code POST /v1/heartbeat} with {@code keyId=} — a lease renewal.</li>
 *   <li>{@code POST /v1/deactivate} with {@code keyId=} — a seat release.</li>
 * </ul>
 *
 * <p>Refusals are 403 with a stable reason token, so the client can tell "your
 * key is revoked" from "the server is down" — a difference that decides whether
 * the software keeps its features until grace ends or drops them at once.
 */
public final class LicenseServer implements AutoCloseable {
    private final HttpServer server;
    private final LicenseIssuer issuer;

    public LicenseServer(InetSocketAddress address, LicenseIssuer issuer) throws IOException {
        this.issuer = issuer;
        this.server = HttpServer.create(address, 0);
        this.server.createContext("/v1/activate", this::activate);
        this.server.createContext("/v1/heartbeat", this::heartbeat);
        this.server.createContext("/v1/deactivate", this::deactivate);
        this.server.setExecutor(Executors.newFixedThreadPool(4, runnable -> {
            Thread thread = new Thread(runnable, "licence-http");
            thread.setDaemon(true);
            return thread;
        }));
    }

    public void start() {
        server.start();
    }

    public int port() {
        return server.getAddress().getPort();
    }

    @Override
    public void close() {
        server.stop(0);
    }

    private void activate(HttpExchange exchange) throws IOException {
        handle(exchange, body -> issuer.activate(field(body, "key")));
    }

    private void heartbeat(HttpExchange exchange) throws IOException {
        handle(exchange, body -> issuer.heartbeat(field(body, "keyId")));
    }

    private void deactivate(HttpExchange exchange) throws IOException {
        if (!isPost(exchange)) {
            respond(exchange, 405, "reason=METHOD_NOT_ALLOWED\n");
            return;
        }
        try {
            issuer.deactivate(field(read(exchange), "keyId"));
            respond(exchange, 204, "");
        } catch (RuntimeException e) {
            respond(exchange, 400, "reason=MALFORMED\n");
        }
    }

    private void handle(HttpExchange exchange, Call call) throws IOException {
        if (!isPost(exchange)) {
            respond(exchange, 405, "reason=METHOD_NOT_ALLOWED\n");
            return;
        }
        Lease lease;
        try {
            lease = call.run(read(exchange));
        } catch (LicenseRejectedException e) {
            respond(exchange, 403, "reason=" + e.reason() + "\n");
            return;
        } catch (KeyFormatException e) {
            respond(exchange, 400, "reason=MALFORMED\n");
            return;
        } catch (RuntimeException e) {
            respond(exchange, 500, "reason=ISSUER_FAILED\n");
            return;
        }
        respond(exchange, 200, LeaseCodec.encode(lease));
    }

    private static boolean isPost(HttpExchange exchange) {
        return "POST".equalsIgnoreCase(exchange.getRequestMethod());
    }

    private static String read(HttpExchange exchange) throws IOException {
        return new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
    }

    private static void respond(HttpExchange exchange, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("content-type", "text/plain; charset=utf-8");
        exchange.sendResponseHeaders(status, bytes.length == 0 ? -1 : bytes.length);
        if (bytes.length > 0) {
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(bytes);
            }
        }
        exchange.close();
    }

    /** The tiny wire form: one {@code name=value} per line, URL-encoded. */
    private static String field(String body, String name) {
        for (String line : body.split("\n")) {
            int at = line.indexOf('=');
            if (at > 0 && line.substring(0, at).trim().equals(name)) {
                return URLDecoder.decode(line.substring(at + 1).trim(), StandardCharsets.UTF_8);
            }
        }
        return null;
    }

    private interface Call {
        Lease run(String body);
    }

    public static void main(String[] args) throws Exception {
        int port = args.length > 0 ? Integer.parseInt(args[0]) : 8080;
        KeyPair keys = SigningKeys.generate();
        Path publicKeyFile = Path.of(System.getProperty("user.dir"), "keys", "dev-public.key");
        SigningKeys.writePublic(keys.getPublic(), publicKeyFile);

        InMemoryLicenseRepository repository = new InMemoryLicenseRepository();
        DemoKeys.seed(repository);
        Clock clock = new GuardedClock(Clock.system(), Duration.ofMinutes(5));
        LicenseIssuer issuer = new LicenseIssuer(keys.getPrivate(), repository, clock,
                DemoKeys.leaseDuration(), DemoKeys.graceDuration());

        LicenseServer server = new LicenseServer(new InetSocketAddress("127.0.0.1", port), issuer);
        server.start();

        System.out.println("licence server listening on http://127.0.0.1:" + server.port());
        System.out.println("pinned public key in " + publicKeyFile.toAbsolutePath()
                + " (sha256 " + SigningKeys.fingerprint(keys.getPublic()) + ")");
        System.out.println("demo keys:");
        System.out.println("  read     " + DemoKeys.readKey());
        System.out.println("  write    " + DemoKeys.writeKey());
        System.out.println("  write 2  " + DemoKeys.secondWriteKey());
        System.out.println("  revoked  " + DemoKeys.revokedKey());
        System.out.println("  expired  " + DemoKeys.expiredKey());
        System.out.println("  unknown  " + DemoKeys.unknownKey());
        System.out.println("Point the client at it with LICENSE_SERVER (default http://127.0.0.1:"
                + server.port() + "/) and LICENSE_PUBLIC_KEY_FILE=" + publicKeyFile.toAbsolutePath());
        Files.writeString(Path.of(System.getProperty("user.dir"), "keys", "DEV_ONLY"),
                "This key pair is for the local demo. Production keeps the private key in Key Vault or an HSM.\n");
    }
}
