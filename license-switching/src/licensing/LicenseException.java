package licensing;

/**
 * Base type for every licence failure the software handles rather than crashes
 * on. Unchecked, because a gate can refuse an operation from anywhere in a call
 * stack and the caller is expected to catch it at the edge that speaks to a user.
 */
public class LicenseException extends RuntimeException {
    public LicenseException(String message) {
        super(message);
    }

    public LicenseException(String message, Throwable cause) {
        super(message, cause);
    }
}
