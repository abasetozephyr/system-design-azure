package licensing.server;

import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;

/**
 * The demo's key store. Concurrent, because the licence server handles requests
 * on several threads, and revocation only ever moves one way, which is what lets
 * the revocation set double as its own version number.
 */
public final class InMemoryLicenseRepository implements LicenseRepository {
    private final Map<String, StoredKey> keys = new ConcurrentHashMap<>();

    @Override
    public Optional<StoredKey> byKeyId(String keyId) {
        return Optional.ofNullable(keys.get(keyId));
    }

    @Override
    public void save(StoredKey key) {
        keys.put(key.keyId(), key);
    }

    @Override
    public void revoke(String keyId) {
        keys.computeIfPresent(keyId, (id, key) -> key.revokedNow());
    }

    @Override
    public Set<String> revokedKeyIds() {
        return keys.values().stream()
                .filter(StoredKey::revoked)
                .map(StoredKey::keyId)
                .collect(Collectors.toUnmodifiableSet());
    }

    public int size() {
        return keys.size();
    }
}
