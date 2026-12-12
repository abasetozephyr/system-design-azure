package licensing;

import java.security.GeneralSecurityException;
import java.security.PublicKey;
import java.security.Signature;

/**
 * The one place a lease becomes trusted. A lease is adopted only when its
 * signature matches the pinned key: the pinned key is the client's own copy of
 * the server's public key, so a compromised licence server that swaps its keys
 * cannot mint licences for copies that already exist.
 *
 * <p>This is why the client needs no shared secret and no database: a signature
 * over the canonical bytes is the whole proof.
 */
public final class LeaseVerifier {
    private final PublicKey pinned;

    public LeaseVerifier(PublicKey pinned) {
        if (pinned == null) {
            throw new IllegalArgumentException("a pinned public key is required");
        }
        this.pinned = pinned;
    }

    public boolean verify(Lease lease) {
        if (lease == null || !lease.hasSignature()) {
            return false;
        }
        try {
            Signature verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(pinned);
            verifier.update(LeaseCodec.canonicalBytes(lease));
            return verifier.verify(lease.signature());
        } catch (GeneralSecurityException | RuntimeException e) {
            return false;
        }
    }

    public void requireValid(Lease lease) {
        if (!verify(lease)) {
            throw new SignatureVerificationException("the lease does not match the pinned public key");
        }
    }

    public PublicKey pinnedKey() {
        return pinned;
    }
}
