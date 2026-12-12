package licensing;

import java.util.Locale;

/**
 * The licence server answered and said no: an unknown key, a revoked key or a
 * key past its own expiry. The reason is a stable token so the UI can translate
 * it and the logs can be counted.
 */
public final class LicenseRejectedException extends LicenseException {
    private final String reason;

    public LicenseRejectedException(String reason) {
        super("licence rejected: " + reason);
        this.reason = reason == null ? "REJECTED" : reason;
    }

    public String reason() {
        return reason;
    }

    public boolean revoked() {
        return reason.toUpperCase(Locale.ROOT).contains("REVOKED");
    }
}
