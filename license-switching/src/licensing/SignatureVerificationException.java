package licensing;

/**
 * A lease verified against the wrong key, or a stored lease that does not
 * verify. This is the one failure that is never retried: unverified data is
 * discarded, never adopted.
 */
public final class SignatureVerificationException extends LicenseException {
    public SignatureVerificationException(String message) {
        super(message);
    }
}
