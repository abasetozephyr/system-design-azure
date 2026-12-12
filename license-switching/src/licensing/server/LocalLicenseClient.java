package licensing.server;

import java.util.concurrent.atomic.AtomicInteger;
import licensing.Lease;
import licensing.LicenseClient;
import licensing.LicenseUnreachableException;

/**
 * The licence server inside the same process, which is what the demo and the
 * tests use: no socket to open, no port to collide on, and a switch that makes
 * "the network is down" a one-line toggle.
 */
public final class LocalLicenseClient implements LicenseClient {
    private final LicenseIssuer issuer;
    private final AtomicInteger calls = new AtomicInteger();
    private volatile boolean offline;

    public LocalLicenseClient(LicenseIssuer issuer) {
        this.issuer = issuer;
    }

    @Override
    public Lease activate(String rawKey) {
        checkOnline();
        calls.incrementAndGet();
        return issuer.activate(rawKey);
    }

    @Override
    public Lease heartbeat(String keyId) {
        checkOnline();
        calls.incrementAndGet();
        return issuer.heartbeat(keyId);
    }

    @Override
    public void deactivate(String keyId) {
        if (!offline) {
            issuer.deactivate(keyId);
        }
    }

    /** Simulates the network: every call fails while this is on. */
    public void setOffline(boolean offline) {
        this.offline = offline;
    }

    public boolean offline() {
        return offline;
    }

    public int calls() {
        return calls.get();
    }

    private void checkOnline() {
        if (offline) {
            throw new LicenseUnreachableException("the licence server is unreachable");
        }
    }
}
