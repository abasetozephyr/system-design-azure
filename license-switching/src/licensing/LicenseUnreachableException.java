package licensing;

/** The licence server could not be reached, so the current state is kept. */
public final class LicenseUnreachableException extends LicenseException {
    public LicenseUnreachableException(String message) {
        super(message);
    }

    public LicenseUnreachableException(String message, Throwable cause) {
        super(message, cause);
    }
}
