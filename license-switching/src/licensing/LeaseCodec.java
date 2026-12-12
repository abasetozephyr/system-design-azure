package licensing;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/**
 * One text form for a lease, used three times: as the server's response, as the
 * file on disk, and as the bytes that are signed. Building the canonical bytes
 * here, in one place, is what stops a field being added to the wire form while
 * quietly staying outside the signature.
 */
public final class LeaseCodec {
    private static final String VERSION = "v1";

    private LeaseCodec() {
    }

    /**
     * The bytes a signature is computed over. Every variable-length part is
     * separated by a newline and the revocation set is sorted, so two machines
     * sign and verify the same bytes for the same lease.
     */
    public static byte[] canonicalBytes(Lease lease) {
        String canonical = String.join("\n",
                VERSION,
                lease.keyId(),
                lease.tier().name(),
                Long.toString(lease.issuedAt().toEpochMilli()),
                Long.toString(lease.leaseUntil().toEpochMilli()),
                Long.toString(lease.graceUntil().toEpochMilli()),
                Long.toString(lease.sequence()),
                Long.toString(lease.revocationVersion()),
                String.join(",", new TreeSet<>(lease.revokedKeyIds())));
        return canonical.getBytes(StandardCharsets.UTF_8);
    }

    /** The wire and file form. */
    public static String encode(Lease lease) {
        return String.join("\n",
                "version=" + VERSION,
                "keyId=" + lease.keyId(),
                "tier=" + lease.tier().name(),
                "issuedAt=" + lease.issuedAt().toEpochMilli(),
                "leaseUntil=" + lease.leaseUntil().toEpochMilli(),
                "graceUntil=" + lease.graceUntil().toEpochMilli(),
                "sequence=" + lease.sequence(),
                "revocationVersion=" + lease.revocationVersion(),
                "revoked=" + String.join(",", new TreeSet<>(lease.revokedKeyIds())),
                "signature=" + Base64.getEncoder().encodeToString(lease.signature())) + "\n";
    }

    /** Throws IllegalArgumentException on anything it cannot read whole. */
    public static Lease decode(String text) {
        Map<String, String> fields = new LinkedHashMap<>();
        for (String line : text.split("\n")) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            int at = trimmed.indexOf('=');
            if (at < 1) {
                throw new IllegalArgumentException("a lease line is not a field");
            }
            fields.put(trimmed.substring(0, at), trimmed.substring(at + 1));
        }
        if (!VERSION.equals(fields.get("version"))) {
            throw new IllegalArgumentException("unknown lease version");
        }
        String revokedField = fields.getOrDefault("revoked", "");
        Set<String> revoked = new TreeSet<>();
        for (String id : revokedField.split(",")) {
            String trimmed = id.trim();
            if (!trimmed.isEmpty()) {
                revoked.add(trimmed);
            }
        }
        Tier tier;
        try {
            tier = Tier.valueOf(require(fields, "tier"));
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("unknown tier in the lease", e);
        }
        return new Lease(
                require(fields, "keyId"),
                tier,
                Instant.ofEpochMilli(Long.parseLong(require(fields, "issuedAt"))),
                Instant.ofEpochMilli(Long.parseLong(require(fields, "leaseUntil"))),
                Instant.ofEpochMilli(Long.parseLong(require(fields, "graceUntil"))),
                Long.parseLong(require(fields, "sequence")),
                Long.parseLong(require(fields, "revocationVersion")),
                revoked,
                Base64.getDecoder().decode(require(fields, "signature")));
    }

    private static String require(Map<String, String> fields, String name) {
        String value = fields.get(name);
        if (value == null || value.isEmpty()) {
            throw new IllegalArgumentException("the lease is missing " + name);
        }
        return value;
    }
}
