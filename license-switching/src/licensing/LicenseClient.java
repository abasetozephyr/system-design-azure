package licensing;

/**
 * The server as the client sees it. Behind this interface are the HTTP client
 * that talks to the licence service and the in-process one the demo and the tests
 * use, so the engine is written once and tested without a socket.
 *
 * <p>This is the Strategy (and remote Proxy) seam: the engine holds a policy for
 * how to react to an answer, and a different transport changes nothing above it.
 */
public interface LicenseClient {
    /** Activates a key and returns its signed lease. */
    Lease activate(String rawKey) throws LicenseUnreachableException, LicenseRejectedException;

    /** Renews the lease for a key already in force. */
    Lease heartbeat(String keyId) throws LicenseUnreachableException, LicenseRejectedException;

    /** Gives the seat back. Best effort: local removal never waits for it. */
    void deactivate(String keyId);
}
