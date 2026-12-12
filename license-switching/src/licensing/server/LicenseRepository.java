package licensing.server;

import java.util.Optional;
import java.util.Set;

/**
 * The server's key store. Behind it in production is Azure SQL or Cosmos DB,
 * partitioned by key fingerprint, with a read-through cache for the heartbeat
 * traffic; here it is a map, because the interesting logic is above it.
 */
public interface LicenseRepository {
    Optional<StoredKey> byKeyId(String keyId);

    void save(StoredKey key);

    void revoke(String keyId);

    /** Every revoked fingerprint, sent with each lease so caches stay honest. */
    Set<String> revokedKeyIds();
}
