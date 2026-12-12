package licensing.demo;

import java.util.List;

/**
 * The product's operations, one capability each. This is the interface the rest
 * of the application codes against, and the licensed decorator is the only
 * implementation it is given, so no caller can reach an ungated core by accident.
 */
public interface Documents {
    /** Always available, even in the free version. */
    String summary();

    /** The extended history a read key unlocks. */
    List<String> history();

    /** A full export, which is a read as well. */
    String export();

    /** A write: only a write key grants it. */
    void save(String id, String body);

    /** A write: only a write key grants it. */
    void delete(String id);
}
