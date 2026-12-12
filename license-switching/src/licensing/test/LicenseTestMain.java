package licensing.test;

/**
 * Runs every check and exits non-zero when one fails, so the GitHub Actions job
 * is one command. No JUnit, no build tool: javac and java are enough.
 */
public final class LicenseTestMain {
    private LicenseTestMain() {
    }

    public static void main(String[] args) {
        boolean passed = true;
        passed &= ModelTest.run();
        passed &= EngineTest.run();
        passed &= ConcurrencyTest.run();
        passed &= HttpServerTest.run();
        System.out.println();
        System.out.println(passed ? "all licence checks passed" : "licence checks failed");
        if (!passed) {
            System.exit(1);
        }
    }
}
