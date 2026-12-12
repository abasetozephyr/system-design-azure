package licensing.test;

import java.util.Objects;

/**
 * The whole test framework: a few assertions and a suite that counts them. No
 * JUnit, so the check needs a JDK and nothing else — which is the same promise
 * the rest of the folder makes.
 */
public final class Check {
    private Check() {
    }

    public static void equal(Object expected, Object actual, String what) {
        if (!Objects.equals(expected, actual)) {
            throw new AssertionError(what + ": expected " + expected + " but was " + actual);
        }
    }

    public static void isTrue(boolean condition, String what) {
        if (!condition) {
            throw new AssertionError(what);
        }
    }

    public static void isFalse(boolean condition, String what) {
        if (condition) {
            throw new AssertionError(what);
        }
    }

    public static <T extends Throwable> T expectThrows(Class<T> type, Runnable body, String what) {
        try {
            body.run();
        } catch (Throwable thrown) {
            if (type.isInstance(thrown)) {
                return type.cast(thrown);
            }
            throw new AssertionError(what + ": expected " + type.getSimpleName()
                    + " but got " + thrown, thrown);
        }
        throw new AssertionError(what + ": expected " + type.getSimpleName()
                + " but nothing was thrown");
    }
}
