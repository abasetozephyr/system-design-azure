package licensing;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;

/**
 * The licence server over HTTP: a remote Proxy for the same interface the
 * in-process demo client implements, so the engine cannot tell them apart.
 *
 * <p>The wire format is deliberately small — form-encoded requests and the lease
 * text from {@link LeaseCodec} — because the transport is not the interesting
 * part. What matters is that the client trusts nothing it reads: the engine
 * verifies the signature on every answer.
 */
public final class HttpLicenseClient implements LicenseClient {
    private final HttpClient http;
    private final URI base;
    private final Duration timeout;

    public HttpLicenseClient(URI base, Duration timeout) {
        this.base = base;
        this.timeout = timeout;
        this.http = HttpClient.newBuilder().connectTimeout(timeout).build();
    }

    @Override
    public Lease activate(String rawKey) {
        return post("/v1/activate", "key=" + encode(rawKey));
    }

    @Override
    public Lease heartbeat(String keyId) {
        return post("/v1/heartbeat", "keyId=" + encode(keyId));
    }

    @Override
    public void deactivate(String keyId) {
        try {
            post("/v1/deactivate", "keyId=" + encode(keyId));
        } catch (LicenseUnreachableException e) {
            // Releasing the seat is best effort: the local removal already
            // happened, and a seat left behind is cleaned up by the server's
            // own expiry.
        }
    }

    private Lease post(String path, String body) {
        HttpRequest request = HttpRequest.newBuilder(base.resolve(path))
                .timeout(timeout)
                .header("content-type", "text/plain; charset=utf-8")
                .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> response;
        try {
            response = http.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        } catch (IOException e) {
            throw new LicenseUnreachableException("the licence server is unreachable", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new LicenseUnreachableException("the licence call was interrupted", e);
        }
        int status = response.statusCode();
        if (status == 204) {
            return null;
        }
        if (status == 200) {
            try {
                return LeaseCodec.decode(response.body());
            } catch (RuntimeException e) {
                throw new LicenseUnreachableException("the licence server sent an unreadable lease", e);
            }
        }
        if (status == 403) {
            throw new LicenseRejectedException(reason(response.body()));
        }
        throw new LicenseUnreachableException("the licence server answered " + status);
    }

    private static String reason(String body) {
        for (String line : body.split("\n")) {
            if (line.startsWith("reason=")) {
                String value = line.substring("reason=".length()).trim();
                if (!value.isEmpty()) {
                    return value;
                }
            }
        }
        return "REJECTED";
    }

    private static String encode(String value) {
        return java.net.URLEncoder.encode(value, StandardCharsets.UTF_8);
    }
}
