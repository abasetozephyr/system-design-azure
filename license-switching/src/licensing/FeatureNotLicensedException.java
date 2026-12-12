package licensing;

import java.time.Instant;

/**
 * A gated operation was refused. It carries what was needed and what the copy
 * actually had, so the UI can say "this needs a write key" rather than "error",
 * and so a support log says which key was in force at the time.
 */
public final class FeatureNotLicensedException extends RuntimeException {
    private final Capability required;
    private final Tier effectiveTier;
    private final LicenseState state;
    private final String keyId;

    public FeatureNotLicensedException(Capability required, LicenseSnapshot snapshot, Instant at) {
        this(required, snapshot, at, null);
    }

    public FeatureNotLicensedException(Capability required, LicenseSnapshot snapshot, Instant at, String note) {
        super(message(required, snapshot, at, note));
        this.required = required;
        this.effectiveTier = snapshot.effectiveTier(at);
        this.state = snapshot.stateAt(at);
        this.keyId = snapshot.keyId();
    }

    public Capability required() {
        return required;
    }

    public Tier effectiveTier() {
        return effectiveTier;
    }

    public LicenseState state() {
        return state;
    }

    /** The masked identity of the key in force, or null when there was none. */
    public String keyId() {
        return keyId;
    }

    private static String message(Capability required, LicenseSnapshot snapshot, Instant at, String note) {
        Tier tier = snapshot.effectiveTier(at);
        LicenseState state = snapshot.stateAt(at);
        String key = snapshot.keyId() == null ? "no key" : "key " + shortId(snapshot.keyId());
        String base = required + " needs the " + required.minimumTier() + " tier; this copy is "
                + tier + " (" + state + ", " + key + ")";
        return note == null || note.isEmpty() ? base : base + ": " + note;
    }

    private static String shortId(String keyId) {
        return keyId.length() <= 8 ? keyId : keyId.substring(0, 8) + "…";
    }
}
