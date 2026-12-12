package licensing.test;

import java.util.ArrayList;
import java.util.List;

/** A named group of checks that reports instead of throwing out of the run. */
public final class Suite {
    private final String name;
    private final List<String> passed = new ArrayList<>();
    private final List<String> failed = new ArrayList<>();

    public Suite(String name) {
        this.name = name;
    }

    public void test(String what, Runnable body) {
        try {
            body.run();
            passed.add(what);
        } catch (Throwable thrown) {
            failed.add(what + " — " + thrown);
        }
    }

    public boolean report() {
        System.out.printf("%n== %s: %d passed, %d failed%n", name, passed.size(), failed.size());
        for (String failure : failed) {
            System.out.println("  FAIL " + failure);
        }
        return failed.isEmpty();
    }
}
