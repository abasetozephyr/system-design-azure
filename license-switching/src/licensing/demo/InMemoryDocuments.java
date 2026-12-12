package licensing.demo;

import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;

/**
 * The real work, with no licence logic in it at all. That separation is the
 * point: features never ask who the user is, they only do their job, and one
 * decorator decides whether they may run.
 */
public final class InMemoryDocuments implements Documents {
    private final Map<String, String> documents = new ConcurrentHashMap<>();

    @Override
    public String summary() {
        return documents.size() + " documents in this workspace";
    }

    @Override
    public List<String> history() {
        return documents.keySet().stream().sorted().collect(Collectors.toUnmodifiableList());
    }

    @Override
    public String export() {
        StringBuilder out = new StringBuilder("id,body\n");
        documents.entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .forEach(entry -> out.append(entry.getKey()).append(',')
                        .append(entry.getValue().replace('\n', ' ')).append('\n'));
        return out.toString();
    }

    @Override
    public void save(String id, String body) {
        documents.put(id, body);
    }

    @Override
    public void delete(String id) {
        documents.remove(id);
    }
}
