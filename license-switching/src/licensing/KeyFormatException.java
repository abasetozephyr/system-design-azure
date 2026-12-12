package licensing;

/** The typed key cannot be read as a key at all, so nothing is sent to the server. */
public final class KeyFormatException extends LicenseException {
    public KeyFormatException(String message) {
        super(message);
    }
}
