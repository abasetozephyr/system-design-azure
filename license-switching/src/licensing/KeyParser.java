package licensing;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Turns what the user typed into a fingerprint the server can look up. Two rules
 * matter here. The raw key never leaves this class: everything downstream, logs
 * included, sees only {@link ParsedKey#keyId()}. And the prefix is a hint for the
 * UI only — the tier always comes from the signed lease, because a string the user
 * can edit must never decide a privilege.
 */
public final class KeyParser {
    public static final int MAX_LENGTH = 64;

    // RD- or WR-, then three to five groups of four upper-case alphanumerics.
    private static final Pattern SHAPE =
            Pattern.compile("(?:RD|WR)-[A-Z0-9]{4}(?:-[A-Z0-9]{4}){2,4}");

    private KeyParser() {
    }

    /** A key that parses, with no raw material kept. */
    public record ParsedKey(Tier hint, String keyId, String masked) {
    }

    public static ParsedKey parse(String rawKey) {
        if (rawKey == null) {
            throw new KeyFormatException("no key was given");
        }
        String key = rawKey.trim().toUpperCase(Locale.ROOT);
        if (key.isEmpty()) {
            throw new KeyFormatException("no key was given");
        }
        if (key.length() > MAX_LENGTH) {
            throw new KeyFormatException("that key is too long");
        }
        if (!SHAPE.matcher(key).matches()) {
            throw new KeyFormatException("that does not look like a licence key");
        }
        Tier hint = key.startsWith("WR-") ? Tier.FULL : Tier.READ;
        return new ParsedKey(hint, fingerprint(key), mask(key));
    }

    /** SHA-256 of the whole key, cut to 128 bits: the key's only identity. */
    public static String fingerprint(String key) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(key.getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder(32);
            for (int i = 0; i < 16; i++) {
                out.append(Character.forDigit((digest[i] >> 4) & 0xf, 16));
                out.append(Character.forDigit(digest[i] & 0xf, 16));
            }
            return out.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("every JDK ships SHA-256", e);
        }
    }

    /** What a log line may show: the kind and the last four characters. */
    private static String mask(String key) {
        return key.substring(0, 3) + "-****-" + key.substring(key.length() - 4);
    }
}
