package licensing;

import java.time.Instant;
import java.util.Set;

/**
 * What the server signs and what the client trusts: the tier, the window it is
 * good for, the sequence that lets a copy be dropped as a replay, and the
 * revocation set as of the moment of issue.
 *
 * <p>An immutable value object. Nothing can change a lease in place, so a lease
 * that is being read by one thread cannot be half-updated by another, and the
 * signature always matches the fields it was computed over.
 */
public record Lease(
        String keyId,
        Tier tier,
        Instant issuedAt,
        Instant leaseUntil,
        Instant graceUntil,
        long sequence,
        long revocationVersion,
        Set<String> revokedKeyIds,
        byte[] signature) {

    public Lease {
        if (keyId == null || keyId.isEmpty()) {
            throw new IllegalArgumentException("a lease needs a key id");
        }
        if (tier == null) {
            throw new IllegalArgumentException("a lease needs a tier");
        }
        if (issuedAt == null || leaseUntil == null || graceUntil == null) {
            throw new IllegalArgumentException("a lease needs its whole window");
        }
        if (graceUntil.isBefore(leaseUntil)) {
            throw new IllegalArgumentException("grace cannot end before the lease");
        }
        revokedKeyIds = Set.copyOf(revokedKeyIds == null ? Set.of() : revokedKeyIds);
        signature = signature == null ? new byte[0] : signature.clone();
    }

    /** Defensive copy: a record holding a mutable array must not hand it out. */
    @Override
    public byte[] signature() {
        return signature.clone();
    }

    public boolean revoked() {
        return revokedKeyIds.contains(keyId);
    }

    public boolean hasSignature() {
        return signature.length > 0;
    }

    public Lease withSignature(byte[] signed) {
        return new Lease(keyId, tier, issuedAt, leaseUntil, graceUntil,
                sequence, revocationVersion, revokedKeyIds, signed);
    }

    /** For logs and the UI: the kind of key and the last four characters is enough. */
    public String shortKeyId() {
        return keyId.length() <= 8 ? keyId : keyId.substring(0, 8) + "…";
    }
}
